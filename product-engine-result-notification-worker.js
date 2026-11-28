'use strict';

const { safeErrorSummary } = require('./lib/safe-error-summary');
const { NOOP_METRICS, incrementMetric, observeMetric } = require('./lib/metrics');

const SECRET_FIELD = /(?:token|secret|password|api[_-]?key|authorization|private[_-]?key|credential)/i;

function assertSafeNotificationPayload(value, depth = 0) {
  if (depth > 12) throw new TypeError('Notification payload exceeds maximum depth');
  if (!value || typeof value !== 'object') return;
  for (const [key, nested] of Object.entries(value)) {
    if (SECRET_FIELD.test(key)) throw new TypeError('Notification payload must not contain credentials');
    assertSafeNotificationPayload(nested, depth + 1);
  }
}

function parseNotification(record) {
  if (!record || record.event_type !== 'product_engine.result_notification') {
    throw new TypeError('Unsupported result notification event');
  }
  let payload = record.payload;
  if (typeof payload === 'string') {
    try { payload = JSON.parse(payload); }
    catch (_) { throw new TypeError('Result notification payload is invalid JSON'); }
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(payload))) {
    throw new TypeError('Result notification payload must be a plain object');
  }
  const keys = Object.keys(payload).sort();
  if (keys.join(',') !== 'correlationId,message,resultId,status' &&
      keys.join(',') !== 'message,resultId,status') {
    throw new TypeError('Result notification payload has an invalid shape');
  }
  const correlationId = payload.correlationId === undefined
    ? 'legacy-notification:' + String(record.id || '') : payload.correlationId;
  if (typeof correlationId !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(correlationId)) {
    throw new TypeError('Result notification correlationId is invalid');
  }
  if (typeof payload.resultId !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(payload.resultId)) {
    throw new TypeError('Result notification resultId is invalid');
  }
  if (!['succeeded', 'rejected', 'needs_customer_action', 'failed'].includes(payload.status)) {
    throw new TypeError('Result notification status is invalid');
  }
  if (typeof payload.message !== 'string' || !payload.message.trim() || payload.message.length > 3500) {
    throw new TypeError('Result notification message must contain 1-3500 characters');
  }
  assertSafeNotificationPayload(payload);
  return Object.freeze({
    resultId: payload.resultId,
    status: payload.status,
    message: payload.message,
    correlationId
  });
}

function createProductEngineResultNotificationWorker({
  repository,
  deliver,
  workerId,
  batchSize = 10,
  leaseSeconds = 60,
  heartbeatIntervalMs = 15000,
  retryBaseSeconds = 5,
  retryMaxSeconds = 900,
  logger = console,
  metrics = NOOP_METRICS,
  clock = () => Date.now()
} = {}) {
  if (typeof clock !== 'function') throw new TypeError('clock must be a function');
  if (!repository ||
      typeof repository.claimNotificationBatch !== 'function' ||
      typeof repository.renewNotificationLease !== 'function' ||
      typeof repository.completeNotification !== 'function' ||
      typeof repository.failNotification !== 'function') {
    throw new TypeError('A fenced result notification repository is required');
  }
  if (typeof deliver !== 'function') throw new TypeError('A trusted notification delivery adapter is required');
  if (typeof workerId !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(workerId)) {
    throw new TypeError('A safe notification workerId is required');
  }
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 50) {
    throw new RangeError('batchSize must be 1-50');
  }
  if (!Number.isInteger(leaseSeconds) || leaseSeconds < 10 || leaseSeconds > 3600) {
    throw new RangeError('leaseSeconds must be 10-3600');
  }
  if (!Number.isInteger(heartbeatIntervalMs) || heartbeatIntervalMs < 1000 ||
      heartbeatIntervalMs >= leaseSeconds * 500) {
    throw new RangeError('heartbeatIntervalMs must be at least 1000ms and less than half the lease');
  }
  if (!Number.isInteger(retryBaseSeconds) || retryBaseSeconds < 1 ||
      !Number.isInteger(retryMaxSeconds) || retryMaxSeconds < retryBaseSeconds || retryMaxSeconds > 86400) {
    throw new RangeError('Notification retry bounds are invalid');
  }

  async function processRecord(record) {
    const startedAt = clock();
    const id = String(record?.id || '');
    const generation = String(record?.lease_generation || '');
    if (!/^\d+$/.test(id) || !/^\d+$/.test(generation) || BigInt(generation) < 1n) {
      throw new TypeError('Claimed notification has no valid fencing identity');
    }

    function finish(status) {
      if (status === 'delivered') incrementMetric(metrics, 'notifications.delivered');
      else if (status === 'pending') incrementMetric(metrics, 'notifications.retried');
      else if (status === 'dead_letter') incrementMetric(metrics, 'notifications.dead_lettered');
      else if (status === 'lease_lost') incrementMetric(metrics, 'notifications.lease_lost');
      else if (status === 'persistence_error') incrementMetric(metrics, 'notifications.persistence_error');
      observeMetric(metrics, 'notifications.duration_ms', Math.max(0, clock() - startedAt));
      return { id, status };
    }

    let lost = false;
    let stopped = false;
    let heartbeatBusy = false;
    let heartbeatPromise = Promise.resolve();
    const timer = setInterval(() => {
      if (stopped || lost || heartbeatBusy) return;
      heartbeatBusy = true;
      heartbeatPromise = (async () => {
        try {
          const renewed = await repository.renewNotificationLease({
            id, workerId, leaseGeneration: generation, leaseSeconds
          });
          if (!renewed) lost = true;
        } catch (error) {
          lost = true;
          logger.error('RESULT NOTIFICATION LEASE RENEWAL FAILED id=' + id + ': ' +
            safeErrorSummary(error, 'Result notification lease renewal failed'));
        } finally {
          heartbeatBusy = false;
        }
      })();
    }, heartbeatIntervalMs);

    try {
      const notification = parseNotification(record);
      for (const field of ['bot_id', 'project_id', 'client_id', 'telegram_user_id']) {
        if (!/^\d+$/.test(String(record[field] || ''))) {
          throw new TypeError('Result notification tenant scope is incomplete');
        }
      }
      await deliver({
        notification,
        correlationId: notification.correlationId,
        scope: Object.freeze({
          botId: String(record.bot_id),
          projectId: String(record.project_id),
          clientId: String(record.client_id),
          telegramUserId: String(record.telegram_user_id)
        })
      });
      if (lost) return finish('lease_lost');
      const completed = await repository.completeNotification({
        id, workerId, leaseGeneration: generation, leaseSeconds
      });
      return completed ? finish('delivered') : finish('lease_lost');
    } catch (error) {
      if (lost) return finish('lease_lost');
      const attempts = Number(record.attempts);
      const exponent = Number.isInteger(attempts) && attempts > 0 ? attempts - 1 : 0;
      const exponentialDelay = Math.min(retryMaxSeconds,
        retryBaseSeconds * (2 ** Math.min(exponent, 20)));
      const providerRetryAfter = Number(error?.retryAfterSeconds || 0);
      const retryDelaySeconds = Number.isInteger(providerRetryAfter) && providerRetryAfter > 0
        ? Math.min(retryMaxSeconds, Math.max(exponentialDelay, providerRetryAfter))
        : exponentialDelay;
      try {
        const failed = await repository.failNotification({
          id, workerId, leaseGeneration: generation, error, retryDelaySeconds, leaseSeconds
        });
        if (!failed) return finish('lease_lost');
        const rawCode = String(error?.code || 'DELIVERY_FAILED').toUpperCase();
        const safeCode = /^[A-Z0-9_]{1,64}$/.test(rawCode) ? rawCode : 'DELIVERY_FAILED';
        logger.error('RESULT NOTIFICATION DELIVERY FAILED id=' + id + ' code=' + safeCode);
        return finish(failed.status);
      } catch (persistenceError) {
        const rawCode = String(persistenceError?.code || 'PERSISTENCE_FAILED').toUpperCase();
        const safeCode = /^[A-Z0-9_]{1,64}$/.test(rawCode) ? rawCode : 'PERSISTENCE_FAILED';
        logger.error('RESULT NOTIFICATION FAILURE STATE PERSISTENCE FAILED id=' + id + ' code=' + safeCode);
        return finish('persistence_error');
      }
    } finally {
      stopped = true;
      clearInterval(timer);
      if (heartbeatBusy) await heartbeatPromise;
    }
  }

  async function processBatch() {
    const records = await repository.claimNotificationBatch({
      workerId, limit: batchSize, leaseSeconds
    });
    const results = await Promise.all(records.map(processRecord));
    return Object.freeze({
      claimed: records.length,
      delivered: results.filter(item => item.status === 'delivered').length,
      retried: results.filter(item => item.status === 'pending').length,
      deadLettered: results.filter(item => item.status === 'dead_letter').length,
      blocked: results.filter(item => item.status === 'blocked').length,
      leaseLost: results.filter(item => item.status === 'lease_lost').length,
      persistenceErrors: results.filter(item => item.status === 'persistence_error').length,
      results
    });
  }

  return Object.freeze({ processBatch });
}

module.exports = { parseNotification, createProductEngineResultNotificationWorker };
