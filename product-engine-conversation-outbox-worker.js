'use strict';

const PRODUCT_KEYS = new Set([
  'media', 'topups', 'store', 'restaurant', 'booking',
  'services', 'support', 'payments', 'custom'
]);
const SECRET_FIELD = /(?:token|secret|password|api[_-]?key|authorization|private[_-]?key|credential|card[_-]?number|cvv)/i;
const { safeErrorSummary } = require('./lib/safe-error-summary');
const { isCorrelationId } = require('./lib/telegram-correlation-id');
const { NOOP_METRICS, incrementMetric, observeMetric } = require('./lib/metrics');

function assertNoSecretMaterial(value, path = 'payload', depth = 0) {
  if (depth > 20) throw new TypeError(path + ' exceeds the maximum nesting depth');
  if (!value || typeof value !== 'object') return;
  for (const [key, nested] of Object.entries(value)) {
    if (SECRET_FIELD.test(key)) throw new TypeError('Secret material is not allowed in conversation outbox events');
    assertNoSecretMaterial(nested, path + '.' + key, depth + 1);
  }
}

function parseDispatchEvent(record) {
  if (!record || record.event_type !== 'product_engine.dispatch') {
    throw new TypeError('Unsupported conversation outbox event type');
  }
  let event = record.payload;
  if (typeof event === 'string') {
    try { event = JSON.parse(event); }
    catch (_) { throw new TypeError('Conversation outbox payload is not valid JSON'); }
  }
  if (!event || typeof event !== 'object' || Array.isArray(event) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(event))) {
    throw new TypeError('Conversation outbox payload must be a plain object');
  }
  const keys = Object.keys(event).sort();
  if (keys.join(',') !== 'action,correlationId,payload,productKey' &&
      keys.join(',') !== 'action,payload,productKey') {
    throw new TypeError('Conversation outbox payload must contain only productKey, action, and payload, with optional correlationId');
  }
  const correlationId = event.correlationId === undefined
    ? 'legacy-outbox:' + String(record.id || '') : event.correlationId;
  if (!isCorrelationId(correlationId)) throw new TypeError('Conversation outbox correlationId is invalid');
  if (typeof event.productKey !== 'string' || !PRODUCT_KEYS.has(event.productKey)) {
    throw new TypeError('Conversation outbox product key is not supported');
  }
  if (typeof event.action !== 'string' || !/^[a-z][a-z0-9_]{1,63}$/.test(event.action)) {
    throw new TypeError('Conversation outbox action is invalid');
  }
  if (!event.payload || typeof event.payload !== 'object' || Array.isArray(event.payload) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(event.payload))) {
    throw new TypeError('Conversation outbox action payload must be a plain object');
  }
  assertNoSecretMaterial(event.payload);
  return Object.freeze({
    productKey: event.productKey,
    action: event.action,
    payload: event.payload,
    correlationId
  });
}

function createProductEngineConversationOutboxWorker({
  repository,
  dispatch,
  workerId,
  batchSize = 5,
  leaseSeconds = 60,
  heartbeatIntervalMs = 15000,
  retryBaseSeconds = 5,
  retryMaxSeconds = 900,
  formatResultNotification = null,
  logger = console,
  metrics = NOOP_METRICS,
  clock = () => Date.now()
} = {}) {
  if (typeof clock !== 'function') throw new TypeError('clock must be a function');
  if (!repository ||
      typeof repository.claimOutboxBatch !== 'function' ||
      typeof repository.renewOutboxLease !== 'function' ||
      typeof repository.completeOutbox !== 'function' ||
      typeof repository.failOutbox !== 'function') {
    throw new TypeError('A fenced conversation outbox repository is required');
  }
  if (typeof dispatch !== 'function') throw new TypeError('A trusted product-engine dispatch function is required');
  if (formatResultNotification !== null && typeof formatResultNotification !== 'function') {
    throw new TypeError('formatResultNotification must be a function when supplied');
  }
  if (formatResultNotification && typeof repository.completeOutboxWithNotification !== 'function') {
    throw new TypeError('Atomic dispatch completion with notification persistence is required');
  }
  if (typeof workerId !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(workerId)) {
    throw new TypeError('A safe outbox workerId is required');
  }
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 20) {
    throw new RangeError('batchSize must be 1-20');
  }
  if (!Number.isInteger(leaseSeconds) || leaseSeconds < 10 || leaseSeconds > 3600) {
    throw new RangeError('leaseSeconds must be 10-3600');
  }
  if (!Number.isInteger(heartbeatIntervalMs) || heartbeatIntervalMs < 1000 ||
      heartbeatIntervalMs >= leaseSeconds * 1000 / 2) {
    throw new RangeError('heartbeatIntervalMs must be at least 1000ms and less than half the lease');
  }
  if (!Number.isInteger(retryBaseSeconds) || retryBaseSeconds < 1 ||
      !Number.isInteger(retryMaxSeconds) || retryMaxSeconds < retryBaseSeconds || retryMaxSeconds > 86400) {
    throw new RangeError('Outbox retry bounds are invalid');
  }

  async function processRecord(record) {
    const startedAt = clock();
    const id = String(record?.id || '');
    const generation = String(record?.lease_generation || '');
    if (!/^\d+$/.test(id) || !/^\d+$/.test(generation) || BigInt(generation) < 1n) {
      throw new TypeError('Claimed conversation outbox record has no valid fencing identity');
    }

    function finish(status, extra = {}) {
      if (status === 'delivered') incrementMetric(metrics, 'outbox.events.delivered');
      else if (status === 'pending') incrementMetric(metrics, 'outbox.events.retried');
      else if (status === 'dead_letter') incrementMetric(metrics, 'outbox.events.dead_lettered');
      else if (status === 'lease_lost') incrementMetric(metrics, 'outbox.events.lease_lost');
      else if (status === 'persistence_error') incrementMetric(metrics, 'outbox.events.persistence_error');
      observeMetric(metrics, 'outbox.events.duration_ms', Math.max(0, clock() - startedAt));
      return { id, status, ...extra };
    }

    let lost = false;
    let failureStage = 'parse_event';
    let stopped = false;
    let heartbeatBusy = false;
    let heartbeatPromise = Promise.resolve();
    const heartbeat = setInterval(() => {
      if (stopped || lost || heartbeatBusy) return;
      heartbeatBusy = true;
      heartbeatPromise = (async () => {
        try {
          const renewed = await repository.renewOutboxLease({
            id,
            workerId,
            leaseGeneration: generation,
            leaseSeconds
          });
          if (!renewed) lost = true;
        } catch (error) {
          lost = true;
          logger.error('CONVERSATION OUTBOX LEASE RENEWAL FAILED id=' + id + ': ' +
            safeErrorSummary(error, 'Outbox lease renewal failed'));
        } finally {
          heartbeatBusy = false;
        }
      })();
    }, heartbeatIntervalMs);

    try {
      const event = parseDispatchEvent(record);
      if (!/^\d+$/.test(String(record.bot_id || '')) ||
          !/^\d+$/.test(String(record.project_id || '')) ||
          !/^\d+$/.test(String(record.client_id || '')) ||
          !/^\d+$/.test(String(record.client_telegram_user_id || '')) ||
          !/^\d+$/.test(String(record.telegram_user_id || ''))) {
        throw new TypeError('Conversation outbox tenant scope is incomplete');
      }

      failureStage = 'dispatch';
      const result = await dispatch({
        clientTelegramUserId: String(record.client_telegram_user_id),
        actorTelegramUserId: String(record.telegram_user_id),
        projectId: String(record.project_id),
        botId: String(record.bot_id),
        productKey: event.productKey,
        action: event.action,
        payload: event.payload,
        correlationId: event.correlationId
      });

      if (lost) return finish('lease_lost');
      let completed;
      let notificationId = null;
      if (formatResultNotification) {
        failureStage = 'format_notification';
        const formatted = await formatResultNotification({ result, record, event });
        if (!formatted || typeof formatted !== 'object') {
          throw new TypeError('Result notification formatter returned no notification envelope');
        }
        failureStage = 'complete_outbox_with_notification';
        completed = await repository.completeOutboxWithNotification({
          id,
          workerId,
          leaseGeneration: generation,
          leaseSeconds,
          notificationKind: formatted.notificationKind,
          payload: formatted.payload
        });
        notificationId = completed?.notificationId ?? null;
      } else {
        failureStage = 'complete_outbox';
        completed = await repository.completeOutbox({
          id,
          workerId,
          leaseGeneration: generation,
          leaseSeconds
        });
      }
      if (!completed) return finish('lease_lost');
      return finish('delivered', { notificationId, result });
    } catch (error) {
      if (lost) return finish('lease_lost');
      const attempts = Number(record.attempts);
      const exponent = Number.isInteger(attempts) && attempts > 0 ? attempts - 1 : 0;
      const retryDelaySeconds = Math.min(retryMaxSeconds, retryBaseSeconds * (2 ** Math.min(exponent, 20)));
      try {
        const failed = await repository.failOutbox({
          id,
          workerId,
          leaseGeneration: generation,
          error,
          retryDelaySeconds,
          leaseSeconds
        });
        if (!failed) return finish('lease_lost');
        const errorType = typeof error?.name === 'string' && /^[A-Za-z][A-Za-z0-9]{0,39}$/.test(error.name)
          ? error.name : 'Error';
        const errorCode = typeof error?.code === 'string' && /^[A-Z0-9_]{1,32}$/.test(error.code)
          ? error.code : null;
        logger.error('CONVERSATION OUTBOX DELIVERY FAILED id=' + id +
          ' event=' + String(record.event_type || '') +
          ' stage=' + failureStage + ' errorType=' + errorType +
          (errorCode ? ' errorCode=' + errorCode : '') +
          ' state=' + failed.status + ': ' + safeErrorSummary(error, 'Outbox delivery failed'));
        return finish(failed.status, {
          error: safeErrorSummary(error, 'Outbox delivery failed'),
          failureStage, errorType, errorCode
        });
      } catch (persistenceError) {
        logger.error('CONVERSATION OUTBOX FAILURE STATE PERSISTENCE FAILED id=' + id + ': ' +
          safeErrorSummary(persistenceError, 'Outbox failure persistence failed'));
        return finish('persistence_error');
      }
    } finally {
      stopped = true;
      clearInterval(heartbeat);
      if (heartbeatBusy) await heartbeatPromise;
    }
  }

  async function processBatch() {
    const records = await repository.claimOutboxBatch({
      workerId,
      limit: batchSize,
      leaseSeconds
    });
    const results = await Promise.all(records.map(record => processRecord(record)));
    return Object.freeze({
      claimed: records.length,
      delivered: results.filter(item => item.status === 'delivered').length,
      retried: results.filter(item => item.status === 'pending').length,
      deadLettered: results.filter(item => item.status === 'dead_letter').length,
      leaseLost: results.filter(item => item.status === 'lease_lost').length,
      persistenceErrors: results.filter(item => item.status === 'persistence_error').length,
      results
    });
  }

  return Object.freeze({ processBatch });
}

module.exports = {
  PRODUCT_KEYS,
  parseDispatchEvent,
  createProductEngineConversationOutboxWorker
};
