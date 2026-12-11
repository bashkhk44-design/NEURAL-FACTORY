'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createProductEngineService } = require('../product-engine-service');

function createPool() {
  let queries = 0;
  return {
    query: async () => { queries += 1; return { rowCount: 0, rows: [] }; },
    connect: async () => { throw new Error('Unexpected database connection'); },
    get queries() { return queries; }
  };
}

test('product engine service composes records, nine handlers and guarded dispatch', async () => {
  const pool = createPool();
  const service = createProductEngineService({ pool, authorizeOwner: async () => true });

  assert.deepEqual(service.productKeys, [
    'media', 'topups', 'store', 'restaurant', 'booking',
    'services', 'support', 'payments', 'custom'
  ]);
  assert.equal(typeof service.dispatch, 'function');
  assert.equal(typeof service.dispatchInternal, 'function');
  assert.equal(typeof service.records.create, 'function');
  assert.equal(service.engineReadiness.length, 9);
  assert.ok(service.engineReadiness.every(item => item.ready === false));
  assert.equal(service.engineReadiness.find(item => item.productKey === 'store').adapterReadiness.ready, true);
  assert.equal(typeof service.storeCatalog.createProduct, 'function');
  assert.equal(typeof service.storeCatalog.adjustStock, 'function');
  assert.equal(typeof service.storeDashboard.getOverview, 'function');
  assert.equal(typeof service.storeDashboard.listOrders, 'function');
  assert.equal(service.engineReadiness.find(item => item.productKey === 'restaurant').adapterReadiness.ready, true);
  assert.equal(service.engineReadiness.find(item => item.productKey === 'booking').adapterReadiness.ready, true);
  assert.equal(typeof service.bookingCatalog.createService, 'function');
  assert.equal(typeof service.bookingCatalog.reserveSlot, 'function');
  assert.equal(service.engineReadiness.find(item => item.productKey === 'services').adapterReadiness.ready, true);
  assert.equal(service.engineReadiness.find(item => item.productKey === 'media').adapterReadiness.ready, true);
  assert.equal(service.engineReadiness.find(item => item.productKey === 'topups').adapterReadiness.ready, true);
  assert.equal(typeof service.topupsCatalog.createOffer, 'function');
  assert.equal(typeof service.topupsCatalog.transitionTopupWorkItem, 'function');
  assert.equal(service.engineReadiness.find(item => item.productKey === 'payments').adapterReadiness.ready, true);
  assert.equal(typeof service.manualPaymentCatalog.transitionPayment, 'function');
  assert.equal(service.paymentMode, 'manual_verification');
  assert.equal(typeof service.mediaCatalog.createSource, 'function');
  assert.equal(typeof service.mediaCatalog.approveSource, 'function');
  assert.equal(typeof service.serviceCatalog.createService, 'function');
  assert.equal(typeof service.serviceCatalog.transitionWorkItem, 'function');
  assert.equal(typeof service.restaurantCatalog.createMenuItem, 'function');
  assert.equal(typeof service.restaurantCatalog.updateOrderStatus, 'function');

  await assert.rejects(
    service.dispatch({
      clientTelegramUserId: '123456',
      projectId: '7',
      productKey: 'custom',
      action: 'submit_requirements',
      payload: { idempotencyKey: 'custom-req-0001', requirements: { title: 'Demo' } }
    }),
    /not enabled for runtime execution/
  );
  assert.equal(pool.queries, 0);
});

test('store browse capability readiness is independent while dispatch remains disabled', () => {
  const service = createProductEngineService({ pool: createPool(), authorizeOwner: async () => true });
  const store = service.engineReadiness.find(item => item.productKey === 'store');
  assert.equal(store.ready, false);
  assert.equal(store.capabilities.browse_products.ready, true);
  assert.deepEqual(store.capabilities.browse_products.missing, []);
  assert.deepEqual(store.capabilities.browse_products.requiredIntegrations, [
    'project_scoped_store_catalog'
  ]);
  assert.deepEqual(store.capabilities.browse_products.acceptanceEvidence, [
    'test.store.telegram-postgres-acceptance'
  ]);
  const plan = service.capabilityAdapter.planSelection({
    requestedCapabilityKeys: [
      'product.store.browse_products',
      'product.store.request_checkout_quote'
    ]
  });
  assert.deepEqual(plan.selected.map(item => item.capabilityKey), [
    'product.store.browse_products'
  ]);
  assert.deepEqual(plan.blocked.map(item => item.capabilityKey), [
    'product.store.request_checkout_quote'
  ]);
  assert.equal(plan.dispatchAllowed, false);
  assert.deepEqual(plan.sideEffects, []);
});

test('custom store adapters are not certified as the native project-scoped catalog', () => {
  const service = createProductEngineService({
    pool: createPool(),
    adapters: { store: { listProducts: async () => [] } }
  });
  const store = service.engineReadiness.find(item => item.productKey === 'store');
  assert.equal(store.capabilities.browse_products.ready, false);
  assert.deepEqual(store.capabilities.browse_products.missing, [
    'verified_native_store_catalog'
  ]);
  const plan = service.capabilityAdapter.planSelection({
    requestedCapabilityKeys: ['product.store.browse_products']
  });
  assert.deepEqual(plan.selected, []);
  assert.deepEqual(plan.blocked.map(item => item.capabilityKey), [
    'product.store.browse_products'
  ]);
  assert.equal(plan.dispatchAllowed, false);
});

test('product engine service rejects incomplete database pools', () => {
  assert.throws(
    () => createProductEngineService({ pool: { query: async () => ({ rows: [] }) } }),
    /PostgreSQL pool with query\/connect/
  );
});

test('product engine service rejects malformed adapter containers before use', () => {
  const pool = createPool();
  assert.throws(
    () => createProductEngineService({ pool, adapters: [] }),
    /adapters must be an object/
  );
});


test('privileged service path permits only owner/staff actions and re-verifies tenant before workflow', async () => {
  let queries = 0;
  const pool = {
    async query(sql) {
      queries++;
      if (queries === 1) {
        return {
          rowCount: 1,
          rows: [{ project_id: '7', client_id: '9', telegram_user_id: '7001' }]
        };
      }
      return { rowCount: 0, rows: [] };
    },
    async connect() {
      throw new Error('Unexpected transaction for missing record');
    }
  };
  const service = createProductEngineService({
    pool,
    authorizeOwner: async ({ actorTelegramUserId, projectId }) =>
      actorTelegramUserId === '9001' && projectId === '7'
  });
  const context = {
    tenant: { clientId: '9', telegramUserId: '7001' },
    actor: { telegramUserId: '9001' },
    project: { id: '7' },
    botId: null
  };

  await assert.rejects(service.dispatchPrivileged({
    context, productKey: 'support', action: 'approve_specification', payload: {}
  }), /not allowed/);
  assert.equal(queries, 0);

  await assert.rejects(service.dispatchPrivileged({
    context, productKey: 'custom', action: 'approve_specification',
    payload: { requestId: '12' }
  }), /Custom project request was not found in this project/);
  assert.equal(queries, 2);
});

test('privileged service rejects forged tenant context before workflow dispatch', async () => {
  const pool = createPool();
  const service = createProductEngineService({ pool });
  await assert.rejects(service.dispatchPrivileged({
    context: {
      tenant: { clientId: '9', telegramUserId: '7001' },
      actor: { telegramUserId: '9001' },
      project: { id: '7' }
    },
    productKey: 'custom',
    action: 'approve_specification',
    payload: { requestId: '12' }
  }), /could not be verified/);
  assert.equal(pool.queries, 1);
});


test('service exposes internal dispatch but keeps payments webhook closed while Payments is contract-only', async () => {
  const service = createProductEngineService({ pool: createPool() });
  await assert.rejects(service.dispatchInternal({
    productKey: 'payments',
    action: 'process_webhook',
    payload: { rawBody: '{}', headers: {} }
  }), /not enabled for internal runtime execution/);
});
