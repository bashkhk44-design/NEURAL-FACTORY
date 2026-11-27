'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createBotRuntime } = require('../bot-runtime');

function fixturePool(records) {
  const statuses = new Map();
  let failStatusWrites = false;
  async function query(sql, params = []) {
    if (/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;?\s*$/i.test(sql)) {
      return { rowCount: 0, rows: [] };
    }
    if (sql.includes('SELECT b.id') && sql.includes('FROM telegram_bots b')) {
      const requestedId = params[1] == null ? null : String(params[1]);
      const row = records.find(item => String(item.id) === requestedId && item.active &&
        (item.update_transport || 'polling') === 'polling' && item.release_ready !== false &&
        /^\d+$/.test(String(item.project_id || '')) && /^\d+$/.test(String(item.client_id || '')));
      const current = row && statuses.get(String(row.id));
      const fresh = current?.last_heartbeat_at &&
        Date.now() - new Date(current.last_heartbeat_at).getTime() < Number(params[0]) * 1000;
      if (!row || (current && fresh && !['unknown', 'stopped', 'error'].includes(current.status))) {
        return { rowCount: 0, rows: [] };
      }
      return { rowCount: 1, rows: [{ id: row.id }] };
    }
    if (sql.includes('FROM telegram_bots') && sql.includes('WHERE id = $1')) {
      const row = records.find(item => String(item.id) === String(params[0]) && item.active &&
        (item.update_transport || 'polling') === 'polling' && item.release_ready !== false);
      return { rowCount: row ? 1 : 0, rows: row ? [row] : [] };
    }
    if (sql.includes('FROM telegram_bots') && sql.includes('WHERE active = TRUE')) {
      const polling = records.filter(row => row.active &&
        (row.update_transport || 'polling') === 'polling' && row.release_ready !== false);
      return { rowCount: polling.length, rows: polling };
    }
    if (sql.includes('FROM bot_runtime_status') && sql.includes('WHERE bot_id = $1')) {
      const row = statuses.get(String(params[0]));
      const generationMatches = !sql.includes('lease_generation = $3') ||
        String(row?.lease_generation) === String(params[2]);
      const ownerMatches = !sql.includes('worker_id = $2') || row?.worker_id === String(params[1]);
      const statusMatches = !sql.includes("status IN ('starting', 'running', 'retrying')") ||
        ['starting', 'running', 'retrying'].includes(row?.status);
      const heartbeatFresh = !sql.includes('last_heartbeat_at >= NOW()') ||
        (row?.last_heartbeat_at && Date.now() - new Date(row.last_heartbeat_at).getTime() < Number(params[3]) * 1000);
      return { rowCount: row && generationMatches && ownerMatches && statusMatches && heartbeatFresh ? 1 : 0,
        rows: row && generationMatches && ownerMatches && statusMatches && heartbeatFresh ? [row] : [] };
    }
    if (sql.includes('INSERT INTO bot_runtime_status')) {
      const id = String(params[0]);
      const current = statuses.get(id);
      const generation = current ? Number(current.lease_generation || 0) + 1 : 1;
      statuses.set(id, {
        bot_id: id, status: 'starting', worker_id: String(params[1]),
        lease_generation: String(generation), last_heartbeat_at: new Date()
      });
      return { rowCount: 1, rows: [{ lease_generation: String(generation) }] };
    }
    if (sql.includes('UPDATE bot_runtime_status')) {
      if (failStatusWrites) throw new Error('simulated database connection failure');
      const id = String(params[0]);
      const current = statuses.get(id);
      const generation = String(current?.lease_generation);
      const valid = current &&
        current.worker_id === String(params[2]) &&
        generation === String(params[5]) &&
        ['starting', 'running', 'retrying'].includes(current.status) &&
        Date.now() - new Date(current.last_heartbeat_at).getTime() < Number(params[6]) * 1000;
      if (!valid) return { rowCount: 0, rows: [] };
      current.status = params[1];
      current.last_heartbeat_at = new Date();
      current.error = params[4];
      return { rowCount: 1, rows: [{ bot_id: id }] };
    }
    throw new Error('Unexpected SQL in test: ' + sql.slice(0, 100));
  }
  return {
    statuses,
    failStatusWrites(value = true) { failStatusWrites = value; },
    query,
    async connect() {
      return { query, release() {} };
    }
  };
}

function fixtureBotFactory() {
  const started = [];
  const stopped = [];
  const receivedRecords = [];
  return {
    started,
    stopped,
    receivedRecords,
    create(record) {
      receivedRecords.push(record);
      let finish;
      return {
        async start({ onStart }) {
          started.push(String(record.id));
          onStart({ username: record.username });
          await new Promise(resolve => { finish = resolve; });
        },
        async stop() {
          stopped.push(String(record.id));
          if (finish) finish();
        }
      };
    }
  };
}

test('starts one bot on demand, does not duplicate it, and stops it independently', async () => {
  const records = [{ id: 1, project_id: 42, client_id: 9, name: 'One', username: 'one_bot', active: true, token_ciphertext: 'x' }];
  const pool = fixturePool(records);
  const bots = fixtureBotFactory();
  const runtime = createBotRuntime({
    pool,
    decryptToken: () => 'token',
    createCustomerBot: record => bots.create(record),
    logger: { log() {}, error() {} },
    heartbeatIntervalMs: 100000
  });

  await runtime.startBotById(1);
  await new Promise(resolve => setImmediate(resolve));
  await runtime.startBotById(1);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(bots.started, ['1']);
  assert.equal(bots.receivedRecords[0].project_id, 42);
  assert.equal(bots.receivedRecords[0].client_id, 9);
  assert.equal(runtime.getBotRuntimeStatus(1), 'running');

  await runtime.stopBotById(1);
  assert.equal(runtime.getBotRuntimeStatus(1), 'stopped');
  assert.deepEqual(bots.stopped, ['1']);
});

test('stops a running bot automatically after another worker takes its lease', async () => {
  const records = [{
    id: 91, project_id: 42, client_id: 9, name: 'Fenced bot',
    username: 'fenced_bot', active: true, token_ciphertext: 'x'
  }];
  const pool = fixturePool(records);
  const bots = fixtureBotFactory();
  const errors = [];
  const runtime = createBotRuntime({
    pool,
    decryptToken: () => 'token',
    createCustomerBot: record => bots.create(record),
    logger: { log() {}, error() {} },
    workerId: 'worker-original',
    heartbeatIntervalMs: 1000,
    onStatusPersistError: error => errors.push(error.code)
  });

  await runtime.startBotById(91);
  await new Promise(resolve => setImmediate(resolve));
  pool.statuses.set('91', { worker_id: 'worker-replacement', status: 'running' });
  const deadline = Date.now() + 2500;
  while (bots.stopped.length === 0 && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }

  assert.deepEqual(bots.stopped, ['91']);
  assert.equal(pool.statuses.get('91').worker_id, 'worker-replacement');
  assert.ok(errors.includes('BOT_RUNTIME_LEASE_LOST'));
  await runtime.stopBotRuntime();
});
test('rejects stale fencing generations and stops a runtime when a newer generation takes ownership', async () => {
  const records = [{ id: 92, project_id: 42, client_id: 9, name: 'Generation bot', username: 'generation_bot', active: true, token_ciphertext: 'x' }];
  const pool = fixturePool(records);
  const bots = fixtureBotFactory();
  pool.statuses.set('92', {
    bot_id: '92', status: 'starting', worker_id: 'worker-fenced',
    lease_generation: '7', last_heartbeat_at: new Date()
  });
  const runtime = createBotRuntime({
    pool, decryptToken: () => 'token',
    createCustomerBot: record => bots.create(record),
    logger: { log() {}, error() {} },
    workerId: 'worker-fenced',
    heartbeatIntervalMs: 1000
  });

  await assert.rejects(runtime.startClaimedBot(92, '6', 90), error => error.code === 'BOT_RUNTIME_LEASE_LOST');
  assert.deepEqual(bots.started, []);

  await runtime.startClaimedBot(92, '7', 90);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(bots.started, ['92']);

  pool.statuses.set('92', {
    bot_id: '92', status: 'starting', worker_id: 'worker-fenced',
    lease_generation: '8', last_heartbeat_at: new Date()
  });
  const deadline = Date.now() + 2500;
  while (bots.stopped.length === 0 && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.deepEqual(bots.stopped, ['92']);
  assert.equal(pool.statuses.get('92').lease_generation, '8');
  await runtime.stopBotRuntime();
});

test('refuses startup when the matching fencing generation has an expired lease', async () => {
  const records = [{ id: 93, project_id: 42, client_id: 9, name: 'Expired lease bot', username: 'expired_lease_bot', active: true, token_ciphertext: 'x' }];
  const pool = fixturePool(records);
  const bots = fixtureBotFactory();
  pool.statuses.set('93', {
    bot_id: '93', status: 'starting', worker_id: 'worker-expired',
    lease_generation: '4', last_heartbeat_at: new Date(Date.now() - 120000)
  });
  const runtime = createBotRuntime({
    pool, decryptToken: () => 'token',
    createCustomerBot: record => bots.create(record),
    logger: { log() {}, error() {} },
    workerId: 'worker-expired',
    heartbeatIntervalMs: 100000
  });

  await assert.rejects(
    runtime.startClaimedBot(93, '4', 90),
    error => error.code === 'BOT_RUNTIME_LEASE_LOST'
  );
  assert.deepEqual(bots.started, []);
  await runtime.stopBotRuntime();
});

test('a stale lease cannot stop the runtime after a newer generation takes ownership', async () => {
  const records = [{ id: 94, project_id: 42, client_id: 9, name: 'Fenced stop bot', username: 'fenced_stop_bot', active: true, token_ciphertext: 'x' }];
  const pool = fixturePool(records);
  const bots = fixtureBotFactory();
  pool.statuses.set('94', {
    bot_id: '94', status: 'starting', worker_id: 'worker-fenced-stop',
    lease_generation: '2', last_heartbeat_at: new Date()
  });
  const runtime = createBotRuntime({
    pool, decryptToken: () => 'token',
    createCustomerBot: record => bots.create(record),
    logger: { log() {}, error() {} },
    workerId: 'worker-fenced-stop',
    heartbeatIntervalMs: 100000
  });

  await runtime.startClaimedBot(94, '2', 90);
  const runningDeadline = Date.now() + 1500;
  while (runtime.getBotRuntimeStatus(94) !== 'running' && Date.now() < runningDeadline) {
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.equal(runtime.getBotRuntimeStatus(94), 'running');
  pool.statuses.set('94', {
    bot_id: '94', status: 'starting', worker_id: 'worker-fenced-stop',
    lease_generation: '3', last_heartbeat_at: new Date()
  });
  await runtime.startClaimedBot(94, '3', 90);
  const nextGenerationDeadline = Date.now() + 1500;
  while (runtime.getBotRuntimeStatus(94) !== 'running' && Date.now() < nextGenerationDeadline) {
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.equal(runtime.getBotRuntimeStatus(94), 'running');
  const stopsAfterHandoff = bots.stopped.length;
  const staleStop = await runtime.stopBotByLease(94, '2');

  assert.equal(staleStop.skipped, true);
  assert.equal(staleStop.reason, 'lease_mismatch');
  assert.equal(bots.stopped.length, stopsAfterHandoff);
  assert.equal(runtime.getBotRuntimeStatus(94), 'running');
  await runtime.stopBotRuntime();
});

test('enforces configured maximum active bot capacity', async () => {
  const records = [1, 2].map(id => ({
    id, project_id: 42, client_id: 9, name: 'Bot ' + id, username: 'bot_' + id, active: true, token_ciphertext: 'x'
  }));
  const pool = fixturePool(records);
  const bots = fixtureBotFactory();
  const runtime = createBotRuntime({
    pool,
    decryptToken: () => 'token',
    createCustomerBot: record => bots.create(record),
    logger: { log() {}, error() {} },
    maxBots: 1,
    heartbeatIntervalMs: 100000
  });

  const result = await runtime.startBotRuntime();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(result, { found: 2, started: 1, capacity: 1 });
  assert.deepEqual(bots.started, ['1']);
  await assert.rejects(runtime.startBotById(2), /Maximum active customer bots reached/);
  await runtime.stopBotRuntime();
});

test('returns not_loaded for bots absent from this runtime', () => {
  const runtime = createBotRuntime({
    pool: fixturePool([]),
    decryptToken: () => 'token',
    createCustomerBot: () => ({}),
    logger: { log() {}, error() {} }
  });
  assert.equal(runtime.getBotRuntimeStatus(99), 'not_loaded');
});

test('default capacity accepts 100 bots and rejects the 101st', async () => {
  const records = Array.from({ length: 101 }, (_, index) => ({
    id: index + 1,
    project_id: 42,
    client_id: 9,
    name: 'Bot ' + (index + 1),
    username: 'bot_' + (index + 1),
    active: true,
    token_ciphertext: 'x'
  }));
  const pool = fixturePool(records);
  const bots = fixtureBotFactory();
  const runtime = createBotRuntime({
    pool,
    decryptToken: () => 'token',
    createCustomerBot: record => bots.create(record),
    logger: { log() {}, error() {} },
    heartbeatIntervalMs: 100000
  });

  const result = await runtime.startBotRuntime();
  assert.deepEqual(result, { found: 101, started: 100, capacity: 100 });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(bots.started.length, 100);
  await assert.rejects(runtime.startBotById(101), /Maximum active customer bots reached/);
  await runtime.stopBotRuntime();
});


test('polling runtime excludes webhook bots from bulk and direct starts', async () => {
  const records = [
    { id: 1, project_id: 42, client_id: 9, name: 'Polling bot', active: true, update_transport: 'polling', token_ciphertext: 'x' },
    { id: 2, project_id: 42, client_id: 9, name: 'Webhook bot', active: true, update_transport: 'webhook', token_ciphertext: 'y' }
  ];
  const pool = fixturePool(records);
  const bots = fixtureBotFactory();
  const runtime = createBotRuntime({
    pool,
    decryptToken: () => 'token',
    createCustomerBot: record => bots.create(record),
    logger: { log() {}, error() {} },
    heartbeatIntervalMs: 100000
  });

  const result = await runtime.startBotRuntime();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(result, { found: 1, started: 1, capacity: 100 });
  assert.deepEqual(bots.started, ['1']);
  await assert.rejects(runtime.startBotById(2), /Bot is already owned by a live worker, inactive, or not approved for polling/);
  await runtime.stopBotRuntime();
});


test('polling runtime refuses bots without an approved project release', async () => {
  const records = [
    { id: 1, project_id: 42, client_id: 9, name: 'Unassigned bot', active: true, update_transport: 'polling', token_ciphertext: 'x', release_ready: false },
    { id: 2, project_id: 42, client_id: 9, name: 'Approved bot', active: true, update_transport: 'polling', token_ciphertext: 'y', release_ready: true }
  ];
  const pool = fixturePool(records);
  const bots = fixtureBotFactory();
  const runtime = createBotRuntime({
    pool,
    decryptToken: () => 'token',
    createCustomerBot: record => bots.create(record),
    logger: { log() {}, error() {} },
    heartbeatIntervalMs: 100000
  });

  const result = await runtime.startBotRuntime();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(result, { found: 1, started: 1, capacity: 100 });
  assert.deepEqual(bots.started, ['2']);
  await assert.rejects(runtime.startBotById(1), /Bot is already owned by a live worker, inactive, or not approved for polling/);
  await runtime.stopBotRuntime();
});

test('stops a running polling bot when its approved release authorization is revoked', async () => {
  const records = [{
    id: 88, project_id: 42, client_id: 9, name: 'Revoked bot',
    username: 'revoked_bot', active: true, update_transport: 'polling',
    token_ciphertext: 'x', release_ready: true
  }];
  const pool = fixturePool(records);
  const bots = fixtureBotFactory();
  const runtime = createBotRuntime({
    pool,
    decryptToken: () => 'token',
    createCustomerBot: record => bots.create(record),
    logger: { log() {}, error() {} },
    heartbeatIntervalMs: 100000,
    authorizationCheckIntervalMs: 1000
  });

  await runtime.startBotById(88);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(runtime.getBotRuntimeStatus(88), 'running');

  records[0].release_ready = false;
  const deadline = Date.now() + 2500;
  while (runtime.getBotRuntimeStatus(88) !== 'unauthorized' && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }

  assert.equal(runtime.getBotRuntimeStatus(88), 'unauthorized');
  assert.deepEqual(bots.stopped, ['88']);
  await runtime.stopBotRuntime();
});

test('bulk polling startup passes trusted project and client IDs into each customer bot', async () => {
  const records = [{
    id: 31, project_id: 42, client_id: 9, name: 'Bound bot',
    username: 'bound_bot', active: true, update_transport: 'polling',
    token_ciphertext: 'x'
  }];
  const pool = fixturePool(records);
  const bots = fixtureBotFactory();
  const runtime = createBotRuntime({
    pool,
    decryptToken: () => 'token',
    createCustomerBot: record => bots.create(record),
    logger: { log() {}, error() {} },
    heartbeatIntervalMs: 100000
  });

  await runtime.startBotRuntime();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(bots.receivedRecords[0].project_id, 42);
  assert.equal(bots.receivedRecords[0].client_id, 9);
  await runtime.stopBotRuntime();
});

test('refuses to start a customer bot without trusted project/client ownership', async () => {
  const records = [{
    id: 77, name: 'Unbound bot', username: 'unbound_bot',
    active: true, token_ciphertext: 'x'
  }];
  const pool = fixturePool(records);
  let created = 0;
  const runtime = createBotRuntime({
    pool,
    decryptToken: () => 'token',
    createCustomerBot: () => { created += 1; return {}; },
    logger: { log() {}, error() {} }
  });
  await assert.rejects(
    runtime.startBotById(77),
    /Bot is already owned by a live worker, inactive, or not approved for polling/
  );
  assert.equal(created, 0);
});


test('a delayed stale stop cannot stop a newer local generation after handoff', async () => {
  const records = [{ id: 95, project_id: 42, client_id: 9, name: 'Delayed stop bot', username: 'delayed_stop_bot', active: true, token_ciphertext: 'x' }];
  const pool = fixturePool(records);
  const bots = fixtureBotFactory();
  pool.statuses.set('95', {
    bot_id: '95', status: 'starting', worker_id: 'worker-delayed-stop',
    lease_generation: '2', last_heartbeat_at: new Date()
  });
  const runtime = createBotRuntime({
    pool, decryptToken: () => 'token',
    createCustomerBot: record => bots.create(record),
    logger: { log() {}, error() {} },
    workerId: 'worker-delayed-stop',
    heartbeatIntervalMs: 100000
  });

  await runtime.startClaimedBot(95, '2', 90);
  const firstStartDeadline = Date.now() + 1500;
  while (runtime.getBotRuntimeStatus(95) !== 'running' && Date.now() < firstStartDeadline) {
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.equal(runtime.getBotRuntimeStatus(95), 'running');

  pool.statuses.set('95', {
    bot_id: '95', status: 'starting', worker_id: 'worker-delayed-stop',
    lease_generation: '3', last_heartbeat_at: new Date()
  });
  await runtime.startClaimedBot(95, '3', 90);
  const secondStartDeadline = Date.now() + 1500;
  while (runtime.getBotRuntimeStatus(95) !== 'running' && Date.now() < secondStartDeadline) {
    await new Promise(resolve => setTimeout(resolve, 5));
  }

  assert.deepEqual(bots.started, ['95', '95']);
  assert.deepEqual(bots.stopped, ['95']);
  const staleStop = await runtime.stopBotByLease(95, '2');
  assert.equal(staleStop.skipped, true);
  assert.equal(staleStop.reason, 'lease_mismatch');
  assert.deepEqual(bots.stopped, ['95']);
  assert.equal(pool.statuses.get('95').lease_generation, '3');
  assert.equal(runtime.getBotRuntimeStatus(95), 'running');
  await runtime.stopBotRuntime();
});

test('serializes overlapping generation handoffs and rejects a stale starter before installation', async () => {
  const records = [{ id: 95, project_id: 42, client_id: 9, name: 'Concurrent handoff', username: 'concurrent_handoff_bot', active: true, token_ciphertext: 'x' }];
  const pool = fixturePool(records);
  const bots = fixtureBotFactory();
  pool.statuses.set('95', { bot_id: '95', status: 'starting', worker_id: 'worker-concurrent', lease_generation: '10', last_heartbeat_at: new Date() });
  const originalQuery = pool.query;
  let entered;
  const enteredPromise = new Promise(resolve => { entered = resolve; });
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let pause = true;
  pool.query = async (sql, params) => {
    const result = await originalQuery(sql, params);
    if (pause && sql.includes('FROM telegram_bots') && sql.includes('WHERE id = $1')) {
      pause = false; entered(); await gate;
    }
    return result;
  };
  const runtime = createBotRuntime({ pool, decryptToken: () => 'token', createCustomerBot: record => bots.create(record), logger: { log() {}, error() {} }, workerId: 'worker-concurrent', heartbeatIntervalMs: 100000 });
  const staleStart = runtime.startClaimedBot(95, '10', 90);
  await enteredPromise;
  pool.statuses.set('95', { bot_id: '95', status: 'starting', worker_id: 'worker-concurrent', lease_generation: '11', last_heartbeat_at: new Date() });
  const currentStart = runtime.startClaimedBot(95, '11', 90);
  release();
  await assert.rejects(staleStart, error => error.code === 'BOT_RUNTIME_LEASE_LOST');
  await currentStart;
  const deadline = Date.now() + 2500;
  while (runtime.getBotRuntimeStatus(95) !== 'running' && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(runtime.getBotRuntimeStatus(95), 'running');
  assert.deepEqual(bots.started, ['95']);
  assert.deepEqual(bots.stopped, []);
  assert.equal(String(pool.statuses.get('95').lease_generation), '11');
  await runtime.stopBotRuntime();
});

test('stops the bot when heartbeat persistence fails with a database error', async () => {
  const records = [{ id: 96, project_id: 42, client_id: 9, name: 'Heartbeat failure', username: 'heartbeat_failure_bot', active: true, token_ciphertext: 'x' }];
  const pool = fixturePool(records);
  const bots = fixtureBotFactory();
  const errors = [];
  const runtime = createBotRuntime({ pool, decryptToken: () => 'token', createCustomerBot: record => bots.create(record), logger: { log() {}, error() {} }, workerId: 'heartbeat-failure-worker', heartbeatIntervalMs: 10, onStatusPersistError: error => errors.push(error.message) });
  await runtime.startBotById(96);
  const startDeadline = Date.now() + 1500;
  while (runtime.getBotRuntimeStatus(96) !== 'running' && Date.now() < startDeadline) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(runtime.getBotRuntimeStatus(96), 'running');
  pool.failStatusWrites();
  const stopDeadline = Date.now() + 1500;
  while (bots.stopped.length === 0 && Date.now() < stopDeadline) await new Promise(resolve => setTimeout(resolve, 5));
  assert.deepEqual(bots.stopped, ['96']);
  assert.ok(errors.includes('Bot runtime status persistence failed'));
  assert.ok(!errors.some(message => /simulated database connection failure/.test(message)));
  assert.equal(runtime.getBotRuntimeStatus(96), 'stopped');
  await runtime.stopBotRuntime();
});


test('injects the product-engine Telegram runtime into customer bots and supervises both outbox workers', async () => {
  const records = [{
    id: 501, project_id: 42, client_id: 9, name: 'Engine bot',
    username: 'engine_bot', active: true, token_ciphertext: 'x'
  }];
  const pool = fixturePool(records);
  const calls = { conversation: 0, notifications: 0 };
  const passedOptions = [];
  const productEngineTelegramRuntime = {
    createConversationOutboxWorker() {
      return { async processBatch() { calls.conversation += 1; return { claimed: 0 }; } };
    },
    createResultNotificationWorker() {
      return { async processBatch() { calls.notifications += 1; return { claimed: 0 }; } };
    }
  };
  const runtime = createBotRuntime({
    pool,
    decryptToken: () => 'token',
    productEngineTelegramRuntime,
    productEngineWorkerPollIntervalMs: 10,
    productEngineWorkerErrorRetryMs: 10,
    createCustomerBot(_record, _token, options) {
      passedOptions.push(options);
      let finish;
      return {
        async start({ onStart }) {
          onStart({ username: 'engine_bot' });
          await new Promise(resolve => { finish = resolve; });
        },
        async stop() { if (finish) finish(); }
      };
    },
    logger: { log() {}, error() {} },
    heartbeatIntervalMs: 100000
  });

  await runtime.startBotById(501);
  await new Promise(resolve => setTimeout(resolve, 35));
  assert.equal(passedOptions[0].productEngineTelegramRuntime, productEngineTelegramRuntime);
  assert.ok(calls.conversation >= 1);
  assert.ok(calls.notifications >= 1);
  await runtime.stopBotRuntime();
  const atStop = { ...calls };
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(calls, atStop);
});


test('allows the dedicated customer worker to own product-engine workers without a second supervisor', async () => {
  const records = [{ id: 93, project_id: 42, client_id: 9, name: 'Single owner', username: 'single_owner_bot', active: true, token_ciphertext: 'x' }];
  const pool = fixturePool(records);
  const bots = fixtureBotFactory();
  let workerFactories = 0;
  const productEngineTelegramRuntime = {
    createConversationOutboxWorker() { workerFactories += 1; return { async processBatch() { return { claimed: 0 }; } }; },
    createResultNotificationWorker() { workerFactories += 1; return { async processBatch() { return { claimed: 0 }; } }; }
  };
  const runtime = createBotRuntime({
    pool,
    decryptToken: () => 'token',
    createCustomerBot: record => bots.create(record),
    productEngineTelegramRuntime,
    manageProductEngineWorkers: false,
    logger: { log() {}, error() {} },
    heartbeatIntervalMs: 100000
  });

  await runtime.startBotById(93);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(workerFactories, 0);
  await runtime.stopBotRuntime();
});


test('customer bot runtime logs, callback errors, and snapshots redact provider secrets', async () => {
  const records = [{
    id: 97, project_id: 42, client_id: 9, name: 'Redaction bot',
    username: 'redaction_bot', active: true, token_ciphertext: 'x'
  }];
  const pool = fixturePool(records);
  const logLines = [];
  const runtime = createBotRuntime({
    pool,
    decryptToken: () => 'token',
    createCustomerBot: () => ({
      async start() {
        const error = new Error('Authorization: Bearer ultra-secret-token');
        error.error_code = 401;
        throw error;
      },
      async stop() {}
    }),
    logger: {
      log(...args) { logLines.push(args.join(' ')); },
      error(...args) { logLines.push(args.join(' ')); }
    },
    heartbeatIntervalMs: 100000
  });

  await runtime.startBotById(97);
  const deadline = Date.now() + 1500;
  while (runtime.getBotRuntimeStatus(97) !== 'unauthorized' && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.equal(runtime.getBotRuntimeStatus(97), 'unauthorized');
  const snapshot = runtime.getRuntimeSnapshot().find(item => item.id === '97');
  assert.equal(snapshot.lastErrorMessage, 'Customer bot runtime failed');
  assert.doesNotMatch(logLines.join(' '), /ultra-secret-token|Authorization: Bearer/);
  await runtime.stopBotRuntime();
});
