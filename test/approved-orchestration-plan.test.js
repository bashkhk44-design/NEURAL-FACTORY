'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  createApprovedOrchestrationPlan,
  renderApprovedOrchestrationPlan
} = require('../approved-orchestration-plan');

function capabilityAdapter(readinessByKey = {}) {
  const capabilities = [
    { capabilityKey: 'product.store.browse_products', accessScope: 'customer', readiness: readinessByKey.ready || 'blocked' },
    { capabilityKey: 'product.store.create_order', accessScope: 'customer', readiness: readinessByKey.blocked || 'blocked' },
    { capabilityKey: 'platform.admin.manage', accessScope: 'internal', readiness: 'ready' }
  ];
  return {
    listCapabilities: () => capabilities,
    planSelection: ({ requestedCapabilityKeys }) => {
      const selected = [];
      const blocked = [];
      const unknown = [];
      for (const key of requestedCapabilityKeys) {
        const item = capabilities.find(candidate => candidate.capabilityKey === key);
        if (!item) unknown.push(key);
        else if (item.readiness === 'ready') selected.push(item);
        else blocked.push(item);
      }
      return { selected, blocked, unknown };
    }
  };
}

test('approved orchestration plan consumes saved customer routing metadata in dry-run mode', () => {
  const plan = createApprovedOrchestrationPlan({
    orchestrationAnalysis: {
      summary: 'متجر',
      requestedCapabilityKeys: ['product.store.browse_products'],
      missingRequirements: [],
      requiresCustomBuild: false
    }
  }, { enabled: true, capabilityAdapter: capabilityAdapter({ ready: 'ready' }) });

  assert.equal(plan.featureState, 'enabled_for_dry_run');
  assert.equal(plan.approvalState, 'customer_approved');
  assert.equal(plan.specificationApprovalState, 'approved');
  assert.equal(plan.budgetApprovalState, 'not_assessed');
  assert.equal(plan.executionAuthorization, 'not_authorized');
  assert.deepEqual(plan.readyCapabilities, ['product.store.browse_products']);
  assert.deepEqual(plan.blockedCapabilities, []);
  assert.equal(plan.dispatchAllowed, false);
  assert.deepEqual(plan.sideEffects, []);
});

test('approved plan fingerprint is deterministic and changes when approved spec changes', () => {
  const firstSpec = {
    description: 'متجر',
    orchestrationAnalysis: {
      requestedCapabilityKeys: ['product.store.browse_products'],
      missingRequirements: [],
      requiresCustomBuild: true
    }
  };
  const reorderedSpec = {
    orchestrationAnalysis: {
      requiresCustomBuild: true,
      missingRequirements: [],
      requestedCapabilityKeys: ['product.store.browse_products']
    },
    description: 'متجر'
  };
  const changedSpec = { ...firstSpec, description: 'متجر مختلف' };
  const first = createApprovedOrchestrationPlan(firstSpec);
  const reordered = createApprovedOrchestrationPlan(reorderedSpec);
  const changed = createApprovedOrchestrationPlan(changedSpec);

  assert.match(first.sourceFingerprint, /^[a-f0-9]{64}$/);
  assert.equal(first.sourceFingerprint, reordered.sourceFingerprint);
  assert.notEqual(first.sourceFingerprint, changed.sourceFingerprint);
});

test('blocked and unknown capabilities remain distinct and never authorize dispatch', () => {
  const plan = createApprovedOrchestrationPlan({
    orchestrationAnalysis: {
      requestedCapabilityKeys: ['product.store.create_order', 'product.store.custom_checkout'],
      missingRequirements: [],
      requiresCustomBuild: false
    }
  }, { capabilityAdapter: capabilityAdapter() });

  assert.deepEqual(plan.readyCapabilities, []);
  assert.deepEqual(plan.blockedCapabilities, ['product.store.create_order']);
  assert.deepEqual(plan.unknownCandidates, ['product.store.custom_checkout']);
  assert.equal(plan.route, 'existing_custom_project_pipeline');
  assert.equal(plan.dispatchAllowed, false);
});

test('internal capabilities are excluded from customer selection', () => {
  const plan = createApprovedOrchestrationPlan({
    orchestrationAnalysis: {
      requestedCapabilityKeys: ['platform.admin.manage'],
      missingRequirements: [],
      requiresCustomBuild: false
    }
  }, { capabilityAdapter: capabilityAdapter() });

  assert.deepEqual(plan.readyCapabilities, []);
  assert.deepEqual(plan.blockedCapabilities, []);
  assert.deepEqual(plan.unknownCandidates, ['platform.admin.manage']);
  assert.equal(plan.dispatchAllowed, false);
});

test('missing saved orchestration metadata returns null without changing analyst readiness', () => {
  assert.equal(createApprovedOrchestrationPlan({ description: 'مشروع' }), null);
});

test('rendered report explicitly labels planning as non-executable', () => {
  const plan = createApprovedOrchestrationPlan({
    orchestrationAnalysis: {
      requestedCapabilityKeys: [],
      missingRequirements: [],
      requiresCustomBuild: true
    }
  }, { capabilityAdapter: capabilityAdapter() });
  const report = renderApprovedOrchestrationPlan(plan);
  assert.match(report, /تخطيط فقط/);
  assert.match(report, /حالة اعتماد المواصفات: معتمدة/);
  assert.match(report, /حالة اعتماد الميزانية: لم تُقيّم بعد/);
  assert.match(report, /تفويض التنفيذ: غير مصرّح/);
  assert.match(report, /السماح بالتنفيذ: لا/);
});
