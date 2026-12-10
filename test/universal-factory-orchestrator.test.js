'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  FEATURE_FLAG,
  createUniversalFactoryOrchestrator
} = require('../universal-factory-orchestrator');
const { createUniversalCapabilityAdapter } = require('../universal-capability-adapter');

function adapter({ productKey = 'store', action = 'browse_products', accessScope = 'customer', ready = true } = {}) {
  const engine = {
    productKey,
    implementationStatus: 'implemented',
    customerActions: accessScope === 'customer' ? [action] : [],
    privilegedActions: accessScope === 'privileged' ? [action] : [],
    internalActions: accessScope === 'internal' ? [action] : [],
    actionDescriptions: { [action]: 'وصف وظيفي للاختبار.' },
    requiredIntegrations: [],
    acceptanceEvidence: ['test.capability.adapter']
  };
  return createUniversalCapabilityAdapter({
    engines: [engine],
    readiness: () => ready
  });
}

function analysis(requestedCapabilityKeys, overrides = {}) {
  return { requestedCapabilityKeys, missingRequirements: [], ...overrides };
}

test('universal orchestrator defaults off and produces a side-effect-free dry-run capability plan', () => {
  const orchestrator = createUniversalFactoryOrchestrator({ capabilityAdapter: adapter() });
  assert.equal(orchestrator.enabled, false);
  const plan = orchestrator.plan({
    analysis: analysis(['product.store.browse_products'], { summary: 'Online shop' })
  });
  assert.equal(plan.featureFlag, FEATURE_FLAG);
  assert.equal(plan.featureState, 'disabled');
  assert.equal(plan.mode, 'dry_run');
  assert.equal(plan.route, 'ready_product_capabilities');
  assert.deepEqual(plan.readyCapabilities, ['product.store.browse_products']);
  assert.deepEqual(plan.requestedCapabilityKeys, ['product.store.browse_products']);
  assert.equal(plan.requiresCustomerApproval, true);
  assert.equal(plan.specificationApprovalState, 'pending');
  assert.equal(plan.budgetApprovalState, 'not_assessed');
  assert.equal(plan.executionAuthorization, 'not_authorized');
  assert.equal(plan.dispatchAllowed, false);
  assert.deepEqual(plan.sideEffects, []);
});

test('enabled flag only enables dry-run planning and missing requirements still take priority', () => {
  const orchestrator = createUniversalFactoryOrchestrator({
    enabled: true, capabilityAdapter: adapter({ productKey: 'media', action: 'search_catalog' })
  });
  const plan = orchestrator.plan({
    analysis: analysis(['product.media.search_catalog'], { missingRequirements: ['territory'] }),
    customerApproved: true
  });
  assert.equal(plan.featureState, 'enabled_for_dry_run');
  assert.equal(plan.approvalState, 'customer_approved');
  assert.equal(plan.specificationApprovalState, 'approved');
  assert.equal(plan.budgetApprovalState, 'not_assessed');
  assert.equal(plan.executionAuthorization, 'not_authorized');
  assert.equal(plan.route, 'collect_requirements');
  assert.equal(plan.dispatchAllowed, false);
  assert.deepEqual(plan.sideEffects, []);
});

test('unready capability is blocked and request falls back to existing custom project pipeline', () => {
  const orchestrator = createUniversalFactoryOrchestrator({
    enabled: true, capabilityAdapter: adapter({ ready: false })
  });
  const plan = orchestrator.plan({ analysis: analysis(['product.store.browse_products']) });
  assert.equal(plan.route, 'existing_custom_project_pipeline');
  assert.deepEqual(plan.readyCapabilities, []);
  assert.deepEqual(plan.blockedCapabilities, ['product.store.browse_products']);
  assert.equal(plan.dispatchAllowed, false);
});

test('unknown capability keys are reported for capability-build planning and never dispatched', () => {
  const orchestrator = createUniversalFactoryOrchestrator({ enabled: true, capabilityAdapter: adapter() });
  const plan = orchestrator.plan({
    analysis: analysis(['product.games.play', 'product.unknown.run'])
  });
  assert.equal(plan.route, 'existing_custom_project_pipeline');
  assert.deepEqual(plan.unknownCandidates, ['product.games.play', 'product.unknown.run']);
  assert.equal(plan.requiresCapabilityBuild, true);
  assert.deepEqual(plan.readyCapabilities, []);
});

test('privileged and internal capability keys cannot be selected from customer intake', () => {
  for (const accessScope of ['privileged', 'internal']) {
    const key = 'product.store.manage_catalog';
    const orchestrator = createUniversalFactoryOrchestrator({
      enabled: true, capabilityAdapter: adapter({ action: 'manage_catalog', accessScope })
    });
    const plan = orchestrator.plan({ analysis: analysis([key]) });
    assert.deepEqual(plan.unknownCandidates, [key]);
    assert.deepEqual(plan.readyCapabilities, []);
    assert.equal(plan.dispatchAllowed, false);
  }
});

test('explicit custom-build requests use the existing project pipeline even when a capability is ready', () => {
  const orchestrator = createUniversalFactoryOrchestrator({ enabled: true, capabilityAdapter: adapter() });
  const plan = orchestrator.plan({
    analysis: analysis(['product.store.browse_products'], { requiresCustomBuild: true })
  });
  assert.equal(plan.route, 'existing_custom_project_pipeline');
  assert.deepEqual(plan.readyCapabilities, ['product.store.browse_products']);
  assert.equal(plan.dispatchAllowed, false);
});

test('planner rejects execution mode and invalid analyst payloads', () => {
  const orchestrator = createUniversalFactoryOrchestrator({ enabled: true, capabilityAdapter: adapter() });
  assert.throws(() => orchestrator.plan({ analysis: {}, dryRun: false }), /Only dry-run planning/);
  assert.throws(() => orchestrator.plan({ analysis: null }), /normalized analyst result/);
  assert.throws(() => createUniversalFactoryOrchestrator({ capabilityAdapter: {} }), /configuration is invalid/);
});


test('partially ready capability selections route unresolved actions to the build pipeline', () => {
  const engines = [
    {
      productKey: 'store', implementationStatus: 'implemented',
      customerActions: ['browse_products'], privilegedActions: [], internalActions: [],
      actionDescriptions: { browse_products: 'عرض المنتجات.' }, requiredIntegrations: [],
      acceptanceEvidence: ['test.store.browse']
    },
    {
      productKey: 'payments', implementationStatus: 'implemented',
      customerActions: ['create_payment'], privilegedActions: [], internalActions: [],
      actionDescriptions: { create_payment: 'إنشاء طلب دفع.' }, requiredIntegrations: [],
      acceptanceEvidence: ['test.payments.create']
    }
  ];
  const capabilityAdapter = createUniversalCapabilityAdapter({
    engines, readiness: engine => engine.productKey === 'store'
  });
  const orchestrator = createUniversalFactoryOrchestrator({ enabled: true, capabilityAdapter });
  const plan = orchestrator.plan({
    analysis: analysis(['product.store.browse_products', 'product.payments.create_payment'])
  });
  assert.deepEqual(plan.readyCapabilities, ['product.store.browse_products']);
  assert.deepEqual(plan.blockedCapabilities, ['product.payments.create_payment']);
  assert.equal(plan.route, 'existing_custom_project_pipeline');
});
