'use strict';

const WORKERS = new Set([
  'platform_queue',
  'conversation_outbox',
  'result_notification'
]);
const OUTCOMES = new Set([
  'success',
  'failure',
  'retry',
  'lease_lost',
  'dead_letter'
]);

function createWorkerMetrics(adapter = null) {
  if (adapter !== null && (!adapter || typeof adapter !== 'object' ||
      (typeof adapter.increment !== 'function' && typeof adapter.observe !== 'function'))) {
    throw new TypeError('Metrics adapter must expose increment() or observe()');
  }

  function safelyCall(method, name, value, labels) {
    const fn = adapter && adapter[method];
    if (typeof fn !== 'function') return;
    try {
      const result = fn.call(adapter, name, value, Object.freeze({ ...labels }));
      if (result && typeof result.then === 'function') result.catch(() => {});
    } catch (_) {
      // Telemetry must never interrupt queue processing.
    }
  }

  function record({ worker, outcome, durationMs } = {}) {
    if (!WORKERS.has(worker) || !OUTCOMES.has(outcome)) return false;
    const duration = Number(durationMs);
    if (!Number.isFinite(duration) || duration < 0) return false;
    safelyCall('increment', 'worker_jobs_total', 1, { worker, outcome });
    safelyCall('observe', 'worker_job_duration_seconds', duration / 1000, { worker });
    return true;
  }

  return Object.freeze({ record });
}

module.exports = { createWorkerMetrics, WORKERS, OUTCOMES };
