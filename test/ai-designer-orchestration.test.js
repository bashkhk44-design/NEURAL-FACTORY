'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  designProject,
  buildOrchestrationDesignContext
} = require('../ai-designer');
const { createApprovedOrchestrationPlan } = require('../approved-orchestration-plan');
const { normalizeIntakeResult } = require('../ai-intake');
const { analyzeProject } = require('../gemini-analyst');
const { createUniversalFactoryOrchestrator } = require('../universal-factory-orchestrator');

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
    projectArchitecture: {
      hostingPlacement: 'split',
      componentHosts: [
        { component: 'telegram_bot', placement: 'factory' },
        { component: 'website', placement: 'customer' },
        { component: 'database', placement: 'customer' }
      ],
      accountOwner: 'customer',
      dataOwner: 'customer',
      secretsOwner: 'customer',
      operationsOwner: 'factory operations',
      supportOwner: 'factory support',
      monitoringOwner: 'factory monitoring',
      backupOwner: 'customer backup',
      rollbackOwner: 'customer',
      adminSurface: 'telegram_only',
      adminReason: 'Telegram is sufficient for this project.'
    },
    requiredComponents: ['telegram_bot', 'website', 'database'],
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
  assert.equal(context.approvalState, 'approved');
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
    approvalState: 'approved',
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

test('normalizes the real engine customer_approved state to the designer approved contract', () => {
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
  assert.equal(context.approvalState, 'approved');
  assert.equal(buildOrchestrationDesignContext({ approvalState: 'awaiting_customer_approval' }).approvalState, 'unknown');
  assert.equal(context.mode, 'dry_run');
  assert.equal(context.dispatchAllowed, false);
  assert.deepEqual(context.sideEffects, []);
  assert.deepEqual(context.requestedCapabilityKeys, ['product.store.browse_products']);
});


test('customer journey integrates intake, requirements analysis, pending approval, approval plan, and design', async () => {
  const intake = normalizeIntakeResult({
    assistant_message: 'اكتمل جمع المتطلبات، راجع الملخص قبل الاعتماد.',
    summary: 'متجر إلكتروني لعرض المنتجات',
    capability_candidates: ['product.store.browse_products'],
    requires_custom_build: false,
    fields: {
      description: 'متجر إلكتروني لعرض المنتجات.',
      features: 'عرض المنتجات المتاحة للعميل.',
      buttons: 'المحادثة نصية بالكامل دون أزرار.'
    },
    missing_items: [],
    ready_for_review: true
  });

  assert.equal(intake.readyForReview, true);
  assert.deepEqual(intake.orchestrationAnalysis.requestedCapabilityKeys, [
    'product.store.browse_products'
  ]);

  const spec = {
    ...intake.data,
    orchestrationAnalysis: intake.orchestrationAnalysis
  };
  const orchestrator = createUniversalFactoryOrchestrator({ enabled: true });
  const pendingPlan = orchestrator.plan({
    analysis: intake.orchestrationAnalysis,
    customerApproved: false,
    dryRun: true
  });
  assert.equal(pendingPlan.approvalState, 'awaiting_customer_approval');
  assert.equal(pendingPlan.requiresCustomerApproval, true);
  assert.equal(pendingPlan.dispatchAllowed, false);

  const project = {
    project_id: 901,
    project_name: 'متجر تجريبي',
    business_type: 'store',
    first_name: 'عميل',
    spec_version: 1,
    spec
  };
  const analysis = await analyzeProject({
    project,
    orchestrationOptions: { enabled: true },
    generateTextImpl: async () => ({
      text: JSON.stringify({
        summary: 'متجر إلكتروني يعرض المنتجات.',
        confirmedRequirements: [
          { sourceField: 'description', statement: 'متجر إلكتروني لعرض المنتجات.' },
          { sourceField: 'features', statement: 'عرض المنتجات المتاحة للعميل.' }
        ],
        modules: ['كتالوج المنتجات'],
        rolesAndPermissions: ['العميل يستعرض المنتجات'],
        conversationFlows: ['استعراض المنتجات'],
        dataRequirements: ['بيانات المنتجات'],
        integrations: ['لا يوجد تكامل خارجي مؤكد'],
        securityControls: ['عزل بيانات المشروع'],
        risks: [],
        acceptanceTests: [
          { scenario: 'يطلب العميل عرض المنتجات', expected: 'تظهر المنتجات المتاحة' }
        ],
        openQuestions: []
      }),
      model: 'test-model',
      provider: 'test-provider'
    })
  });

  assert.equal(analysis.orchestrationPlan.approvalState, 'customer_approved');
  assert.equal(analysis.orchestrationPlan.mode, 'dry_run');
  assert.equal(analysis.orchestrationPlan.dispatchAllowed, false);
  assert.deepEqual(analysis.orchestrationPlan.sideEffects, []);

  const designPayload = validArtifact();
  designPayload.flows[0].requirementRefs.push('SPEC_BUTTONS');
  let designerInput;
  const design = await designProject({
    project,
    analysis,
    generateTextImpl: async request => {
      designerInput = JSON.parse(request.input);
      return {
        text: JSON.stringify(designPayload),
        model: 'test-model',
        provider: 'test-provider'
      };
    }
  });

  assert.equal(designerInput.approvedOrchestrationAssessment.approvalState, 'approved');
  assert.equal(designerInput.approvedOrchestrationAssessment.dispatchAllowed, false);
  assert.deepEqual(designerInput.approvedOrchestrationAssessment.sideEffects, []);
  assert.equal(design.artifact.specVersion, 1);
});


test('direct designer boundary redacts legacy secrets from requirements, analyst report, and provider result', async () => {
  const secret = 'sk_test_12345678901234567890';
  const project = {
    project_id: 42,
    project_name: 'متجر',
    business_type: 'store',
    spec_version: 3,
    spec: {
      description: 'متجر apiKey=' + secret,
      features: 'عرض المنتجات'
    }
  };
  let captured;
  const rawArtifact = validArtifact();
  rawArtifact.openQuestions = ['لا تستخدم token=' + secret];
  const result = await designProject({
    project,
    analysis: { text: 'تقرير قديم يحتوي ' + secret, orchestrationPlan: null },
    generateTextImpl: async request => {
      captured = JSON.parse(request.input);
      return { text: JSON.stringify(rawArtifact), model: 'test-model', provider: 'test-provider' };
    }
  });
  assert.doesNotMatch(JSON.stringify(captured), /sk_test_12345678901234567890/);
  assert.doesNotMatch(JSON.stringify(result), /sk_test_12345678901234567890/);
  assert.match(captured.approvedRequirements[0].approvedText, /REDACTED/);
});
