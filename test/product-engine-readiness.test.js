'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { defineProductEngine } = require('../product-engine-contract');
const { isProductEngineRuntimeReady } = require('../product-engine-readiness');

function definition(overrides = {}) {
  return {
    productKey: 'store',
    displayName: 'Store',
    implementationStatus: 'implemented',
    acceptanceEvidence: ['test.product-engine.store.checkout'],
    customerFlows: ['browse_products'],
    customerActions: ['browse_products'],
    actionDescriptions: { browse_products: 'عرض المنتجات المتاحة.' },
    requiredIntegrations: ['tenant_scoped_catalog', 'inventory_reservation'],
    safetyRules: ['tenant isolation'],
    ...overrides
  };
}

test('implemented engine definitions require explicit stable acceptance evidence', () => {
  assert.throws(() => defineProductEngine(definition({ acceptanceEvidence: [] })), /acceptance test evidence/);
  assert.throws(() => defineProductEngine(definition({ acceptanceEvidence: ['bad id'] })), /stable test identifiers/);
  const engine = defineProductEngine(definition());
  assert.equal(engine.implementationStatus, 'implemented');
  assert.deepEqual(engine.acceptanceEvidence, ['test.product-engine.store.checkout']);
  assert.equal(Object.isFrozen(engine.acceptanceEvidence), true);
});

test('contract-only definitions cannot claim acceptance evidence', () => {
  assert.throws(() => defineProductEngine(definition({
    implementationStatus: 'contract_only',
    acceptanceEvidence: ['test.product-engine.store.checkout']
  })), /cannot claim runtime acceptance evidence/);
});

test('descriptive required integrations do not block an engine whose adapters are verified', () => {
  const engine = defineProductEngine(definition());
  const ready = {
    ...engine,
    unresolvedIntegrations: [],
    adapterReadiness: { ready: true, missing: [] }
  };
  assert.equal(isProductEngineRuntimeReady(ready), true);
});

test('unresolved adapter dependencies still block execution despite acceptance evidence', () => {
  const engine = defineProductEngine(definition());
  const blocked = {
    ...engine,
    unresolvedIntegrations: ['adapters.store.reserveStock'],
    adapterReadiness: {
      ready: false,
      missing: ['adapters.store.reserveStock']
    }
  };
  assert.equal(isProductEngineRuntimeReady(blocked), false);
});

test('missing acceptance, dependency, or integration metadata fails closed', () => {
  const engine = defineProductEngine(definition());
  const base = {
    ...engine,
    unresolvedIntegrations: [],
    adapterReadiness: { ready: true, missing: [] }
  };
  assert.equal(isProductEngineRuntimeReady({ ...base, acceptanceEvidence: [] }), false);
  assert.equal(isProductEngineRuntimeReady({ ...base, requiredIntegrations: undefined }), false);
  assert.equal(isProductEngineRuntimeReady({ ...base, unresolvedIntegrations: undefined }), false);
  assert.equal(isProductEngineRuntimeReady({
    ...base, adapterReadiness: { ready: false, missing: ['adapter'] }
  }), false);
});
