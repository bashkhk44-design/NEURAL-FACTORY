'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  createProductEngineConversationOutboxWorker
} = require('../product-engine-conversation-outbox-worker');

function record() {
  return {
    id: '41', session_id: '12', bot_id: '3', project_id: '2',
    client_id: '1', client_telegram_user_id: '80001', telegram_user_id: '90001',
    event_type: 'product_engine.dispatch',
    payload: { productKey: 'store', action: 'request_checkout_quote', payload: {} },
    attempts: 1, lease_generation: '7'
  };
}

function repository(overrides = {}) {
  const calls = [];
  return {
    calls,
    value: {
      async claimOutboxBatch() { return [record()]; },
      async renewOutboxLease() { return true; },
      async completeOutbox(args) { calls.push(['completeOutbox', args]); return true; },
      async completeOutboxWithNotification(args) {
        calls.push(['completeOutboxWithNotification', args]);
        return { completed: true, notificationId: '91' };
      },
      async failOutbox(args) { calls.push(['failOutbox', args]); return { status: 'pending' }; },
      ...overrides
    }
  };
}

test('successful dispatch uses the atomic fenced completion-and-notification transaction', async () => {
  const fixture = repository();
  const worker = createProductEngineConversationOutboxWorker({
    repository: fixture.value,
    workerId: 'dispatch-worker-1',
    leaseSeconds: 30,
    heartbeatIntervalMs: 1000,
    logger: { error() {} },
    dispatch: async () => ({ orderId: 'internal-provider-id' }),
    formatResultNotification: async ({ record: row }) => ({
      notificationKind: 'execution_result',
      payload: {
        resultId: 'dispatch-' + row.id,
        status: 'succeeded',
        message: 'تم تنفيذ طلبك بنجاح.'
      }
    })
  });
  const result = await worker.processBatch();
  assert.equal(result.delivered, 1);
  assert.equal(result.results[0].notificationId, '91');
  assert.equal(fixture.calls.some(([name]) => name === 'completeOutbox'), false);
  const completion = fixture.calls.find(([name]) => name === 'completeOutboxWithNotification');
  assert.equal(completion[1].leaseGeneration, '7');
  assert.equal(completion[1].notificationKind, 'execution_result');
  assert.equal(completion[1].payload.message, 'تم تنفيذ طلبك بنجاح.');
});

test('lost dispatch lease does not report a notification as created', async () => {
  const fixture = repository({
    async completeOutboxWithNotification(args) {
      fixture.calls.push(['completeOutboxWithNotification', args]);
      return null;
    }
  });
  const worker = createProductEngineConversationOutboxWorker({
    repository: fixture.value,
    workerId: 'dispatch-worker-2',
    leaseSeconds: 30,
    heartbeatIntervalMs: 1000,
    logger: { error() {} },
    dispatch: async () => ({ ok: true }),
    formatResultNotification: async () => ({
      notificationKind: 'execution_result',
      payload: { resultId: 'dispatch-41', status: 'succeeded', message: 'تم التنفيذ.' }
    })
  });
  const result = await worker.processBatch();
  assert.equal(result.leaseLost, 1);
  assert.equal(fixture.calls.some(([name]) => name === 'completeOutbox'), false);
});
