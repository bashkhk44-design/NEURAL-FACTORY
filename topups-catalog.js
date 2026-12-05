'use strict';

const crypto = require('node:crypto');
const { redactString } = require('./lib/secret-redaction');

const OFFER_CODE = /^[A-Za-z0-9_-]{1,120}$/;
const IDEMPOTENCY_KEY = /^[A-Za-z0-9_-]{8,120}$/;
const QUOTE_TTL_MS = 5 * 60 * 1000;

function tenantOf(context) {
  const projectId = String(context?.project?.id || '');
  const clientId = String(context?.tenant?.clientId || '');
  const telegramUserId = String(context?.tenant?.telegramUserId || '');
  if (!/^\d+$/.test(projectId) || !/^\d+$/.test(clientId) || !/^\d+$/.test(telegramUserId)) {
    throw new TypeError('Verified top-up project and tenant context is required.');
  }
  return { projectId, clientId, telegramUserId };
}

function text(value, label, max) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max) {
    throw new TypeError(label + ' is invalid.');
  }
  return value.trim();
}

function rejectCredentialLikeText(value, label) {
  if (value != null && redactString(String(value)).redacted) {
    throw new TypeError(label + ' must not contain credentials or secrets.');
  }
}

function createTopupsCatalog({
  pool,
  authorizeOwner = null,
  authorizeStaff = null,
  clock = () => Date.now()
} = {}) {
  if (!pool || typeof pool.query !== 'function' || typeof pool.connect !== 'function') {
    throw new TypeError('A PostgreSQL pool with query/connect is required for top-up catalog.');
  }
  if (typeof clock !== 'function') throw new TypeError('A top-up catalog clock is required.');

  async function assertOwner(context) {
    const tenant = tenantOf(context);
    const actorId = String(context?.actor?.telegramUserId || '');
    if (!/^\d+$/.test(actorId) || typeof authorizeOwner !== 'function' ||
        await authorizeOwner({ context, actorTelegramUserId: actorId, projectId: tenant.projectId }) !== true) {
      throw new Error('Top-up catalog administration requires verified owner authorization.');
    }
    const result = await pool.query(`
      SELECT p.id FROM client_projects p
      JOIN clients c ON c.id = p.client_id
      WHERE p.id = $1 AND p.client_id = $2 AND c.telegram_user_id = $3
      LIMIT 1
    `, [tenant.projectId, tenant.clientId, tenant.telegramUserId]);
    if (result.rowCount !== 1) throw new Error('Top-up project ownership could not be verified.');
    return tenant;
  }

  async function createOffer({ context, offerId, title, description = '', amountMinor, currency } = {}) {
    const tenant = await assertOwner(context);
    const code = text(String(offerId || ''), 'Top-up offer ID', 120);
    const name = text(String(title || ''), 'Top-up offer title', 120);
    const details = description == null || description === ''
      ? '' : text(String(description), 'Top-up offer description', 500);
    rejectCredentialLikeText(name, 'Top-up offer title');
    rejectCredentialLikeText(details, 'Top-up offer description');
    const amount = Number(amountMinor);
    if (!OFFER_CODE.test(code) || !Number.isSafeInteger(amount) || amount <= 0 ||
        !/^[A-Z]{3}$/.test(String(currency || ''))) {
      throw new TypeError('Top-up offer code, amount, or currency is invalid.');
    }
    const result = await pool.query(`
      INSERT INTO topup_offers (
        project_id, client_id, offer_code, title, description, amount_minor, currency
      ) VALUES ($1, $2, $3, $4, $5, $6, $7)
      ON CONFLICT (project_id, offer_code) DO UPDATE
        SET title = EXCLUDED.title, description = EXCLUDED.description,
            amount_minor = EXCLUDED.amount_minor, currency = EXCLUDED.currency,
            is_active = TRUE, updated_at = NOW()
      RETURNING offer_code AS "offerId", title, description,
        amount_minor AS "amountMinor", currency, is_active AS "isActive"
    `, [tenant.projectId, tenant.clientId, code, name, details, amount, currency]);
    return { ...result.rows[0], amountMinor: Number(result.rows[0].amountMinor) };
  }

  async function listOffers({ context, query = '' } = {}) {
    const tenant = tenantOf(context);
    const needle = String(query || '').trim().slice(0, 80);
    const result = await pool.query(`
      SELECT offer_code AS "offerId", title, description,
        amount_minor AS "amountMinor", currency
      FROM topup_offers
      WHERE project_id = $1 AND client_id = $2 AND is_active = TRUE
        AND ($3::text = '' OR title ILIKE $4 OR description ILIKE $4)
      ORDER BY title ASC, offer_code ASC
      LIMIT 50
    `, [tenant.projectId, tenant.clientId, needle, '%' + needle + '%']);
    return result.rows.map(row => ({ ...row, amountMinor: Number(row.amountMinor) }));
  }

  async function quote({ context, offerId, accountId, region = null, quantity = 1, idempotencyKey } = {}) {
    const tenant = tenantOf(context);
    const code = text(String(offerId || ''), 'Top-up offer ID', 120);
    const account = text(String(accountId || ''), 'Top-up account ID', 128);
    const regionCode = region == null ? null : text(String(region), 'Top-up region', 32);
    const count = Number(quantity);
    const key = String(idempotencyKey || '');
    if (!OFFER_CODE.test(code) || !Number.isInteger(count) || count < 1 || count > 20 ||
        !IDEMPOTENCY_KEY.test(key)) {
      throw new TypeError('Top-up quote input is invalid.');
    }
    const requestHash = crypto.createHash('sha256')
      .update(JSON.stringify({ offerId: code, accountId: account, region: regionCode, quantity: count }))
      .digest('hex');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const existing = await client.query(`
        SELECT request_hash, quote
        FROM topup_quotes
        WHERE project_id = $1 AND client_id = $2 AND idempotency_key = $3
        FOR UPDATE
      `, [tenant.projectId, tenant.clientId, key]);
      if (existing.rowCount === 1) {
        if (existing.rows[0].request_hash !== requestHash) {
          throw new Error('Top-up quote idempotency key was reused for different order details.');
        }
        await client.query('COMMIT');
        return existing.rows[0].quote;
      }
      const offer = await client.query(`
        SELECT id, title, amount_minor, currency
        FROM topup_offers
        WHERE project_id = $1 AND client_id = $2 AND offer_code = $3 AND is_active = TRUE
        FOR UPDATE
      `, [tenant.projectId, tenant.clientId, code]);
      if (offer.rowCount !== 1) throw new Error('Top-up offer is not available in this project.');
      const amountMinor = Number(offer.rows[0].amount_minor) * count;
      if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0) throw new Error('Top-up quote amount is invalid.');
      const quoteSnapshot = {
        offerId: code, title: offer.rows[0].title,
        amountMinor, currency: offer.rows[0].currency,
        expiresAt: new Date(clock() + QUOTE_TTL_MS).toISOString()
      };
      await client.query(`
        INSERT INTO topup_quotes (
          project_id, client_id, offer_id, idempotency_key, request_hash, quote, expires_at
        ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)
      `, [tenant.projectId, tenant.clientId, offer.rows[0].id, key, requestHash,
        JSON.stringify(quoteSnapshot), quoteSnapshot.expiresAt]);
      await client.query('COMMIT');
      return quoteSnapshot;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  async function submit({ context, order, idempotencyKey } = {}) {
    const tenant = tenantOf(context);
    if (!order || typeof order !== 'object' ||
        !/^[1-9]\d{0,18}$/.test(String(order.id || '')) ||
        !OFFER_CODE.test(String(order.offerId || '')) ||
        !IDEMPOTENCY_KEY.test(String(idempotencyKey || '')) ||
        !Number.isSafeInteger(order.amountMinor) || order.amountMinor <= 0 ||
        !/^[A-Z]{3}$/.test(String(order.currency || ''))) {
      throw new TypeError('Top-up submission input is invalid.');
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const record = await client.query(`
        SELECT id, payload, status, idempotency_key FROM product_engine_records
        WHERE id = $1 AND project_id = $2 AND client_id = $3
          AND product_key = 'topups' AND record_type = 'topup_order'
        FOR UPDATE
      `, [String(order.id), tenant.projectId, tenant.clientId]);
      if (record.rowCount !== 1 || record.rows[0].status !== 'submitting') {
        throw new Error('Top-up order is not in the required submission state.');
      }
      // Bind submission to the complete immutable quote request, not only its price.
      const requestPayload = {
        offerId: String(record.rows[0].payload?.offerId || ''),
        accountId: String(record.rows[0].payload?.accountId || ''),
        region: record.rows[0].payload?.region == null
          ? null : String(record.rows[0].payload.region),
        quantity: Number(record.rows[0].payload?.quantity)
      };
      const requestHash = crypto.createHash('sha256')
        .update(JSON.stringify(requestPayload))
        .digest('hex');
      if (record.rows[0].idempotency_key !== String(idempotencyKey) ||
          requestPayload.offerId !== String(order.offerId || '') ||
          requestPayload.accountId !== String(order.accountId || '') ||
          requestPayload.region !== (order.region == null ? null : String(order.region)) ||
          requestPayload.quantity !== Number(order.quantity)) {
        throw new Error('Top-up order details or idempotency key do not match the reserved request.');
      }
      const quoteRow = await client.query(`
        SELECT q.offer_id, q.quote, q.expires_at, q.request_hash, o.is_active
        FROM topup_quotes q
        JOIN topup_offers o
          ON o.id = q.offer_id AND o.project_id = q.project_id AND o.client_id = q.client_id
        WHERE q.project_id = $1 AND q.client_id = $2 AND q.idempotency_key = $3
        FOR UPDATE OF q, o
      `, [tenant.projectId, tenant.clientId, String(idempotencyKey)]);
      const snapshot = quoteRow.rows[0]?.quote;
      if (quoteRow.rowCount !== 1 || quoteRow.rows[0].is_active !== true ||
          Date.parse(quoteRow.rows[0].expires_at) <= clock() ||
          quoteRow.rows[0].request_hash !== requestHash ||
          snapshot?.offerId !== requestPayload.offerId ||
          snapshot?.amountMinor !== order.amountMinor ||
          snapshot?.currency !== order.currency) {
        throw new Error('Top-up order no longer matches its immutable quote snapshot.');
      }
      const providerReference = 'manual-topup-' + crypto.randomBytes(16).toString('hex');
      const result = await client.query(`
        INSERT INTO topup_work_items (
          project_id, client_id, offer_id, request_record_id,
          idempotency_key, provider_reference, status
        ) VALUES ($1, $2, $3, $4, $5, $6, 'pending')
        ON CONFLICT (request_record_id) DO UPDATE
          SET request_record_id = EXCLUDED.request_record_id
          WHERE topup_work_items.project_id = EXCLUDED.project_id
            AND topup_work_items.client_id = EXCLUDED.client_id
        RETURNING provider_reference, status
      `, [tenant.projectId, tenant.clientId, quoteRow.rows[0].offer_id,
        String(order.id), String(idempotencyKey), providerReference]);
      if (result.rowCount !== 1) throw new Error('Top-up idempotency conflicts with another tenant.');
      await client.query('COMMIT');
      return { status: result.rows[0].status, providerReference: result.rows[0].provider_reference };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  async function getQuoteStatus({ context, offerId, accountId, region = null, quantity = 1, idempotencyKey }) {
    const tenant = tenantOf(context);
    const key = String(idempotencyKey || '');
    if (!IDEMPOTENCY_KEY.test(key)) throw new TypeError('Top-up quote reconciliation key is invalid.');
    const requestHash = crypto.createHash('sha256')
      .update(JSON.stringify({
        offerId: String(offerId || ''),
        accountId: String(accountId || ''),
        region: region == null ? null : String(region),
        quantity: Number(quantity)
      })).digest('hex');
    const result = await pool.query(`
      SELECT request_hash, quote, expires_at
      FROM topup_quotes
      WHERE project_id = $1 AND client_id = $2 AND idempotency_key = $3
      LIMIT 1
    `, [tenant.projectId, tenant.clientId, key]);
    if (result.rowCount !== 1) return { status: 'not_found' };
    if (result.rows[0].request_hash !== requestHash ||
        Date.parse(result.rows[0].expires_at) <= clock()) return { status: 'failed' };
    return { status: 'quoted', quote: result.rows[0].quote };
  }

  async function getStatus({ context, providerReference = null, idempotencyKey }) {
    const tenant = tenantOf(context);
    const key = String(idempotencyKey || '');
    if (!IDEMPOTENCY_KEY.test(key)) throw new TypeError('Top-up status idempotency key is invalid.');
    const result = await pool.query(`
      SELECT status, provider_reference AS "providerReference"
      FROM topup_work_items
      WHERE project_id = $1 AND client_id = $2 AND idempotency_key = $3
      LIMIT 1
    `, [tenant.projectId, tenant.clientId, key]);
    if (result.rowCount !== 1) return { status: 'pending', providerReference: null };
    if (providerReference && String(providerReference) !== result.rows[0].providerReference) {
      return { status: 'pending', providerReference: null };
    }
    return { status: result.rows[0].status, providerReference: result.rows[0].providerReference };
  }

  async function refund({ context, providerReference = null, idempotencyKey }) {
    const tenant = tenantOf(context);
    const key = String(idempotencyKey || '');
    const refundKey = /^refund_([1-9]\d{0,18})$/.exec(key);
    if (!refundKey) throw new TypeError('Top-up refund idempotency key is invalid.');
    const result = await pool.query(`
      UPDATE topup_work_items
      SET refund_status = 'pending', updated_at = NOW()
      WHERE project_id = $1 AND client_id = $2 AND request_record_id = $3
        AND ($4::text IS NULL OR provider_reference = $4)
        AND status = 'fulfilled' AND refund_status IS NULL
      RETURNING provider_reference
    `, [tenant.projectId, tenant.clientId, refundKey[1], providerReference || null]);
    if (result.rowCount === 1) return { status: 'pending', providerReference: null };
    const existing = await pool.query(`
      SELECT refund_status FROM topup_work_items
      WHERE project_id = $1 AND client_id = $2 AND request_record_id = $3
        AND ($4::text IS NULL OR provider_reference = $4)
      LIMIT 1
    `, [tenant.projectId, tenant.clientId, refundKey[1], providerReference || null]);
    if (existing.rowCount !== 1) throw new Error('Top-up work item was not found for refund.');
    if (existing.rows[0].refund_status === 'pending') return { status: 'pending', providerReference: null };
    if (existing.rows[0].refund_status === 'refunded') return { status: 'refunded', providerReference: null };
    return { status: 'rejected', providerReference: null };
  }

  async function getRefundStatus({ context, providerReference = null, idempotencyKey }) {
    const tenant = tenantOf(context);
    const key = String(idempotencyKey || '');
    const refundKey = /^refund_([1-9]\d{0,18})$/.exec(key);
    if (!refundKey) throw new TypeError('Top-up refund idempotency key is invalid.');
    const result = await pool.query(`
      SELECT refund_status FROM topup_work_items
      WHERE project_id = $1 AND client_id = $2 AND request_record_id = $3
        AND ($4::text IS NULL OR provider_reference = $4)
      LIMIT 1
    `, [tenant.projectId, tenant.clientId, refundKey[1], providerReference || null]);
    if (result.rowCount !== 1 || !result.rows[0].refund_status) return { status: 'pending', providerReference: null };
    return { status: result.rows[0].refund_status, providerReference: null };
  }

  async function assertOperator(context) {
    const tenant = tenantOf(context);
    const actorId = String(context?.actor?.telegramUserId || '');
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
      await authorizeStaff(context, 'topups.manage') === true;
    if (!verifiedOwner && !staffAllowed) throw new Error('Top-up work-item operation requires owner or topups.manage staff authorization.');
    return { tenant, actorId };
  }

  async function transitionTopupWorkItem({ context, requestId, status, evidenceReference = null, failureReason = null } = {}) {
    const { tenant, actorId } = await assertOperator(context);
    const recordId = String(requestId || '');
    const target = String(status || '');
    if (!/^[1-9]\d{0,18}$/.test(recordId) || !['fulfilled', 'failed'].includes(target)) {
      throw new TypeError('Top-up completion request is invalid.');
    }
    const evidence = evidenceReference == null ? null : text(String(evidenceReference), 'Top-up completion evidence', 180);
    const reason = failureReason == null ? null : text(String(failureReason), 'Top-up failure reason', 500);
    rejectCredentialLikeText(evidence, 'Top-up completion evidence');
    rejectCredentialLikeText(reason, 'Top-up failure reason');
    if (target === 'fulfilled' && !evidence) throw new Error('A real fulfilment reference is required before marking a top-up fulfilled.');
    if (target === 'failed' && !reason) throw new Error('A failure reason is required before marking a top-up failed.');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await client.query(`
        UPDATE topup_work_items
        SET status = $1, completion_reference = $2, failure_reason = $3,
            updated_by_telegram_user_id = $4, updated_at = NOW()
        WHERE project_id = $5 AND client_id = $6 AND request_record_id = $7
          AND status = 'pending'
        RETURNING status, completion_reference AS "completionReference"
      `, [target, evidence, reason, actorId, tenant.projectId, tenant.clientId, recordId]);
      if (result.rowCount !== 1) throw new Error('Top-up work item was not found or is no longer pending.');
      await client.query(`
        INSERT INTO project_events(project_id, event_type, details)
        VALUES ($1, 'topup.work_item.transitioned', jsonb_build_object(
          'requestId', $2::text, 'status', $3::text,
          'completionReference', $4::text,
          'actorTelegramUserId', $5::text
        ))
      `, [tenant.projectId, recordId, target, evidence, actorId]);
      await client.query('COMMIT');
      return result.rows[0];
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  async function transitionRefund({ context, requestId, status, evidenceReference = null } = {}) {
    const { tenant, actorId } = await assertOperator(context);
    const recordId = String(requestId || '');
    const target = String(status || '');
    if (!/^[1-9]\d{0,18}$/.test(recordId) || !['refunded', 'rejected'].includes(target)) {
      throw new TypeError('Top-up refund transition is invalid.');
    }
    const evidence = evidenceReference == null ? null : text(String(evidenceReference), 'Refund evidence', 180);
    rejectCredentialLikeText(evidence, 'Refund evidence');
    if (target === 'refunded' && !evidence) throw new Error('A real refund reference is required before marking a refund complete.');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await client.query(`
        UPDATE topup_work_items
        SET refund_status = $1, refund_reference = $2,
            updated_by_telegram_user_id = $3, updated_at = NOW()
        WHERE project_id = $4 AND client_id = $5 AND request_record_id = $6
          AND status = 'fulfilled' AND refund_status = 'pending'
        RETURNING refund_status AS status, refund_reference AS "refundReference"
      `, [target, evidence, actorId, tenant.projectId, tenant.clientId, recordId]);
      if (result.rowCount !== 1) throw new Error('Top-up refund was not found or is no longer pending.');
      await client.query(`
        INSERT INTO project_events(project_id, event_type, details)
        VALUES ($1, 'topup.refund.transitioned', jsonb_build_object(
          'requestId', $2::text, 'status', $3::text,
          'refundReference', $4::text,
          'actorTelegramUserId', $5::text
        ))
      `, [tenant.projectId, recordId, target, evidence, actorId]);
      await client.query('COMMIT');
      return result.rows[0];
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  return Object.freeze({
    createOffer, listOffers, quote, submit, getQuoteStatus,
    getStatus, refund, getRefundStatus,
    transitionTopupWorkItem, transitionRefund
  });
}

module.exports = { createTopupsCatalog };
