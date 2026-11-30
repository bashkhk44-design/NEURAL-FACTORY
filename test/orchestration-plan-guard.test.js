'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createOrchestrationSpecFingerprint } = require('../approved-orchestration-plan');
const {
  isApprovedCustomBuildPlan,
  requireApprovedCustomBuildPlan
} = require('../orchestration-plan-guard');

function safePlan(overrides = {}) {
  return {
    mode: 'dry_run',
    route: 'existing_custom_project_pipeline',
    approvalState: 'customer_approved',
    requiresCustomerApproval: false,
    dispatchAllowed: false,
    sideEffects: [],
    missingRequirements: [],
    sourceFingerprint: createOrchestrationSpecFingerprint({}),
    ...overrides
  };
}

test('accepts only an approved dry-run custom-build plan with no side effects', () => {
  assert.equal(isApprovedCustomBuildPlan(safePlan()), true);
  assert.equal(requireApprovedCustomBuildPlan(safePlan()).route, 'existing_custom_project_pipeline');
});

for (const [name, overrides] of [
  ['missing plan', null],
  ['wrong route', { route: 'ready_product_capabilities' }],
  ['requirements missing', { missingRequirements: ['payment method'] }],
  ['approval pending', { approvalState: 'awaiting_customer_approval', requiresCustomerApproval: true }],
  ['dispatch enabled', { dispatchAllowed: true }],
  ['side effects declared', { sideEffects: ['provider_call'] }],
  ['wrong mode', { mode: 'execute' }]
]) {
  test('rejects ' + name, () => {
    const plan = overrides === null ? null : safePlan(overrides);
    assert.equal(isApprovedCustomBuildPlan(plan), false);
    assert.throws(() => requireApprovedCustomBuildPlan(plan), error =>
      error.code === 'ORCHESTRATION_PLAN_REQUIRED'
    );
  });
}
