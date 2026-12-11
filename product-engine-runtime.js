'use strict';

const { listProductEngines } = require('./product-engine-registry');
const { stableJson, sha256 } = require('./capability-registry');
const { isProductEngineRuntimeReady } = require('./product-engine-readiness');
const { isProductEngineCapabilityReady } = require('./product-engine-capability-readiness');

const MAX_PAYLOAD_BYTES = 32 * 1024;

function assertSafePayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(payload))) {
    throw new TypeError('Engine payload must be a plain JSON object.');
  }
  let encoded;
  try {
    encoded = JSON.stringify(payload);
  } catch {
    throw new TypeError('Engine payload must be JSON serializable.');
  }
  if (typeof encoded !== 'string') {
    throw new TypeError('Engine payload must be JSON serializable.');
  }
  if (Buffer.byteLength(encoded, 'utf8') > MAX_PAYLOAD_BYTES) {
    throw new RangeError('Engine payload exceeds the 32 KiB limit.');
  }
  return JSON.parse(encoded);
}

function deepFreeze(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value);
}

function createProductEngineRuntime({
  pool,
  handlers = {},
  engines = listProductEngines()
}) {
  if (!pool || typeof pool.query !== 'function') {
    throw new TypeError('A PostgreSQL query interface is required.');
  }

  if (!Array.isArray(engines)) {
    throw new TypeError('Product engine registry must be an array.');
  }
  const engineMap = new Map();
  for (const engine of engines) {
    if (!engine || typeof engine !== 'object' ||
        typeof engine.productKey !== 'string' || !engine.productKey.trim()) {
      throw new TypeError('Every product engine must declare a non-empty product key.');
    }
    if (engineMap.has(engine.productKey)) {
      throw new Error('Duplicate product engine key detected: ' + engine.productKey);
    }
    engineMap.set(engine.productKey, engine);
  }

  async function dispatch({
    clientTelegramUserId,
    projectId,
    botId = null,
    actorTelegramUserId = null,
    productKey,
    action,
    payload = {},
    correlationId = null
  }) {
    if (!/^\d+$/.test(String(clientTelegramUserId || '')) ||
        !/^\d+$/.test(String(projectId || ''))) {
      throw new TypeError('A valid client Telegram ID and project ID are required.');
    }
    if (botId !== null && !/^\d+$/.test(String(botId))) {
      throw new TypeError('A valid bot ID is required when supplied.');
    }
    if (actorTelegramUserId !== null && !/^\d+$/.test(String(actorTelegramUserId))) {
      throw new TypeError('A valid actor Telegram ID is required when supplied.');
    }
    if (correlationId !== null && (typeof correlationId !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(correlationId))) {
      throw new TypeError('A valid correlationId is required when supplied.');
    }

    const engine = engineMap.get(String(productKey));
    if (!engine) throw new Error('Unknown product engine.');
    const capabilityReady = isProductEngineCapabilityReady(engine, action);
    if (!isProductEngineRuntimeReady(engine) && !capabilityReady) {
      throw new Error('Product engine is not enabled for runtime execution.');
    }
    if (!Array.isArray(engine.customerActions) ||
        !engine.customerActions.includes(String(action))) {
      throw new Error('Customer action is not declared by this product engine.');
    }

    const handler = handlers[productKey];
    if (!handler || typeof handler !== 'function') {
      throw new Error('No runtime handler is registered for this product engine.');
    }
    const cleanPayload = assertSafePayload(payload);

    // Ownership, approved specification, approved capability profile and optional
    // bot-to-project binding are checked in one database statement.
    const result = await pool.query(`
      SELECT p.id AS project_id, p.client_id, c.telegram_user_id,
             s.version AS spec_version,
             cp.id AS capability_profile_id, cp.profile_version, cp.product_key,
             cp.product_version, cp.snapshot, cp.snapshot_sha256
      FROM client_projects p
      JOIN clients c ON c.id = p.client_id
      JOIN LATERAL (
        SELECT version
        FROM project_specs
        WHERE project_id = p.id AND status = 'approved'
        ORDER BY version DESC
        LIMIT 1
      ) s ON TRUE
      JOIN project_capability_profiles cp
        ON cp.project_id = p.id
       AND cp.spec_version = s.version
       AND cp.product_key = $3
       AND cp.status = 'approved'
      JOIN product_catalog catalog
        ON catalog.product_key = cp.product_key
       AND catalog.version = cp.product_version
       AND catalog.status = 'active'
      WHERE EXISTS (
        SELECT 1
        FROM jsonb_array_elements(cp.snapshot->'capabilities') AS requested_cap(value)
        JOIN product_capabilities requested_pc
          ON requested_pc.product_key = cp.product_key
         AND requested_pc.product_version = cp.product_version
         AND requested_pc.capability_key = requested_cap.value->>'key'
         AND requested_pc.capability_version = (requested_cap.value->>'version')::integer
        WHERE requested_cap.value->>'key' = $5
      )
        AND NOT EXISTS (
        SELECT 1
        FROM jsonb_array_elements(cp.snapshot->'capabilities') AS snapshot_cap(value)
        LEFT JOIN capability_definitions cd
          ON cd.capability_key = snapshot_cap.value->>'key'
         AND cd.version = (snapshot_cap.value->>'version')::integer
        LEFT JOIN product_capabilities pc
          ON pc.product_key = cp.product_key
         AND pc.product_version = cp.product_version
         AND pc.capability_key = snapshot_cap.value->>'key'
         AND pc.capability_version = (snapshot_cap.value->>'version')::integer
        WHERE cd.status IS DISTINCT FROM 'active'
           OR pc.capability_key IS NULL
      )
        AND NOT EXISTS (
          SELECT 1
          FROM product_capabilities required_pc
          WHERE required_pc.product_key = cp.product_key
            AND required_pc.product_version = cp.product_version
            AND required_pc.required = TRUE
            AND NOT EXISTS (
              SELECT 1
              FROM jsonb_array_elements(cp.snapshot->'capabilities') AS selected_cap(value)
              WHERE selected_cap.value->>'key' = required_pc.capability_key
                AND (selected_cap.value->>'version')::integer = required_pc.capability_version
            )
        )
        AND p.id = $1
        AND c.telegram_user_id = $2
        AND p.status = 'spec_approved'
        AND ($4::bigint IS NULL OR EXISTS (
          SELECT 1 FROM telegram_bots b
          WHERE b.id = $4
            AND b.project_id = p.id
            AND b.client_id = p.client_id
        ))
      ORDER BY cp.profile_version DESC
      LIMIT 1
    `, [String(projectId), String(clientTelegramUserId), productKey,
      botId === null ? null : String(botId), String(action)]);

    if (!result.rowCount) {
      throw new Error('Project ownership, approved specification, approved product profile, or bot binding could not be verified.');
    }

    const record = result.rows[0];
    const snapshot = record.snapshot;
    const validSnapshot = snapshot &&
      typeof snapshot === 'object' &&
      !Array.isArray(snapshot) &&
      snapshot.schemaVersion === 1 &&
      String(snapshot.projectId) === String(record.project_id) &&
      Number(snapshot.specVersion) === Number(record.spec_version) &&
      Number(snapshot.profileVersion) === Number(record.profile_version) &&
      snapshot.product?.key === record.product_key &&
      Number(snapshot.product?.version) === Number(record.product_version) &&
      Array.isArray(snapshot.capabilities);

    if (!validSnapshot ||
        !/^[a-f0-9]{64}$/.test(String(record.snapshot_sha256 || '')) ||
        sha256(stableJson(snapshot)) !== record.snapshot_sha256) {
      throw new Error('Approved product profile snapshot failed integrity or binding verification.');
    }

    if (!snapshot.capabilities.some(capability =>
      capability && capability.key === String(action))) {
      throw new Error('Requested customer action is not included in the approved capability profile.');
    }

    const context = Object.freeze({
      tenant: Object.freeze({
        clientId: String(record.client_id),
        telegramUserId: String(record.telegram_user_id)
      }),
      actor: actorTelegramUserId === null ? null : Object.freeze({
        telegramUserId: String(actorTelegramUserId)
      }),
      project: Object.freeze({
        id: String(record.project_id),
        specVersion: Number(record.spec_version)
      }),
      botId: botId === null ? null : String(botId),
      ...(correlationId === null ? {} : { correlationId }),
      profile: Object.freeze({
        id: String(record.capability_profile_id),
        productKey: record.product_key,
        productVersion: Number(record.product_version),
        snapshot: deepFreeze(snapshot),
        snapshotSha256: record.snapshot_sha256
      })
    });

    // Handlers must perform their own domain-level validation and persistence.
    // Never log payloads or secrets here.
    return handler(Object.freeze({
      action: String(action),
      payload: cleanPayload,
      context
    }));
  }

  async function dispatchInternal({ productKey, action, payload = {} } = {}) {
    const engine = engineMap.get(String(productKey));
    if (!engine) throw new Error('Unknown product engine.');
    if (!Array.isArray(engine.internalActions) ||
        !engine.internalActions.includes(String(action))) {
      throw new Error('Internal action is not declared by this product engine.');
    }
    if (!isProductEngineRuntimeReady(engine)) {
      throw new Error('Product engine is not enabled for internal runtime execution.');
    }
    const handler = handlers[productKey];
    if (!handler || typeof handler !== 'function') {
      throw new Error('No runtime handler is registered for this product engine.');
    }
    const cleanPayload = assertSafePayload(payload);
    // Internal handlers such as signed payment webhooks establish their own
    // trusted tenant context after verifying the provider event. They are
    // intentionally unreachable through customer dispatch.
    return handler(Object.freeze({
      action: String(action),
      payload: cleanPayload,
      context: null
    }));
  }

  return Object.freeze({ dispatch, dispatchInternal });
}

module.exports = {
  MAX_PAYLOAD_BYTES,
  stableJson,
  sha256,
  assertSafePayload,
  createProductEngineRuntime
};
