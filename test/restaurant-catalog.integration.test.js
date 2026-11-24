'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

test('native restaurant menu enforces tenant ownership, durable quotes, internal orders, staff transitions, and audit on PostgreSQL', {
  skip: !process.env.DATABASE_URL
}, async () => {
  const { pool } = require('../db');
  const { createProductEngineRecords } = require('../product-engine-records');
  const { createRestaurantCatalog } = require('../restaurant-catalog');
  const { createRestaurantWorkflow } = require('../product-engine-workflows/restaurant');
  const suffix = String(Date.now()) + String(Math.floor(Math.random() * 100000));
  const telegramUserId = String(710000000000 + Math.floor(Math.random() * 80000000000));
  let clientId;
  let projectId;
  try {
    pool.options.ssl = false;
    const client = await pool.query(
      'INSERT INTO clients (telegram_user_id, first_name) VALUES ($1, $2) RETURNING id',
      [telegramUserId, 'Native restaurant integration']
    );
    clientId = client.rows[0].id;
    const project = await pool.query(
      `INSERT INTO client_projects (client_id, name, business_type, status)
       VALUES ($1, $2, 'restaurant', 'spec_approved') RETURNING id`,
      [clientId, 'Native restaurant ' + suffix]
    );
    projectId = project.rows[0].id;
    const context = {
      tenant: { clientId: String(clientId), telegramUserId },
      project: { id: String(projectId) },
      actor: { telegramUserId }
    };
    const otherTenant = {
      tenant: { clientId: String(clientId), telegramUserId: String(Number(telegramUserId) + 1) },
      project: { id: String(projectId) },
      actor: { telegramUserId }
    };
    const records = createProductEngineRecords({ pool });
    const catalog = createRestaurantCatalog({
      pool, records,
      authorizeOwner: async ({ actorTelegramUserId, projectId: authorizedProject }) =>
        actorTelegramUserId === telegramUserId && authorizedProject === String(projectId)
    });
    const itemId = 'meal-' + suffix;
    const item = await catalog.createMenuItem({
      context, itemId, title: 'Native menu meal', description: 'Freshly prepared',
      category: 'Main', priceMinor: 850, currency: 'TRY', available: true
    });
    assert.equal(item.itemId, itemId);
    assert.equal(item.priceMinor, 850);
    const menu = await catalog.listMenu({ context, query: 'Native menu' });
    assert.equal(menu.length, 1);
    assert.equal(menu[0].priceMinor, 850);
    assert.deepEqual(await catalog.listMenu({ context: otherTenant }), []);
    await assert.rejects(catalog.createMenuItem({
      context: otherTenant, itemId: 'forbidden', title: 'Forbidden',
      priceMinor: 500, currency: 'TRY'
    }), /project ownership could not be verified/);

    const workflow = createRestaurantWorkflow({ records, restaurant: catalog });
    const recoveryKey = 'restaurant-recovery-' + suffix;
    const flakyCatalog = {
      ...catalog,
      quoteOrder: async input => {
        await catalog.quoteOrder(input);
        throw new Error('simulated response lost after quote commit');
      }
    };
    const recoveryWorkflow = createRestaurantWorkflow({ records, restaurant: flakyCatalog });
    const recoveryPayload = {
      items: [{ itemId, quantity: 2 }],
      fulfillment: 'pickup',
      note: 'Quote recovery test',
      idempotencyKey: recoveryKey
    };
    await assert.rejects(
      recoveryWorkflow.handle({ action: 'request_order_quote', context, payload: recoveryPayload }),
      /response lost after quote commit/
    );
    const recoveryRecord = await records.findByIdempotencyKey({
      context, productKey: 'restaurant', recordType: 'restaurant_order',
      idempotencyKey: recoveryKey,
      payload: {
        items: [{ itemId, quantity: 2 }],
        fulfillment: 'pickup',
        note: 'Quote recovery test'
      }
    });
    assert.equal(recoveryRecord.status, 'quote_reconciliation_required');
    const recoveredQuote = await workflow.handle({
      action: 'track_order', context, payload: { orderId: String(recoveryRecord.id) }
    });
    assert.equal(recoveredQuote.status, 'quoted');
    assert.equal(recoveredQuote.result.quote.amountMinor, 1700);

    const orderKey = 'restaurant-order-' + suffix;
    const quoted = await workflow.handle({
      action: 'request_order_quote', context,
      payload: {
        items: [{ itemId, quantity: 1 }],
        fulfillment: 'dine_in', note: '', idempotencyKey: orderKey
      }
    });
    assert.equal(quoted.order.status, 'quoted');
    const accepted = await workflow.handle({
      action: 'confirm_order', context,
      payload: { orderId: String(quoted.order.id), confirmed: true }
    });
    assert.equal(accepted.status, 'accepted');
    assert.equal(accepted.result.restaurantReference, 'internal-restaurant-' + quoted.order.id);

    const preparing = await catalog.updateOrderStatus({
      context, orderId: String(quoted.order.id), status: 'preparing'
    });
    assert.equal(preparing.status, 'preparing');
    const ready = await catalog.updateOrderStatus({
      context, orderId: String(quoted.order.id), status: 'ready'
    });
    assert.equal(ready.status, 'ready');
    const completed = await catalog.updateOrderStatus({
      context, orderId: String(quoted.order.id), status: 'completed'
    });
    assert.equal(completed.status, 'completed');
    await assert.rejects(catalog.updateOrderStatus({
      context, orderId: String(quoted.order.id), status: 'preparing'
    }), /cannot move/);

    const cancelQuote = await workflow.handle({
      action: 'request_order_quote', context,
      payload: {
        items: [{ itemId, quantity: 1 }],
        fulfillment: 'pickup', note: '',
        idempotencyKey: 'restaurant-cancel-' + suffix
      }
    });
    const cancelAccepted = await workflow.handle({
      action: 'confirm_order', context,
      payload: { orderId: String(cancelQuote.order.id), confirmed: true }
    });
    assert.equal(cancelAccepted.status, 'accepted');
    await assert.rejects(catalog.cancelOrder({
      context, orderId: String(cancelQuote.order.id),
      restaurantReference: 'forged-restaurant-reference',
      idempotencyKey: 'cancel_' + String(cancelQuote.order.id)
    }), /cancellation reference does not match the owned order/);
    const cancelled = await workflow.handle({
      action: 'cancel_order', context,
      payload: { orderId: String(cancelQuote.order.id), confirmed: true }
    });
    assert.equal(cancelled.status, 'cancelled');

    const events = await pool.query(
      `SELECT details FROM project_events
       WHERE project_id = $1 AND details->>'recordId' = $2
       ORDER BY id`,
      [projectId, String(quoted.order.id)]
    );
    assert.deepEqual(events.rows.map(row => row.details.toStatus).filter(Boolean), [
      'quoted', 'submitting', 'accepted', 'preparing', 'ready', 'completed'
    ]);
  } finally {
    if (clientId) await pool.query('DELETE FROM clients WHERE id = $1', [clientId]);
    await pool.end();
  }
});
