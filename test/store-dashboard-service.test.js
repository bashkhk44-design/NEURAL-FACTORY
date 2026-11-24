'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createStoreDashboardService } = require('../store-dashboard-service');

const context = {
  tenant: { clientId: '7', telegramUserId: '9001' },
  actor: { telegramUserId: '9001' },
  project: { id: '42' },
  botId: '17'
};

function fixture({ owner = true, recordStatus = 'paid' } = {}) {
  const calls = [];
  const transitioned = [];
  const record = {
    id: '88', project_id: '42', client_id: '7',
    product_key: 'store', record_type: 'store_order',
    status: recordStatus, payload: {
      customerTelegramUserId: '9002',
      items: [{ productId: 'sku-blue', quantity: 2 }]
    },
    result: { quote: { amountMinor: 2500, currency: 'TRY' } },
    created_at: '2026-11-24T00:00:00.000Z',
    updated_at: '2026-11-24T00:01:00.000Z'
  };
  const pool = {
    async query(sql, params) {
      calls.push({ sql, params });
      if (sql.includes('FROM client_projects p')) {
        return owner
          ? { rowCount: 1, rows: [{ id: '42' }] }
          : { rowCount: 0, rows: [] };
      }
      if (sql.includes('FROM store_products') && sql.includes('COUNT(*)')) {
        return { rowCount: 1, rows: [{ total_products: 4, active_products: 3, stock_units: '17' }] };
      }
      if (sql.includes('FROM product_engine_records') && sql.includes('GROUP BY status')) {
        return { rowCount: 2, rows: [{ status: 'paid', count: 2 }, { status: 'completed', count: 1 }] };
      }
      throw new Error('Unexpected dashboard query: ' + sql.slice(0, 120));
    },
    async connect() { throw new Error('Dashboard service should not open a transaction directly.'); }
  };
  const records = {
    async list(input) {
      calls.push({ method: 'records.list', input });
      return [record];
    },
    async get(input) {
      calls.push({ method: 'records.get', input });
      return record;
    },
    async transition(input) {
      transitioned.push(input);
      return { ...record, status: input.toStatus, result: input.result };
    }
  };
  const catalog = {
    async listAdminProducts(input) { calls.push({ method: 'catalog.listAdminProducts', input }); return [{ productId: 'sku-blue' }]; },
    async createProduct(input) { calls.push({ method: 'catalog.createProduct', input }); return { productId: input.productId }; },
    async updateProduct(input) { calls.push({ method: 'catalog.updateProduct', input }); return { productId: input.productId }; },
    async adjustStock(input) { calls.push({ method: 'catalog.adjustStock', input }); return { productId: input.productId }; }
  };
  const authorizeOwner = ({ context: supplied, actorTelegramUserId, projectId }) =>
    supplied?.tenant?.telegramUserId === actorTelegramUserId &&
    supplied?.actor?.telegramUserId === actorTelegramUserId &&
    supplied?.project?.id === projectId;
  return {
    service: createStoreDashboardService({
      pool, records, catalog, authorizeOwner, clock: () => 1_800_000_000_000
    }),
    calls, transitioned
  };
}

test('owner dashboard overview is tenant-scoped and aggregates product and order states', async () => {
  const { service, calls } = fixture();
  const overview = await service.getOverview({ context });
  assert.deepEqual(overview, {
    products: { total: 4, active: 3, stockUnits: 17 },
    orders: { paid: 2, completed: 1 },
    totalOrders: 3
  });
  assert.ok(calls.filter(call => call.sql).every(call =>
    call.params?.[0] === '42' && call.params?.[1] === '7'
  ));
});

test('owner dashboard lists private products and safe order summaries', async () => {
  const { service, calls } = fixture();
  const products = await service.listProducts({ context });
  assert.deepEqual(products, [{ productId: 'sku-blue' }]);
  const orders = await service.listOrders({ context, status: 'paid', limit: 10 });
  assert.deepEqual(orders, [{
    orderId: '88', status: 'paid', customerTelegramUserId: '9002',
    itemCount: 1, amountMinor: 2500, currency: 'TRY',
    createdAt: '2026-11-24T00:00:00.000Z',
    updatedAt: '2026-11-24T00:01:00.000Z'
  }]);
  const listCall = calls.find(call => call.method === 'records.list');
  assert.deepEqual(listCall.input, {
    context, productKey: 'store', recordType: 'store_order', status: 'paid', limit: 10
  });
});

test('owner dashboard product mutations delegate only after owner verification', async () => {
  const { service, calls } = fixture();
  assert.deepEqual(await service.createProduct({ context, productId: 'sku-new' }), { productId: 'sku-new' });
  assert.deepEqual(await service.updateProduct({ context, productId: 'sku-blue' }), { productId: 'sku-blue' });
  assert.deepEqual(await service.adjustStock({ context, productId: 'sku-blue', delta: 3 }), { productId: 'sku-blue' });
  assert.equal(calls.filter(call => call.method?.startsWith('catalog.')).length, 3);
});

test('owner dashboard rejects a different Telegram actor before querying tenant data', async () => {
  const { service, calls } = fixture();
  const stranger = { ...context, actor: { telegramUserId: '9999' } };
  await assert.rejects(service.getOverview({ context: stranger }), /owner authorization/);
  assert.equal(calls.length, 0);
});

test('fulfillment transitions are ordered, owner-only, and fenced by the previous record timestamp', async () => {
  const { service, transitioned } = fixture({ recordStatus: 'paid' });
  const result = await service.transitionFulfillment({
    context, orderId: '88', toStatus: 'preparing'
  });
  assert.equal(result.status, 'preparing');
  assert.deepEqual(transitioned[0].fromStatuses, ['paid']);
  assert.equal(transitioned[0].toStatus, 'preparing');
  assert.equal(transitioned[0].expectedUpdatedAt, '2026-11-24T00:01:00.000Z');
  await assert.rejects(service.transitionFulfillment({
    context, orderId: '88', toStatus: 'completed'
  }), /required fulfillment state/);
  await assert.rejects(service.transitionFulfillment({
    context, orderId: '88', toStatus: 'shipped'
  }), /Unsupported Store fulfillment transition/);
});


test('owner dashboard awaits asynchronous authorization and rejects a denied owner', async () => {
  const calls = [];
  const pool = {
    async query() { calls.push('tenant-query'); return { rowCount: 1, rows: [{ id: '42' }] }; },
    async connect() { throw new Error('unexpected transaction'); }
  };
  const service = createStoreDashboardService({
    pool,
    authorizeOwner: async () => {
      await Promise.resolve();
      return false;
    }
  });
  await assert.rejects(service.getOverview({ context }), /owner authorization/);
  assert.deepEqual(calls, []);
});
