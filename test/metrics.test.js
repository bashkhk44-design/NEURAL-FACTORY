'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createMetricsAdapter } = require('../lib/metrics');
const { createQueueWorker } = require('../queue-worker');
const { createProductEngineConversationOutboxWorker } = require('../product-engine-conversation-outbox-worker');
const { createProductEngineResultNotificationWorker } = require('../product-engine-result-notification-worker');

function metricSink() {
  const counters = [];
  const histograms = [];
  return {
    counters,
    histograms,
    metrics: createMetricsAdapter({
      counter(name, amount) { counters.push([name, amount]); },
      histogram(name, value) { histograms.push([name, value]); }
    })
  };
}

const quietLogger = { log() {}, warn() {}, error() {} };

test('metrics adapter bounds metric names and isolates backend failures', async () => {
  const metrics = createMetricsAdapter({
    counter() { throw new Error('metrics backend unavailable'); },
    histogram() { throw new Error('metrics backend unavailable'); }
  });
  assert.doesNotThrow(() => metrics.increment('queue.jobs.completed'));
  assert.doesNotThrow(() => metrics.observe('queue.jobs.duration_ms', 12));
  const asyncMetrics = createMetricsAdapter({
    counter: async () => { throw new Error('async metrics backend unavailable'); },
    histogram: async () => { throw new Error('async metrics backend unavailable'); }
  });
  assert.doesNotThrow(() => asyncMetrics.increment('queue.jobs.completed'));
  assert.doesNotThrow(() => asyncMetrics.observe('queue.jobs.duration_ms', 12));
  await new Promise(resolve => setImmediate(resolve));
  assert.throws(() => metrics.increment('queue.jobs.completed.user-123'), /Unknown counter metric/);
  assert.throws(() => metrics.observe('queue.jobs.duration_ms.user-123', 12), /Unknown histogram metric/);
  assert.throws(() => metrics.observe('queue.jobs.duration_ms', -1), /non-negative and finite/);
});

test('queue worker records deterministic success and handler failure outcomes', async () => {
  const sink = metricSink();
  let now = 100;
  let claimed = 0;
  const queueApi = {
    async recoverExpiredPlatformJobs() { return []; },
    async claimPlatformJob() {
      claimed += 1;
      return { id: claimed, job_type: 'test.metrics', attempts: 1, max_attempts: 3 };
    },
    async renewPlatformJobLease() { return true; },
    async completePlatformJob() { return true; },
    async failPlatformJob() { return { status: 'retrying' }; }
  };
  const success = createQueueWorker({
    pool: { query() {} }, queueApi, workerId: 'metrics-worker',
    handlers: { 'test.metrics': async () => { now = 145; return { ok: true }; } },
    metrics: sink.metrics, clock: () => now, logger: quietLogger
  });
  await success.processOne();
  assert.ok(sink.counters.some(([name]) => name === 'queue.jobs.completed'));
  assert.deepEqual(sink.histograms.at(-1), ['queue.jobs.duration_ms', 45]);

  const failure = createQueueWorker({
    pool: { query() {} }, queueApi, workerId: 'metrics-worker',
    handlers: { 'test.metrics': async () => { now = 180; throw new Error('private provider body'); } },
    metrics: sink.metrics, clock: () => now, logger: quietLogger
  });
  await failure.processOne();
  assert.ok(sink.counters.some(([name]) => name === 'queue.jobs.failed'));
  assert.ok(sink.counters.some(([name]) => name === 'queue.jobs.retried'));
  assert.deepEqual(sink.histograms.at(-1), ['queue.jobs.duration_ms', 35]);
});

test('queue worker records lease loss and duration without completing the job', async () => {
  const sink = metricSink();
  let now = 400;
  let renewalStarted;
  const renewal = new Promise(resolve => { renewalStarted = resolve; });
  let completed = 0;
  const queueApi = {
    async recoverExpiredPlatformJobs() { return []; },
    async claimPlatformJob() { return { id: 9, job_type: 'test.lease', attempts: 1 }; },
    async renewPlatformJobLease() { renewalStarted(); return false; },
    async completePlatformJob() { completed++; },
    async failPlatformJob() { assert.fail('lease-lost jobs must not be marked failed'); }
  };
  const worker = createQueueWorker({
    pool: { query() {} }, queueApi, workerId: 'metrics-lease-worker',
    handlers: { 'test.lease': async () => { await renewal; now = 450; return { ok: true }; } },
    metrics: sink.metrics, clock: () => now, leaseSeconds: 10,
    leaseRenewalIntervalMs: 100, logger: quietLogger
  });
  const keepAlive = setTimeout(() => {}, 250);
  await worker.processOne();
  clearTimeout(keepAlive);
  assert.equal(completed, 0);
  assert.ok(sink.counters.some(([name]) => name === 'queue.jobs.lease_lost'));
  assert.deepEqual(sink.histograms.at(-1), ['queue.jobs.duration_ms', 50]);
});

test('conversation outbox records delivered, retry and duration metrics', async () => {
  const sink = metricSink();
  let now = 200;
  const record = {
    id: '41', bot_id: '3', project_id: '2', client_id: '1',
    client_telegram_user_id: '80001', telegram_user_id: '90001',
    event_type: 'product_engine.dispatch',
    payload: { productKey: 'store', action: 'browse_products', payload: {} },
    attempts: 1, lease_generation: '2'
  };
  const repository = {
    async claimOutboxBatch() { return [record]; },
    async renewOutboxLease() { return true; },
    async completeOutbox() { return true; },
    async failOutbox() { return { status: 'pending' }; }
  };
  const success = createProductEngineConversationOutboxWorker({
    repository, workerId: 'metrics-outbox', leaseSeconds: 30, heartbeatIntervalMs: 1000,
    metrics: sink.metrics, clock: () => now, logger: quietLogger,
    dispatch: async () => { now = 225; return { ok: true }; }
  });
  await success.processBatch();
  assert.ok(sink.counters.some(([name]) => name === 'outbox.events.delivered'));
  assert.deepEqual(sink.histograms.at(-1), ['outbox.events.duration_ms', 25]);

  const retry = createProductEngineConversationOutboxWorker({
    repository, workerId: 'metrics-outbox', leaseSeconds: 30, heartbeatIntervalMs: 1000,
    metrics: sink.metrics, clock: () => now, logger: quietLogger,
    dispatch: async () => { now = 240; throw new Error('provider unavailable'); }
  });
  await retry.processBatch();
  assert.ok(sink.counters.some(([name]) => name === 'outbox.events.retried'));
  assert.deepEqual(sink.histograms.at(-1), ['outbox.events.duration_ms', 15]);
});

test('result notification worker records delivery, retry and duration metrics', async () => {
  const sink = metricSink();
  let now = 300;
  const record = {
    id: '81', bot_id: '3', project_id: '2', client_id: '1', telegram_user_id: '90001',
    event_type: 'product_engine.result_notification',
    payload: { resultId: 'result-1', status: 'succeeded', message: 'Done' },
    attempts: 1, lease_generation: '4'
  };
  const repository = {
    async claimNotificationBatch() { return [record]; },
    async renewNotificationLease() { return true; },
    async completeNotification() { return true; },
    async failNotification() { return { status: 'pending' }; }
  };
  const success = createProductEngineResultNotificationWorker({
    repository, workerId: 'metrics-notify', leaseSeconds: 30, heartbeatIntervalMs: 1000,
    metrics: sink.metrics, clock: () => now, logger: quietLogger,
    deliver: async () => { now = 319; }
  });
  await success.processBatch();
  assert.ok(sink.counters.some(([name]) => name === 'notifications.delivered'));
  assert.deepEqual(sink.histograms.at(-1), ['notifications.duration_ms', 19]);

  const retry = createProductEngineResultNotificationWorker({
    repository, workerId: 'metrics-notify', leaseSeconds: 30, heartbeatIntervalMs: 1000,
    metrics: sink.metrics, clock: () => now, logger: quietLogger,
    deliver: async () => { now = 330; throw new Error('provider unavailable'); }
  });
  await retry.processBatch();
  assert.ok(sink.counters.some(([name]) => name === 'notifications.retried'));
  assert.deepEqual(sink.histograms.at(-1), ['notifications.duration_ms', 11]);
});
