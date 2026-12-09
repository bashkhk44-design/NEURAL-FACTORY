'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { generateText } = require('../ai-router');

const ENV_KEYS = [
  'GEMINI_API_KEY', 'AI_ENABLE_GROQ_FREE', 'GROQ_API_KEY',
  'AI_ENABLE_OPENROUTER', 'OPENROUTER_API_KEY', 'AI_BUDGET_MAX_OUTPUT_TOKENS'
];

function withEnv(values, fn) {
  const previous = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
  for (const key of ENV_KEYS) delete process.env[key];
  Object.assign(process.env, values);
  return Promise.resolve().then(fn).finally(() => {
    for (const key of ENV_KEYS) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  });
}

test('AI Router reserves before dispatch and records provider-reported token usage', async () => {
  await withEnv({
    AI_ENABLE_GROQ_FREE: 'true',
    GROQ_API_KEY: 'test-groq-key',
    AI_BUDGET_MAX_OUTPUT_TOKENS: '12000'
  }, async () => {
    const originalFetch = global.fetch;
    const calls = [];
    global.fetch = async () => ({
      ok: true,
      async text() {
        return JSON.stringify({
          choices: [{ message: { content: 'generated answer' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 41, completion_tokens: 9 }
        });
      }
    });

    const service = {
      async reserve(args) {
        calls.push(['reserve', args]);
        return {
          requestId: args.requestId,
          projectId: String(args.projectId),
          clientId: 3,
          provider: args.provider,
          model: args.model,
          stage: args.stage,
          inputTokens: 2,
          pricing: null,
          budgetEnabled: false
        };
      },
      async settle(reservation, args) {
        calls.push(['settle', reservation, args]);
      },
      async recordFailure(reservation) {
        calls.push(['failure', reservation]);
      }
    };

    try {
      const result = await generateText({
        systemInstruction: 'system',
        input: 'hello',
        stage: 'build',
        usageContext: { projectId: 7 },
        usageBudgetService: service
      });
      assert.equal(result.text, 'generated answer');
      assert.equal(result.provider, 'groq');
      assert.equal(calls[0][0], 'reserve');
      assert.match(calls[0][1].input, /system/);
      assert.match(calls[0][1].input, /hello/);
      assert.equal(calls[1][0], 'settle');
      assert.deepEqual(calls[1][2].usage, { prompt_tokens: 41, completion_tokens: 9 });
      assert.equal(calls[1][2].outcome, 'success');
    } finally {
      global.fetch = originalFetch;
    }
  });
});

test('AI Router never sends a provider request when budget reservation rejects it', async () => {
  await withEnv({
    AI_ENABLE_GROQ_FREE: 'true',
    GROQ_API_KEY: 'test-groq-key'
  }, async () => {
    const originalFetch = global.fetch;
    let dispatched = false;
    global.fetch = async () => {
      dispatched = true;
      throw new Error('provider should not be called');
    };
    const service = {
      async reserve() {
        const error = new Error('budget exceeded');
        error.code = 'AI_BUDGET_EXCEEDED';
        throw error;
      }
    };

    try {
      await assert.rejects(
        generateText({
          systemInstruction: 'system',
          input: 'hello',
          usageContext: { projectId: 7 },
          usageBudgetService: service
        }),
        error => error.code === 'AI_BUDGET_EXCEEDED'
      );
      assert.equal(dispatched, false);
    } finally {
      global.fetch = originalFetch;
    }
  });
});

test('AI Router stops fallback after an unpriced provider failure under an enabled project budget', async () => {
  await withEnv({
    AI_ENABLE_GROQ_FREE: 'true',
    GROQ_API_KEY: 'test-groq-key',
    AI_ENABLE_OPENROUTER: 'true',
    OPENROUTER_API_KEY: 'test-openrouter-key'
  }, async () => {
    const originalFetch = global.fetch;
    let dispatches = 0;
    global.fetch = async () => {
      dispatches++;
      return { ok: false, status: 503, async text() { return '{"error":{"message":"temporary failure"}}'; } };
    };
    const service = {
      async reserve(args) {
        return {
          requestId: args.requestId,
          projectId: String(args.projectId),
          clientId: 3,
          provider: args.provider,
          model: args.model,
          stage: args.stage,
          inputTokens: 2,
          pricing: { inputPerMillionUsd: 1, outputPerMillionUsd: 1 },
          budgetEnabled: true
        };
      },
      async recordFailure() {}
    };

    try {
      await assert.rejects(
        generateText({
          systemInstruction: 'system',
          input: 'hello',
          usageContext: { projectId: 7 },
          usageBudgetService: service
        }),
        error => error.code === 'AI_BUDGET_USAGE_UNRESOLVED'
      );
      assert.equal(dispatches, 1);
    } finally {
      global.fetch = originalFetch;
    }
  });
});

test('AI Router does not fall back after a successful provider response fails usage settlement', async () => {
  await withEnv({
    AI_ENABLE_GROQ_FREE: 'true',
    GROQ_API_KEY: 'test-groq-key',
    AI_ENABLE_OPENROUTER: 'true',
    OPENROUTER_API_KEY: 'test-openrouter-key'
  }, async () => {
    const originalFetch = global.fetch;
    let dispatches = 0;
    let failureRecorded = false;
    global.fetch = async () => {
      dispatches++;
      return {
        ok: true,
        async text() {
          return JSON.stringify({
            choices: [{ message: { content: 'answer' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 5, completion_tokens: 2 }
          });
        }
      };
    };
    const service = {
      async reserve(args) {
        return {
          requestId: args.requestId, projectId: String(args.projectId), clientId: 3,
          provider: args.provider, model: args.model, stage: args.stage,
          inputTokens: 2, pricing: null, budgetEnabled: false
        };
      },
      async settle() { throw new Error('ledger unavailable'); },
      async recordFailure() { failureRecorded = true; }
    };

    try {
      await assert.rejects(
        generateText({
          systemInstruction: 'system', input: 'hello',
          usageContext: { projectId: 7 }, usageBudgetService: service
        }),
        error => error.code === 'AI_USAGE_ACCOUNTING_FAILED'
      );
      assert.equal(dispatches, 1);
      assert.equal(failureRecorded, true);
    } finally {
      global.fetch = originalFetch;
    }
  });
});
