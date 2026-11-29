'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  designProject,
  buildOrchestrationDesignContext
} = require('../ai-designer');
const { createApprovedOrchestrationPlan } = require('../approved-orchestration-plan');

function validArtifact() {
  return {
    flows: [{
      id: 'browse_flow',
      title: 'عرض المنتجات',
      goal: 'تمكين العميل من استعراض المنتجات',
      requirementRefs: ['SPEC_DESCRIPTION', 'SPEC_FEATURES'],
      steps: [{
        id: 'show_products',
        actor: 'البوت',
        action: 'عرض المنتجات',
        response: 'إظهار المنتجات المتاحة',
        requirementRefs: ['SPEC_FEATURES']
      }]
    }],
    states: [
      { id: 'start', name: 'البداية', description: 'بدء المحادثة', requirementRefs: ['SPEC_DESCRIPTION'] },
      { id: 'products', name: 'المنتجات', description: 'عرض المنتجات', requirementRefs: ['SPEC_FEATURES'] }
    ],
    transitions: [{
      from: 'start',
      to: 'products',
      trigger: 'طلب عرض المنتجات',
      requirementRefs: ['SPEC_FEATURES']
    }],
    messages: [{
      id: 'welcome',
      when: 'عند بدء المحادثة',
      text: 'أهلاً بك',
      requirementRefs: ['SPEC_DESCRIPTION']
    }],
    buttons: [],
    errorStates: [],
    acceptanceTests: [{
      id: 'products_listed',
      scenario: 'يطلب العميل عرض المنتجات',
      expected: 'تظهر المنتجات المتاحة',
      requirementRefs: ['SPEC_FEATURES']
    }],
    openQuestions: []
  };
}

test('builds a bounded planning-only assessment and never trusts dispatch fields', () => {
  const context = buildOrchestrationDesignContext({
    route: 'ready_product_capabilities',
    approvalState: 'customer_approved',
    requestedCapabilityKeys: ['product.store.browse_products', 'product.store.browse_products', 7],
    readyCapabilities: ['product.store.browse_products'],
    blockedCapabilities: [],
    unknownCandidates: [],
    missingRequirements: [],
    requiresCapabilityBuild: false,
    dispatchAllowed: true,
    sideEffects: ['provider_call']
  });

  assert.equal(context.mode, 'dry_run');
  assert.equal(context.route, 'ready_product_capabilities');
  assert.equal(context.approvalState, 'customer_approved');
  assert.deepEqual(context.requestedCapabilityKeys, ['product.store.browse_products']);
  assert.equal(context.dispatchAllowed, false);
  assert.deepEqual(context.sideEffects, []);
  assert.equal(buildOrchestrationDesignContext(null), null);
});

test('passes the structured approved orchestration assessment separately to AI DESIGNER', async () => {
  let captured;
  const project = {
    project_id: 41,
    project_name: 'متجر تجريبي',
    business_type: 'store',
    spec_version: 3,
    spec: {
      description: 'متجر لبيع المنتجات',
      features: 'عرض المنتجات'
    }
  };
  const analysis = {
    text: 'تقرير المحلل مع تقييم تخطيطي.',
    orchestrationPlan: {
      route: 'existing_custom_project_pipeline',
      approvalState: 'customer_approved',
      requestedCapabilityKeys: ['product.store.browse_products', 'product.games.play'],
      readyCapabilities: [],
      blockedCapabilities: ['product.store.browse_products'],
      unknownCandidates: ['product.games.play'],
      missingRequirements: [],
      requiresCapabilityBuild: true,
      dispatchAllowed: false,
      sideEffects: []
    }
  };

  const result = await designProject({
    project,
    analysis,
    generateTextImpl: async request => {
      captured = request;
      return {
        text: JSON.stringify(validArtifact()),
        model: 'test-model',
        provider: 'test-provider'
      };
    }
  });

  const input = JSON.parse(captured.input);
  assert.deepEqual(input.approvedOrchestrationAssessment, {
    mode: 'dry_run',
    route: 'existing_custom_project_pipeline',
    approvalState: 'customer_approved',
    requestedCapabilityKeys: ['product.store.browse_products', 'product.games.play'],
    readyCapabilities: [],
    blockedCapabilities: ['product.store.browse_products'],
    unknownCandidates: ['product.games.play'],
    missingRequirements: [],
    requiresCapabilityBuild: true,
    dispatchAllowed: false,
    sideEffects: []
  });
  assert.match(captured.systemInstruction, /بيانات تخطيط منفصلة/);
  assert.match(captured.systemInstruction, /لا تستنتج ميزة أو تكاملاً/);
  assert.equal(result.artifact.specVersion, 3);
  assert.match(result.text, /لا يبدأ البناء قبل اعتماد التصميم/);
});

test('passes the real approved orchestration plan into designer context without changing its approval state', () => {
  const spec = {
    orchestrationAnalysis: {
      summary: 'متجر يعرض المنتجات',
      requestedCapabilityKeys: ['product.store.browse_products'],
      missingRequirements: [],
      requiresCustomBuild: false
    }
  };
  const realPlan = createApprovedOrchestrationPlan(spec, { enabled: true });
  assert.ok(realPlan);
  assert.equal(realPlan.approvalState, 'customer_approved');
  assert.equal(realPlan.mode, 'dry_run');
  assert.equal(realPlan.dispatchAllowed, false);

  const context = buildOrchestrationDesignContext(realPlan);
  assert.equal(context.approvalState, 'customer_approved');
  assert.equal(context.mode, 'dry_run');
  assert.equal(context.dispatchAllowed, false);
  assert.deepEqual(context.sideEffects, []);
  assert.deepEqual(context.requestedCapabilityKeys, ['product.store.browse_products']);
});

