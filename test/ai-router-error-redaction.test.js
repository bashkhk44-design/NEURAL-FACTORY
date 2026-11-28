'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { generateText } = require('../ai-router');

test('AI provider response bodies are not exposed in logs or aggregate errors', async () => {
  const keys = ['GEMINI_API_KEY', 'AI_ENABLE_GROQ_FREE', 'GROQ_API_KEY', 'AI_ENABLE_OPENROUTER', 'OPENROUTER_API_KEY'];
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  const originalFetch = global.fetch;
  const originalError = console.error;
  const logs = [];

  try {
    delete process.env.GEMINI_API_KEY;
    process.env.AI_ENABLE_GROQ_FREE = 'true';
    process.env.GROQ_API_KEY = 'test-provider-key';
    delete process.env.AI_ENABLE_OPENROUTER;
    delete process.env.OPENROUTER_API_KEY;

    global.fetch = async (_url, options) => {
      assert.equal(options.headers.Authorization, 'Bearer test-provider-key');
      return {
        ok: false,
        status: 503,
        async text() {
          return JSON.stringify({
            error: { message: 'Authorization: Bearer leaked-provider-secret customer-private-data' }
          });
        }
      };
    };
    console.error = (...args) => logs.push(args.join(' '));

    await assert.rejects(
      generateText({ systemInstruction: 'system', input: 'hello', stage: 'redaction-test' }),
      error => {
        assert.match(error.message, /groq request failed/i);
        assert.doesNotMatch(error.message, /leaked-provider-secret|customer-private-data|test-provider-key/);
        return true;
      }
    );

    assert.doesNotMatch(logs.join(' '), /leaked-provider-secret|customer-private-data|test-provider-key|Authorization: Bearer/);
    assert.match(logs.join(' '), /groq request failed/i);
  } finally {
    global.fetch = originalFetch;
    console.error = originalError;
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
});
