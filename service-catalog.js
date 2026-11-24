'use strict';

const crypto = require('node:crypto');

const SERVICE_CODE = /^[A-Za-z0-9_-]{1,100}$/;
const REQUEST_STATUSES = Object.freeze({
  accepted: ['in_progress', 'rejected'],
  in_progress: ['delivered', 'rejected']
});
const QUOTE_TTL_MS = 5 * 60 * 1000;

function tenantOf(context) {
  const projectId = String(context?.project?.id || '');
  const clientId = String(context?.tenant?.clientId || '');
  const telegramUserId = String(context?.tenant?.telegramUserId || '');
  if (!/^\d+$/.test(projectId) || !/^\d+$/.test(clientId) || !/^\d+$/.test(telegramUserId)) {
    throw new TypeError('Verified service project and tenant context is required.');
  }
  return { projectId, clientId, telegramUserId };
}

function boundedText(value, label, max) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max) {
    throw new TypeError(label + ' is invalid.');
  }
  return value.trim();
}

function createServiceCatalog({
  pool,
  authorizeOwner = null,
  authorizeStaff = null,
  clock = () => Date.now()
} = {}) {
  if (!pool || typeof pool.query !== 'function' || typeof pool.connect !== 'function') {
    throw new TypeError('A PostgreSQL pool with query/connect is required for the service catalog.');
  }
  if (typeof clock !== 'function') throw new TypeError('A service catalog clock is required.');

  async function assertOwner(context) {
    const tenant = tenantOf(context);
    const actorTelegramUserId = String(context?.actor?.telegramUserId || '');
    if (!/^\d+$/.test(actorTelegramUserId) || typeof authorizeOwner !== 'function' ||
        await authorizeOwner({ context, actorTelegramUserId, projectId: tenant.projectId }) !== true) {
      throw new Error('Service catalog administration requires verified owner authorization.');
    }
    const result = await pool.query(`
      SELECT p.id
      FROM client_projects p
      JOIN clients c ON c.id = p.client_id
      WHERE p.id = $1 AND p.client_id = $2 AND c.telegram_user_id = $3
      LIMIT 1
    `, [tenant.projectId, tenant.clientId, tenant.telegramUserId]);
    if (result.rowCount !== 1) throw new Error('Service project ownership could not be verified.');
    return tenant;
  }

  async function createService({ context, serviceId, title, description = '', amountMinor, currency } = {}) {
    const tenant = await assertOwner(context);
    const code = boundedText(String(serviceId || ''), 'Service ID', 100);
    const name = boundedText(String(title || ''), 'Service title', 160);
    const details = description == null || description === ''
      ? '' : boundedText(String(description), 'Service description', 1000);
    const amount = Number(amountMinor);
    if (!SERVICE_CODE.test(code) || !Number.isSafeInteger(amount) || amount < 0 ||
        !/^[A-Z]{3}$/.test(String(currency || ''))) {
      throw new TypeError('Service code, amount, or currency is invalid.');
    }
    const result = await pool.query(`
      INSERT INTO service_catalog (
        project_id, client_id, service_code, title, description, amount_minor, currency
      ) VALUES ($1, $2, $3, $4, $5, $6, $7)
      ON CONFLICT (project_id, service_code) DO UPDATE
        SET title = EXCLUDED.title, description = EXCLUDED.description,
            amount_minor = EXCLUDED.amount_minor, currency = EXCLUDED.currency,
            is_active = TRUE, updated_at = NOW()
      RETURNING service_code AS "serviceId", title, description,
        amount_minor AS "amountMinor", currency, is_active AS "isActive"
    `, [tenant.projectId, tenant.clientId, code, name, details, amount, currency]);
    return { ...result.rows[0], amountMinor: Number(result.rows[0].amountMinor) };
  }

  async function listServices({ context, includeInactive = false } = {}) {
    const tenant = tenantOf(context);
    const result = await pool.query(`
      SELECT service_code AS "serviceId", title, description,
        amount_minor AS "amountMinor", currency, is_active AS "isActive"
      FROM service_catalog
      WHERE project_id = $1 AND client_id = $2
        AND ($3::boolean = TRUE OR is_active = TRUE)
      ORDER BY title ASC, service_code ASC
      LIMIT 200
    `, [tenant.projectId, tenant.clientId, includeInactive === true]);
    return result.rows.map(row => ({ ...row, amountMinor: Number(row.amountMinor) }));
  }

  async function quoteService({ context, requestId, serviceId, description = '' } = {}) {
    const tenant = tenantOf(context);
    if (!/^[1-9]\d{0,18}$/.test(String(requestId || ''))) throw new TypeError('A valid service request ID is required.');
    const code = boundedText(String(serviceId || ''), 'Service ID', 100);
    if (!SERVICE_CODE.test(code)) throw new TypeError('Service ID is invalid.');
    const result = await pool.query(`
      SELECT service_code, title, description, amount_minor, currency
      FROM service_catalog
      WHERE project_id = $1 AND client_id = $2
        AND service_code = $3 AND is_active = TRUE
      LIMIT 1
    `, [tenant.projectId, tenant.clientId, code]);
    if (result.rowCount !== 1) throw new Error('Requested service is not available in this project.');
    const service = result.rows[0];
    return {
      amountMinor: Number(service.amount_minor),
      currency: service.currency,
      summary: [service.title, service.description, String(description || '').slice(0, 300)]
        .filter(Boolean).join(' — ').slice(0, 1000),
      expiresAt: new Date(clock() + QUOTE_TTL_MS).toISOString()
    };
  }

  async function submitService({ context, requestId, service, quote, idempotencyKey } = {}) {
    const tenant = tenantOf(context);
    const recordId = String(requestId || '');
    if (!/^[1-9]\d{0,18}$/.test(recordId)) throw new TypeError('A valid service request ID is required.');
    if (!service || typeof service !== 'object' || !quote ||
        !Number.isSafeInteger(quote.amountMinor) || !/^[A-Z]{3}$/.test(String(quote.currency || '')) ||
        !Number.isFinite(Date.parse(quote.expiresAt)) || Date.parse(quote.expiresAt) <= clock()) {
      throw new Error('A valid unexpired service quote is required.');
    }
    const serviceCode = boundedText(String(service.serviceId || ''), 'Service ID', 100);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const record = await client.query(`
        SELECT id, payload, status
        FROM product_engine_records
        WHERE id = $1 AND project_id = $2 AND client_id = $3
          AND product_key = 'services' AND record_type = 'service_request'
        FOR UPDATE
      `, [recordId, tenant.projectId, tenant.clientId]);
      if (record.rowCount !== 1 || record.rows[0].status !== 'submitting') {
        throw new Error('Service request is not in the required submission state.');
      }
      const definition = await client.query(`
        SELECT id, amount_minor, currency
        FROM service_catalog
        WHERE project_id = $1 AND client_id = $2
          AND service_code = $3 AND is_active = TRUE
        FOR UPDATE
      `, [tenant.projectId, tenant.clientId, serviceCode]);
      if (definition.rowCount !== 1 ||
          Number(definition.rows[0].amount_minor) !== quote.amountMinor ||
          definition.rows[0].currency !== quote.currency ||
          record.rows[0].payload?.serviceId !== serviceCode) {
        throw new Error('Service request no longer matches the quoted catalog item.');
      }
      const providerReference = 'internal-service-' + recordId;
      const result = await client.query(`
        INSERT INTO service_work_items (
          project_id, client_id, service_id, request_record_id,
          idempotency_key, provider_reference, status
        ) VALUES ($1, $2, $3, $4, $5, $6, 'accepted')
        ON CONFLICT (request_record_id) DO UPDATE
          SET request_record_id = EXCLUDED.request_record_id
          WHERE service_work_items.project_id = EXCLUDED.project_id
            AND service_work_items.client_id = EXCLUDED.client_id
            AND service_work_items.service_id = EXCLUDED.service_id
            AND service_work_items.idempotency_key = EXCLUDED.idempotency_key
        RETURNING provider_reference, status
      `, [tenant.projectId, tenant.clientId, definition.rows[0].id,
        recordId, String(idempotencyKey || 'service_' + recordId), providerReference]);
      if (result.rowCount !== 1) throw new Error('Service work item idempotency key or service definition conflicts with the existing request.');
      await client.query('COMMIT');
      return { status: 'accepted', providerReference: result.rows[0].provider_reference };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  async function getServiceStatus({ context, requestId, providerReference = null } = {}) {
    const tenant = tenantOf(context);
    const recordId = String(requestId || '');
    if (!/^[1-9]\d{0,18}$/.test(recordId)) throw new TypeError('A valid service request ID is required.');
    const result = await pool.query(`
      SELECT status, provider_reference
      FROM service_work_items
      WHERE project_id = $1 AND client_id = $2 AND request_record_id = $3
      LIMIT 1
    `, [tenant.projectId, tenant.clientId, recordId]);
    if (result.rowCount !== 1) return { status: 'not_found' };
    if (providerReference && String(providerReference) !== result.rows[0].provider_reference) {
      return { status: 'not_found' };
    }
    return { status: result.rows[0].status, providerReference: result.rows[0].provider_reference };
  }

  async function transitionWorkItem({ context, requestId, toStatus } = {}) {
    const tenant = tenantOf(context);
    const actorId = String(context?.actor?.telegramUserId || '');
    if (!/^\d+$/.test(actorId)) throw new TypeError('A verified service operator is required.');
    const ownerAllowed = typeof authorizeOwner === 'function' &&
      await authorizeOwner({ context, actorTelegramUserId: actorId, projectId: tenant.projectId }) === true;
    let verifiedOwner = false;
    if (ownerAllowed) {
      const owner = await pool.query(`
        SELECT p.id FROM client_projects p
        JOIN clients c ON c.id = p.client_id
        WHERE p.id = $1 AND p.client_id = $2 AND c.telegram_user_id = $3
        LIMIT 1
      `, [tenant.projectId, tenant.clientId, tenant.telegramUserId]);
      verifiedOwner = owner.rowCount === 1;
    }
    const staffAllowed = typeof authorizeStaff === 'function' &&
      await authorizeStaff(context, 'services.manage') === true;
    if (!verifiedOwner && !staffAllowed) throw new Error('Service work-item transition requires owner or staff authorization.');
    const recordId = String(requestId || '');
    if (!/^[1-9]\d{0,18}$/.test(recordId)) throw new TypeError('A valid service request ID is required.');
    const target = String(toStatus || '');
    if (!['in_progress', 'delivered', 'rejected'].includes(target)) throw new TypeError('Unsupported service work-item status.');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const current = await client.query(`
        SELECT id, status FROM service_work_items
        WHERE project_id = $1 AND client_id = $2 AND request_record_id = $3
        FOR UPDATE
      `, [tenant.projectId, tenant.clientId, recordId]);
      if (current.rowCount !== 1) throw new Error('Service work item was not found in this project.');
      if (!REQUEST_STATUSES[current.rows[0].status]?.includes(target)) {
        throw new Error('Service work item cannot make the requested status transition.');
      }
      const updated = await client.query(`
        UPDATE service_work_items
        SET status = $1, updated_at = NOW(), updated_by_telegram_user_id = $2
        WHERE id = $3 AND project_id = $4 AND client_id = $5
        RETURNING status, provider_reference AS "providerReference"
      `, [target, actorId, current.rows[0].id, tenant.projectId, tenant.clientId]);
      await client.query('COMMIT');
      return updated.rows[0];
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  return Object.freeze({
    createService,
    listServices,
    quoteService,
    submitService,
    getServiceStatus,
    transitionWorkItem
  });
}

module.exports = { createServiceCatalog };
