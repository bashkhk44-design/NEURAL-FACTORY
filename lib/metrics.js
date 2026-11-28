'use strict';

const COUNTERS = new Set([
  'queue.jobs.completed',
  'queue.jobs.failed',
  'queue.jobs.retried',
  'queue.jobs.dead_lettered',
  'queue.jobs.lease_lost',
  'queue.jobs.recovered',
  'outbox.events.delivered',
  'outbox.events.retried',
  'outbox.events.dead_lettered',
  'outbox.events.lease_lost',
  'outbox.events.persistence_error',
  'notifications.delivered',
  'notifications.retried',
  'notifications.dead_lettered',
  'notifications.lease_lost',
  'notifications.persistence_error'
]);
const HISTOGRAMS = new Set([
  'queue.jobs.duration_ms',
  'outbox.events.duration_ms',
  'notifications.duration_ms'
]);

function ignoreAsyncFailure(result) {
  if (result && typeof result.then === 'function') {
    try { result.catch(() => {}); } catch (_) { /* Ignore malformed metric thenables. */ }
  }
}

function createMetricsAdapter({ counter, histogram } = {}) {
  if (counter !== undefined && typeof counter !== 'function') throw new TypeError('counter must be a function');
  if (histogram !== undefined && typeof histogram !== 'function') throw new TypeError('histogram must be a function');
  return Object.freeze({
    increment(name, amount = 1) {
      if (!COUNTERS.has(name)) throw new TypeError('Unknown counter metric');
      if (!Number.isFinite(amount) || amount <= 0) throw new TypeError('Counter amount must be positive and finite');
      try { ignoreAsyncFailure(counter?.(name, amount)); } catch (_) { /* Metrics must never affect business work. */ }
    },
    observe(name, value) {
      if (!HISTOGRAMS.has(name)) throw new TypeError('Unknown histogram metric');
      if (!Number.isFinite(value) || value < 0) throw new TypeError('Histogram value must be non-negative and finite');
      try { ignoreAsyncFailure(histogram?.(name, value)); } catch (_) { /* Metrics must never affect business work. */ }
    }
  });
}

const NOOP_METRICS = createMetricsAdapter();

function incrementMetric(metrics, name, amount = 1) {
  try { ignoreAsyncFailure(metrics?.increment?.(name, amount)); } catch (_) { /* Metrics are best-effort only. */ }
}

function observeMetric(metrics, name, value) {
  try { ignoreAsyncFailure(metrics?.observe?.(name, value)); } catch (_) { /* Metrics are best-effort only. */ }
}

module.exports = {
  COUNTERS,
  HISTOGRAMS,
  NOOP_METRICS,
  createMetricsAdapter,
  ignoreAsyncFailure,
  incrementMetric,
  observeMetric
};
