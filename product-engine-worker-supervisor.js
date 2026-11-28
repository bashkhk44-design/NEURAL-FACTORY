'use strict';

const { safeErrorSummary } = require('./lib/safe-error-summary');
const { NOOP_METRICS } = require('./lib/metrics');

function createProductEngineWorkerSupervisor({
  runtime,
  workerId,
  pollIntervalMs = 1000,
  errorRetryMs = 5000,
  logger = console,
  metrics = NOOP_METRICS
} = {}) {
  if (!runtime ||
      typeof runtime.createConversationOutboxWorker !== 'function' ||
      typeof runtime.createResultNotificationWorker !== 'function') {
    throw new TypeError('A complete product-engine Telegram runtime is required');
  }
  if (typeof workerId !== 'string' || !/^[A-Za-z0-9._:-]{1,100}$/.test(workerId)) {
    throw new TypeError('A safe product-engine worker identity is required');
  }
  if (!Number.isInteger(pollIntervalMs) || pollIntervalMs < 10 || pollIntervalMs > 60000) {
    throw new RangeError('pollIntervalMs must be between 10 and 60000');
  }
  if (!Number.isInteger(errorRetryMs) || errorRetryMs < 10 || errorRetryMs > 300000) {
    throw new RangeError('errorRetryMs must be between 10 and 300000');
  }

  let started = false;
  let stopped = false;
  let loops = [];
  let workers = [];
  let wakeWaiters = new Set();

  function wait(ms) {
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        wakeWaiters.delete(wake);
        resolve();
      }, ms);
      const wake = () => {
        clearTimeout(timer);
        wakeWaiters.delete(wake);
        resolve();
      };
      wakeWaiters.add(wake);
    });
  }

  async function runLoop(name, worker) {
    while (!stopped) {
      try {
        const result = await worker.processBatch();
        if (!result || !Number.isInteger(result.claimed) || result.claimed === 0) {
          await wait(pollIntervalMs);
        }
      } catch (error) {
        logger.error('PRODUCT ENGINE ' + name + ' WORKER FAILED:', safeErrorSummary(error, 'Product engine worker failed'));
        await wait(errorRetryMs);
      }
    }
  }

  async function start() {
    if (started) return;
    stopped = false;
    workers = [
      ['conversation-outbox', runtime.createConversationOutboxWorker({
        workerId: workerId + ':conversation',
        metrics
      })],
      ['result-notification', runtime.createResultNotificationWorker({
        workerId: workerId + ':notifications',
        metrics
      })]
    ];
    for (const [name, worker] of workers) {
      if (!worker || typeof worker.processBatch !== 'function') {
        throw new TypeError('Product-engine ' + name + ' worker must expose processBatch()');
      }
    }
    started = true;
    loops = workers.map(([name, worker]) => runLoop(name, worker));
  }

  async function stop() {
    if (!started) return;
    stopped = true;
    for (const wake of [...wakeWaiters]) wake();
    await Promise.allSettled(loops);
    loops = [];
    workers = [];
    started = false;
  }

  return Object.freeze({ start, stop });
}

module.exports = { createProductEngineWorkerSupervisor };
