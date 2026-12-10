'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createCustomerEstimate, createCustomerEstimateFromAnalysis, renderCustomerEstimate } = require('../customer-estimate');
const { createApprovedOrchestrationPlan } = require('../approved-orchestration-plan');
const { normalizeProjectAnalysis } = require('../project-analysis-contract');

const base = {
  scopeSummary: 'Customer booking portal',
  confirmedRequirements: ['Customer can reserve a slot'],
  phases: [
    { name: 'Discovery', minDays: 1, maxDays: 2, basis: 'confirmed' },
    { name: 'Build and test', minDays: 4, maxDays: 7, basis: 'estimated', dependencies: ['Discovery'] }
  ],
  costItems: [
    { id: 'labor', label: 'Implementation', category: 'labor', basis: 'estimated', unit: 'hour', quantity: 20, unitCostUsd: 15, evidence: 'Internal planning estimate', confidence: 'medium' },
    { id: 'hosting', label: 'Hosting', category: 'infrastructure', basis: 'confirmed', unit: 'month', quantity: 1, unitCostUsd: 8, evidence: 'Current provider quote' }
  ],
  contingencyPercent: 10,
  costCoverage: {
    requiredCategories: [
      { category: 'labor', source: 'project resource plan', evidence: 'Labor is in the approved delivery scope' },
      { category: 'infrastructure', source: 'hosting review', evidence: 'Hosting is required for this project' }
    ],
    assessments: [
      { category: 'labor', status: 'priced', evidence: 'Implementation cost line included' },
      { category: 'infrastructure', status: 'priced', evidence: 'Hosting quote cost line included' }
    ]
  }
};

test('builds a transparent estimate with separated confirmed and estimated amounts', () => {
  const estimate = createCustomerEstimate({ ...base, assumptions: ['توسعة مستقبلية'], exclusions: ['رسوم بوابة الدفع'] });
  assert.equal(estimate.status, 'ready_for_customer_review');
  assert.equal(estimate.customerApprovalAllowed, true);
  assert.equal(estimate.costs.confirmedUsd, 8);
  assert.equal(estimate.costs.estimatedUsd, 300);
  assert.equal(estimate.costs.subtotalUsd, 308);
  assert.equal(estimate.costs.contingencyUsd, 30.8);
  assert.equal(estimate.costs.totalUsd, 338.8);
  assert.deepEqual(estimate.duration, { minDays: 5, maxDays: 9, basis: 'estimated', schedulingAssumption: 'sequential' });
  const report = renderCustomerEstimate(estimate);
  assert.match(report, /338.80/);
  assert.match(report, /Implementation/);
  assert.match(report, /Internal planning estimate/);
  assert.match(report, /Discovery: 1–2 يوم/);
  assert.match(report, /الافتراضات:/);
  assert.match(report, /توسعة مستقبلية/);
  assert.match(report, /ما لا يشمله التقدير:/);
  assert.match(report, /رسوم بوابة الدفع/);
  assert.ok(report.split('\\n').length > 1);
});

test('blocks customer approval when critical questions or unpriced items remain', () => {
  const estimate = createCustomerEstimate({ ...base, unresolvedCriticalQuestions: 1, unpricedItems: ['Payment provider fee'] });
  assert.equal(estimate.status, 'needs_inputs');
  assert.equal(estimate.customerApprovalAllowed, false);
});

test('blocks approval when there are no delivery phases', () => {
  const estimate = createCustomerEstimate({ ...base, phases: [] });
  assert.equal(estimate.status, 'needs_inputs');
  assert.equal(estimate.duration, null);
});

test('rejects malformed cost lines and negative amounts', () => {
  assert.throws(() => createCustomerEstimate({
    ...base,
    costItems: [{ label: 'Unknown', category: 'x', basis: 'confirmed', unit: 'month', quantity: -1, unitCostUsd: 2, evidence: 'quote' }]
  }), /non-negative/);
  assert.throws(() => createCustomerEstimate({
    ...base,
    costItems: [{ label: 'Missing evidence', category: 'x', basis: 'estimated', unit: 'month', quantity: 1, unitCostUsd: 2 }]
  }), /evidence/);
});

test('calculates AI token usage only from supplied provider/model rates', () => {
  const estimate = createCustomerEstimate({
    ...base,
    aiUsage: [{
      provider: 'groq', model: 'example-model', inputTokens: 1000000, outputTokens: 500000,
      inputPerMillionUsd: 1, outputPerMillionUsd: 2, pricingBasis: 'estimated',
      evidence: 'Configured estimate rate'
    }]
  });
  const ai = estimate.costs.items.find(item => item.category === 'ai_usage');
  assert.equal(ai.totalUsd, 2);
  assert.equal(ai.basis, 'estimated');
});

test('rejects an empty cost breakdown even when caller claims coverage is complete', () => {
  const estimate = createCustomerEstimate({ ...base, costItems: [] });
  assert.equal(estimate.status, 'needs_inputs');
  assert.equal(estimate.customerApprovalAllowed, false);
});

test('requires explicit complete cost coverage before customer approval', () => {
  const estimate = createCustomerEstimate({ ...base, costCoverage: { requiredCategories: [], assessments: [] } });
  assert.equal(estimate.status, 'needs_inputs');
  assert.equal(estimate.customerApprovalAllowed, false);
});

test('leaves AI provider prices explicitly unpriced when rates are absent', () => {
  const estimate = createCustomerEstimate({
    ...base,
    aiUsage: [{ provider: 'groq', model: 'unpriced-model', inputTokens: 100, outputTokens: 50 }]
  });
  assert.equal(estimate.customerApprovalAllowed, false);
  assert.deepEqual(estimate.unpricedItems, ['AI usage price: groq/unpriced-model']);
});

test('rejects unsupported contingency and inverted duration ranges', () => {
  assert.throws(() => createCustomerEstimate({ ...base, contingencyPercent: 51 }), /cannot exceed/);
  assert.throws(() => createCustomerEstimate({
    ...base, phases: [{ name: 'Build', minDays: 5, maxDays: 2 }]
  }), /cannot be below/);
});

test('does not invent AI or infrastructure prices when no cost line is supplied', () => {
  const estimate = createCustomerEstimate({
    scopeSummary: 'Unknown provider costs',
    phases: [{ name: 'Discovery', minDays: 1, maxDays: 2 }],
    unpricedItems: ['AI provider pricing', 'Database plan pricing']
  });
  assert.equal(estimate.costs.totalUsd, 0);
  assert.equal(estimate.customerApprovalAllowed, false);
  assert.equal(estimate.unpricedItems.length, 2);
});



function buildRealAnalysis({ summary, questionPriority } = {}) {
  const spec = {
    description: summary || 'متجر إلكتروني لعرض المنتجات',
    orchestrationAnalysis: {
      summary: summary || 'متجر إلكتروني لعرض المنتجات',
      requestedCapabilityKeys: ['product.store.browse_products'],
      missingRequirements: [],
      requiresCustomBuild: false
    }
  };
  const structured = normalizeProjectAnalysis({
    summary: summary || 'متجر إلكتروني لعرض المنتجات',
    confirmedRequirements: [{ sourceField: 'description', statement: 'عرض المنتجات للعميل' }],
    modules: ['catalog'],
    rolesAndPermissions: ['customer'],
    conversationFlows: ['browse products'],
    dataRequirements: ['products'],
    integrations: ['none'],
    securityControls: ['tenant isolation'],
    risks: [],
    acceptanceTests: [{ scenario: 'Browse products', expected: 'Products are listed' }],
    openQuestions: questionPriority ? [{
      priority: questionPriority,
      question: 'ما آلية الدفع؟',
      reason: 'تحديد مزود الدفع'
    }] : []
  }, spec);
  return {
    orchestrationPlan: createApprovedOrchestrationPlan(spec, { enabled: true }),
    structured
  };
}

test('derives customer estimate from normalized project analysis and a real approved orchestration plan', () => {
  const analysis = buildRealAnalysis({});
  assert.equal(analysis.orchestrationPlan.mode, 'dry_run');
  assert.equal(analysis.orchestrationPlan.dispatchAllowed, false);
  assert.equal(analysis.structured.readiness, 'ready_for_design');
  const estimate = createCustomerEstimateFromAnalysis({
    analysis,
    estimateInputs: {
      phases: [{ name: 'Build', minDays: 2, maxDays: 4, basis: 'estimated' }],
      costItems: [{
        label: 'Implementation', category: 'labor', basis: 'estimated',
        unit: 'project', quantity: 1, unitCostUsd: 100, evidence: 'Internal estimate'
      }],
      costCoverage: {
        requiredCategories: [{ category: 'labor', source: 'project resource plan', evidence: 'Labor is in confirmed scope' }],
        assessments: [{ category: 'labor', status: 'priced', evidence: 'Implementation cost line included' }]
      }
    }
  });
  assert.equal(estimate.scopeSummary, 'متجر إلكتروني لعرض المنتجات');
  assert.deepEqual(estimate.confirmedRequirements, ['عرض المنتجات للعميل']);
  assert.equal(estimate.customerApprovalAllowed, true);
});

test('normalized critical project questions override caller-supplied zero and block estimate approval', () => {
  const analysis = buildRealAnalysis({ summary: 'خدمة حجز', questionPriority: 'critical' });
  const estimate = createCustomerEstimateFromAnalysis({
    analysis,
    estimateInputs: {
      unresolvedCriticalQuestions: 0,
      phases: [{ name: 'Build', minDays: 1, maxDays: 2 }],
      costItems: [{
        label: 'Implementation', category: 'labor', basis: 'estimated',
        unit: 'project', quantity: 1, unitCostUsd: 100, evidence: 'Internal estimate'
      }],
      costCoverage: {
        requiredCategories: [{ category: 'labor', source: 'project resource plan', evidence: 'Labor is in confirmed scope' }],
        assessments: [{ category: 'labor', status: 'priced', evidence: 'Implementation cost line included' }]
      }
    }
  });
  assert.equal(analysis.structured.blockingQuestions.length, 1);
  assert.equal(estimate.unresolvedCriticalQuestions, 1);
  assert.equal(estimate.customerApprovalAllowed, false);
});

test('blocks customer review when the estimate has no confirmed scope and rejects malformed AI usage', () => {
  const estimate = createCustomerEstimate({ ...base, confirmedRequirements: [] });
  assert.equal(estimate.customerApprovalAllowed, false);
  assert.throws(() => createCustomerEstimate({ ...base, aiUsage: null }), /aiUsage must be an array/);
});

test('does not trust a caller boolean and requires evidence for every required cost category', () => {
  const estimate = createCustomerEstimate({ ...base, costCoverageComplete: true, costCoverage: undefined });
  assert.equal(estimate.costCoverageComplete, false);
  assert.equal(estimate.customerApprovalAllowed, false);
  assert.ok(estimate.costCoverage.missingCategories.includes('coverage assessment missing'));
});

test('blocks coverage when a required category is unassessed or has no matching cost line', () => {
  const estimate = createCustomerEstimate({
    ...base,
    costCoverage: {
      requiredCategories: [
        ...base.costCoverage.requiredCategories,
        { category: 'payment_fees', source: 'payment review', evidence: 'Payment method is in scope' }
      ],
      assessments: base.costCoverage.assessments
    }
  });
  assert.equal(estimate.costCoverageComplete, false);
  assert.equal(estimate.customerApprovalAllowed, false);
  assert.ok(estimate.costCoverage.missingCategories.some(item => item.startsWith('payment_fees:')));
});

test('accepts an evidence-backed not-applicable cost category', () => {
  const costCoverage = {
    requiredCategories: [
      ...base.costCoverage.requiredCategories,
      { category: 'sms', source: 'integration review', evidence: 'No SMS feature is in confirmed scope' }
    ],
    assessments: [
      ...base.costCoverage.assessments,
      { category: 'sms', status: 'not_applicable', evidence: 'No SMS notification requirement was confirmed' }
    ]
  };
  const estimate = createCustomerEstimate({ ...base, costCoverage });
  assert.equal(estimate.costCoverageComplete, true);
  assert.equal(estimate.customerApprovalAllowed, true);
});

test('rejects duplicate or unsupported cost coverage assessments', () => {
  assert.throws(() => createCustomerEstimate({
    ...base,
    costCoverage: {
      ...base.costCoverage,
      assessments: [...base.costCoverage.assessments, base.costCoverage.assessments[0]]
    }
  }), /unique/);
  assert.throws(() => createCustomerEstimate({
    ...base,
    costCoverage: {
      requiredCategories: [{ category: 'labor', source: 'review', evidence: 'scope' }],
      assessments: [{ category: 'labor', status: 'unknown', evidence: 'not supported' }]
    }
  }), /priced\/not_applicable/);
});

test('rejects coverage assessments outside the declared required category set', () => {
  assert.throws(() => createCustomerEstimate({
    ...base,
    costCoverage: {
      requiredCategories: [{ category: 'labor', source: 'review', evidence: 'Labor is in scope' }],
      assessments: [{ category: 'infrastructure', status: 'priced', evidence: 'Hosting quote' }]
    }
  }), /match required categories/);
});

test('bounds the number of cost coverage assessments', () => {
  assert.throws(() => createCustomerEstimate({
    ...base,
    costCoverage: {
      requiredCategories: [{ category: 'labor', source: 'review', evidence: 'Labor is in scope' }],
      assessments: Array.from({ length: 201 }, (_, index) => ({
        category: 'labor-' + index, status: 'not_applicable', evidence: 'Out of scope'
      }))
    }
  }), /Too many cost coverage assessments/);
});


test('renders the exact cost categories that still need assessment', () => {
  const estimate = createCustomerEstimate({
    ...base,
    costCoverage: {
      requiredCategories: [
        ...base.costCoverage.requiredCategories,
        { category: 'payment_fees', source: 'payment review', evidence: 'Payment processing is in scope' }
      ],
      assessments: base.costCoverage.assessments
    }
  });
  const report = renderCustomerEstimate(estimate);
  assert.match(report, /فئات التكلفة التي تحتاج استكمالاً:/);
  assert.match(report, /payment_fees: no assessment/);
  assert.equal(estimate.customerApprovalAllowed, false);
});

test('caps total normalized cost lines after adding priced AI usage', () => {
  const costItems = Array.from({ length: 200 }, (_, index) => ({
    label: 'Work item ' + index,
    category: 'labor',
    basis: 'estimated',
    unit: 'hour',
    quantity: 1,
    unitCostUsd: 1,
    evidence: 'Internal estimate'
  }));
  assert.throws(() => createCustomerEstimate({
    ...base,
    costItems,
    aiUsage: [{
      provider: 'groq',
      model: 'example-model',
      inputTokens: 1000,
      outputTokens: 1000,
      inputPerMillionUsd: 1,
      outputPerMillionUsd: 1,
      evidence: 'Configured rate'
    }]
  }), /Too many total cost items/);
});
