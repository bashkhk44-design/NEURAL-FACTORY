'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createStoreCatalog } = require('../store-catalog');

const context = {
  tenant: { clientId: '9', telegramUserId: '7001' },
  project: { id: '41' },
  actor: { telegramUserId: '9001' },
  botId: '77'
};

function poolWithCart(initial = []) {
  const calls = [];
  let items = initial;
  let revision = 0;
  const client = {
    async query(sql, params = []) {
      calls.push({ sql, params });
      if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rowCount: 0, rows: [] };
      if (sql.includes('SELECT product_code') && sql.includes('FROM store_products')) {
        return { rowCount: 1, rows: [{ product_code: params[2] }] };
      }
      if (sql.includes('INSERT INTO store_customer_carts')) return { rowCount: 1, rows: [] };
      if ((sql.includes('SELECT items') || sql.includes('SELECT cart.items')) && sql.includes('FOR UPDATE')) {
        return { rowCount: 1, rows: [{ items, revision: String(revision) }] };
      }
      if (sql.includes('UPDATE store_customer_carts')) {
        items = JSON.parse(params[3]);
        revision += 1;
        return { rowCount: 1, rows: [{ items, revision: String(revision), updated_at: '2026-11-24T00:00:00Z' }] };
      }
      throw new Error('Unexpected cart transaction query: ' + sql.slice(0, 100));
    },
    release() {}
  };
  return {
    calls,
    async connect() { return client; },
    async query(sql, params = []) {
      calls.push({ sql, params });
      if (sql.includes('FROM store_customer_carts')) {
        return items.length
          ? { rowCount: 1, rows: [{ items, revision: String(revision), updated_at: '2026-11-24T00:00:00Z' }] }
          : { rowCount: 0, rows: [] };
      }
      throw new Error('Unexpected cart pool query: ' + sql.slice(0, 100));
    }
  };
}

test('persists a customer cart under the verified project, client, and Telegram user scope', async () => {
  const pool = poolWithCart();
  const catalog = createStoreCatalog({ pool });
  const saved = await catalog.setCartItem({ context, productId: 'shirt-blue', quantity: 2 });
  assert.deepEqual(saved.items, [{ productId: 'shirt-blue', quantity: 2 }]);
  assert.equal(saved.revision, 1);
  const productCheck = pool.calls.find(call => call.sql.includes('FROM store_products'));
  assert.deepEqual(productCheck.params, ['41', '9', 'shirt-blue', '77']);
  const cartUpdate = pool.calls.find(call => call.sql.includes('UPDATE store_customer_carts'));
  assert.deepEqual(cartUpdate.params.slice(0, 3), ['41', '9', '9001']);
  assert.match(cartUpdate.sql, /project_id = \$1 AND client_id = \$2 AND telegram_user_id = \$3/);
});

test('updates and removes cart items transactionally without trusting client prices', async () => {
  const pool = poolWithCart([{ productId: 'shirt-blue', quantity: 1 }]);
  const catalog = createStoreCatalog({ pool });
  const updated = await catalog.setCartItem({ context, productId: 'shirt-blue', quantity: 3 });
  assert.deepEqual(updated.items, [{ productId: 'shirt-blue', quantity: 3 }]);
  const removed = await catalog.removeCartItem({ context, productId: 'shirt-blue' });
  assert.deepEqual(removed.items, []);
  assert.equal(removed.revision, 2);
  assert.equal(pool.calls.some(call => call.params?.includes(500)), false);
});

test('reads a durable cart using all tenant identity dimensions', async () => {
  const pool = poolWithCart([{ productId: 'shirt-blue', quantity: 2 }]);
  const catalog = createStoreCatalog({ pool });
  const cart = await catalog.getCart({ context });
  assert.deepEqual(cart.items, [{ productId: 'shirt-blue', quantity: 2 }]);
  const read = pool.calls[0];
  assert.deepEqual(read.params, ['41', '9', '9001', '77']);
  assert.match(read.sql, /b\.active = TRUE/);
});

test('rejects malformed cart writes before opening a database transaction', async () => {
  const pool = poolWithCart();
  const catalog = createStoreCatalog({ pool });
  await assert.rejects(catalog.setCartItem({ context, productId: 'bad id', quantity: 1 }), /cart item is invalid/);
  await assert.rejects(catalog.setCartItem({ context, productId: 'shirt-blue', quantity: 100 }), /cart item is invalid/);
  await assert.rejects(catalog.removeCartItem({ context, productId: '../bad' }), /product ID is invalid/);
  assert.equal(pool.calls.length, 0);
});
