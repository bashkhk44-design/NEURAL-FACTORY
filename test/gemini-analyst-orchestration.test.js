'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { analyzeProject } = require('../gemini-analyst');

const adapter = {
  listCapabilities: () => [
    { capabilityKey: 'product.store.browse_products', accessScope: 'customer', readiness: 'blocked' }
  ],
  planSelection: ({ requestedCapabilityKeys }) => ({
    selected: [],
    blocked: requestedCapabilityKeys.map(capabilityKey => ({
      capabilityKey,
      readiness: 'blocked'
    })),
    unknown: []
  })
};

test('post-approval analyst consumes saved orchestration metadata without changing analyst readiness', async () => {
  let generatedInput;
  const result = await analyzeProject({
    project: {
      project_id: 17,
      project_name: 'متجر تجريبي',
      business_type: 'store',
      first_name: 'عميل',
      spec: {
        description: 'متجر إلكتروني',
        features: 'عرض المنتجات',
        orchestrationAnalysis: {
          summary: 'متجر يعرض المنتجات',
          requestedCapabilityKeys: ['product.store.browse_products'],
          missingRequirements: [],
          requiresCustomBuild: false
        }
      }
    },
    orchestrationOptions: { enabled: true, capabilityAdapter: adapter },
    generateTextImpl: async ({ input }) => {
      generatedInput = JSON.parse(input);
      return {
        text: JSON.stringify({
          summary: 'متجر يعرض المنتجات.',
          confirmedRequirements: [
            { sourceField: 'description', statement: 'متجر إلكتروني.' }
          ],
          modules: ['كتالوج المنتجات'],
          rolesAndPermissions: ['العميل يتصفح المنتجات'],
          conversationFlows: ['عرض المنتجات'],
          dataRequirements: ['بيانات المنتجات'],
          integrations: ['لا يوجد تكامل خارجي مؤكد'],
          securityControls: ['عزل بيانات المشروع'],
          risks: [],
          acceptanceTests: [
            { scenario: 'فتح كتالوج المنتجات', expected: 'تظهر منتجات المتجر' }
          ],
          openQuestions: []
        }),
        model: 'test-model',
        provider: 'test-provider'
      };
    }
  });

  assert.ok(generatedInput.approvedOrchestrationPlan);
  assert.deepEqual(
    generatedInput.approvedOrchestrationPlan.blockedCapabilities,
    ['product.store.browse_products']
  );
  assert.equal(generatedInput.approvedOrchestrationPlan.dispatchAllowed, false);
  assert.match(generatedInput.orchestrationContext, /تخطيط فقط/);
  assert.equal(result.readiness, 'ready_for_design');
  assert.equal(result.orchestrationPlan.blockedCapabilities[0], 'product.store.browse_products');
  assert.equal(result.orchestrationPlan.dispatchAllowed, false);
});


test('direct pipeline analyst redacts legacy secrets before provider input and returned analysis', async () => {
  const secret = 'sk_test_12345678901234567890';
  let captured;
  const result = await analyzeProject({
    project: {
      project_id: 18,
      project_name: 'متجر',
      business_type: 'store',
      spec: {
        description: 'متجر apiKey=' + secret,
        features: 'عرض المنتجات'
      }
    },
    generateTextImpl: async request => {
      captured = JSON.parse(request.input);
      return {
        text: JSON.stringify({
          summary: 'تم تحليل المشروع مع ' + secret,
          confirmedRequirements: [{ sourceField: 'description', statement: 'متجر.' }],
          modules: ['كتالوج المنتجات'],
          rolesAndPermissions: ['العميل يتصفح المنتجات'],
          conversationFlows: ['عرض المنتجات'],
          dataRequirements: ['بيانات المنتجات'],
          integrations: ['لا يوجد تكامل خارجي مؤكد'],
          securityControls: ['عزل بيانات المشروع'],
          risks: [],
          acceptanceTests: [{ scenario: 'عرض المنتجات', expected: 'تظهر المنتجات' }],
          openQuestions: []
        }),
        model: 'test-model',
        provider: 'test-provider'
      };
    }
  });
  assert.doesNotMatch(JSON.stringify(captured), /sk_test_12345678901234567890/);
  assert.doesNotMatch(JSON.stringify(result), /sk_test_12345678901234567890/);
  assert.match(captured.specification.description, /REDACTED/);
});
