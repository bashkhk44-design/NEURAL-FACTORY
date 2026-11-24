'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  PRODUCT_KEYS,
  createProductEngineWorkflowHandlers
} = require('../product-engine-workflow-handlers');

function recordsStub(overrides = {}) {
  return {
    create: async () => ({ created: true, record: { id: '1' } }),
    findByIdempotencyKey: async () => null,
    get: async () => null,
    list: async () => [],
    transition: async () => ({ updated: true }),
    ...overrides
  };
}

test('workflow handler composition exposes exactly the nine active product keys', () => {
  const handlers = createProductEngineWorkflowHandlers({ records: recordsStub() });
  assert.deepEqual(Object.keys(handlers), PRODUCT_KEYS);
  assert.equal(PRODUCT_KEYS.length, 9);
  assert.equal(Object.isFrozen(handlers), true);
  for (const key of PRODUCT_KEYS) assert.equal(typeof handlers[key], 'function');
});

test('custom handler delegates a validated intake to tenant-scoped shared records', async () => {
  const calls = [];
  const records = recordsStub({
    findByIdempotencyKey: async (input) => {
      calls.push(['find', input]);
      return null;
    },
    create: async (input) => {
      calls.push(['create', input]);
      return { created: true, record: { id: '42', status: input.status } };
    }
  });
  const handlers = createProductEngineWorkflowHandlers({ records });
  const context = {
    tenant: { clientId: '7', telegramUserId: '123456' },
    project: { id: '9' },
    actor: null
  };

  const result = await handlers.custom({
    action: 'submit_requirements',
    context,
    payload: {
      idempotencyKey: 'custom-req-0001',
      requirements: {
        title: 'مساعد متجر',
        productType: 'Telegram shop assistant',
        audience: 'Customers',
        features: ['Browse products', 'Contact support']
      }
    }
  });

  assert.equal(result.created, true);
  assert.equal(result.request.id, '42');
  assert.deepEqual(calls.map(([name]) => name), ['find', 'create']);
  assert.equal(calls[1][1].productKey, 'custom');
  assert.equal(calls[1][1].status, 'collecting_requirements');
  assert.equal(calls[1][1].context, context);
});

test('invalid shared repository fails before composing handlers', () => {
  assert.throws(
    () => createProductEngineWorkflowHandlers({ records: null }),
    /shared product-engine records repository/
  );
});

test('payment webhook context resolver is wired only through its dedicated adapter slot', () => {
  const resolver = async () => ({ tenant: { clientId: '1' } });
  const records = recordsStub();
  const handlers = createProductEngineWorkflowHandlers({
    records,
    adapters: { resolvePaymentWebhookContext: resolver }
  });
  assert.equal(typeof handlers.payments, 'function');
});
