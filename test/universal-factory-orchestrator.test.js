'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  FEATURE_FLAG,
  createUniversalFactoryOrchestrator
} = require('../universal-factory-orchestrator');

function engine(productKey, ready) {
  return { productKey, ready };
}

test('universal orchestrator defaults off and produces a side-effect-free dry-run plan', () => {
  const orchestrator = createUniversalFactoryOrchestrator({
    engines: [engine('store', true)],
    readiness: item => item.ready
  });
  assert.equal(orchestrator.enabled, false);
  const plan = orchestrator.plan({ analysis: { capabilityCandidates: ['store'], summary: 'Online shop' } });
  assert.equal(plan.featureFlag, FEATURE_FLAG);
  assert.equal(plan.featureState, 'disabled');
  assert.equal(plan.mode, 'dry_run');
  assert.equal(plan.route, 'ready_product_capabilities');
  assert.deepEqual(plan.readyCapabilities, ['store']);
  assert.equal(plan.requiresCustomerApproval, true);
  assert.equal(plan.dispatchAllowed, false);
  assert.deepEqual(plan.sideEffects, []);
});

test('enabled flag only enables dry-run planning and never dispatches', () => {
  const orchestrator = createUniversalFactoryOrchestrator({
    enabled: true, engines: [engine('media', true)], readiness: item => item.ready
  });
  const plan = orchestrator.plan({
    analysis: { capabilityCandidates: ['media'], missingRequirements: ['territory'] },
    customerApproved: true
  });
  assert.equal(plan.featureState, 'enabled_for_dry_run');
  assert.equal(plan.approvalState, 'customer_approved');
  assert.equal(plan.route, 'collect_requirements');
  assert.equal(plan.dispatchAllowed, false);
  assert.deepEqual(plan.sideEffects, []);
});

test('unready capability is blocked and request falls back to existing custom project pipeline', () => {
  const orchestrator = createUniversalFactoryOrchestrator({
    enabled: true, engines: [engine('payments', false)], readiness: item => item.ready
  });
  const plan = orchestrator.plan({ analysis: { capabilityCandidates: ['payments'] } });
  assert.equal(plan.route, 'existing_custom_project_pipeline');
  assert.deepEqual(plan.readyCapabilities, []);
  assert.deepEqual(plan.blockedCapabilities, ['payments']);
  assert.equal(plan.dispatchAllowed, false);
});

test('unknown candidates are reported and never dispatched as engines', () => {
  const orchestrator = createUniversalFactoryOrchestrator({
    enabled: true, engines: [engine('store', true)], readiness: item => item.ready
  });
  const plan = orchestrator.plan({ analysis: { capabilityCandidates: ['games', 'made_up'] } });
  assert.equal(plan.route, 'existing_custom_project_pipeline');
  assert.deepEqual(plan.unknownCandidates, ['games', 'made_up']);
  assert.deepEqual(plan.readyCapabilities, []);
});

test('explicit custom-build requests route to existing pipeline without treating custom engine as ready', () => {
  const orchestrator = createUniversalFactoryOrchestrator({
    enabled: true, engines: [engine('custom', false)], readiness: item => item.ready
  });
  const plan = orchestrator.plan({
    analysis: { capabilityCandidates: ['custom'], requiresCustomBuild: true }
  });
  assert.equal(plan.route, 'existing_custom_project_pipeline');
  assert.deepEqual(plan.blockedCapabilities, ['custom']);
  assert.equal(plan.dispatchAllowed, false);
});

test('planner accepts canonical engineReadiness snapshots from the composed product-engine service', () => {
  const orchestrator = createUniversalFactoryOrchestrator({
    enabled: true,
    engines: [{ productKey: 'store', ready: true, missing: [] }]
  });
  const plan = orchestrator.plan({ analysis: { capabilityCandidates: ['store'] } });
  assert.deepEqual(plan.readyCapabilities, ['store']);
  assert.deepEqual(plan.blockedCapabilities, []);
});

test('planner rejects execution mode and invalid analyst payloads', () => {
  const orchestrator = createUniversalFactoryOrchestrator({ enabled: true, engines: [], readiness: () => false });
  assert.throws(() => orchestrator.plan({ analysis: {}, dryRun: false }), /Only dry-run planning/);
  assert.throws(() => orchestrator.plan({ analysis: null }), /normalized analyst result/);
});

test('planner rejects duplicate or unknown engine registry definitions', () => {
  assert.throws(() => createUniversalFactoryOrchestrator({
    engines: [engine('store', true), engine('store', true)]
  }), /unknown or duplicate/);
  assert.throws(() => createUniversalFactoryOrchestrator({ engines: [engine('games', true)] }),
    /unknown or duplicate/);
});
