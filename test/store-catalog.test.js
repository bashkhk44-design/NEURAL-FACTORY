'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createStoreCatalog } = require('../store-catalog');

const context = {
  tenant: { clientId: '9', telegramUserId: '7001' },
  project: { id: '41' },
  actor: { telegramUserId: '9001' }
};

function fakePool({ ownership = true, rows = [] } = {}) {
  const calls = [];
  return {
    calls,
    async query(sql, params) {
      calls.push({ sql, params });
      if (sql.includes('SELECT p.id')) {
        return { rowCount: ownership ? 1 : 0, rows: ownership ? [{ id: '41' }] : [] };
      }
      if (sql.includes('INSERT INTO store_products')) {
        return { rowCount: 1, rows: [{
          productId: 'shirt-blue', title: 'Blue shirt', description: '',
          priceMinor: '500', currency: 'TRY', availableQuantity: 4, isActive: true
        }] };
      }
      if (sql.includes('FROM store_products p')) return { rowCount: rows.length, rows };
      return { rowCount: 0, rows: [] };
    },
    async connect() { throw new Error('Unexpected transaction connection'); }
  };
}

test('store catalog administration fails closed without owner authorization', async () => {
  const pool = fakePool();
  const catalog = createStoreCatalog({ pool, authorizeOwner: async () => false });
  await assert.rejects(catalog.createProduct({
    context, productId: 'shirt-blue', title: 'Blue shirt',
    priceMinor: 500, currency: 'TRY', stockQuantity: 4
  }), /owner authorization/);
  assert.equal(pool.calls.length, 0);
});

test('store catalog creation verifies the project owner and validates price and inventory bounds', async () => {
  const pool = fakePool();
  const catalog = createStoreCatalog({
    pool,
    authorizeOwner: async input =>
      input.actorTelegramUserId === '9001' && input.projectId === '41'
  });
  const product = await catalog.createProduct({
    context, productId: 'shirt-blue', title: 'Blue shirt',
    priceMinor: 500, currency: 'TRY', stockQuantity: 4
  });
  assert.equal(product.productId, 'shirt-blue');
  assert.match(pool.calls[0].sql, /c\.telegram_user_id = \$3/);
  assert.match(pool.calls[1].sql, /INSERT INTO store_products/);
  await assert.rejects(catalog.createProduct({
    context, productId: 'invalid code', title: 'Bad',
    priceMinor: 500, currency: 'TRY', stockQuantity: 1
  }), /fields are invalid/);
  await assert.rejects(catalog.createProduct({
    context, productId: 'too-expensive', title: 'Bad',
    priceMinor: Number.MAX_SAFE_INTEGER + 1, currency: 'TRY', stockQuantity: 1
  }), /fields are invalid/);
});

test('customer product listing scopes by tenant and returns safe integer prices', async () => {
  const pool = fakePool({ rows: [{
    productId: 'shirt-blue', title: 'Blue shirt', description: '',
    priceMinor: '500', currency: 'TRY', inStock: true
  }] });
  const catalog = createStoreCatalog({ pool });
  const products = await catalog.listProducts({ context, query: 'shirt' });
  assert.equal(products[0].priceMinor, 500);
  assert.equal(Number.isSafeInteger(products[0].priceMinor), true);
  assert.match(pool.calls[0].sql, /c\.telegram_user_id = \$4/);
  assert.deepEqual(pool.calls[0].params, ['41', '9', 'shirt', '7001']);
});

test('store cart validation rejects duplicates and malformed idempotency before database access', async () => {
  const pool = fakePool();
  const catalog = createStoreCatalog({ pool });
  await assert.rejects(catalog.quoteCart({
    context, idempotencyKey: 'store-quote-001',
    items: [{ productId: 'shirt-blue', quantity: 1 }, { productId: 'shirt-blue', quantity: 2 }]
  }), /invalid or duplicate product/);
  await assert.rejects(catalog.quoteCart({
    context, idempotencyKey: 'bad',
    items: [{ productId: 'shirt-blue', quantity: 1 }]
  }), /idempotency key/);
  assert.equal(pool.calls.length, 0);
});

test('owner product listing includes inactive inventory only within the verified project', async () => {
  const calls = [];
  const pool = {
    async query(sql, params) {
      calls.push({ sql, params });
      if (sql.includes('SELECT p.id')) return { rowCount: 1, rows: [{ id: '41' }] };
      if (sql.includes('FROM store_products') && sql.includes('ORDER BY updated_at')) {
        return { rowCount: 1, rows: [{
          productId: 'hidden-item', title: 'Hidden item', description: '',
          priceMinor: '1200', currency: 'TRY', availableQuantity: '0',
          isActive: false, createdAt: '2026-11-24T00:00:00Z',
          updatedAt: '2026-11-24T01:00:00Z'
        }] };
      }
      throw new Error('Unexpected admin catalog query');
    },
    async connect() { throw new Error('Unexpected transaction connection'); }
  };
  const catalog = createStoreCatalog({
    pool,
    authorizeOwner: async ({ actorTelegramUserId, projectId }) =>
      actorTelegramUserId === '9001' && projectId === '41'
  });
  const products = await catalog.listAdminProducts({ context, limit: 10 });
  assert.equal(products.length, 1);
  assert.equal(products[0].isActive, false);
  assert.equal(products[0].availableQuantity, 0);
  assert.deepEqual(calls[0].params, ['41', '9', '7001']);
  assert.deepEqual(calls[1].params, ['41', '9', 10]);
  assert.doesNotMatch(calls[1].sql, /is_active = TRUE/);
});
