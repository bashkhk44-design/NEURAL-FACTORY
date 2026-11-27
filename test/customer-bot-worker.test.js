'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { claimNextBot, createCustomerBotWorker } = require('../customer-bot-worker');

test('claims the next eligible bot transactionally with SKIP LOCKED', async () => {
  const calls = [];
  const client = {
    async query(sql, params) {
      calls.push({ sql, params });
      if (sql.includes('SELECT b.id')) return { rowCount: 1, rows: [{ id: 42 }] };
      return { rowCount: 1, rows: [{ lease_generation: '1' }] };
    },
    release() { calls.push({ sql: 'RELEASE' }); }
  };
  const pool = { async connect() { return client; } };

  const id = await claimNextBot(pool, 'worker-test', 90);
  assert.deepEqual(id, { botId: '42', leaseGeneration: '1' });
  assert.equal(calls[0].sql, 'BEGIN');
  assert.match(calls[1].sql, /FOR UPDATE OF b SKIP LOCKED/);
  assert.match(calls[1].sql, /client_projects p/);
  assert.match(calls[1].sql, /p\.client_id = b\.client_id/);
  assert.match(calls[1].sql, /p\.status = 'spec_approved'/);
  assert.match(calls[1].sql, /a\.status = 'authorized'/);
  assert.match(calls[1].sql, /MAX\(latest\.version\)/);
  assert.match(calls[1].sql, /REGEXP_REPLACE\(b\.token_ciphertext/);
  assert.match(calls[1].sql, /REGEXP_REPLACE\(b\.token_iv/);
  assert.match(calls[1].sql, /REGEXP_REPLACE\(b\.token_auth_tag/);
  assert.match(calls[2].sql, /ON CONFLICT \(bot_id\) DO UPDATE/);
  assert.deepEqual(calls[2].params, ['42', 'worker-test']);
  assert.match(calls[2].sql, /lease_generation = bot_runtime_status\.lease_generation \+ 1/);
  assert.match(calls[2].sql, /RETURNING lease_generation/);
  assert.equal(calls[3].sql, 'COMMIT');
  assert.equal(calls[4].sql, 'RELEASE');
});

test('does not claim another bot when worker capacity is full but still checks manager commands', async () => {
  let botClaims = 0;
  const pool = {
    async connect() {
      return {
        async query(sql) {
          if (sql === 'BEGIN' || sql === 'COMMIT') return { rowCount: 0, rows: [] };
          if (sql.includes('SELECT c.id, c.bot_id')) return { rowCount: 0, rows: [] };
          if (sql.includes('SELECT b.id')) { botClaims += 1; throw new Error('must not claim another bot'); }
          throw new Error('Unexpected SQL: ' + sql.slice(0, 80));
        },
        release() {}
      };
    }
  };
  const runtime = {
    getRuntimeSnapshot: () => [
      { id: '1', status: 'running' },
      { id: '2', status: 'retrying' }
    ],
    async startClaimedBot() {},
    async stopBotById() {},
    async stopBotByLease() {},
    async stopBotRuntime() {}
  };
  const worker = createCustomerBotWorker({
    pool, runtime, workerId: 'worker-full', capacity: 2,
    leaseSeconds: 90, pollIntervalMs: 500,
    logger: { log() {}, error() {} }
  });
  assert.equal(await worker.runOnce(), false);
  assert.equal(botClaims, 0);
});

test('worker capacity and lease settings are bounded', () => {
  const runtime = { getRuntimeSnapshot: () => [], startClaimedBot() {}, stopBotRuntime() {} };
  assert.throws(() => createCustomerBotWorker({
    pool: { connect() {} }, runtime, capacity: 101
  }), /capacity must be between 1 and 100/);
  assert.throws(() => createCustomerBotWorker({
    pool: { connect() {} }, runtime, leaseSeconds: 10
  }), /leaseSeconds must be at least 30 seconds/);
});

test('does not continue a restart after manager command ownership is lost', async () => {
  const calls = [];
  let ownershipChecks = 0;
  let ownershipSql = '';
  let ownershipParams = [];
  const pool = {
    async connect() {
      return {
        async query(sql) {
          calls.push(sql);
          if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rowCount: 0, rows: [] };
          if (sql.includes('SELECT c.id, c.bot_id')) {
            return { rowCount: 1, rows: [{
              id: 700, bot_id: 42, action: 'restart',
              target_worker_id: 'worker-a', auto_remediation_attempt_id: null
            }] };
          }
          return { rowCount: 1, rows: [] };
        },
        release() {}
      };
    },
    async query(sql, params) {
      calls.push(sql);
      if (sql.includes('SELECT worker_id, lease_generation')) return { rowCount: 1, rows: [{ worker_id: 'worker-a', lease_generation: '4' }] };
      if (sql.includes('SELECT id FROM bot_runtime_commands')) {
        ownershipSql = sql;
        ownershipParams = params;
        ownershipChecks += 1;
        return ownershipChecks === 1
          ? { rowCount: 1, rows: [{ id: 700 }] }
          : { rowCount: 0, rows: [] };
      }
      if (sql.includes("SET status = 'failed'")) return { rowCount: 0, rows: [] };
      throw new Error('Unexpected pool query: ' + sql.slice(0, 100));
    }
  };
  const stopped = [];
  const started = [];
  const runtime = {
    getRuntimeSnapshot: () => [],
    async stopBotById(id) { stopped.push(id); },
    async stopBotByLease(id) { stopped.push(id); },
    async startClaimedBot(id, generation) { started.push([id, generation]); },
    async stopBotRuntime() {}
  };
  const worker = createCustomerBotWorker({
    pool, runtime, workerId: 'worker-a', capacity: 2,
    leaseSeconds: 90, pollIntervalMs: 500,
    logger: { log() {}, error() {} }
  });

  assert.equal(await worker.runOnce(), true);
  assert.deepEqual(stopped, ['42']);
  assert.deepEqual(started, []);
  assert.equal(ownershipChecks, 2);
  assert.match(ownershipSql, /claimed_at >= NOW\(\) - \(\$3::int \* INTERVAL '1 second'\)/);
  assert.deepEqual(ownershipParams, [700, 'worker-a', 90]);
});

test('releases a claimed starting bot if manager command lease is lost before start', async () => {
  let ownershipChecks = 0;
  const releasedClaims = [];
  const started = [];
  const pool = {
    async connect() {
      return {
        async query(sql) {
          if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rowCount: 0, rows: [] };
          if (sql.includes('SELECT c.id, c.bot_id')) {
            return { rowCount: 1, rows: [{
              id: 701, bot_id: 43, action: 'restart',
              target_worker_id: 'worker-b', auto_remediation_attempt_id: null
            }] };
          }
          if (sql.includes('SELECT b.id')) return { rowCount: 1, rows: [{ id: 43 }] };
          if (sql.includes('INSERT INTO bot_runtime_status')) return { rowCount: 1, rows: [{ lease_generation: '2' }] };
          return { rowCount: 1, rows: [] };
        },
        release() {}
      };
    },
    async query(sql, params) {
      if (sql.includes('SELECT worker_id, lease_generation')) return { rowCount: 1, rows: [{ worker_id: 'worker-b', lease_generation: '1' }] };
      if (sql.includes('SELECT id FROM bot_runtime_commands')) {
        ownershipChecks += 1;
        return ownershipChecks < 4
          ? { rowCount: 1, rows: [{ id: 701 }] }
          : { rowCount: 0, rows: [] };
      }
      if (sql.includes("SET status = 'stopped'") && sql.includes("status = 'starting'")) {
        releasedClaims.push(params);
        return { rowCount: 1, rows: [] };
      }
      if (sql.includes("SET status = 'stopped'")) return { rowCount: 1, rows: [] };
      if (sql.includes("SET status = 'failed'")) return { rowCount: 0, rows: [] };
      throw new Error('Unexpected pool query: ' + sql.slice(0, 120));
    }
  };
  const stopped = [];
  const runtime = {
    getRuntimeSnapshot: () => [],
    async stopBotById(id) { stopped.push(id); },
    async stopBotByLease(id) { stopped.push(id); },
    async startClaimedBot(id, generation) { started.push([id, generation]); },
    async stopBotRuntime() {}
  };
  const worker = createCustomerBotWorker({
    pool, runtime, workerId: 'worker-b', capacity: 2,
    leaseSeconds: 90, pollIntervalMs: 500,
    logger: { log() {}, error() {} }
  });

  assert.equal(await worker.runOnce(), true);
  assert.deepEqual(stopped, ['43']);
  assert.deepEqual(started, []);
  assert.deepEqual(releasedClaims, [['43', 'worker-b', '2']]);
  assert.equal(ownershipChecks, 4);
});


test('customer worker supervises the fenced conversation outbox batch', async () => {
  const pool = {
    async connect() {
      return {
        async query(sql) {
          if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rowCount: 0, rows: [] };
          if (sql.includes('SELECT c.id, c.bot_id')) return { rowCount: 0, rows: [] };
          throw new Error('Unexpected SQL: ' + sql.slice(0, 80));
        },
        release() {}
      };
    }
  };
  let batches = 0;
  const runtime = {
    getRuntimeSnapshot: () => [],
    async startClaimedBot() {},
    async stopBotRuntime() {}
  };
  const worker = createCustomerBotWorker({
    pool, runtime, workerId: 'worker-outbox', capacity: 2,
    leaseSeconds: 90, pollIntervalMs: 500,
    conversationOutboxWorker: {
      async processBatch() {
        batches += 1;
        return { claimed: 2, delivered: 1, retried: 1 };
      }
    },
    logger: { log() {}, error() {} }
  });
  assert.equal(await worker.runOnce(), true);
  assert.equal(batches, 1);
});

test('rejects an invalid conversation outbox worker dependency', () => {
  const runtime = { getRuntimeSnapshot: () => [], startClaimedBot() {}, stopBotRuntime() {} };
  assert.throws(() => createCustomerBotWorker({
    pool: { connect() {} }, runtime, conversationOutboxWorker: {}
  }), /must expose processBatch/);
});


test('Store contextual payment resolver returns only a tenant-owned payable order reference', async () => {
  const { createConversationServerValueResolver } = require('../customer-bot-worker');
  const calls = [];
  const resolver = createConversationServerValueResolver({
    pool: {
      async query(sql, params) {
        calls.push({ sql, params });
        return { rowCount: 1, rows: [{ id: '77' }] };
      }
    }
  });
  const values = await resolver({
    scope: { botId: '17', projectId: '8', clientId: '9', telegramUserId: '10' },
    schema: {
      productKey: 'store', action: 'create_payment',
      fields: [{ name: 'orderId', source: 'server', type: 'reference', required: true }]
    },
    serverContext: { orderId: '77' }
  });
  assert.deepEqual(values, { orderId: '77' });
  assert.deepEqual(calls[0].params, ['77', '8', '9', '10', '17', ['awaiting_payment']]);
  assert.match(calls[0].sql, /r\.record_type = 'store_order'/);
  assert.match(calls[0].sql, /r\.status = ANY\(\$6::text\[\]\)/);
  assert.match(calls[0].sql, /r\.payload->>'customerTelegramUserId' = \$4/);
  assert.match(calls[0].sql, /b\.active = TRUE/);
});

test('Store contextual payment resolver revalidates the prior server-issued order reference before dispatch', async () => {
  const { createConversationServerValueResolver } = require('../customer-bot-worker');
  const calls = [];
  const resolver = createConversationServerValueResolver({
    pool: {
      async query(sql, params) {
        calls.push(params);
        return { rowCount: 1, rows: [{ id: '77' }] };
      }
    }
  });
  const schema = {
    productKey: 'store', action: 'create_payment',
    fields: [{ name: 'orderId', source: 'server', type: 'reference', required: true }]
  };
  const scope = { botId: '17', projectId: '8', clientId: '9', telegramUserId: '10' };
  assert.deepEqual(await resolver({
    scope, schema, serverContext: { orderId: '77' }
  }), { orderId: '77' });
  assert.deepEqual(await resolver({
    scope, schema,
    serverContext: { phase: 'before_dispatch', previousServerValues: { orderId: '77' } }
  }), { orderId: '77' });
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0], calls[1]);
});

test('Store contextual payment resolver fails closed for cross-tenant, inactive, wrong-state or missing orders', async () => {
  const { createConversationServerValueResolver } = require('../customer-bot-worker');
  const resolver = createConversationServerValueResolver({
    pool: { async query() { return { rowCount: 0, rows: [] }; } }
  });
  await assert.rejects(resolver({
    scope: { botId: '17', projectId: '8', clientId: '9', telegramUserId: '10' },
    schema: { productKey: 'store', action: 'create_payment', fields: [{ name: 'orderId', source: 'server' }] },
    serverContext: { orderId: '77' }
  }), /unavailable, not in the required state, or belongs to another Telegram customer/);
});

test('Store contextual checkout resolver accepts only the shopper-owned quoted order', async () => {
  const { createConversationServerValueResolver } = require('../customer-bot-worker');
  const calls = [];
  const resolver = createConversationServerValueResolver({
    pool: { async query(sql, params) {
      calls.push({ sql, params });
      return { rowCount: 1, rows: [{ id: '77' }] };
    } }
  });
  const values = await resolver({
    scope: { botId: '17', projectId: '8', clientId: '9', telegramUserId: '10' },
    schema: {
      productKey: 'store', action: 'confirm_checkout',
      fields: [{ name: 'orderId', source: 'server', type: 'reference', required: true }]
    },
    serverContext: { orderId: '77' }
  });
  assert.deepEqual(values, { orderId: '77' });
  assert.deepEqual(calls[0].params, ['77', '8', '9', '10', '17', ['quoted']]);
  assert.match(calls[0].sql, /r\.payload->>'customerTelegramUserId' = \$4/);
  assert.match(calls[0].sql, /b\.active = TRUE/);
});

test('Store contextual order resolver rejects a different shopper even inside the same store', async () => {
  const { createConversationServerValueResolver } = require('../customer-bot-worker');
  let params;
  const resolver = createConversationServerValueResolver({
    pool: { async query(sql, values) { params = values; return { rowCount: 0, rows: [] }; } }
  });
  await assert.rejects(resolver({
    scope: { botId: '17', projectId: '8', clientId: '9', telegramUserId: '999' },
    schema: {
      productKey: 'store', action: 'create_payment',
      fields: [{ name: 'orderId', source: 'server', required: true }]
    },
    serverContext: { orderId: '77' }
  }), /belongs to another Telegram customer/);
  assert.equal(params[3], '999');
});

test('Store contextual payment resolver rejects malformed IDs and unsupported required references', async () => {
  const { createConversationServerValueResolver } = require('../customer-bot-worker');
  let queries = 0;
  const resolver = createConversationServerValueResolver({
    pool: { async query() { queries += 1; return { rowCount: 0, rows: [] }; } }
  });
  await assert.rejects(resolver({
    scope: { botId: '17', projectId: '8', clientId: '9', telegramUserId: '10' },
    schema: { productKey: 'store', action: 'create_payment', fields: [{ name: 'orderId', source: 'server' }] },
    serverContext: { orderId: '77 OR 1=1' }
  }), /valid Store order reference/);
  await assert.rejects(resolver({
    scope: { botId: '17', projectId: '8', clientId: '9', telegramUserId: '10' },
    schema: { productKey: 'booking', action: 'search_availability', fields: [{ name: 'serviceId', source: 'server' }] },
    serverContext: { serviceId: '4' }
  }), /No trusted resolver/);
  assert.equal(queries, 0);
});


test('media access resolver derives item and source references from the tenant-scoped catalog', async () => {
  const { createConversationServerValueResolver } = require('../customer-bot-worker');
  const calls = [];
  const resolver = createConversationServerValueResolver({
    pool: {
      async query(sql, params) {
        calls.push({ sql, params });
        return { rowCount: 1, rows: [{ itemId: 'media_42', sourceId: 'source_7' }] };
      }
    }
  });
  const scope = { botId: '17', projectId: '8', clientId: '9', telegramUserId: '10' };
  const schema = {
    productKey: 'media', action: 'request_access',
    fields: [
      { name: 'itemId', source: 'server', required: true },
      { name: 'sourceId', source: 'server', required: true }
    ]
  };

  assert.deepEqual(await resolver({
    scope, schema, serverContext: { itemId: 'media_42' }
  }), { itemId: 'media_42', sourceId: 'source_7' });
  assert.deepEqual(calls[0].params, ['8', '9', 'media_42', '17', null, null]);
  assert.match(calls[0].sql, /JOIN media_sources s/);
  assert.match(calls[0].sql, /JOIN telegram_bots b/);
  assert.match(calls[0].sql, /b\.active = TRUE/);
  assert.match(calls[0].sql, /s\.status = 'approved'/);
  assert.match(calls[0].sql, /\$6 = ANY\(s\.allowed_territories\)/);
});

test('media access resolver revalidates the same server-issued item and source against the selected territory before dispatch', async () => {
  const { createConversationServerValueResolver } = require('../customer-bot-worker');
  const calls = [];
  const resolver = createConversationServerValueResolver({
    pool: {
      async query(sql, params) {
        calls.push(params);
        return { rowCount: 1, rows: [{ itemId: 'media_42', sourceId: 'source_7' }] };
      }
    }
  });
  const scope = { botId: '17', projectId: '8', clientId: '9', telegramUserId: '10' };
  const schema = {
    productKey: 'media', action: 'request_access',
    fields: [
      { name: 'itemId', source: 'server', required: true },
      { name: 'sourceId', source: 'server', required: true }
    ]
  };
  const initial = await resolver({ scope, schema, serverContext: { itemId: 'media_42' } });
  const current = await resolver({
    scope, schema, answers: { territory: 'TR' },
    serverContext: { phase: 'before_dispatch', previousServerValues: initial }
  });
  assert.deepEqual(current, initial);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1], ['8', '9', 'media_42', '17', 'source_7', 'TR']);
});

test('media access resolver fails closed for unapproved, cross-project, changed-source, or unsupported selections', async () => {
  const { createConversationServerValueResolver } = require('../customer-bot-worker');
  let queries = 0;
  const resolver = createConversationServerValueResolver({
    pool: { async query() { queries += 1; return { rowCount: 0, rows: [] }; } }
  });
  const scope = { botId: '17', projectId: '8', clientId: '9', telegramUserId: '10' };
  const schema = {
    productKey: 'media', action: 'request_access',
    fields: [
      { name: 'itemId', source: 'server', required: true },
      { name: 'sourceId', source: 'server', required: true }
    ]
  };
  await assert.rejects(resolver({
    scope, schema, serverContext: { itemId: 'media_42' }
  }), /unavailable, outside approved rights, or belongs to another project/);
  await assert.rejects(resolver({
    scope, schema, answers: { territory: 'TR' },
    serverContext: {
      phase: 'before_dispatch',
      previousServerValues: { itemId: 'media_42', sourceId: 'source_other' }
    }
  }), /unavailable, outside approved rights, or belongs to another project/);
  await assert.rejects(resolver({
    scope, schema, serverContext: { itemId: 'https://attacker.invalid/item' }
  }), /valid selected media item and territory/);
  await assert.rejects(resolver({
    scope, schema: {
      productKey: 'media', action: 'request_access',
      fields: [{ name: 'sourceId', source: 'server', required: true }]
    }, serverContext: { itemId: 'media_42' }
  }), /No trusted resolver/);
  assert.equal(queries, 2);
});


test('customer bot startup failures persist and log only a fixed safe summary', async () => {
  const calls = [];
  const logs = [];
  const pool = {
    async connect() {
      return {
        async query(sql, params = []) {
          const query = String(sql);
          calls.push({ query, params });
          if (query === 'BEGIN' || query === 'COMMIT' || query === 'ROLLBACK') return { rowCount: 0, rows: [] };
          if (query.includes('SELECT c.id, c.bot_id')) return { rowCount: 0, rows: [] };
          if (query.includes('SELECT b.id')) return { rowCount: 1, rows: [{ id: 42 }] };
          if (query.includes('INSERT INTO bot_runtime_status')) return { rowCount: 1, rows: [{ lease_generation: '7' }] };
          throw new Error('Unexpected client query: ' + query.slice(0, 100));
        },
        release() {}
      };
    },
    async query(sql, params = []) {
      const query = String(sql);
      calls.push({ query, params });
      if (query.includes("SET status = 'error'")) return { rowCount: 1, rows: [] };
      throw new Error('Unexpected pool query: ' + query.slice(0, 100));
    }
  };
  const runtime = {
    getRuntimeSnapshot: () => [],
    async startClaimedBot() { throw new Error('provider token SECRET_VALUE must not leak'); },
    async stopBotRuntime() {}
  };
  const worker = createCustomerBotWorker({
    pool, runtime, workerId: 'redaction-worker', capacity: 1,
    leaseSeconds: 90, pollIntervalMs: 500,
    logger: { log() {}, error(...args) { logs.push(args); } }
  });

  assert.equal(await worker.runOnce(), true);
  const failureWrite = calls.find(call => call.query.includes("SET status = 'error'"));
  assert.ok(failureWrite);
  assert.equal(failureWrite.params[2], 'Customer bot startup failed');
  assert.doesNotMatch(JSON.stringify(failureWrite.params), /SECRET_VALUE/);
  assert.doesNotMatch(JSON.stringify(logs), /SECRET_VALUE/);
});
