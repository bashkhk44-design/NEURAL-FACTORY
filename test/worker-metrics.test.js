'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createWorkerMetrics } = require('../lib/worker-metrics');
const { createQueueWorker } = require('../queue-worker');

function metricFixture() {
  const counters = [];
  const observations = [];
  return {
    counters,
    observations,
    adapter: {
      increment(name, value, labels) { counters.push({ name, value, labels }); },
      observe(name, value, labels) { observations.push({ name, value, labels }); }
    }
  };
}

function queueFixture({ handler, failStatus = 'retrying', leaseLost = false, metrics, clock } = {}) {
  let claimed = false;
  let completed = 0;
  let failed = 0;
  const queueApi = {
    async recoverExpiredPlatformJobs() { return []; },
    async claimPlatformJob() {
      if (claimed) return null;
      claimed = true;
      return { id: 501, job_type: 'test.metrics', attempts: 1 };
    },
    ...(leaseLost ? { async renewPlatformJobLease() { return false; } } : {}),
    async completePlatformJob() { completed += 1; },
    async failPlatformJob() { failed += 1; return { status: failStatus }; }
  };
  const worker = createQueueWorker({
    pool: { query() {} },
    workerId: 'metrics-worker',
    handlers: { 'test.metrics': handler || (async () => ({ ok: true })) },
    queueApi,
    leaseSeconds: 10,
    leaseRenewalIntervalMs: 100,
    logger: { log() {}, warn() {}, error() {} },
    metrics,
    clock
  });
  return { worker, get completed() { return completed; }, get failed() { return failed; } };
}

test('worker metrics expose bounded outcome labels and duration in seconds', () => {
  const fixture = metricFixture();
  const metrics = createWorkerMetrics(fixture.adapter);
  assert.equal(metrics.record({ worker: 'platform_queue', outcome: 'success', durationMs: 750 }), true);
  assert.deepEqual(fixture.counters, [{
    name: 'worker_jobs_total', value: 1,
    labels: { worker: 'platform_queue', outcome: 'success' }
  }]);
  assert.deepEqual(fixture.observations, [{
    name: 'worker_job_duration_seconds', value: 0.75,
    labels: { worker: 'platform_queue' }
  }]);
  assert.equal(metrics.record({ worker: 'unknown', outcome: 'success', durationMs: 1 }), false);
  assert.equal(metrics.record({ worker: 'platform_queue', outcome: 'user-123', durationMs: 1 }), false);
});

test('queue worker records successful job count and deterministic duration', async () => {
  const fixture = metricFixture();
  let tick = 0;
  const worker = queueFixture({
    metrics: fixture.adapter,
    clock: () => tick++ === 0 ? 1000 : 1750
  });
  assert.equal(await worker.worker.processOne(), true);
  assert.equal(worker.completed, 1);
  assert.equal(fixture.counters[0].labels.outcome, 'success');
  assert.equal(fixture.observations[0].value, 0.75);
  assert.deepEqual(fixture.counters[0].labels, { worker: 'platform_queue', outcome: 'success' });
});

test('queue worker distinguishes retry and terminal failure outcomes', async () => {
  const retryMetrics = metricFixture();
  const retryWorker = queueFixture({
    handler: async () => { throw new Error('temporary failure'); },
    failStatus: 'retrying',
    metrics: retryMetrics.adapter,
    clock: () => 1000
  });
  await retryWorker.worker.processOne();
  assert.equal(retryMetrics.counters[0].labels.outcome, 'retry');

  const failureMetrics = metricFixture();
  const failureWorker = queueFixture({
    handler: async () => { throw new Error('terminal failure'); },
    failStatus: 'failed',
    metrics: failureMetrics.adapter,
    clock: () => 1000
  });
  await failureWorker.worker.processOne();
  assert.equal(failureMetrics.counters[0].labels.outcome, 'failure');
});

test('queue worker records lease loss and never records completion after the lost lease', async () => {
  const fixture = metricFixture();
  const worker = queueFixture({
    leaseLost: true,
    handler: async () => new Promise(resolve => setTimeout(resolve, 150)),
    metrics: fixture.adapter,
    clock: () => 2000
  });
  await worker.worker.processOne();
  assert.equal(worker.completed, 0);
  assert.equal(worker.failed, 0);
  assert.equal(fixture.counters[0].labels.outcome, 'lease_lost');
  assert.equal(fixture.observations[0].value, 0);
});

test('metrics adapter failures never interrupt queue business work', async () => {
  const worker = queueFixture({
    metrics: {
      increment() { throw new Error('metrics backend unavailable'); },
      observe() { throw new Error('metrics backend unavailable'); }
    },
    clock: () => { throw new Error('clock unavailable'); }
  });
  assert.equal(await worker.worker.processOne(), true);
  assert.equal(worker.completed, 1);
});
