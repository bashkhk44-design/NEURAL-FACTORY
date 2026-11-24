'use strict';

const crypto = require('node:crypto');

const PAYMENT_ID = /^[1-9]\d{0,18}$/;
const IDEMPOTENCY_KEY = /^[A-Za-z0-9_-]{8,120}$/;

function tenantOf(context) {
  const projectId = String(context?.project?.id || '');
  const clientId = String(context?.tenant?.clientId || '');
  const telegramUserId = String(context?.tenant?.telegramUserId || '');
  if (!/^\d+$/.test(projectId) || !/^\d+$/.test(clientId) || !/^\d+$/.test(telegramUserId)) {
    throw new TypeError('Verified payment project and tenant context is required.');
  }
  return { projectId, clientId, telegramUserId };
}

function createManualPaymentCatalog({
  pool,
  authorizeOwner = null,
  authorizeStaff = null
} = {}) {
  if (!pool || typeof pool.query !== 'function' || typeof pool.connect !== 'function') {
    throw new TypeError('A PostgreSQL pool with query/connect is required for manual payments.');
  }

  async function createPayment({
    context, paymentId, amountMinor, currency, description, reference,
    idempotencyKey, metadata
  } = {}) {
    const tenant = tenantOf(context);
    const recordId = String(paymentId || '');
    const key = String(idempotencyKey || '');
    if (!PAYMENT_ID.test(recordId) || !Number.isSafeInteger(amountMinor) || amountMinor <= 0 ||
        !/^[A-Z]{3}$/.test(String(currency || '')) || !IDEMPOTENCY_KEY.test(key) ||
        String(metadata?.paymentId || '') !== recordId) {
      throw new TypeError('Manual payment intent input is invalid.');
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const record = await client.query(`
        SELECT id, payload, status
        FROM product_engine_records
        WHERE id = $1 AND project_id = $2 AND client_id = $3
          AND product_key = 'payments' AND record_type = 'payment'
        FOR UPDATE
      `, [recordId, tenant.projectId, tenant.clientId]);
      if (record.rowCount !== 1 ||
          !['creating','provider_request_pending'].includes(record.rows[0].status) ||
          record.rows[0].payload?.amountMinor !== amountMinor ||
          record.rows[0].payload?.currency !== currency) {
        throw new Error('Payment intent is not in a valid creation state for this tenant.');
      }
      const providerReference = 'manual-payment-' + crypto.randomBytes(16).toString('hex');
      const result = await client.query(`
        INSERT INTO manual_payment_intents (
          project_id, client_id, payment_record_id, idempotency_key,
          provider_reference, amount_minor, currency, status
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending')
        ON CONFLICT (payment_record_id) DO UPDATE
          SET payment_record_id = EXCLUDED.payment_record_id
          WHERE manual_payment_intents.project_id = EXCLUDED.project_id
            AND manual_payment_intents.client_id = EXCLUDED.client_id
        RETURNING provider_reference AS "providerReference", status
      `, [tenant.projectId, tenant.clientId, recordId, key,
        providerReference, amountMinor, currency]);
      if (result.rowCount !== 1) throw new Error('Manual payment idempotency conflicts with another tenant.');
      await client.query('COMMIT');
      return {
        status: result.rows[0].status,
        providerReference: result.rows[0].providerReference,
        checkoutUrl: null
      };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  async function getPaymentStatus({ context, paymentId, providerReference = null, idempotencyKey } = {}) {
    const tenant = tenantOf(context);
    const recordId = String(paymentId || '');
    const key = String(idempotencyKey || '');
    if (!PAYMENT_ID.test(recordId) || !IDEMPOTENCY_KEY.test(key)) {
      throw new TypeError('Manual payment status identifiers are invalid.');
    }
    const result = await pool.query(`
      SELECT status, provider_reference AS "providerReference"
      FROM manual_payment_intents
      WHERE project_id = $1 AND client_id = $2
        AND payment_record_id = $3 AND idempotency_key = $4
      LIMIT 1
    `, [tenant.projectId, tenant.clientId, recordId, key]);
    if (result.rowCount !== 1) return { status: 'not_found' };
    if (providerReference && String(providerReference) !== result.rows[0].providerReference) {
      return { status: 'not_found' };
    }
    return { status: result.rows[0].status, providerReference: result.rows[0].providerReference };
  }

  async function verifyWebhook() {
    throw new Error('Manual payment mode does not accept external provider webhooks.');
  }

  async function resolveWebhookContext() {
    throw new Error('Manual payment mode does not resolve external provider webhooks.');
  }

  async function assertOperator(context) {
    const tenant = tenantOf(context);
    const actorId = String(context?.actor?.telegramUserId || '');
    const ownerAllowed = /^\d+$/.test(actorId) && typeof authorizeOwner === 'function' &&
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
      await authorizeStaff(context, 'payments.manage') === true;
    if (!verifiedOwner && !staffAllowed) {
      throw new Error('Manual payment settlement requires owner or payments.manage staff authorization.');
    }
    return { tenant, actorId };
  }

  async function transitionPayment({
    context, paymentId, status, evidenceReference = null, failureReason = null
  } = {}) {
    const { tenant, actorId } = await assertOperator(context);
    const recordId = String(paymentId || '');
    const target = String(status || '');
    if (!PAYMENT_ID.test(recordId) || !['succeeded','failed'].includes(target)) {
      throw new TypeError('Manual payment settlement transition is invalid.');
    }
    const evidence = evidenceReference == null ? null : String(evidenceReference).trim();
    const reason = failureReason == null ? null : String(failureReason).trim();
    if (target === 'succeeded' && (!evidence || evidence.length > 180)) {
      throw new Error('A real payment receipt or transaction reference is required before marking payment succeeded.');
    }
    if (target === 'failed' && (!reason || reason.length > 500)) {
      throw new Error('A failure reason is required before marking payment failed.');
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await client.query(`
        UPDATE manual_payment_intents
        SET status = $1, evidence_reference = $2, failure_reason = $3,
            updated_by_telegram_user_id = $4, updated_at = NOW()
        WHERE project_id = $5 AND client_id = $6 AND payment_record_id = $7
          AND status = 'pending'
        RETURNING status, provider_reference AS "providerReference"
      `, [target, evidence, reason, actorId, tenant.projectId, tenant.clientId, recordId]);
      if (result.rowCount !== 1) throw new Error('Manual payment intent was not found or is no longer pending.');
      await client.query(`
        INSERT INTO project_events(project_id, event_type, details)
        VALUES ($1, 'manual_payment.transitioned', jsonb_build_object(
          'paymentId', $2::text, 'status', $3::text,
          'evidenceReference', $4::text,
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
    providerMode: 'manual_verification',
    createPayment,
    getPaymentStatus,
    verifyWebhook,
    resolveWebhookContext,
    transitionPayment
  });
}

module.exports = { createManualPaymentCatalog };
