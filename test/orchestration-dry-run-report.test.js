'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createOrchestrationSpecFingerprint } = require('../approved-orchestration-plan');
const { createOrchestrationDryRunReport, renderOrchestrationDryRunReport } = require('../orchestration-dry-run-report');

function fixture(overrides = {}) {
  const spec = {
    projectName: 'متجر تجريبي',
    orchestrationAnalysis: { requestedCapabilityKeys: ['product.store.browse_products'] }
  };
  const plan = {
    mode: 'dry_run',
    route: 'existing_custom_project_pipeline',
    approvalState: 'customer_approved',
    dispatchAllowed: false,
    sideEffects: [],
    requestedCapabilityKeys: ['product.store.browse_products'],
    readyCapabilities: ['product.store.browse_products'],
    blockedCapabilities: [],
    unknownCandidates: [],
    missingRequirements: [],
    sourceFingerprint: createOrchestrationSpecFingerprint(spec),
    ...overrides
  };
  return { spec, plan };
}

test('dry-run report shows capability selection and all later stages as unexecuted', () => {
  const { spec, plan } = fixture();
  const report = createOrchestrationDryRunReport(plan, spec);

  assert.equal(report.mode, 'dry_run');
  assert.equal(report.status, 'planning_only');
  assert.deepEqual(report.capabilitySelection.selected, ['product.store.browse_products']);
  assert.equal(report.build.status, 'planned_not_started');
  assert.equal(report.build.started, false);
  assert.equal(report.testing.status, 'not_run');
  assert.equal(report.testing.started, false);
  assert.equal(report.delivery.status, 'not_ready');
  assert.equal(report.delivery.deploymentStarted, false);
  assert.equal(report.delivery.deployed, false);
  assert.equal(report.safety.dispatchAllowed, false);
  assert.equal(report.safety.externalCallsAllowed, false);
  assert.deepEqual(report.safety.sideEffects, []);
  const rendered = renderOrchestrationDryRunReport(report);
  assert.match(rendered, /خطة التشغيل التجريبية/);
  assert.match(rendered, /الاختبار: لم يُنفّذ/);
  assert.match(rendered, /التنفيذ والإرسال الخارجي: متوقفان/);
});

test('dry-run report distinguishes missing requirements and ready capabilities without dispatch', () => {
  const missing = fixture({
    route: 'collect_requirements',
    missingRequirements: ['طريقة الدفع']
  });
  const blocked = createOrchestrationDryRunReport(missing.plan, missing.spec);
  assert.equal(blocked.build.status, 'blocked_missing_requirements');

  const ready = fixture({ route: 'ready_product_capabilities' });
  const waiting = createOrchestrationDryRunReport(ready.plan, ready.spec);
  assert.equal(waiting.build.status, 'awaiting_capability_dispatch');
  assert.equal(waiting.safety.dispatchAllowed, false);
});

test('dry-run report rejects a stale plan fingerprint', () => {
  const { spec, plan } = fixture();
  const changedSpec = { ...spec, projectName: 'نسخة مختلفة' };
  assert.throws(
    () => createOrchestrationDryRunReport(plan, changedSpec),
    /does not match the current specification/
  );
});

test('dry-run report rejects dispatch-enabled or side-effecting plans', () => {
  const { spec, plan } = fixture({ dispatchAllowed: true });
  assert.throws(() => createOrchestrationDryRunReport(plan, spec), /safe, recognized/);

  const unsafe = fixture({ sideEffects: ['provider_call'] });
  assert.throws(() => createOrchestrationDryRunReport(unsafe.plan, unsafe.spec), /safe, recognized/);
});
