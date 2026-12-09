'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createCustomerEstimate, renderCustomerEstimate } = require('../customer-estimate');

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
  costCoverageComplete: true
};

test('builds a transparent estimate with separated confirmed and estimated amounts', () => {
  const estimate = createCustomerEstimate(base);
  assert.equal(estimate.status, 'ready_for_customer_review');
  assert.equal(estimate.customerApprovalAllowed, true);
  assert.equal(estimate.costs.confirmedUsd, 8);
  assert.equal(estimate.costs.estimatedUsd, 300);
  assert.equal(estimate.costs.subtotalUsd, 308);
  assert.equal(estimate.costs.contingencyUsd, 30.8);
  assert.equal(estimate.costs.totalUsd, 338.8);
  assert.deepEqual(estimate.duration, { minDays: 5, maxDays: 9, basis: 'estimated', schedulingAssumption: 'sequential' });
  assert.match(renderCustomerEstimate(estimate), /338.80/);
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

test('rejects an empty cost breakdown even when caller claims coverage is complete', () => {\n  const estimate = createCustomerEstimate({ ...base, costItems: [] });\n  assert.equal(estimate.status, 'needs_inputs');\n  assert.equal(estimate.customerApprovalAllowed, false);\n});\n\ntest('requires explicit complete cost coverage before customer approval', () => {
  const estimate = createCustomerEstimate({ ...base, costCoverageComplete: false });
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
