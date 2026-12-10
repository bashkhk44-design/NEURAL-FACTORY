'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createCustomerProjectEstimate, computeCriticalPath } = require('../customer-project-estimate');

const completeInput = {
  currency: 'USD',
  expectedCostItems: ['labor:Developer', 'ai:gemini:gemini-3.8-flash:analysis', 'infrastructure:Staging compute'],
  requirements: {
    confirmed: ['Telegram customer intake', 'Owner approval'],
    missing: [],
    unsupported: ['Custom analytics dashboard']
  },
  workPlan: [
    { id: 'analysis', title: 'Analysis', dependsOn: [], durationDays: { min: 1, max: 2 } },
    { id: 'build', title: 'Build', dependsOn: ['analysis'], durationDays: { min: 2, max: 4 } },
    { id: 'qa', title: 'QA', dependsOn: ['build'], durationDays: { min: 1, max: 1 } }
  ],
  labor: [{
    role: 'Developer',
    payer: 'factory',
    hours: { min: 10, max: 12, certainty: 'confirmed' },
    hourlyRate: {
      amountPerHour: { min: 20, max: 30 },
      currency: 'USD', certainty: 'confirmed',
      source: 'Factory-approved internal rate card',
      verifiedAt: '2026-12-10T00:00:00Z'
    }
  }],
  aiUsage: [{
    provider: 'gemini', model: 'gemini-3.8-flash', stage: 'analysis',
    inputTokens: { min: 1000000, max: 2000000, certainty: 'estimated' },
    outputTokens: { min: 100000, max: 200000, certainty: 'estimated' },
    pricing: {
      inputPerMillion: { min: 1, max: 2 },
      outputPerMillion: { min: 3, max: 4 },
      currency: 'USD', certainty: 'estimated',
      source: 'Illustrative test fixture only'
    }
  }],
  infrastructure: [{
    service: 'Staging compute',
    payer: 'customer',
    quantity: { min: 1, max: 1, certainty: 'confirmed' },
    periods: { min: 2, max: 3, certainty: 'confirmed' },
    unitPrice: {
      amount: { min: 5, max: 10 },
      currency: 'USD', certainty: 'estimated',
      source: 'Illustrative test fixture only'
    }
  }],
  contingency: { percent: 10, rationale: 'Unresolved integration and rework allowance.' },
  risks: ['Third-party API limits may affect delivery.'],
  assumptions: ['The customer supplies approved content and branding.']
};

test('estimate calculates dependency critical path and separates confirmed from estimated costs', () => {
  const estimate = createCustomerProjectEstimate(completeInput);
  assert.equal(estimate.status, 'ready_for_customer_review');
  assert.deepEqual(estimate.duration, { min: 4, max: 7, unit: 'days', method: 'critical_path' });
  assert.deepEqual(estimate.costs.confirmed, { min: 200, max: 360 });
  assert.deepEqual(estimate.costs.estimated, { min: 32.43, max: 74.28 });
  assert.deepEqual(estimate.costs.total, { min: 232.43, max: 434.28, currency: 'USD' });
  assert.deepEqual(estimate.costs.byPayer.factory, { min: 222.43, max: 404.28, currency: 'USD' });
  assert.deepEqual(estimate.costs.byPayer.customer, { min: 10, max: 30, currency: 'USD' });
  assert.equal(estimate.approval.required, true);
  assert.equal(estimate.customerApprovalAllowed, true);
  assert.equal(estimate.approval.state, 'awaiting_customer_approval');
  assert.equal(estimate.approval.executionAllowed, false);
});

test('duplicate labor roles are rejected even when one entry has no price', () => {
  assert.throws(() => createCustomerProjectEstimate({
    ...completeInput,
    labor: [
      ...completeInput.labor,
      { role: ' developer ', payer: 'factory', hours: { min: 1, max: 2 } }
    ]
  }), /duplicate labor role/);
});

test('duplicate AI provider/model/stage combinations are rejected', () => {
  assert.throws(() => createCustomerProjectEstimate({
    ...completeInput,
    aiUsage: [
      ...completeInput.aiUsage,
      { ...completeInput.aiUsage[0], provider: 'GEMINI' }
    ]
  }), /duplicate AI provider\/model\/stage/);
});

test('duplicate infrastructure service names are rejected even when one entry has no price', () => {
  assert.throws(() => createCustomerProjectEstimate({
    ...completeInput,
    infrastructure: [
      ...completeInput.infrastructure,
      { service: ' staging   compute ', payer: 'customer', quantity: { min: 1, max: 1 } }
    ]
  }), /duplicate infrastructure service/);
});

test('missing pricing or requirements makes the estimate incomplete and never invents a cost', () => {
  const input = {
    ...completeInput,
    expectedCostItems: ['labor:Developer', 'ai:gemini:gemini-3.8-flash:analysis', 'infrastructure:Production database'],
    requirements: { ...completeInput.requirements, missing: ['Payment provider choice'] },
    infrastructure: [{ service: 'Production database', payer: 'customer', quantity: { min: 1, max: 1 } }]
  };
  const estimate = createCustomerProjectEstimate(input);
  assert.equal(estimate.status, 'needs_inputs');
  assert.deepEqual(estimate.costs.missingCostItems, ['infrastructure:Production database']);
  assert.deepEqual(estimate.costs.total, { min: 221.43, max: 401.28, currency: 'USD' });
  assert.deepEqual(estimate.costs.byPayer.factory, { min: 221.43, max: 401.28, currency: 'USD' });
  assert.deepEqual(estimate.costs.byPayer.customer, { min: 0, max: 0, currency: 'USD' });
  assert.deepEqual(estimate.scope.missingRequirements, ['Payment provider choice']);
  assert.equal(estimate.customerApprovalAllowed, false);
  assert.equal(estimate.approval.state, 'needs_inputs');
  assert.equal(estimate.approval.executionAllowed, false);
});

test('critical path supports parallel tasks and rejects cycles or unknown dependencies', () => {
  assert.deepEqual(computeCriticalPath([
    { id: 'a', durationDays: { min: 1, max: 2 }, dependsOn: [] },
    { id: 'b', durationDays: { min: 3, max: 4 }, dependsOn: [] },
    { id: 'c', durationDays: { min: 1, max: 1 }, dependsOn: ['a', 'b'] }
  ]), { min: 4, max: 5, unit: 'days', method: 'critical_path' });
  assert.throws(() => computeCriticalPath([
    { id: 'a', durationDays: { min: 1, max: 1 }, dependsOn: ['b'] },
    { id: 'b', durationDays: { min: 1, max: 1 }, dependsOn: ['a'] }
  ]), /dependency cycle/);
  assert.throws(() => computeCriticalPath([
    { id: 'a', durationDays: { min: 1, max: 1 }, dependsOn: ['missing'] }
  ]), /unknown task/);
});

test('confirmed prices require verification metadata and mixed currencies are rejected', () => {
  const input = {
    currency: 'USD',
    expectedCostItems: ['labor:Developer'],
    workPlan: [{ id: 'a', durationDays: { min: 1, max: 1 }, dependsOn: [] }],
    labor: [{
      role: 'Developer', payer: 'factory', hours: { min: 1, max: 1 },
      hourlyRate: { amountPerHour: { min: 1, max: 1 }, currency: 'USD',
        certainty: 'confirmed', source: 'Rate card' }
    }]
  };
  assert.throws(() => createCustomerProjectEstimate(input), /verifiedAt/);
  assert.throws(() => createCustomerProjectEstimate({
    ...input,
    labor: [{ ...input.labor[0], hourlyRate: {
      ...input.labor[0].hourlyRate, verifiedAt: '2026-12-10T00:00:00Z', currency: 'TRY'
    }}]
  }), /currency must match/);
});

test('non-zero contingency requires a rationale and all estimates remain approval-gated', () => {
  assert.throws(() => createCustomerProjectEstimate({
    ...completeInput, contingency: { percent: 10, rationale: '' }
  }), /contingency rationale/);
  const estimate = createCustomerProjectEstimate(completeInput);
  assert.equal(estimate.approval.state, 'awaiting_customer_approval');
  assert.equal(estimate.approval.executionAllowed, false);
});


test('ready estimate integrates with the existing versioned customer-approval persistence contract', async () => {
  const estimate = createCustomerProjectEstimate(completeInput);
  assert.equal(estimate.status, 'ready_for_customer_review');
  assert.equal(estimate.customerApprovalAllowed, true);
  assert.equal(estimate.approval.executionAllowed, false);

  const Module = require('node:module');
  const path = require('node:path');
  const target = path.resolve(__dirname, '../project-customer-estimates.js');
  const previous = require.cache[target];
  const calls = [];
  const client = {
    async query(sql) {
      calls.push(sql);
      if (sql.includes('SELECT p.id')) return { rows: [{ id: 7 }], rowCount: 1 };
      if (sql.includes('SELECT COALESCE(MAX(estimate_version)')) return { rows: [{ next_version: 1 }], rowCount: 1 };
      if (/INSERT INTO project_customer_estimates/.test(sql)) return { rows: [{ id: 71, status: 'pending_customer' }], rowCount: 1 };
      return { rows: [], rowCount: 1 };
    },
    release() { calls.push('RELEASE'); }
  };
  const pool = { async connect() { return client; } };
  const originalLoad = Module._load;
  delete require.cache[target];
  Module._load = function(request, parent, isMain) {
    if (request === './db') return { pool };
    if (request === './project-authorization') return { assertAuthorizedManager() {} };
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    const store = require(target);
    const saved = await store.saveProjectCustomerEstimate({
      projectId: 7, specVersion: 3, estimate, adminTelegramId: '123'
    });
    assert.equal(saved.id, 71);
    assert.ok(calls.some(sql => /INSERT INTO project_customer_estimates/.test(sql)));
    assert.ok(calls.includes('COMMIT'));
    assert.equal(estimate.approval.executionAllowed, false);
  } finally {
    Module._load = originalLoad;
    delete require.cache[target];
    if (previous) require.cache[target] = previous;
  }
});


test('Telegram analysis adapter builds the auditable estimate and renders payer-separated totals', () => {
  const { createCustomerProjectEstimateFromAnalysis, renderCustomerProjectEstimate } =
    require('../customer-project-estimate');
  const analysis = {
    orchestrationPlan: { mode: 'dry_run', dispatchAllowed: false },
    structured: {
      summary: 'منصة خدمة للعملاء',
      confirmedRequirements: [{ statement: 'استقبال طلبات العملاء' }],
      blockingQuestions: []
    }
  };
  const estimate = createCustomerProjectEstimateFromAnalysis({
    analysis,
    estimateInputs: completeInput
  });
  assert.equal(estimate.status, 'ready_for_customer_review');
  assert.equal(estimate.scope.confirmedRequirements[0], 'استقبال طلبات العملاء');
  assert.equal(estimate.resources.aiProviders[0].payer, 'factory');
  assert.equal(estimate.costs.pricedItems.find(item => item.category === 'ai').payer, 'factory');
  assert.equal(estimate.approval.executionAllowed, false);
  const rendered = renderCustomerProjectEstimate(estimate);
  assert.match(rendered, /حصة المصنع:/);
  assert.match(rendered, /حصة العميل:/);
  assert.match(rendered, /gemini:gemini-3.8-flash:analysis \[ai\] — factory:/);
  assert.match(rendered, /تفويض التنفيذ: غير مسموح/);
});

test('Telegram analysis adapter blocks customer approval while high-priority analysis questions remain', () => {
  const { createCustomerProjectEstimateFromAnalysis } = require('../customer-project-estimate');
  const estimate = createCustomerProjectEstimateFromAnalysis({
    analysis: {
      orchestrationPlan: { mode: 'dry_run', dispatchAllowed: false },
      structured: {
        confirmedRequirements: [{ statement: 'عرض المنتجات' }],
        blockingQuestions: [{ priority: 'high', question: 'ما بوابة الدفع المطلوبة؟' }]
      }
    },
    estimateInputs: completeInput
  });
  assert.equal(estimate.status, 'needs_inputs');
  assert.equal(estimate.customerApprovalAllowed, false);
  assert.ok(estimate.scope.missingRequirements.includes('ما بوابة الدفع المطلوبة؟'));
  assert.equal(estimate.approval.executionAllowed, false);
});

test('Telegram analysis adapter rejects an orchestration plan that could dispatch execution', () => {
  const { createCustomerProjectEstimateFromAnalysis } = require('../customer-project-estimate');
  assert.throws(() => createCustomerProjectEstimateFromAnalysis({
    analysis: {
      orchestrationPlan: { mode: 'live', dispatchAllowed: true },
      structured: { confirmedRequirements: [{ statement: 'عرض المنتجات' }] }
    },
    estimateInputs: completeInput
  }), /planning-only/);
});
