'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { listProductEngines } = require('../product-engine-registry');
const { getConversationActionSchema, listConversationActionSchemas } = require('../product-engine-conversation-schemas');
const { getActionOutputSchema } = require('../product-engine-output-schemas');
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

test('a separately accepted capability is selectable while sibling actions stay blocked', () => {
  const engine = {
    productKey: 'store',
    implementationStatus: 'contract_only',
    customerActions: ['browse_products', 'request_checkout_quote'],
    privilegedActions: [],
    internalActions: [],
    requiredIntegrations: ['catalog', 'inventory', 'payments'],
    acceptanceEvidence: [],
    capabilityReadiness: {
      browse_products: {
        ready: true,
        missing: [],
        acceptanceEvidence: ['test.store.telegram-postgres-acceptance']
      }
    }
  };
  const adapter = createUniversalCapabilityAdapter({ engines: [engine] });
  const plan = adapter.planSelection({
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


test('semantic catalog exposes strict customer output schemas and excludes non-customer schemas', () => {
  const capabilities = createUniversalCapabilityAdapter({ readiness: () => false }).listCapabilities();
  const customer = capabilities.filter(item => item.accessScope === 'customer');
  const nonCustomer = capabilities.filter(item => item.accessScope !== 'customer');
  const schemas = listConversationActionSchemas();
  assert.ok(capabilities.every(item => typeof item.description === 'string' && item.description.length > 0));
  assert.equal(customer.length, schemas.length);
  for (const item of customer) {
    assert.deepEqual(item.inputSchema, getConversationActionSchema(item.productKey, item.action));
    assert.equal(item.inputSchemaStatus, 'defined');
    assert.equal(item.schemaStatus, 'input_output_defined');
    assert.ok(item.outputContract);
    assert.deepEqual(item.outputSchema, getActionOutputSchema(item.productKey, item.action));
    assert.equal(item.outputSchemaStatus, 'defined');
    const projectionDefined = ['booking.search_availability', 'store.view_cart', 'payments.create_payment', 'store.create_payment', 'media.request_access', 'support.open_ticket', 'support.list_tickets', 'support.get_ticket', 'support.reply', 'media.search_catalog', 'media.view_details', 'media.request_provider_options', 'media.approve_provider_option', 'topups.browse_offers', 'topups.request_quote', 'topups.confirm_order', 'topups.track_order', 'topups.request_refund', 'store.browse_products', 'store.add_to_cart', 'store.remove_from_cart', 'store.request_checkout_quote', 'store.confirm_checkout', 'store.cancel_order', 'store.track_order', 'restaurant.browse_menu', 'restaurant.request_order_quote', 'restaurant.confirm_order', 'restaurant.track_order', 'restaurant.cancel_order', 'booking.request_reservation', 'booking.confirm_reservation', 'booking.reconcile_reservation', 'booking.cancel_reservation', 'services.submit_request', 'services.request_quote', 'services.confirm_quote', 'services.track_request', 'services.accept_delivery', 'support.escalate', 'support.close_ticket', 'payments.reconcile_payment', 'custom.submit_requirements', 'custom.update_requirements', 'custom.submit_specification'].includes(
      item.productKey + '.' + item.action
    );
    assert.equal(item.outputContractStatus,
      projectionDefined ? 'customer_projection_defined' : 'observed_shape_projection_pending');
  }
  assert.ok(nonCustomer.every(item => item.inputSchema === null && item.inputSchemaStatus === 'not_defined'));
  assert.ok(nonCustomer.every(item => item.outputContract === null && item.outputContractStatus === 'not_applicable'));
  assert.ok(nonCustomer.every(item => item.outputSchema === null && item.outputSchemaStatus === 'not_defined'));
  assert.ok(customer.every(item => item.outputSchema !== null && item.outputSchemaStatus === 'defined'));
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
