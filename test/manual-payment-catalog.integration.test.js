'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

test('manual Payments adapter never fabricates success and atomically settles payment plus linked Store order with evidence', {
  skip: !process.env.DATABASE_URL
}, async () => {
  const { pool } = require('../db');
  const { createProductEngineRecords } = require('../product-engine-records');
  const { createManualPaymentCatalog } = require('../manual-payment-catalog');
  const { createPaymentsWorkflow } = require('../product-engine-workflows/payments');
  const { createProductEngineManualOperationsTelegram } = require('../product-engine-manual-operations-telegram');
  const suffix = String(Date.now()) + String(Math.floor(Math.random() * 100000));
  const ownerTelegramUserId = String(780000000000 + Math.floor(Math.random() * 10000000000));
  let clientId;
  let projectId;
  let otherClientId;
  let otherProjectId;
  try {
    pool.options.ssl = false;
    const owner = await pool.query(
      'INSERT INTO clients (telegram_user_id, first_name) VALUES ($1, $2) RETURNING id',
      [ownerTelegramUserId, 'Manual payment owner']
    );
    clientId = owner.rows[0].id;
    const project = await pool.query(
      `INSERT INTO client_projects (client_id, name, business_type, status)
       VALUES ($1, $2, 'store', 'spec_approved') RETURNING id`,
      [clientId, 'Manual payment project ' + suffix]
    );
    projectId = project.rows[0].id;
    const otherTelegramUserId = String(Number(ownerTelegramUserId) + 1);
    const other = await pool.query(
      'INSERT INTO clients (telegram_user_id, first_name) VALUES ($1, $2) RETURNING id',
      [otherTelegramUserId, 'Other payment tenant']
    );
    otherClientId = other.rows[0].id;
    const otherProject = await pool.query(
      `INSERT INTO client_projects (client_id, name, business_type, status)
       VALUES ($1, $2, 'store', 'spec_approved') RETURNING id`,
      [otherClientId, 'Other payment project ' + suffix]
    );
    otherProjectId = otherProject.rows[0].id;

    const context = {
      tenant: { clientId: String(clientId), telegramUserId: ownerTelegramUserId },
      actor: { telegramUserId: ownerTelegramUserId },
      project: { id: String(projectId) }
    };
    const otherContext = {
      tenant: { clientId: String(otherClientId), telegramUserId: otherTelegramUserId },
      actor: { telegramUserId: otherTelegramUserId },
      project: { id: String(otherProjectId) }
    };
    const authorizeOwner = async ({ context: supplied, actorTelegramUserId, projectId: target }) =>
      supplied?.tenant?.telegramUserId === actorTelegramUserId &&
      supplied?.actor?.telegramUserId === actorTelegramUserId &&
      supplied?.project?.id === target &&
      actorTelegramUserId === ownerTelegramUserId;
    const records = createProductEngineRecords({ pool });
    const catalog = createManualPaymentCatalog({
      pool, records, authorizeOwner, authorizeStaff: async () => false
    });
    const workflow = createPaymentsWorkflow({
      records, provider: catalog, resolveWebhookContext: catalog.resolveWebhookContext
    });

    const standalone = await workflow.handle({
      action: 'create_payment', context,
      payload: {
        amountMinor: 900, currency: 'TRY', description: 'Manual bank transfer',
        reference: 'manual-' + suffix, idempotencyKey: 'manual-payment-' + suffix
      }
    });
    assert.equal(standalone.payment.status, 'pending');
    assert.equal(standalone.payment.result.checkoutUrl, null);
    const retryIntent = await records.create({
      context, productKey: 'payments', recordType: 'payment',
      status: 'creating', idempotencyKey: 'manual-retry-record-' + suffix,
      payload: { amountMinor: 1200, currency: 'TRY', description: 'Idempotency regression' },
      result: {}
    });
    const retryInput = {
      context, paymentId: String(retryIntent.record.id),
      amountMinor: 1200, currency: 'TRY',
      idempotencyKey: 'manual-intent-key-' + suffix,
      metadata: { paymentId: String(retryIntent.record.id) }
    };
    const firstIntent = await catalog.createPayment(retryInput);
    const sameRetry = await catalog.createPayment(retryInput);
    assert.equal(sameRetry.providerReference, firstIntent.providerReference);
    await assert.rejects(catalog.createPayment({
      ...retryInput, idempotencyKey: 'different-intent-key-' + suffix
    }), /idempotency key or immutable amount conflicts/);
    assert.equal((await catalog.getPaymentStatus({
      context, paymentId: String(retryIntent.record.id),
      idempotencyKey: 'manual-intent-key-' + suffix
    })).providerReference, firstIntent.providerReference);
    assert.equal((await catalog.getPaymentStatus({
      context, paymentId: String(retryIntent.record.id),
      idempotencyKey: 'different-intent-key-' + suffix
    })).status, 'not_found');

    const adminTelegramUserId = '790000000001';
    const adminCatalog = createManualPaymentCatalog({
      pool, records,
      authorizeOwner: async ({ actorTelegramUserId }) => String(actorTelegramUserId) === adminTelegramUserId,
      authorizeStaff: async () => false
    });
    const registeredCommands = new Map();
    const adminOperations = createProductEngineManualOperationsTelegram({
      pool,
      service: { topupsCatalog: {}, manualPaymentCatalog: adminCatalog },
      isAdmin: async ctx => String(ctx?.from?.id) === adminTelegramUserId,
      logger: { error() {} }
    });
    adminOperations.register({
      command(name, handler) { registeredCommands.set(name, handler); return this; }
    });
    const adminReplies = [];
    const adminContext = (match = '') => ({
      from: { id: Number(adminTelegramUserId) }, match,
      async reply(message) { adminReplies.push(message); return message; }
    });
    await registeredCommands.get('manual-operations')(adminContext());
    assert.match(adminReplies[0], /Manual bank transfer/);
    assert.match(adminReplies[0], new RegExp('/payment-complete ' + projectId + ' ' + standalone.payment.id));
    assert.equal((await catalog.getPaymentStatus({
      context, paymentId: String(standalone.payment.id),
      providerReference: standalone.payment.result.providerReference,
      idempotencyKey: 'payment_' + standalone.payment.id
    })).status, 'pending');
    await assert.rejects(workflow.handle({
      action: 'process_webhook', context,
      payload: { rawBody: '{}', headers: {} }
    }), /does not accept external provider webhooks/);
    await assert.rejects(catalog.transitionPayment({
      context, paymentId: String(standalone.payment.id), status: 'succeeded'
    }), /real payment receipt or transaction reference/);
    await assert.rejects(catalog.transitionPayment({
      context, paymentId: String(standalone.payment.id), status: 'succeeded',
      evidenceReference: 'Bearer abc.def.ghi'
    }), /must not contain credentials or secrets/);
    await assert.rejects(catalog.transitionPayment({
      context, paymentId: String(standalone.payment.id), status: 'failed',
      failureReason: 'api_key=sk_test_12345678901234567890'
    }), /must not contain credentials or secrets/);
    const pendingAfterRejectedEvidence = await pool.query(
      'SELECT status, evidence_reference, failure_reason FROM manual_payment_intents WHERE payment_record_id = $1',
      [String(standalone.payment.id)]
    );
    assert.equal(pendingAfterRejectedEvidence.rows[0].status, 'pending');
    assert.equal(pendingAfterRejectedEvidence.rows[0].evidence_reference, null);
    assert.equal(pendingAfterRejectedEvidence.rows[0].failure_reason, null);
    await assert.rejects(catalog.transitionPayment({
      context: { ...context, actor: { telegramUserId: '9999' } },
      paymentId: String(standalone.payment.id), status: 'succeeded',
      evidenceReference: 'bank-receipt-001'
    }), /owner or payments.manage staff authorization/);

    const settled = await catalog.transitionPayment({
      context, paymentId: String(standalone.payment.id), status: 'succeeded',
      evidenceReference: 'bank-receipt-' + suffix
    });
    assert.equal(settled.status, 'succeeded');
    assert.equal((await records.get({
      context, productKey: 'payments', recordId: String(standalone.payment.id)
    })).status, 'succeeded');
    assert.equal((await catalog.getPaymentStatus({
      context, paymentId: String(standalone.payment.id),
      providerReference: standalone.payment.result.providerReference,
      idempotencyKey: 'payment_' + standalone.payment.id
    })).status, 'succeeded');
    assert.equal((await catalog.getPaymentStatus({
      context: otherContext, paymentId: String(standalone.payment.id),
      providerReference: standalone.payment.result.providerReference,
      idempotencyKey: 'payment_' + standalone.payment.id
    })).status, 'not_found');

    const orderCreated = await records.create({
      context, productKey: 'store', recordType: 'store_order',
      status: 'awaiting_payment', idempotencyKey: 'manual-store-order-' + suffix,
      payload: { items: [{ productId: 'sku-manual', quantity: 1 }] },
      result: {
        quote: { amountMinor: 2500, currency: 'TRY' },
        reservationReference: 'reservation-' + suffix
      }
    });
    const linked = await workflow.handle({
      action: 'create_payment', context,
      payload: {
        amountMinor: 2500, currency: 'TRY', description: 'Store order payment',
        storeOrderId: String(orderCreated.record.id),
        idempotencyKey: 'manual-store-payment-' + suffix
      }
    });
    assert.equal(linked.payment.status, 'pending');
    const paymentId = String(linked.payment.id);
    const pendingOrder = await records.get({
      context, productKey: 'store', recordId: String(orderCreated.record.id)
    });
    assert.equal(pendingOrder.status, 'payment_pending');
    assert.equal(pendingOrder.result.paymentId, paymentId);

    await registeredCommands.get('payment-complete')(
      adminContext(projectId + ' ' + paymentId + ' admin-store-bank-receipt-' + suffix)
    );
    assert.match(adminReplies.at(-1), /تم تحديث الدفعة/);
    const settledOrder = await records.get({
      context, productKey: 'store', recordId: String(orderCreated.record.id)
    });
    assert.equal(settledOrder.status, 'paid');
    const settledPayment = await records.get({ context, productKey: 'payments', recordId: paymentId });
    assert.equal(settledPayment.status, 'succeeded');

    const audit = await pool.query(
      `SELECT COUNT(*)::int AS count FROM project_events
       WHERE project_id = $1 AND event_type = 'manual_payment.transitioned'`,
      [projectId]
    );
    assert.equal(audit.rows[0].count, 2);
  } finally {
    if (projectId) await pool.query('DELETE FROM client_projects WHERE id = $1', [projectId]);
    if (otherProjectId) await pool.query('DELETE FROM client_projects WHERE id = $1', [otherProjectId]);
    if (clientId) await pool.query('DELETE FROM clients WHERE id = $1', [clientId]);
    if (otherClientId) await pool.query('DELETE FROM clients WHERE id = $1', [otherClientId]);
  }
});
