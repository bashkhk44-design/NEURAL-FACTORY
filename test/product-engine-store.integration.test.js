'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

test('store workflow persists checkout, stock reservation, cancellation and audit on disposable PostgreSQL', {
  skip: !process.env.DATABASE_URL
}, async () => {
  const { pool } = require('../db');
  const { createProductEngineRecords } = require('../product-engine-records');
  const { createStoreWorkflow } = require('../product-engine-workflows/store');
  const records = createProductEngineRecords({ pool });
  const suffix = String(Date.now()) + String(Math.floor(Math.random() * 100000));
  const telegramUserId = String(700000000000 + Math.floor(Math.random() * 90000000000));
  let clientId;
  let projectId;
  try {
    pool.options.ssl = false;
    const client = await pool.query(
      'INSERT INTO clients (telegram_user_id, first_name) VALUES ($1, $2) RETURNING id',
      [telegramUserId, 'Store integration']
    );
    clientId = client.rows[0].id;
    const project = await pool.query(
      `INSERT INTO client_projects (client_id, name, business_type, status)
       VALUES ($1, $2, 'store', 'spec_approved') RETURNING id`,
      [clientId, 'Store integration ' + suffix]
    );
    projectId = project.rows[0].id;
    const context = {
      tenant: { clientId: String(clientId), telegramUserId },
      project: { id: String(projectId) },
      actor: { telegramUserId }
    };
    const otherContext = {
      tenant: { clientId: String(clientId), telegramUserId },
      project: { id: String(projectId) },
      actor: { telegramUserId: String(Number(telegramUserId) + 1) }
    };
    async function createPayableOrder(idempotencyKey, result) {
      const created = await records.create({
        context, productKey: 'store', recordType: 'store_order', status: 'quoting',
        idempotencyKey, payload: {
          items: [{ productId: 'ci-product-' + suffix, quantity: 2 }],
          customerTelegramUserId: telegramUserId
        }, result
      });
      let record = await records.transition({
        context, productKey: 'store', recordId: String(created.record.id),
        fromStatuses: ['quoting'], toStatus: 'quoted', result
      });
      record = await records.transition({
        context, productKey: 'store', recordId: String(record.id),
        fromStatuses: ['quoted'], toStatus: 'reserving_stock', result
      });
      record = await records.transition({
        context, productKey: 'store', recordId: String(record.id),
        fromStatuses: ['reserving_stock'], toStatus: 'awaiting_payment', result
      });
      return record;
    }
    let quoteCalls = 0;
    let reserveCalls = 0;
    let releaseCalls = 0;
    const catalog = {
      async quoteCart(input) {
        quoteCalls++;
        return {
          items: input.items.map(item => ({
            productId: item.productId, title: 'CI product',
            quantity: item.quantity, unitAmountMinor: 300, lineAmountMinor: 600
          })),
          amountMinor: 600, currency: 'TRY',
          expiresAt: new Date(Date.now() + 5 * 60_000).toISOString()
        };
      },
      async reserveStock(input) {
        reserveCalls++;
        return { status: 'reserved', reservationReference: 'ci-stock-' + suffix };
      },
      async releaseStock(input) {
        releaseCalls++;
        return { status: 'released', reference: 'ci-release-' + suffix };
      }
    };
    const workflow = createStoreWorkflow({ records, catalog });
    const idempotencyKey = 'ci-store-' + suffix;
    const payload = {
      items: [{ productId: 'ci-product-' + suffix, quantity: 2 }],
      idempotencyKey
    };
    const [first, replay] = await Promise.all([
      workflow.handle({ action: 'request_checkout_quote', context, payload }),
      workflow.handle({ action: 'request_checkout_quote', context, payload })
    ]);
    assert.equal([first, replay].filter(item => item.created).length, 1);
    assert.equal(quoteCalls, 1);
    const created = first.created ? first : replay;
    const orderId = String(created.order.id);
    assert.equal(created.order.status, 'quoted');
    await assert.rejects(workflow.handle({
      action: 'track_order', context: otherContext, payload: { orderId }
    }), /does not belong to this Telegram customer/);
    const confirmed = await workflow.handle({
      action: 'confirm_checkout', context,
      payload: { orderId, confirmed: true }
    });
    assert.equal(confirmed.status, 'awaiting_payment');
    assert.equal(reserveCalls, 1);
    const cancelled = await workflow.handle({
      action: 'cancel_order', context,
      payload: { orderId, confirmed: true }
    });
    assert.equal(cancelled.status, 'cancelled');
    assert.equal(releaseCalls, 1);
    const persisted = await records.get({ context, productKey: 'store', recordId: orderId });
    assert.equal(persisted.status, 'cancelled');
    assert.equal(persisted.result.reservationReference, 'ci-stock-' + suffix);
    assert.equal(persisted.result.stockReleaseReference, 'ci-release-' + suffix);
    const events = await pool.query(
      `SELECT event_type, details FROM project_events
       WHERE project_id = $1 AND details->>'recordId' = $2
       ORDER BY id`,
      [projectId, orderId]
    );
    assert.deepEqual(events.rows.map(row => row.event_type), [
      'product_engine.record_created',
      'product_engine.record_transitioned',
      'product_engine.record_transitioned',
      'product_engine.record_transitioned',
      'product_engine.record_transitioned',
      'product_engine.record_transitioned'
    ]);
    assert.deepEqual(events.rows.slice(1).map(row => row.details.toStatus), [
      'quoted', 'reserving_stock', 'awaiting_payment',
      'cancellation_requested', 'cancelled'
    ]);

    assert.equal(events.rows[0].details.actorTelegramUserId, telegramUserId);

    const atomicOrder = await createPayableOrder('ci-atomic-store-' + suffix, {
      quote: { amountMinor: 600, currency: 'TRY' }
    });
    const atomicPayment = await records.create({
      context, productKey: 'payments', recordType: 'payment',
      status: 'creating', idempotencyKey: 'ci-atomic-payment-' + suffix,
      payload: { amountMinor: 600, currency: 'TRY', storeOrderId: String(atomicOrder.id) },
      result: { providerReference: 'ci-payment-' + suffix }
    });
    await records.transitionMany({
      context,
      transitions: [
        { productKey: 'payments', recordId: String(atomicPayment.record.id),
          fromStatuses: ['creating'], toStatus: 'provider_request_pending',
          result: { storeOrderId: String(atomicOrder.id) } },
        { productKey: 'store', recordId: String(atomicOrder.id),
          fromStatuses: ['awaiting_payment'], toStatus: 'payment_pending',
          result: { quote: { amountMinor: 600, currency: 'TRY' }, paymentId: String(atomicPayment.record.id) } }
      ]
    });
    await records.transition({
      context, productKey: 'payments', recordId: String(atomicPayment.record.id),
      fromStatuses: ['provider_request_pending'], toStatus: 'pending',
      result: { providerReference: 'ci-payment-' + suffix, storeOrderId: String(atomicOrder.id) }
    });
    const atomicEvent = await records.create({
      context, productKey: 'payments', recordType: 'payment_event',
      status: 'received', idempotencyKey: 'ci-atomic-event-' + suffix,
      payload: { eventId: 'ci-event-' + suffix }, result: {}
    });
    const settled = await records.transitionMany({
      context,
      transitions: [
        { productKey: 'payments', recordId: String(atomicPayment.record.id),
          fromStatuses: ['pending'], toStatus: 'succeeded', result: { storeOrderId: String(atomicOrder.id) } },
        { productKey: 'store', recordId: String(atomicOrder.record.id),
          fromStatuses: ['payment_pending'], toStatus: 'paid', result: { paymentId: String(atomicPayment.record.id) } },
        { productKey: 'payments', recordId: String(atomicEvent.record.id),
          fromStatuses: ['received'], toStatus: 'applied', result: { paymentId: String(atomicPayment.record.id) } }
      ]
    });
    assert.equal(settled.length, 3);
    const [settledOrder, settledPayment, settledEvent] = await Promise.all([
      records.get({ context, productKey: 'store', recordId: String(atomicOrder.record.id) }),
      records.get({ context, productKey: 'payments', recordId: String(atomicPayment.record.id) }),
      records.get({ context, productKey: 'payments', recordId: String(atomicEvent.record.id) })
    ]);
    assert.equal(settledOrder.status, 'paid');
    assert.equal(settledPayment.status, 'succeeded');
    assert.equal(settledEvent.status, 'applied');

    await assert.rejects(records.transitionMany({
      context,
      transitions: [
        { productKey: 'store', recordId: String(atomicOrder.record.id),
          fromStatuses: ['paid'], toStatus: 'fulfilled', result: {} },
        { productKey: 'payments', recordId: String(atomicPayment.record.id),
          fromStatuses: ['pending'], toStatus: 'failed', result: {} }
      ]
    }), /Lifecycle transition is not allowed/);
    const [afterRollbackOrder, afterRollbackPayment] = await Promise.all([
      records.get({ context, productKey: 'store', recordId: String(atomicOrder.record.id) }),
      records.get({ context, productKey: 'payments', recordId: String(atomicPayment.record.id) })
    ]);
    assert.equal(afterRollbackOrder.status, 'paid');

    assert.equal(afterRollbackPayment.status, 'succeeded');

    const paymentOrder = await createPayableOrder('ci-store-payment-' + suffix, {
      quote: { amountMinor: 600, currency: 'TRY' },
      reservationReference: 'ci-stock-payment-' + suffix
    });
    let linkedPaymentId = null;
    const providerReference = 'ci-provider-' + suffix;
    const { createPaymentsWorkflow } = require('../product-engine-workflows/payments');
    const payments = createPaymentsWorkflow({
      records,
      provider: {
        async createPayment() {
          return {
            status: 'pending',
            providerReference,
            checkoutUrl: 'https://payments.example/checkout/' + suffix
          };
        },
        async getPaymentStatus() { return { status: 'pending', providerReference }; },
        async verifyWebhook() {
          return {
            verified: true, eventId: 'ci-payment-event-' + suffix,
            type: 'payment.succeeded', providerReference,
            amountMinor: 600, currency: 'TRY'
          };
        }
      },
      resolveWebhookContext: async () => ({ context, paymentId: linkedPaymentId })
    });
    const storePaymentWorkflow = createStoreWorkflow({ records, payments });
    const linked = await storePaymentWorkflow.handle({
      action: 'create_payment', context,
      payload: { orderId: String(paymentOrder.id) }
    });
    linkedPaymentId = String(linked.payment.id);
    assert.equal(linked.payment.status, 'pending');
    const orderDuringPayment = await records.get({
      context, productKey: 'store', recordId: String(paymentOrder.record.id)
    });
    assert.equal(orderDuringPayment.status, 'payment_pending');
    assert.equal(orderDuringPayment.result.paymentId, linkedPaymentId);
    const webhookResult = await payments.handle({
      action: 'process_webhook', payload: { rawBody: 'signed-ci-body', headers: { 'x-ci-signature': 'verified-by-fixture' } }
    });
    assert.equal(webhookResult.payment.status, 'succeeded');
    const [paidOrder, paidPayment] = await Promise.all([
      records.get({ context, productKey: 'store', recordId: String(paymentOrder.record.id) }),
      records.get({ context, productKey: 'payments', recordId: linkedPaymentId })
    ]);
    assert.equal(paidOrder.status, 'paid');
    assert.equal(paidPayment.status, 'succeeded');
  } finally {
    if (clientId) await pool.query('DELETE FROM clients WHERE id = $1', [clientId]);
    await pool.end();
  }
});
