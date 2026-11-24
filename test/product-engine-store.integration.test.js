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
      tenant: { clientId: String(clientId), telegramUserId: String(Number(telegramUserId) + 1) },
      project: { id: String(projectId) }, actor: null
    };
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
    }), /not found in this project/);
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
  } finally {
    if (clientId) await pool.query('DELETE FROM clients WHERE id = $1', [clientId]);
    await pool.end();
  }
});
