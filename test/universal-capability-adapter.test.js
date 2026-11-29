'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { listProductEngines } = require('../product-engine-registry');
const { getConversationActionSchema, listConversationActionSchemas } = require('../product-engine-conversation-schemas');
const {
  CONTRACT_VERSION,
  createUniversalCapabilityAdapter
} = require('../universal-capability-adapter');

test('adapter exposes existing engine actions as versioned capability contracts', () => {
  const adapter = createUniversalCapabilityAdapter({
    engines: listProductEngines(),
    readiness: () => false
  });
  const capabilities = adapter.listCapabilities();

  assert.equal(capabilities.length, 49);
  assert.ok(capabilities.every(item => item.contractVersion === CONTRACT_VERSION));
  assert.ok(capabilities.some(item =>
    item.capabilityKey === 'product.store.browse_products' &&
    item.accessScope === 'customer'
  ));
  assert.ok(capabilities.some(item =>
    item.capabilityKey === 'product.custom.approve_specification' &&
    item.accessScope === 'privileged'
  ));
  assert.ok(capabilities.every(item =>
    item.readiness === 'blocked' && item.dispatchAllowed === false
  ));
});

test('contract-only engines remain blocked even if a readiness callback returns true', () => {
  const engine = {
    productKey: 'store',
    implementationStatus: 'contract_only',
    customerActions: ['browse_products'],
    privilegedActions: [],
    internalActions: [],
    requiredIntegrations: [],
    acceptanceEvidence: []
  };
  const adapter = createUniversalCapabilityAdapter({
    engines: [engine],
    readiness: () => true
  });
  const [capability] = adapter.listCapabilities();

  assert.equal(capability.readiness, 'blocked');
  assert.equal(capability.dispatchAllowed, false);
});

test('implemented engine actions are selectable only with positive runtime readiness', () => {
  const engine = {
    productKey: 'store',
    implementationStatus: 'implemented',
    customerActions: ['browse_products'],
    privilegedActions: [],
    internalActions: [],
    requiredIntegrations: ['catalog_source'],
    acceptanceEvidence: ['catalog.search.acceptance']
  };
  const adapter = createUniversalCapabilityAdapter({
    engines: [engine],
    readiness: () => true
  });
  const plan = adapter.planSelection({
    requestedCapabilityKeys: ['product.store.browse_products']
  });

  assert.equal(plan.selected.length, 1);
  assert.equal(plan.selected[0].readiness, 'ready');
  assert.equal(plan.dispatchAllowed, false);
  assert.deepEqual(plan.sideEffects, []);
});

test('selection reports blocked and unknown capabilities without dispatching', () => {
  const engine = {
    productKey: 'store',
    implementationStatus: 'implemented',
    customerActions: ['browse_products'],
    privilegedActions: [],
    internalActions: [],
    requiredIntegrations: ['catalog'],
    acceptanceEvidence: ['store.catalog.acceptance']
  };
  const adapter = createUniversalCapabilityAdapter({
    engines: [engine],
    readiness: () => false
  });
  const plan = adapter.planSelection({
    requestedCapabilityKeys: [
      'product.store.browse_products',
      'product.custom.generate_invoice'
    ]
  });

  assert.equal(plan.blocked.length, 1);
  assert.deepEqual(plan.unknown, ['product.custom.generate_invoice']);
  assert.equal(plan.requiresCapabilityBuild, true);
  assert.equal(plan.dispatchAllowed, false);
});

test('adapter rejects invalid engine lists and malformed capability requests', () => {
  assert.throws(() => createUniversalCapabilityAdapter({ engines: {} }), /array/);
  assert.throws(() => createUniversalCapabilityAdapter({
    engines: [{ productKey: 'store' }, { productKey: 'store' }]
  }), /duplicate/);

  const adapter = createUniversalCapabilityAdapter({ engines: [] });
  assert.throws(() => adapter.planSelection({ requestedCapabilityKeys: [''] }), /string array/);
});


test('semantic catalog reuses every customer conversation input schema and leaves outputs explicitly undefined', () => {
  const capabilities = createUniversalCapabilityAdapter({ readiness: () => false }).listCapabilities();
  const customer = capabilities.filter(item => item.accessScope === 'customer');
  const nonCustomer = capabilities.filter(item => item.accessScope !== 'customer');
  const schemas = listConversationActionSchemas();
  assert.ok(capabilities.every(item => typeof item.description === 'string' && item.description.length > 0));
  assert.equal(customer.length, schemas.length);
  for (const item of customer) {
    assert.deepEqual(item.inputSchema, getConversationActionSchema(item.productKey, item.action));
    assert.equal(item.inputSchemaStatus, 'defined');
    assert.equal(item.schemaStatus, 'input_defined_output_pending');
    assert.ok(item.outputContract);
    const projectionDefined = ['booking.search_availability', 'store.view_cart', 'payments.create_payment', 'store.create_payment', 'media.request_access', 'support.open_ticket', 'support.list_tickets', 'support.get_ticket', 'support.reply'].includes(
      item.productKey + '.' + item.action
    );
    assert.equal(item.outputContractStatus,
      projectionDefined ? 'customer_projection_defined' : 'observed_shape_projection_pending');
  }
  assert.ok(nonCustomer.every(item => item.inputSchema === null && item.inputSchemaStatus === 'not_defined'));
  assert.ok(nonCustomer.every(item => item.outputContract === null && item.outputContractStatus === 'not_applicable'));
  assert.ok(capabilities.every(item => item.outputSchema === null && item.outputSchemaStatus === 'not_defined'));
  assert.ok(capabilities.every(item => item.dispatchAllowed === false));
});

test('engine contract rejects missing or extra action descriptions', () => {
  const { defineProductEngine } = require('../product-engine-contract');
  const base = {
    productKey: 'catalog', displayName: 'Catalog', implementationStatus: 'contract_only',
    customerFlows: ['search'], customerActions: ['search'], privilegedActions: [], internalActions: [],
    requiredIntegrations: ['catalog_source'], safetyRules: ['tenant scoped']
  };
  assert.throws(() => defineProductEngine(base), /actionDescriptions/);
  assert.throws(() => defineProductEngine({ ...base, actionDescriptions: { search: 'Search', extra: 'Extra' } }), /match all declared actions/);
  assert.throws(() => defineProductEngine({ ...base, actionDescriptions: { search: '' } }), /non-empty string/);
});
