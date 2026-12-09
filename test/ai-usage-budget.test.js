'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  calculateCostUsd,
  createAiUsageBudgetService,
  estimateTokens,
  normalizeUsage,
  parseModelPricing
} = require('../ai-usage-budget');

function makePool({
  budget = { budget_usd: '10', reserved_usd: '0', enabled: true },
  spent = '0',
  unresolved = 0,
  expired = false
} = {}) {
  const calls = [];
  const client = {
    async query(sql, params = []) {
      calls.push({ sql, params });
      if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rows: [], rowCount: 0 };
      if (sql.includes('SELECT id, client_id FROM client_projects')) {
        return { rows: [{ id: 7, client_id: 3 }], rowCount: 1 };
      }
      if (sql.includes('SELECT budget_usd, reserved_usd, enabled')) {
        return { rows: budget ? [budget] : [], rowCount: budget ? 1 : 0 };
      }
      if (sql.includes('SELECT id') && sql.includes('expires_at <= NOW()')) {
        return { rows: expired ? [{ id: 1 }] : [], rowCount: expired ? 1 : 0 };
      }
      if (sql.includes('SELECT COALESCE(SUM(estimated_cost)')) {
        return { rows: [{ spent_usd: spent, unresolved_count: unresolved }], rowCount: 1 };
      }
      if (sql.includes('SELECT budget_usd, reserved_usd FROM project_ai_budgets')) {
        return { rows: budget ? [{ budget_usd: budget.budget_usd, reserved_usd: budget.reserved_usd }] : [], rowCount: budget ? 1 : 0 };
      }
      return { rows: [], rowCount: 1 };
    },
    release() {}
  };
  return { pool: { async connect() { return client; } }, calls };
}

function makeSettlementPool() {
  const state = {
    budget: { budget_usd: '0.003', reserved_usd: '0', enabled: true },
    spent: 0,
    reservation: null
  };
  const client = {
    async query(sql, params = []) {
      if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rows: [], rowCount: 0 };
      if (sql.includes('SELECT id, client_id FROM client_projects')) {
        return { rows: [{ id: 7, client_id: 3 }], rowCount: 1 };
      }
      if (sql.includes('SELECT budget_usd, reserved_usd, enabled')) {
        return { rows: [state.budget], rowCount: 1 };
      }
      if (sql.includes('expires_at <= NOW()')) return { rows: [], rowCount: 0 };
      if (sql.includes('SELECT COALESCE(SUM(estimated_cost)')) {
        return { rows: [{ spent_usd: String(state.spent), unresolved_count: 0 }], rowCount: 1 };
      }
      if (sql.includes('SELECT budget_usd, reserved_usd FROM project_ai_budgets')) {
        return { rows: [{ budget_usd: state.budget.budget_usd, reserved_usd: state.budget.reserved_usd }], rowCount: 1 };
      }
      if (sql.includes('UPDATE project_ai_budgets SET reserved_usd = reserved_usd +')) {
        state.budget.reserved_usd = String(Number(state.budget.reserved_usd) + Number(params[1]));
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes('INSERT INTO project_ai_budget_reservations')) {
        state.reservation = { id: 1, request_id: params[0], reserved_cost: params[5], status: 'reserved' };
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes('SELECT reserved_usd FROM project_ai_budgets')) {
        return { rows: [{ reserved_usd: state.budget.reserved_usd }], rowCount: 1 };
      }
      if (sql.includes('SELECT id, reserved_cost FROM project_ai_budget_reservations')) {
        const held = state.reservation?.request_id === params[0] && state.reservation.status === 'reserved'
          ? state.reservation : null;
        return { rows: held ? [held] : [], rowCount: held ? 1 : 0 };
      }
      if (sql.includes('UPDATE project_ai_budgets SET reserved_usd = GREATEST')) {
        state.budget.reserved_usd = String(Math.max(0, Number(state.budget.reserved_usd) - Number(params[1])));
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes("UPDATE project_ai_budget_reservations SET status = 'settled'")) {
        if (state.reservation) state.reservation.status = 'settled';
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes('INSERT INTO ai_usage')) {
        state.spent += Number(params[6]);
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 1 };
    },
    release() {}
  };
  return { pool: { async connect() { return client; } }, state };
}

const pricingEnv = {
  AI_BUDGET_MAX_OUTPUT_TOKENS: '1000',
  AI_MODEL_PRICING_JSON: '{"groq:test-model":{"inputPerMillionUsd":1,"outputPerMillionUsd":2}}'
};

test('AI input token estimate uses UTF-8 byte length as a conservative upper bound', () => {
  assert.equal(estimateTokens('123456'), 6);
  assert.equal(estimateTokens('مرحبا'), Buffer.byteLength('مرحبا', 'utf8'));
  assert.equal(estimateTokens('😀'), 4);
  assert.ok(estimateTokens('مرحبا') >= 5);
});

test('provider usage normalization handles supported provider field names and thought tokens', () => {
  assert.deepEqual(normalizeUsage({ prompt_tokens: 12, completion_tokens: 7 }), {
    inputTokens: 12, outputTokens: 7, source: 'provider'
  });
  assert.deepEqual(normalizeUsage({ promptTokenCount: 9, candidatesTokenCount: 4 }), {
    inputTokens: 9, outputTokens: 4, source: 'provider'
  });
  assert.deepEqual(normalizeUsage({ total_input_tokens: 20, total_output_tokens: 8, total_thought_tokens: 3 }), {
    inputTokens: 20, outputTokens: 11, source: 'provider'
  });
  assert.deepEqual(normalizeUsage({ totalInputTokens: 17, totalOutputTokens: 6, totalThoughtTokens: 2 }), {
    inputTokens: 17, outputTokens: 8, source: 'provider'
  });
  assert.equal(normalizeUsage({ prompt_tokens: 'bad', completion_tokens: 1 }), null);
});

test('model pricing requires explicit non-negative input and output rates', () => {
  assert.deepEqual(parseModelPricing({
    AI_MODEL_PRICING_JSON: '{"groq:test-model":{"inputPerMillionUsd":1,"outputPerMillionUsd":2}}'
  }), {
    'groq:test-model': { inputPerMillionUsd: 1, outputPerMillionUsd: 2 }
  });
  assert.throws(() => parseModelPricing({ AI_MODEL_PRICING_JSON: '{bad json' }), {
    code: 'AI_BUDGET_PRICING_INVALID'
  });
  assert.throws(() => parseModelPricing({
    AI_MODEL_PRICING_JSON: '{"groq:test-model":{"inputPerMillionUsd":-1,"outputPerMillionUsd":2}}'
  }), {
    code: 'AI_BUDGET_PRICING_INVALID'
  });
  assert.equal(calculateCostUsd({
    inputTokens: 1000000,
    outputTokens: 500000,
    pricing: { inputPerMillionUsd: 1, outputPerMillionUsd: 2 }
  }), 2);
});

test('enabled project budget rejects a request when provider/model pricing is absent', async () => {
  const mock = makePool();
  const service = createAiUsageBudgetService({
    pool: mock.pool,
    env: { AI_BUDGET_MAX_OUTPUT_TOKENS: '1000' }
  });

  await assert.rejects(
    service.reserve({
      projectId: 7, requestId: 'req-no-price', provider: 'groq',
      model: 'unknown-model', stage: 'build', input: 'hello'
    }),
    error => error.code === 'AI_BUDGET_PRICING_REQUIRED'
  );
  assert.equal(mock.calls.some(call => call.sql.includes('INSERT INTO project_ai_budget_reservations')), false);
  assert.equal(mock.calls.some(call => call.sql === 'ROLLBACK'), true);
});

test('enabled project budget reserves maximum configured request cost atomically before provider dispatch', async () => {
  const mock = makePool();
  const service = createAiUsageBudgetService({ pool: mock.pool, env: pricingEnv });

  const reservation = await service.reserve({
    projectId: 7, requestId: 'req-reserve', provider: 'groq',
    model: 'test-model', stage: 'build', input: '123456'
  });

  assert.equal(reservation.budgetEnabled, true);
  assert.equal(reservation.projectId, '7');
  assert.equal(reservation.inputTokens, 6);
  assert.equal(reservation.maxOutputTokens, 1000);
  assert.ok(reservation.reservedCost > 0);
  assert.equal(mock.calls.some(call => call.sql.includes('INSERT INTO project_ai_budget_reservations')), true);
  assert.equal(mock.calls.at(-1).sql, 'COMMIT');
});

test('enabled project budget blocks unresolved historical or failed provider usage', async () => {
  const mock = makePool({ unresolved: 1 });
  const service = createAiUsageBudgetService({ pool: mock.pool, env: pricingEnv });

  await assert.rejects(
    service.reserve({
      projectId: 7, requestId: 'req-unresolved', provider: 'groq',
      model: 'test-model', stage: 'build', input: 'hello'
    }),
    error => error.code === 'AI_BUDGET_USAGE_UNRESOLVED'
  );
});

test('expired reservations remain held and fail closed until reconciled', async () => {
  const mock = makePool({ expired: true });
  const service = createAiUsageBudgetService({ pool: mock.pool, env: pricingEnv });

  await assert.rejects(
    service.reserve({
      projectId: 7, requestId: 'req-after-expiry', provider: 'groq',
      model: 'test-model', stage: 'build', input: 'hello'
    }),
    error => error.code === 'AI_BUDGET_RESERVATION_EXPIRED'
  );
  assert.equal(mock.calls.some(call => call.sql.includes("SET status = 'released'")), false);
});

test('actual provider cost above reservation is recorded and blocks the next request', async () => {
  const mock = makeSettlementPool();
  const service = createAiUsageBudgetService({ pool: mock.pool, env: pricingEnv });
  const reservation = await service.reserve({
    projectId: 7, requestId: 'req-overrun', provider: 'groq',
    model: 'test-model', stage: 'build', input: 'x'
  });

  const settled = await service.settle(reservation, {
    usage: { prompt_tokens: 1, completion_tokens: 1000000 }
  });

  assert.equal(settled.costStatus, 'actual');
  assert.equal(settled.budgetOverrun, true);
  assert.ok(settled.estimatedCostUsd > Number(mock.state.budget.budget_usd));
  assert.equal(mock.state.spent, settled.estimatedCostUsd);
  assert.equal(Number(mock.state.budget.reserved_usd), 0);

  await assert.rejects(
    service.reserve({
      projectId: 7, requestId: 'req-after-overrun', provider: 'groq',
      model: 'test-model', stage: 'build', input: 'x'
    }),
    error => error.code === 'AI_BUDGET_EXCEEDED'
  );
});
