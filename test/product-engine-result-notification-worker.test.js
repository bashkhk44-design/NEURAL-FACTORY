'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  parseNotification,
  createProductEngineResultNotificationWorker
} = require('../product-engine-result-notification-worker');

function makeRecord(overrides = {}) {
  return {
    id: '81',
    bot_id: '3',
    project_id: '2',
    client_id: '1',
    telegram_user_id: '90001',
    event_type: 'product_engine.result_notification',
    payload: {
      resultId: 'result-700',
      status: 'succeeded',
      message: 'تم تنفيذ طلبك بنجاح.'
    },
    attempts: 1,
    lease_generation: '4',
    ...overrides
  };
}

function fixture(record, overrides = {}) {
  const calls = [];
  const repository = {
    async claimNotificationBatch(args) { calls.push(['claim', args]); return [record]; },
    async renewNotificationLease(args) { calls.push(['renew', args]); return true; },
    async completeNotification(args) { calls.push(['complete', args]); return true; },
    async failNotification(args) { calls.push(['fail', args]); return { status: 'pending' }; },
    ...overrides
  };
  return { repository, calls };
}

const logger = { error() {} };

test('notification parser accepts only bounded result messages', () => {
  const result = parseNotification(makeRecord());
  assert.equal(result.resultId, 'result-700');
  assert.equal(result.status, 'succeeded');
  assert.equal(result.message, 'تم تنفيذ طلبك بنجاح.');
  assert.equal(result.correlationId, 'legacy-notification:81');
});

test('notification parser rejects unsupported statuses, oversized messages and credentials', () => {
  assert.throws(() => parseNotification(makeRecord({
    payload: { resultId: 'r1', status: 'running', message: 'pending' }
  })), /status is invalid/);
  assert.throws(() => parseNotification(makeRecord({
    payload: { resultId: 'r1', status: 'failed', message: 'x'.repeat(3501) }
  })), /1-3500 characters/);
  assert.throws(() => parseNotification(makeRecord({
    payload: { resultId: 'r1', status: 'failed', message: 'failed', apiToken: 'secret' }
  })), /invalid shape/);
});

test('worker delivers using database-owned tenant scope and acknowledges with the same fencing generation', async () => {
  const { repository, calls } = fixture(makeRecord());
  const delivered = [];
  const worker = createProductEngineResultNotificationWorker({
    repository,
    workerId: 'notify-worker-1',
    leaseSeconds: 30,
    heartbeatIntervalMs: 1000,
    logger,
    deliver: async input => delivered.push(input)
  });
  const result = await worker.processBatch();
  assert.equal(result.delivered, 1);
  assert.deepEqual(delivered[0].scope, {
    botId: '3', projectId: '2', clientId: '1', telegramUserId: '90001'
  });
  assert.equal(delivered[0].notification.resultId, 'result-700');
  const completion = calls.find(([name]) => name === 'complete');
  assert.equal(completion[1].leaseGeneration, '4');
});

test('worker refuses to deliver when tenant scope is incomplete', async () => {
  const { repository, calls } = fixture(makeRecord({ telegram_user_id: null }));
  let deliveries = 0;
  const worker = createProductEngineResultNotificationWorker({
    repository, workerId: 'notify-worker-2', leaseSeconds: 30,
    heartbeatIntervalMs: 1000, logger, deliver: async () => { deliveries++; }
  });
  const result = await worker.processBatch();
  assert.equal(deliveries, 0);
  assert.equal(result.retried, 1);
  assert.equal(calls.some(([name]) => name === 'complete'), false);
  assert.equal(calls.some(([name]) => name === 'fail'), true);
});

test('worker accepts all documented customer result outcomes', () => {
  for (const status of ['succeeded', 'rejected', 'needs_customer_action', 'failed']) {
    assert.equal(parseNotification(makeRecord({
      payload: { resultId: 'result-1', status, message: 'نتيجة الطلب.' }
    })).status, status);
  }
});

test('worker never writes raw provider or credential errors to logs', async () => {
  const messages = [];
  const { repository } = fixture(makeRecord());
  const worker = createProductEngineResultNotificationWorker({
    repository, workerId: 'notify-worker-safe-log', leaseSeconds: 30,
    heartbeatIntervalMs: 1000,
    logger: { error(message) { messages.push(message); } },
    deliver: async () => {
      throw Object.assign(new Error('https://api.telegram.org/bot123:SECRET/sendMessage'), {
        code: 'telegram_network_error'
      });
    }
  });
  const result = await worker.processBatch();
  assert.equal(result.retried, 1);
  assert.equal(messages.length, 1);
  assert.match(messages[0], /TELEGRAM_NETWORK_ERROR/);
  assert.doesNotMatch(messages[0], /SECRET|123:/);
});

test('worker retries delivery failures with bounded exponential backoff', async () => {
  const { repository, calls } = fixture(makeRecord({ attempts: 5 }));
  const worker = createProductEngineResultNotificationWorker({
    repository, workerId: 'notify-worker-3', leaseSeconds: 30,
    heartbeatIntervalMs: 1000, retryBaseSeconds: 5, retryMaxSeconds: 40,
    logger, deliver: async () => { throw new Error('Telegram unavailable'); }
  });
  const result = await worker.processBatch();
  assert.equal(result.retried, 1);
  const failure = calls.find(([name]) => name === 'fail');
  assert.equal(failure[1].retryDelaySeconds, 40);
});

test('worker honors Telegram retry_after within configured retry bounds', async () => {
  const { repository, calls } = fixture(makeRecord({ attempts: 1 }));
  const worker = createProductEngineResultNotificationWorker({
    repository, workerId: 'notify-worker-retry-after', leaseSeconds: 30,
    heartbeatIntervalMs: 1000, retryBaseSeconds: 5, retryMaxSeconds: 60,
    logger,
    deliver: async () => {
      throw Object.assign(new Error('Telegram rate limit'), {
        code: 'TELEGRAM_RATE_LIMIT', retryAfterSeconds: 37
      });
    }
  });
  const result = await worker.processBatch();
  assert.equal(result.retried, 1);
  const failure = calls.find(([name]) => name === 'fail');
  assert.equal(failure[1].retryDelaySeconds, 37);
});

test('worker caps provider retry_after to the configured maximum', async () => {
  const { repository, calls } = fixture(makeRecord({ attempts: 1 }));
  const worker = createProductEngineResultNotificationWorker({
    repository, workerId: 'notify-worker-retry-after-cap', leaseSeconds: 30,
    heartbeatIntervalMs: 1000, retryBaseSeconds: 5, retryMaxSeconds: 60,
    logger,
    deliver: async () => {
      throw Object.assign(new Error('Telegram rate limit'), {
        code: 'TELEGRAM_RATE_LIMIT', retryAfterSeconds: 3600
      });
    }
  });
  await worker.processBatch();
  const failure = calls.find(([name]) => name === 'fail');
  assert.equal(failure[1].retryDelaySeconds, 60);
});

test('worker does not acknowledge after its lease is fenced by another worker', async () => {
  const { repository, calls } = fixture(makeRecord(), {
    async renewNotificationLease() { return false; }
  });
  const worker = createProductEngineResultNotificationWorker({
    repository, workerId: 'notify-worker-4', leaseSeconds: 10,
    heartbeatIntervalMs: 1000, logger,
    deliver: async () => new Promise(resolve => setTimeout(resolve, 1200))
  });
  const result = await worker.processBatch();
  assert.equal(result.leaseLost, 1);
  assert.equal(calls.some(([name]) => name === 'complete'), false);
  assert.equal(calls.some(([name]) => name === 'fail'), false);
});


test('worker redacts secret-bearing lease renewal errors', async () => {
  const messages = [];
  const { repository } = fixture(makeRecord(), {
    async renewNotificationLease() {
      throw new Error('bot token SECRET_VALUE Authorization: Bearer abc123');
    }
  });
  const worker = createProductEngineResultNotificationWorker({
    repository, workerId: 'notify-worker-safe-heartbeat', leaseSeconds: 10,
    heartbeatIntervalMs: 1000,
    logger: { error(message) { messages.push(String(message)); } },
    deliver: async () => new Promise(resolve => setTimeout(resolve, 1200))
  });
  const result = await worker.processBatch();
  assert.equal(result.leaseLost, 1);
  assert.equal(messages.length, 1);
  assert.match(messages[0], /Result notification lease renewal failed/);
  assert.doesNotMatch(messages[0], /SECRET_VALUE|abc123/);
});
