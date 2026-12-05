'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

test('AI intake redacts latest message, history and known fields before provider invocation', async () => {
  const aiIntakePath = require.resolve('../ai-intake');
  const originalLoad = Module._load;
  let captured;
  Module._load = function(request, parent, isMain) {
    if (request === './ai-router' && parent && parent.filename === aiIntakePath) {
      return {
        generateText: async options => {
          captured = options;
          return {
            text: JSON.stringify({
              assistant_message: 'ما طريقة استقبال الطلبات؟',
              fields: {
                description: 'متجر إلكتروني',
                features: 'عرض المنتجات',
                buttons: 'تصفح المنتجات'
              },
              missing_items: [],
              ready_for_review: false
            }),
            model: 'test-model',
            provider: 'test-provider'
          };
        }
      };
    }
    return originalLoad.call(this, request, parent, isMain);
  };

  let intake;
  try {
    delete require.cache[aiIntakePath];
    intake = require('../ai-intake');
  } finally {
    Module._load = originalLoad;
  }

  const result = await intake.processIntakeTurn({
    project: { project_id: 9, business_type: 'store', project_name: 'Store' },
    currentData: { description: 'api_key=sk_live_12345678901234567890' },
    userMessage: 'Please use Bearer secret-token-value',
    history: [{ role: 'client', content: 'password=super-secret-value' }]
  });

  assert.ok(captured);
  assert.doesNotMatch(captured.input, /sk_live_12345678901234567890|secret-token-value|super-secret-value/);
  assert.match(captured.input, /\[REDACTED\]/);
  assert.equal(result.sensitiveDataRedacted, true);
  assert.match(result.assistantMessage, /تم حجب بيانات/);
  assert.doesNotMatch(JSON.stringify(result.data), /sk_live_12345678901234567890|super-secret-value/);
});
