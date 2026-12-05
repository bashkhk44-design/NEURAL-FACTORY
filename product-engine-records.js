'use strict';

const { stableJson } = require('./capability-registry');
const { redactSensitiveData } = require('./lib/secret-redaction');

const ACTIVE_PRODUCT_KEYS = Object.freeze([
  'media', 'topups', 'store', 'restaurant', 'booking',
  'services', 'support', 'payments', 'custom'
]);
const KEY = /^[a-z][a-z0-9_]{1,63}$/;
const IDEMPOTENCY_KEY = /^[A-Za-z0-9_-]{8,120}$/;
const MAX_JSON_BYTES = 32 * 1024;

function requireContext(context) {
  const projectId = String(context?.project?.id || '');
  const clientId = String(context?.tenant?.clientId || '');
  const tenantTelegramUserId = String(context?.tenant?.telegramUserId || '');
  const actorId = context?.actor?.telegramUserId == null
    ? null : String(context.actor.telegramUserId);
  const botId = context?.botId == null ? null : String(context.botId);
  if (!/^\d+$/.test(projectId) || !/^\d+$/.test(clientId) ||
      !/^\d+$/.test(tenantTelegramUserId) ||
      (actorId !== null && !/^\d+$/.test(actorId)) ||
      (botId !== null && !/^\d+$/.test(botId))) {
    throw new TypeError('Verified project and tenant context is required.');
  }
  return { projectId, clientId, tenantTelegramUserId, actorId, botId };
}

function cleanObject(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(value))) {
    throw new TypeError(label + ' must be a plain JSON object.');
  }
  let encoded;
  try { encoded = JSON.stringify(value); }
  catch { throw new TypeError(label + ' must be JSON serializable.'); }
  if (typeof encoded !== 'string' || Buffer.byteLength(encoded, 'utf8') > MAX_JSON_BYTES) {
    throw new RangeError(label + ' must be valid JSON no larger than 32 KiB.');
  }
  // Generic product-engine records are not a credential store. Redact nested
  // credential-like values before payloads/results can cross this persistence boundary.
  return JSON.parse(JSON.stringify(redactSensitiveData(JSON.parse(encoded)).value));
}

function createProductEngineRecords({ pool }) {
  if (!pool || typeof pool.connect !== 'function' || typeof pool.query !== 'function') {
    throw new TypeError('A PostgreSQL pool with connect/query is required.');
  }

  async function create({ context, productKey, recordType, status = 'requested',
    payload = {}, result = {}, idempotencyKey = null }) {
    const tenant = requireContext(context);
    if (!ACTIVE_PRODUCT_KEYS.includes(productKey)) throw new TypeError('Inactive product engine.');
    if (!KEY.test(recordType || '') || !KEY.test(status || '')) throw new TypeError('Invalid record type or status.');
    if (idempotencyKey !== null && !IDEMPOTENCY_KEY.test(String(idempotencyKey))) {
      throw new TypeError('Invalid idempotency key.');
    }
    const cleanPayload = cleanObject(payload, 'Record payload');
    const cleanResult = cleanObject(result, 'Record result');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const inserted = await client.query(`
        INSERT INTO product_engine_records
          (bot_id, project_id, client_id, product_key, record_type, status,
           idempotency_key, actor_telegram_user_id, payload, result)
        SELECT $1, p.id, p.client_id, $5, $6, $7, $8, $9, $10::jsonb, $11::jsonb
        FROM client_projects p
        JOIN clients c ON c.id = p.client_id
        WHERE p.id = $2 AND p.client_id = $3 AND c.telegram_user_id = $4
        ON CONFLICT (project_id, product_key, idempotency_key)
          WHERE idempotency_key IS NOT NULL
        DO NOTHING
        RETURNING id, bot_id, project_id, client_id, product_key, record_type,
          status, idempotency_key, payload, result, created_at, updated_at
      `, [tenant.botId, tenant.projectId, tenant.clientId, tenant.tenantTelegramUserId,
        productKey, recordType, status, idempotencyKey, tenant.actorId,
        JSON.stringify(cleanPayload), JSON.stringify(cleanResult)]);
      let record = inserted.rows[0];
      let created = Boolean(record);
      if (!record && idempotencyKey !== null) {
        const existing = await client.query(`
          SELECT id, bot_id, project_id, client_id, product_key, record_type,
            status, idempotency_key, payload, result, created_at, updated_at
          FROM product_engine_records
          WHERE project_id = $1 AND client_id = $2
            AND product_key = $3 AND idempotency_key = $4
            AND EXISTS (SELECT 1 FROM clients c WHERE c.id = $2 AND c.telegram_user_id = $5)
          FOR SHARE
        `, [tenant.projectId, tenant.clientId, productKey, idempotencyKey, tenant.tenantTelegramUserId]);
        if (!existing.rowCount) throw new Error('Idempotent record could not be recovered.');
        record = existing.rows[0];
        if (String(record.bot_id ?? '') !== String(tenant.botId ?? '')) {
          throw new Error('Idempotency key was already used by a different Telegram bot.');
        }
        if (record.record_type !== recordType ||
            stableJson(record.payload) !== stableJson(cleanPayload)) {
          throw new Error('Idempotency key was already used for a different request.');
        }
      }
      if (!record) throw new Error('Project ownership could not be verified for this record.');
      if (created) {
        await client.query(`
          INSERT INTO project_events(project_id, event_type, details)
          VALUES ($1, $2, jsonb_build_object(
            'recordId', $3::text,
            'productKey', $4::text,
            'recordType', $5::text,
            'status', $6::text,
            'actorTelegramUserId', $7::text,
            'botId', $8::text
          ))
        `, [tenant.projectId, 'product_engine.record_created', String(record.id),
          productKey, recordType, status, tenant.actorId, tenant.botId]);
      }
      await client.query('COMMIT');
      return { created, record };
    } catch (error) {
      try { await client.query('ROLLBACK'); } catch (_) {}
      throw error;
    } finally {
      client.release();
    }
  }

  async function findByIdempotencyKey({ context, productKey, recordType, idempotencyKey, payload = {} }) {
    const tenant = requireContext(context);
    if (!ACTIVE_PRODUCT_KEYS.includes(productKey) ||
        !KEY.test(recordType || '') ||
        !IDEMPOTENCY_KEY.test(String(idempotencyKey || ''))) {
      throw new TypeError('Invalid idempotency lookup.');
    }
    const cleanPayload = cleanObject(payload, 'Record payload');
    const found = await pool.query(`
      SELECT r.id, r.project_id, r.client_id, r.product_key, r.record_type, r.bot_id,
        r.status, r.idempotency_key, r.payload, r.result, r.created_at, r.updated_at
      FROM product_engine_records r
      JOIN clients c ON c.id = r.client_id
      WHERE r.project_id = $1 AND r.client_id = $2 AND r.product_key = $3
        AND r.record_type = $4 AND r.idempotency_key = $5
        AND c.telegram_user_id = $6
      FOR SHARE OF r
    `, [tenant.projectId, tenant.clientId, productKey, recordType,
      String(idempotencyKey), tenant.tenantTelegramUserId]);
    const record = found.rows[0] || null;
    if (record && String(record.bot_id ?? '') !== String(tenant.botId ?? '')) {
      throw new Error('Idempotency key was already used by a different Telegram bot.');
    }
    if (record && stableJson(record.payload) !== stableJson(cleanPayload)) {
      throw new Error('Idempotency key was already used for a different request.');
    }
    return record;
  }

  async function get({ context, productKey, recordId }) {
    const tenant = requireContext(context);
    if (!ACTIVE_PRODUCT_KEYS.includes(productKey) || !/^\d+$/.test(String(recordId || ''))) {
      throw new TypeError('Invalid product key or record ID.');
    }
    const found = await pool.query(`
      SELECT r.id, r.project_id, r.client_id, r.product_key, r.record_type, r.bot_id,
        r.status, r.idempotency_key, r.payload, r.result, r.created_at, r.updated_at::text AS updated_at
      FROM product_engine_records r
      JOIN clients c ON c.id = r.client_id
      WHERE r.id = $1 AND r.project_id = $2 AND r.client_id = $3
        AND r.product_key = $4 AND c.telegram_user_id = $5
    `, [String(recordId), tenant.projectId, tenant.clientId, productKey, tenant.tenantTelegramUserId]);
    return found.rows[0] || null;
  }

  async function list({ context, productKey, recordType = null, status = null, payloadFilter = null, limit = 20 }) {
    const tenant = requireContext(context);
    if (!ACTIVE_PRODUCT_KEYS.includes(productKey)) throw new TypeError('Inactive product engine.');
    if (recordType !== null && !KEY.test(recordType)) throw new TypeError('Invalid record type.');
    if (status !== null && !KEY.test(status)) throw new TypeError('Invalid record status.');
    const cleanPayloadFilter = payloadFilter === null ? null : cleanObject(payloadFilter, 'Record payload filter');
    const boundedLimit = Math.max(1, Math.min(50, Number.isInteger(limit) ? limit : 20));
    const found = await pool.query(`
      SELECT r.id, r.project_id, r.client_id, r.product_key, r.record_type, r.bot_id,
        r.status, r.idempotency_key, r.payload, r.result, r.created_at, r.updated_at
      FROM product_engine_records r
      JOIN clients c ON c.id = r.client_id
      WHERE r.project_id = $1 AND r.client_id = $2 AND r.product_key = $3
        AND c.telegram_user_id = $4
        AND ($5::text IS NULL OR r.record_type = $5)
        AND ($6::text IS NULL OR r.status = $6)
        AND ($7::jsonb IS NULL OR r.payload @> $7::jsonb)
      ORDER BY r.created_at DESC, r.id DESC
      LIMIT $8
    `, [tenant.projectId, tenant.clientId, productKey, tenant.tenantTelegramUserId,
      recordType, status, cleanPayloadFilter === null ? null : JSON.stringify(cleanPayloadFilter), boundedLimit]);
    return found.rows;
  }

  async function transition({ context, productKey, recordId, fromStatuses, toStatus, result = {}, expectedUpdatedAt = null, transactionClient = null }) {
    const tenant = requireContext(context);
    if (!ACTIVE_PRODUCT_KEYS.includes(productKey) ||
        !/^\d+$/.test(String(recordId || '')) ||
        !Array.isArray(fromStatuses) || !fromStatuses.length ||
        fromStatuses.some(item => !KEY.test(item || '')) || !KEY.test(toStatus || '')) {
      throw new TypeError('Invalid record transition.');
    }
    const cleanResult = cleanObject(result, 'Record result');
    if (expectedUpdatedAt !== null &&
        (!((typeof expectedUpdatedAt === 'string' && expectedUpdatedAt.trim() && Number.isFinite(Date.parse(expectedUpdatedAt))) ||
          (expectedUpdatedAt instanceof Date && Number.isFinite(expectedUpdatedAt.getTime()))))) {
      throw new TypeError('Invalid expected record update timestamp.');
    }
    const ownsTransaction = transactionClient === null;
    const client = transactionClient || await pool.connect();
    if (!client || typeof client.query !== 'function') throw new TypeError('A PostgreSQL transaction client is required.');
    try {
      if (ownsTransaction) await client.query('BEGIN');
      const changed = await client.query(`
        UPDATE product_engine_records
        SET status = $7, result = $8::jsonb,
            actor_telegram_user_id = COALESCE($9, actor_telegram_user_id),
            updated_at = NOW()
        WHERE id = $1 AND project_id = $2 AND client_id = $3 AND product_key = $4
          AND status = ANY($5::text[])
          AND EXISTS (SELECT 1 FROM clients c WHERE c.id = product_engine_records.client_id AND c.telegram_user_id = $6)
          AND ($10::timestamptz IS NULL OR updated_at = $10::timestamptz)
        RETURNING id, bot_id, project_id, client_id, product_key, record_type,
          status, idempotency_key, payload, result, created_at, updated_at
      `, [String(recordId), tenant.projectId, tenant.clientId, productKey,
        fromStatuses, tenant.tenantTelegramUserId, toStatus, JSON.stringify(cleanResult), tenant.actorId, expectedUpdatedAt]);
      if (!changed.rowCount) throw new Error('Record not found in this project or transition is not allowed.');
      await client.query(`
        INSERT INTO project_events(project_id, event_type, details)
        VALUES ($1, 'product_engine.record_transitioned',
          jsonb_build_object(
            'recordId',$2::text,
            'productKey',$3::text,
            'toStatus',$4::text,
            'actorTelegramUserId',$5::text
          ))
      `, [tenant.projectId, String(recordId), productKey, toStatus, tenant.actorId]);
      if (ownsTransaction) await client.query('COMMIT');
      return changed.rows[0];
    } catch (error) {
      if (ownsTransaction) try { await client.query('ROLLBACK'); } catch (_) {}
      throw error;
    } finally {
      if (ownsTransaction) client.release();
    }
  }


  async function transitionMany({ context, transitions, transactionClient = null } = {}) {
    const tenant = requireContext(context);
    if (!Array.isArray(transitions) || transitions.length < 2 || transitions.length > 10) {
      throw new TypeError('Atomic record transitions must contain between 2 and 10 records.');
    }
    const normalized = transitions.map(item => {
      if (!item || typeof item !== 'object' ||
          !ACTIVE_PRODUCT_KEYS.includes(item.productKey) ||
          !/^[1-9]\d*$/.test(String(item.recordId || '')) ||
          !Array.isArray(item.fromStatuses) || !item.fromStatuses.length ||
          item.fromStatuses.some(status => !KEY.test(status || '')) ||
          !KEY.test(item.toStatus || '')) {
        throw new TypeError('Invalid atomic record transition.');
      }
      if (item.expectedUpdatedAt !== undefined && item.expectedUpdatedAt !== null &&
          !((typeof item.expectedUpdatedAt === 'string' && item.expectedUpdatedAt.trim() &&
              Number.isFinite(Date.parse(item.expectedUpdatedAt))) ||
            (item.expectedUpdatedAt instanceof Date && Number.isFinite(item.expectedUpdatedAt.getTime())))) {
        throw new TypeError('Invalid expected record update timestamp.');
      }
      return {
        productKey: item.productKey,
        recordId: String(item.recordId),
        fromStatuses: [...new Set(item.fromStatuses)],
        toStatus: item.toStatus,
        result: cleanObject(item.result === undefined ? {} : item.result, 'Record result'),
        expectedUpdatedAt: item.expectedUpdatedAt ?? null
      };
    });
    const identities = normalized.map(item => item.recordId);
    if (new Set(identities).size !== identities.length) {
      throw new TypeError('Atomic record transitions cannot target the same record more than once.');
    }
    // Lock rows in ascending primary-key order to reduce deadlock risk across concurrent batches.
    normalized.sort((a, b) => {
      const left = BigInt(a.recordId);
      const right = BigInt(b.recordId);
      return left < right ? -1 : left > right ? 1 : 0;
    });
    const ownsTransaction = transactionClient === null;
    const client = transactionClient || await pool.connect();
    if (!client || typeof client.query !== 'function') throw new TypeError('A PostgreSQL transaction client is required.');
    try {
      if (ownsTransaction) await client.query('BEGIN');
      const updated = [];
      for (const item of normalized) {
        const changed = await client.query(`
          UPDATE product_engine_records
          SET status = $7, result = $8::jsonb,
              actor_telegram_user_id = COALESCE($9, actor_telegram_user_id),
              updated_at = NOW()
          WHERE id = $1 AND project_id = $2 AND client_id = $3 AND product_key = $4
            AND status = ANY($5::text[])
            AND EXISTS (SELECT 1 FROM clients c WHERE c.id = product_engine_records.client_id AND c.telegram_user_id = $6)
            AND ($10::timestamptz IS NULL OR updated_at = $10::timestamptz)
          RETURNING id, bot_id, project_id, client_id, product_key, record_type,
            status, idempotency_key, payload, result, created_at, updated_at
        `, [item.recordId, tenant.projectId, tenant.clientId, item.productKey,
          item.fromStatuses, tenant.tenantTelegramUserId, item.toStatus,
          JSON.stringify(item.result), tenant.actorId, item.expectedUpdatedAt]);
        if (!changed.rowCount) {
          throw new Error('Atomic record transition rejected: record missing, tenant mismatch, or state changed.');
        }
        await client.query(`
          INSERT INTO project_events(project_id, event_type, details)
          VALUES ($1, 'product_engine.record_transitioned',
            jsonb_build_object(
              'recordId', $2::text,
              'productKey', $3::text,
              'toStatus', $4::text,
              'actorTelegramUserId', $5::text
            ))
        `, [tenant.projectId, item.recordId, item.productKey, item.toStatus, tenant.actorId]);
        updated.push(changed.rows[0]);
      }
      if (ownsTransaction) await client.query('COMMIT');
      return updated;
    } catch (error) {
      if (ownsTransaction) try { await client.query('ROLLBACK'); } catch (_) {}
      throw error;
    } finally {
      if (ownsTransaction) client.release();
    }
  }

  return Object.freeze({ create, findByIdempotencyKey, get, list, transition, transitionMany });
}

module.exports = { ACTIVE_PRODUCT_KEYS, createProductEngineRecords };
