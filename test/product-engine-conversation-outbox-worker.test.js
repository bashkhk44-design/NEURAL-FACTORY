'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  parseDispatchEvent,
  createProductEngineConversationOutboxWorker
} = require('../product-engine-conversation-outbox-worker');

function makeRecord(overrides = {}) {
  return {
    id: '41',
    session_id: '12',
    bot_id: '3',
    project_id: '2',
    client_id: '1',
    client_telegram_user_id: '80001',
    telegram_user_id: '90001',
    event_type: 'product_engine.dispatch',
    dedupe_key: 'outbox-key-0001',
    payload: {
      productKey: 'store',
      action: 'request_checkout_quote',
      payload: { items: [{ productId: 'sku-1', quantity: 1 }], idempotencyKey: 'checkout-0001' }
    },
    attempts: 1,
    max_attempts: 8,
    lease_generation: '2',
    ...overrides
  };
}

function makeRepository(record, overrides = {}) {
  const calls = [];
  const repository = {
    async claimOutboxBatch(args) {
      calls.push({ method: 'claimOutboxBatch', args });
      return [record];
    },
    async renewOutboxLease(args) {
      calls.push({ method: 'renewOutboxLease', args });
      return true;
    },
    async completeOutbox(args) {
      calls.push({ method: 'completeOutbox', args });
      return true;
    },
    async failOutbox(args) {
      calls.push({ method: 'failOutbox', args });
      return { id: record.id, status: 'pending' };
    },
    ...overrides
  };
  return { repository, calls };
}

const quietLogger = { error() {} };

test('dispatch event parser accepts only the canonical action envelope', () => {
  const parsed = parseDispatchEvent(makeRecord());
  assert.equal(parsed.productKey, 'store');
  assert.equal(parsed.action, 'request_checkout_quote');
  assert.equal(parsed.payload.idempotencyKey, 'checkout-0001');
});

test('dispatch event parser preserves a supplied correlation id and supports legacy rows', () => {
  const explicit = parseDispatchEvent(makeRecord({
    payload: {
      productKey: 'store', action: 'browse_products', payload: {},
      correlationId: 'tg:3:77'
    }
  }));
  assert.equal(explicit.correlationId, 'tg:3:77');
  assert.equal(parseDispatchEvent(makeRecord()).correlationId, 'legacy-outbox:41');
  assert.throws(() => parseDispatchEvent(makeRecord({
    payload: { productKey: 'store', action: 'browse_products', payload: {}, correlationId: 'bad id' }
  })), /correlationId is invalid/);
});

test('dispatch event parser rejects unknown keys, unsupported engines and secret material', () => {
  assert.throws(() => parseDispatchEvent(makeRecord({
    event_type: 'store.quote_requested'
  })), /Unsupported conversation outbox event type/);
  assert.throws(() => parseDispatchEvent(makeRecord({
    payload: { productKey: 'unknown', action: 'submit', payload: {} }
  })), /product key is not supported/);
  assert.throws(() => parseDispatchEvent(makeRecord({
    payload: { productKey: 'store', action: 'submit', payload: { apiToken: 'never-store' } }
  })), /Secret material is not allowed/);
  assert.throws(() => parseDispatchEvent(makeRecord({
    payload: { productKey: 'store', action: 'submit', payload: {}, arbitrary: true }
  })), /only productKey, action, and payload/);
});

test('outbox worker dispatches with database-owned tenant scope and completes under the same lease', async () => {
  const { repository, calls } = makeRepository(makeRecord());
  const dispatched = [];
  const worker = createProductEngineConversationOutboxWorker({
    repository,
    workerId: 'worker-test-1',
    leaseSeconds: 30,
    heartbeatIntervalMs: 1000,
    logger: quietLogger,
    dispatch: async input => {
      dispatched.push(input);
      return { orderId: '700' };
    }
  });

  const result = await worker.processBatch();
  assert.equal(result.claimed, 1);
  assert.equal(result.delivered, 1);
  assert.equal(result.retried, 0);
  assert.deepEqual(dispatched[0], {
    clientTelegramUserId: '80001',
    actorTelegramUserId: '90001',
    projectId: '2',
    botId: '3',
    productKey: 'store',
    action: 'request_checkout_quote',
    payload: { items: [{ productId: 'sku-1', quantity: 1 }], idempotencyKey: 'checkout-0001' },
    correlationId: 'legacy-outbox:41'
  });
  assert.equal(calls.filter(call => call.method === 'completeOutbox').length, 1);
  assert.equal(calls.find(call => call.method === 'completeOutbox').args.leaseGeneration, '2');
});

test('claimed outbox rows are processed concurrently so later rows do not wait out their leases', async () => {
  const rows = [makeRecord({ id: '51' }), makeRecord({ id: '52' }), makeRecord({ id: '53' })];
  const calls = [];
  const repository = {
    async claimOutboxBatch(args) { calls.push({ method: 'claim', args }); return rows; },
    async renewOutboxLease() { return true; },
    async completeOutbox({ id }) { calls.push({ method: 'complete', id }); return true; },
    async failOutbox() { throw new Error('unexpected failure'); }
  };
  let active = 0;
  let maxActive = 0;
  const worker = createProductEngineConversationOutboxWorker({
    repository,
    workerId: 'worker-parallel',
    batchSize: 3,
    leaseSeconds: 30,
    heartbeatIntervalMs: 1000,
    logger: quietLogger,
    dispatch: async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise(resolve => setTimeout(resolve, 30));
      active--;
    }
  });

  const result = await worker.processBatch();
  assert.equal(result.claimed, 3);
  assert.equal(result.delivered, 3);
  assert.equal(maxActive, 3);
  assert.equal(calls.filter(call => call.method === 'complete').length, 3);
});

test('invalid outbox event is not dispatched and is returned to the fenced retry path', async () => {
  const { repository, calls } = makeRepository(makeRecord({ event_type: 'untrusted.action' }));
  let dispatchCount = 0;
  const worker = createProductEngineConversationOutboxWorker({
    repository,
    workerId: 'worker-test-2',
    leaseSeconds: 30,
    heartbeatIntervalMs: 1000,
    logger: quietLogger,
    dispatch: async () => { dispatchCount++; }
  });

  const result = await worker.processBatch();
  assert.equal(dispatchCount, 0);
  assert.equal(result.retried, 1);
  const failure = calls.find(call => call.method === 'failOutbox');
  assert.equal(failure.args.leaseGeneration, '2');
  assert.equal(failure.args.retryDelaySeconds, 5);
});

test('dispatch errors are retried with bounded exponential backoff', async () => {
  const record = makeRecord({ attempts: 4 });
  const { repository, calls } = makeRepository(record);
  const worker = createProductEngineConversationOutboxWorker({
    repository,
    workerId: 'worker-test-3',
    leaseSeconds: 30,
    heartbeatIntervalMs: 1000,
    retryBaseSeconds: 5,
    retryMaxSeconds: 30,
    logger: quietLogger,
    dispatch: async () => { throw new Error('provider temporarily unavailable'); }
  });

  const result = await worker.processBatch();
  assert.equal(result.retried, 1);
  const failure = calls.find(call => call.method === 'failOutbox');
  assert.equal(failure.args.retryDelaySeconds, 30);
  assert.match(failure.args.error.message, /temporarily unavailable/);
});

test('outbox worker refuses to acknowledge after lease renewal is lost', async () => {
  const record = makeRecord();
  const { repository, calls } = makeRepository(record, {
    async renewOutboxLease(args) {
      calls.push({ method: 'renewOutboxLease', args });
      return false;
    }
  });
  const worker = createProductEngineConversationOutboxWorker({
    repository,
    workerId: 'worker-test-4',
    leaseSeconds: 10,
    heartbeatIntervalMs: 1000,
    logger: quietLogger,
    dispatch: async () => new Promise(resolve => setTimeout(resolve, 1200))
  });

  const result = await worker.processBatch();
  assert.equal(result.leaseLost, 1);
  assert.equal(calls.filter(call => call.method === 'renewOutboxLease').length, 1);
  assert.equal(calls.filter(call => call.method === 'completeOutbox').length, 0);
  assert.equal(calls.filter(call => call.method === 'failOutbox').length, 0);
});


test('outbox worker redacts provider errors from logs and returned results', async () => {
  const record = makeRecord();
  const { repository, calls } = makeRepository(record);
  const logs = [];
  const secretFailure = 'provider failed bot123:SECRET Authorization: Bearer private-value';
  const worker = createProductEngineConversationOutboxWorker({
    repository,
    workerId: 'worker-safe-error',
    leaseSeconds: 30,
    heartbeatIntervalMs: 1000,
    logger: { error(message) { logs.push(String(message)); } },
    dispatch: async () => { throw new Error(secretFailure); }
  });

  const result = await worker.processBatch();
  assert.equal(result.retried, 1);
  assert.equal(result.results[0].error, 'Outbox delivery failed');
  assert.equal(calls.find(call => call.method === 'failOutbox').args.error.message, secretFailure);
  assert.ok(logs.length > 0);
  assert.ok(logs.every(message => !message.includes('SECRET') && !message.includes('private-value')));
});
