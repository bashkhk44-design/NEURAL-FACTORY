'use strict';

const crypto = require('node:crypto');
const { redactString } = require('./lib/secret-redaction');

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

function rejectCredentialLikeText(value, label) {
  if (value != null && redactString(String(value)).redacted) {
    throw new TypeError(label + ' must not contain credentials or secrets.');
  }
}

function createManualPaymentCatalog({
  pool,
  records = null,
  authorizeOwner = null,
  authorizeStaff = null
} = {}) {
  if (!pool || typeof pool.query !== 'function' || typeof pool.connect !== 'function') {
    throw new TypeError('A PostgreSQL pool with query/connect is required for manual payments.');
  }
  if (!records || typeof records.get !== 'function' || typeof records.transition !== 'function' ||
      typeof records.transitionMany !== 'function') {
    throw new TypeError('Shared product-engine records with atomic transitions are required for manual payments.');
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
            AND manual_payment_intents.idempotency_key = EXCLUDED.idempotency_key
            AND manual_payment_intents.amount_minor = EXCLUDED.amount_minor
            AND manual_payment_intents.currency = EXCLUDED.currency
        RETURNING provider_reference AS "providerReference", status
      `, [tenant.projectId, tenant.clientId, recordId, key,
        providerReference, amountMinor, currency]);
      if (result.rowCount !== 1) throw new Error('Manual payment idempotency key or immutable amount conflicts with the existing intent.');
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
    rejectCredentialLikeText(evidence, 'Manual payment evidence');
    rejectCredentialLikeText(reason, 'Manual payment failure reason');
    if (target === 'succeeded' && (!evidence || evidence.length > 180)) {
      throw new Error('A real payment receipt or transaction reference is required before marking payment succeeded.');
    }
    if (target === 'failed' && (!reason || reason.length > 500)) {
      throw new Error('A failure reason is required before marking payment failed.');
    }

    const payment = await records.get({ context, productKey: 'payments', recordId });
    if (!payment || payment.record_type !== 'payment') {
      throw new Error('Manual payment record was not found in this project.');
    }
    const allowedStatuses = [
      'pending', 'provider_request_pending',
      'creation_reconciliation_required', 'reconciliation_required'
    ];
    const alreadySettled = payment.status === target;
    if (!alreadySettled && !allowedStatuses.includes(payment.status)) {
      throw new Error('Payment record is not in a manually settleable state.');
    }
    let order = null;
    if (payment.payload?.storeOrderId) {
      order = await records.get({
        context, productKey: 'store', recordId: String(payment.payload.storeOrderId)
      });
      const quote = order?.result?.quote;
      const expectedOrderStatus = target === 'succeeded' ? 'paid' : 'payment_failed';
      if (!order || order.record_type !== 'store_order' ||
          (alreadySettled ? order.status !== expectedOrderStatus : order.status !== 'payment_pending') ||
          String(order.result?.paymentId || '') !== String(payment.id) ||
          quote?.amountMinor !== payment.payload.amountMinor ||
          quote?.currency !== payment.payload.currency ||
          !order.result?.reservationReference) {
        throw new Error('Linked Store order is not in the expected payment state.');
      }
    }

    const paymentResult = {
      ...(payment.result || {}),
      providerStatus: target,
      ...(target === 'succeeded'
        ? { manualEvidenceReference: evidence }
        : { manualFailureReason: reason })
    };
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const current = await client.query(`
        SELECT status, provider_reference AS "providerReference",
          evidence_reference AS "evidenceReference", failure_reason AS "failureReason"
        FROM manual_payment_intents
        WHERE project_id = $1 AND client_id = $2 AND payment_record_id = $3
        FOR UPDATE
      `, [tenant.projectId, tenant.clientId, recordId]);
      if (current.rowCount !== 1) throw new Error('Manual payment intent was not found.');
      const row = current.rows[0];
      let providerReference = row.providerReference;
      if (row.status === 'pending') {
        const updated = await client.query(`
          UPDATE manual_payment_intents
          SET status = $1, evidence_reference = $2, failure_reason = $3,
              updated_by_telegram_user_id = $4, updated_at = NOW()
          WHERE project_id = $5 AND client_id = $6 AND payment_record_id = $7
            AND status = 'pending'
          RETURNING provider_reference AS "providerReference"
        `, [target, evidence, reason, actorId, tenant.projectId, tenant.clientId, recordId]);
        if (updated.rowCount !== 1) throw new Error('Manual payment intent changed concurrently.');
        providerReference = updated.rows[0].providerReference;
        await client.query(`
          INSERT INTO project_events(project_id, event_type, details)
          VALUES ($1, 'manual_payment.transitioned', jsonb_build_object(
            'paymentId', $2::text, 'status', $3::text,
            'evidenceReference', $4::text,
            'actorTelegramUserId', $5::text
          ))
        `, [tenant.projectId, recordId, target, evidence, actorId]);
      } else if (row.status !== target ||
          (target === 'succeeded' ? row.evidenceReference !== evidence : row.failureReason !== reason)) {
        throw new Error('Manual payment intent was already settled differently.');
      }

      if (!alreadySettled) {
        paymentResult.providerReference = providerReference;
        if (order) {
          await records.transitionMany({
            context,
            transactionClient: client,
            transitions: [
              {
                productKey: 'payments', recordId: String(payment.id),
                fromStatuses: [payment.status], toStatus: target, result: paymentResult
              },
              {
                productKey: 'store', recordId: String(order.id),
                fromStatuses: ['payment_pending'],
                toStatus: target === 'succeeded' ? 'paid' : 'payment_failed',
                result: { ...order.result, paymentId: String(payment.id) }
              }
            ]
          });
        } else {
          await records.transition({
            context, transactionClient: client,
            productKey: 'payments', recordId: String(payment.id),
            fromStatuses: [payment.status], toStatus: target, result: paymentResult
          });
        }
      }
      await client.query('COMMIT');
      return alreadySettled ? payment : {
        ...payment, status: target, result: paymentResult
      };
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
