'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

test('native store catalog enforces tenant ownership, concurrent stock reservation, idempotent release, and audit on PostgreSQL', {
  skip: !process.env.DATABASE_URL
}, async () => {
  const { pool } = require('../db');
  const { createProductEngineRecords } = require('../product-engine-records');
  const { createStoreCatalog } = require('../store-catalog');
  const { createStoreWorkflow } = require('../product-engine-workflows/store');
  const suffix = String(Date.now()) + String(Math.floor(Math.random() * 100000));
  const telegramUserId = String(700000000000 + Math.floor(Math.random() * 90000000000));
  let clientId;
  let projectId;
  try {
    pool.options.ssl = false;
    const client = await pool.query(
      'INSERT INTO clients (telegram_user_id, first_name) VALUES ($1, $2) RETURNING id',
      [telegramUserId, 'Native store integration']
    );
    clientId = client.rows[0].id;
    const project = await pool.query(
      `INSERT INTO client_projects (client_id, name, business_type, status)
       VALUES ($1, $2, 'store', 'spec_approved') RETURNING id`,
      [clientId, 'Native store ' + suffix]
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
    const catalog = createStoreCatalog({
      pool,
      authorizeOwner: async ({ actorTelegramUserId, projectId: authorizedProject }) =>
        actorTelegramUserId === telegramUserId && authorizedProject === String(projectId)
    });
    const productId = 'native-' + suffix;
    await catalog.createProduct({
      context, productId, title: 'Native catalog product',
      description: 'Stored in the factory database',
      priceMinor: 275, currency: 'TRY', stockQuantity: 5
    });
    const listed = await catalog.listProducts({ context, query: 'Native catalog' });
    assert.equal(listed.length, 1);
    assert.equal(listed[0].productId, productId);
    assert.equal(listed[0].priceMinor, 275);
    assert.equal(listed[0].inStock, true);
    assert.deepEqual(await catalog.listProducts({ context: otherTenant }), []);
    await assert.rejects(catalog.createProduct({
      context: otherTenant, productId: 'forbidden', title: 'Forbidden',
      priceMinor: 100, currency: 'TRY', stockQuantity: 1
    }), /project ownership could not be verified/);

    const records = createProductEngineRecords({ pool });
    const workflow = createStoreWorkflow({ records, catalog });
    const firstKey = 'native-store-a-' + suffix;
    const secondKey = 'native-store-b-' + suffix;
    const [firstQuote, secondQuote] = await Promise.all([
      workflow.handle({
        action: 'request_checkout_quote', context,
        payload: { items: [{ productId, quantity: 2 }], idempotencyKey: firstKey }
      }),
      workflow.handle({
        action: 'request_checkout_quote', context,
        payload: { items: [{ productId, quantity: 4 }], idempotencyKey: secondKey }
      })
    ]);
    assert.equal(firstQuote.order.status, 'quoted');
    assert.equal(secondQuote.order.status, 'quoted');

    const results = await Promise.all([
      workflow.handle({
        action: 'confirm_checkout', context,
        payload: { orderId: String(firstQuote.order.id), confirmed: true }
      }),
      workflow.handle({
        action: 'confirm_checkout', context,
        payload: { orderId: String(secondQuote.order.id), confirmed: true }
      })
    ]);
    assert.deepEqual(results.map(item => item.status).sort(), ['awaiting_payment', 'failed']);
    const successfulIndex = results.findIndex(item => item.status === 'awaiting_payment');
    const successfulQuote = successfulIndex === 0 ? firstQuote : secondQuote;
    const successfulItems = successfulQuote.order.payload.items;
    const successfulOrderId = String(successfulQuote.order.id);
    const successfulKey = successfulQuote.order.idempotency_key;
    const reservationReplay = await catalog.reserveStock({
      context, orderId: successfulOrderId, items: successfulItems,
      idempotencyKey: successfulKey
    });
    assert.equal(reservationReplay.status, 'reserved');

    await pool.query(
      `UPDATE store_stock_reservations
       SET items = $3::jsonb
       WHERE project_id = $1 AND order_record_id = $2`,
      [projectId, successfulOrderId, JSON.stringify([
        { productId, quantity: successfulItems[0].quantity + 1 }
      ])]
    );
    await assert.rejects(catalog.reserveStock({
      context, orderId: successfulOrderId, items: successfulItems,
      idempotencyKey: successfulKey
    }), /idempotency key conflicts with a different order or item set/);
    await pool.query(
      `UPDATE store_stock_reservations
       SET items = $3::jsonb
       WHERE project_id = $1 AND order_record_id = $2`,
      [projectId, successfulOrderId, JSON.stringify(successfulItems)]
    );

    const inventoryAfterReservation = await pool.query(
      'SELECT available_quantity FROM store_products WHERE project_id = $1 AND product_code = $2',
      [projectId, productId]
    );
    assert.equal(
      Number(inventoryAfterReservation.rows[0].available_quantity),
      5 - successfulItems[0].quantity
    );

    const cancelled = await workflow.handle({
      action: 'cancel_order', context,
      payload: { orderId: successfulOrderId, confirmed: true }
    });
    assert.equal(cancelled.status, 'cancelled');
    const releaseReplay = await catalog.releaseStock({
      context, orderId: successfulOrderId,
      reservationReference: cancelled.result.reservationReference,
      idempotencyKey: 'release_' + successfulOrderId
    });
    assert.equal(releaseReplay.status, 'released');
    await assert.rejects(catalog.releaseStock({
      context, orderId: successfulOrderId,
      reservationReference: 'forged-reference-' + successfulOrderId,
      idempotencyKey: 'release_' + successfulOrderId
    }), /cannot be released with the supplied reference/);
    const releaseStatus = await catalog.getReleaseStatus({
      context, orderId: successfulOrderId,
      idempotencyKey: 'release_' + successfulOrderId
    });
    assert.equal(releaseStatus.status, 'released');

    const finalInventory = await pool.query(
      'SELECT available_quantity FROM store_products WHERE project_id = $1 AND product_code = $2',
      [projectId, productId]
    );
    assert.equal(Number(finalInventory.rows[0].available_quantity), 5);

    const reservationRows = await pool.query(
      'SELECT status FROM store_stock_reservations WHERE project_id = $1 AND order_record_id = $2',
      [projectId, successfulOrderId]
    );
    assert.equal(reservationRows.rows[0].status, 'released');
    const events = await pool.query(
      `SELECT event_type, details FROM project_events
       WHERE project_id = $1 AND details->>'recordId' = $2
       ORDER BY id`,
      [projectId, successfulOrderId]
    );
    assert.deepEqual(events.rows.map(row => row.details.toStatus).filter(Boolean), [
      'quoted', 'reserving_stock', 'awaiting_payment',
      'cancellation_requested', 'cancelled'
    ]);
  } finally {
    if (clientId) await pool.query('DELETE FROM clients WHERE id = $1', [clientId]);
    await pool.end();
  }
});
