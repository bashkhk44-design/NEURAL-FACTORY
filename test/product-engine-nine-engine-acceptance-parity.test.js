'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { listProductEngines } = require('../product-engine-registry');
const { PRODUCT_KEYS } = require('../product-engine-workflow-handlers');
const { PRODUCT_ENGINE_DEPENDENCY_CONTRACTS } = require('../product-engine-adapter-contracts');
const { createProductEngineService } = require('../product-engine-service');

const EXPECTED_PRODUCT_KEYS = Object.freeze([
  'media', 'topups', 'store', 'restaurant', 'booking',
  'services', 'support', 'payments', 'custom'
]);

function createReadOnlyPool() {
  const calls = { query: 0, connect: 0 };
  return {
    calls,
    async query() {
      calls.query += 1;
      throw new Error('Readiness gate must reject before database access.');
    },
    async connect() {
      calls.connect += 1;
      throw new Error('Readiness gate must reject before opening a transaction.');
    }
  };
}

test('nine-engine registry, workflow handlers and adapter contracts stay in exact parity', () => {
  const engines = listProductEngines();
  const registryKeys = engines.map(engine => engine.productKey);

  assert.deepEqual(registryKeys, EXPECTED_PRODUCT_KEYS);
  assert.deepEqual(PRODUCT_KEYS, EXPECTED_PRODUCT_KEYS);
  assert.deepEqual(Object.keys(PRODUCT_ENGINE_DEPENDENCY_CONTRACTS), EXPECTED_PRODUCT_KEYS);
  assert.equal(new Set(registryKeys).size, EXPECTED_PRODUCT_KEYS.length);

  for (const engine of engines) {
    assert.equal(engine.implementationStatus, 'contract_only', engine.productKey);
    assert.deepEqual(engine.acceptanceEvidence, [], engine.productKey);
  }
});

test('all nine engines report adapter readiness without being promoted to runtime-ready', () => {
  const pool = createReadOnlyPool();
  const service = createProductEngineService({
    pool,
    authorizeOwner: async () => true,
    authorizeStaff: async () => true
  });

  assert.deepEqual(service.productKeys, EXPECTED_PRODUCT_KEYS);
  assert.equal(service.engineReadiness.length, EXPECTED_PRODUCT_KEYS.length);

  for (const readiness of service.engineReadiness) {
    assert.equal(readiness.implementationStatus, 'contract_only', readiness.productKey);
    assert.equal(readiness.adapterReadiness.ready, true, readiness.productKey);
    assert.deepEqual(readiness.adapterReadiness.missing, [], readiness.productKey);
    assert.deepEqual(readiness.unresolvedIntegrations, [], readiness.productKey);
    assert.equal(readiness.ready, false, readiness.productKey);
    assert.deepEqual(readiness.acceptanceEvidence, [], readiness.productKey);
  }

  assert.deepEqual(pool.calls, { query: 0, connect: 0 });
});

test('customer dispatch is fail-closed for every engine before any database access', async () => {
  const pool = createReadOnlyPool();
  const service = createProductEngineService({
    pool,
    authorizeOwner: async () => true,
    authorizeStaff: async () => true
  });
  const engines = listProductEngines();

  for (const engine of engines) {
    await assert.rejects(
      service.dispatch({
        clientTelegramUserId: '7001',
        projectId: '41',
        productKey: engine.productKey,
        action: engine.customerActions[0],
        payload: {}
      }),
      /not enabled for runtime execution/,
      engine.productKey + ' must remain blocked until runtime acceptance is proven'
    );
  }

  assert.deepEqual(pool.calls, { query: 0, connect: 0 });
});
