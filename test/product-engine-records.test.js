'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { ACTIVE_PRODUCT_KEYS, createProductEngineRecords } = require('../product-engine-records');

function fixture({ duplicateRecord = null, lookupRecord = null, failProjectEvent = false, failSecondUpdate = false } = {}) {
  const calls = [];
  const pool = {
    async query(sql, params) {
      calls.push({ sql, params });
      if (sql.includes('FROM product_engine_records r')) {
        return { rowCount: lookupRecord ? 1 : 0, rows: lookupRecord ? [lookupRecord] : [] };
      }
      return { rowCount: 0, rows: [] };
    },
    async connect() {
      let updateCount = 0;
      return {
        async query(sql, params) {
          calls.push({ sql, params });
          if (sql.includes('INSERT INTO product_engine_records')) {
            return duplicateRecord
              ? { rowCount: 0, rows: [] }
              : { rowCount: 1, rows: [{ id: '31', project_id: '41', client_id: '9', product_key: 'topups', status: 'requested' }] };
          }
          if (sql.includes('FROM product_engine_records') && sql.includes('FOR SHARE')) {
            return duplicateRecord
              ? { rowCount: 1, rows: [duplicateRecord] }
              : { rowCount: 0, rows: [] };
          }
          if (sql.includes('INSERT INTO project_events') && failProjectEvent) {
            throw new Error('audit insert failed');
          }
          if (sql.includes('UPDATE product_engine_records')) {
            updateCount++;
            if (failSecondUpdate && updateCount === 2) return { rowCount: 0, rows: [] };
            return { rowCount: 1, rows: [{ id: '31', project_id: '41', client_id: '9', product_key: 'topups', status: 'confirmed' }] };
          }
          return { rowCount: 0, rows: [] };
        },
        release() { calls.push({ sql: 'RELEASE' }); }
      };
    }
  };
  return { records: createProductEngineRecords({ pool }), calls };
}
const context = { tenant: { clientId: '9', telegramUserId: '7001' }, project: { id: '41' }, actor: { telegramUserId: '777' } };

test('shared records are restricted to the nine active engines', async () => {
  assert.equal(ACTIVE_PRODUCT_KEYS.length, 9);
  assert.equal(ACTIVE_PRODUCT_KEYS.includes('games'), false);
  const { records } = fixture();
  await assert.rejects(records.create({ context, productKey: 'games', recordType: 'game' }), /Inactive product engine/);
});

test('create persists record and audit event atomically with verified tenant context', async () => {
  const { records, calls } = fixture();
  const result = await records.create({ context, productKey: 'topups', recordType: 'topup_order', idempotencyKey: 'order-000001', payload: { offerId: 'pubg-60' } });
  assert.equal(result.created, true);
  assert.equal(result.record.id, '31');
  assert.ok(calls.some(call => call.sql === 'BEGIN'));
  assert.ok(calls.some(call => call.sql === 'COMMIT'));
  assert.ok(calls.some(call => call.sql.includes('INSERT INTO project_events')));
  const createAudit = calls.find(call => call.sql.includes('INSERT INTO project_events') && call.params[1] === 'product_engine.record_created');
  assert.ok(createAudit.sql.includes("'recordId', $3::text"));
  assert.ok(createAudit.sql.includes("'productKey', $4::text"));
  assert.ok(createAudit.sql.includes("'actorTelegramUserId', $7::text"));
  assert.equal(createAudit.params[6], '777');
  const insert = calls.find(call => call.sql.includes('INSERT INTO product_engine_records'));
  assert.deepEqual(insert.params.slice(0, 9), [null, '41', '9', '7001', 'topups', 'topup_order', 'requested', 'order-000001', '777']);
});

test('create persists the originating bot when the verified runtime context is bot-bound', async () => {
  const { records, calls } = fixture();
  await records.create({ context: { ...context, botId: '501' }, productKey: 'media', recordType: 'media_access', idempotencyKey: 'media-000001', payload: { itemId: 'item-1' } });
  const insert = calls.find(call => call.sql.includes('INSERT INTO product_engine_records'));
  assert.match(insert.sql, /\(bot_id, project_id, client_id/);
  assert.equal(insert.params[0], '501');
  const audit = calls.find(call => call.sql.includes('INSERT INTO project_events') && call.params[1] === 'product_engine.record_created');
  assert.match(audit.sql, /'botId', \$8::text/);
  assert.equal(audit.params[7], '501');
});

test('idempotency returns the original request and rejects key reuse with different content', async () => {
  const duplicateRecord = {
    id: '31', project_id: '41', client_id: '9', product_key: 'topups',
    record_type: 'topup_order', status: 'requested',
    payload: { offerId: 'pubg-60', region: 'TR' }
  };
  const { records, calls } = fixture({ duplicateRecord });
  const replay = await records.create({
    context, productKey: 'topups', recordType: 'topup_order',
    idempotencyKey: 'order-000001',
    payload: { region: 'TR', offerId: 'pubg-60' }
  });
  assert.equal(replay.created, false);
  assert.equal(replay.record.id, '31');
  assert.equal(calls.some(call => call.sql.includes('INSERT INTO project_events')), false);
  await assert.rejects(records.create({
    context, productKey: 'topups', recordType: 'topup_order',
    idempotencyKey: 'order-000001',
    payload: { region: 'TR', offerId: 'pubg-600' }
  }), /already used for a different request/);
});

test('idempotency replay is bound to the originating Telegram bot', async () => {
  const duplicateRecord = {
    id: '32', project_id: '41', client_id: '9', bot_id: '502',
    product_key: 'media', record_type: 'media_access', status: 'requested',
    payload: { itemId: 'item-1' }
  };
  const { records, calls } = fixture({ duplicateRecord });
  await assert.rejects(records.create({
    context: { ...context, botId: '501' },
    productKey: 'media',
    recordType: 'media_access',
    idempotencyKey: 'media-000001',
    payload: { itemId: 'item-1' }
  }), /different Telegram bot/);
  assert.ok(calls.some(call => call.sql.includes('FROM product_engine_records') && call.sql.includes('FOR SHARE')));
  assert.equal(calls.some(call => call.sql.includes('INSERT INTO project_events')), false);
});

test('idempotency lookup rejects a record owned by another Telegram bot', async () => {
  const lookupRecord = {
    id: '33', project_id: '41', client_id: '9', bot_id: '502',
    product_key: 'media', record_type: 'media_access',
    idempotency_key: 'media-000001', payload: { itemId: 'item-1' }
  };
  const { records } = fixture({ lookupRecord });
  await assert.rejects(records.findByIdempotencyKey({
    context: { ...context, botId: '501' },
    productKey: 'media',
    recordType: 'media_access',
    idempotencyKey: 'media-000001',
    payload: { itemId: 'item-1' }
  }), /different Telegram bot/);
});

test('create rejects missing trusted tenant identity and malformed payloads', async () => {
  const { records } = fixture();
  await assert.rejects(records.create({ context: { ...context, botId: 'not-a-number' }, productKey: 'store', recordType: 'order' }), /Verified project and tenant context/);
  await assert.rejects(records.create({ context: { project: { id: '41' }, tenant: { clientId: '9' } }, productKey: 'store', recordType: 'order' }), /Verified project and tenant context/);
  await assert.rejects(records.create({ context, productKey: 'store', recordType: 'order', payload: ['not-object'] }), /plain JSON object/);
  await assert.rejects(records.create({ context, productKey: 'store', recordType: 'order', idempotencyKey: 'bad' }), /Invalid idempotency key/);
});

test('idempotency lookup is tenant scoped and rejects mismatched payload reuse', async () => {
  const lookupRecord = {
    id: '31', project_id: '41', client_id: '9', product_key: 'topups',
    record_type: 'topup_order', status: 'quoted',
    idempotency_key: 'order-000001',
    payload: { offerId: 'pubg-60', accountId: 'player-1' }
  };
  const { records, calls } = fixture({ lookupRecord });
  const found = await records.findByIdempotencyKey({
    context, productKey: 'topups', recordType: 'topup_order',
    idempotencyKey: 'order-000001',
    payload: { accountId: 'player-1', offerId: 'pubg-60' }
  });
  assert.equal(found.id, '31');
  const query = calls.find(call => call.sql.includes('FROM product_engine_records r'));
  assert.match(query.sql, /r\.project_id = \$1 AND r\.client_id = \$2/);
  assert.match(query.sql, /c\.telegram_user_id = \$6/);
  assert.deepEqual(query.params, ['41', '9', 'topups', 'topup_order', 'order-000001', '7001']);
  await assert.rejects(records.findByIdempotencyKey({
    context, productKey: 'topups', recordType: 'topup_order',
    idempotencyKey: 'order-000001',
    payload: { accountId: 'different-player', offerId: 'pubg-60' }
  }), /already used for a different request/);
});

test('get and list queries always scope by project and tenant owner', async () => {
  const { records, calls } = fixture();
  await records.get({ context, productKey: 'topups', recordId: '31' });
  await records.list({ context, productKey: 'topups', recordType: 'topup_order', status: 'requested', payloadFilter: { ticketId: '77' } });
  const selects = calls.filter(call => call.sql.includes('SELECT r.id, r.project_id'));
  assert.equal(selects.length, 2);
  assert.match(selects[0].sql, /r\.project_id = \$2 AND r\.client_id = \$3/);
  assert.match(selects[0].sql, /r\.updated_at::text AS updated_at/);
  assert.match(selects[1].sql, /r\.project_id = \$1 AND r\.client_id = \$2/);
  assert.match(selects[1].sql, /r\.payload @> \$7::jsonb/);
  assert.deepEqual(selects[1].params[6], JSON.stringify({ ticketId: '77' }));
  assert.deepEqual(calls.filter(call => call.sql.includes('SELECT r.id, r.project_id')).map(call => call.params.slice(0, 3)),
    [['31', '41', '9'], ['41', '9', 'topups']]);
});

test('transition is tenant scoped, state constrained, and audited in one transaction', async () => {
  const { records, calls } = fixture();
  const record = await records.transition({ context, productKey: 'topups', recordId: '31', fromStatuses: ['requested'], toStatus: 'confirmed', result: { providerReference: 'ref-1' } });
  assert.equal(record.status, 'confirmed');
  assert.ok(calls.some(call => call.sql === 'BEGIN'));
  assert.ok(calls.some(call => call.sql === 'COMMIT'));
  const update = calls.find(call => call.sql.includes('UPDATE product_engine_records'));
  assert.deepEqual(update.params[4], ['requested']);
  const updateCall = calls.find(call => call.sql.includes('UPDATE product_engine_records'));
  assert.equal(updateCall.params[8], '777');
  assert.equal(updateCall.params[9], null);
  assert.match(updateCall.sql, /updated_at = \$10::timestamptz/);
  const audit = calls.find(call => call.sql.includes('product_engine.record_transitioned'));
  assert.equal(audit.params[4], '777');
  assert.match(audit.sql, /actorTelegramUserId/);
});

test('transition rolls back the status update when its audit event cannot be written', async () => {
  const { records, calls } = fixture({ failProjectEvent: true });
  await assert.rejects(records.transition({
    context, productKey: 'topups', recordId: '31',
    fromStatuses: ['requested'], toStatus: 'confirmed'
  }), /audit insert failed/);
  assert.ok(calls.some(call => call.sql === 'BEGIN'));
  assert.ok(calls.some(call => call.sql === 'ROLLBACK'));
  assert.equal(calls.some(call => call.sql === 'COMMIT'), false);
});

test('transition supports optimistic concurrency using the expected update timestamp', async () => {
  const { records, calls } = fixture();
  const expectedUpdatedAt = '2026-11-23T01:00:00.000Z';
  await records.transition({ context, productKey: 'topups', recordId: '31',
    fromStatuses: ['requested'], toStatus: 'confirmed', expectedUpdatedAt });
  const update = calls.find(call => call.sql.includes('UPDATE product_engine_records'));
  assert.equal(update.params[9], expectedUpdatedAt);
  assert.match(update.sql, /\$10::timestamptz IS NULL OR updated_at = \$10::timestamptz/);
});

test('transition accepts native Date timestamps returned by node-postgres', async () => {
  const { records, calls } = fixture();
  const expectedUpdatedAt = new Date('2026-11-23T01:00:00.000Z');
  await records.transition({ context, productKey: 'topups', recordId: '31',
    fromStatuses: ['requested'], toStatus: 'confirmed', expectedUpdatedAt });
  const update = calls.find(call => call.sql.includes('UPDATE product_engine_records'));
  assert.equal(update.params[9], expectedUpdatedAt);
});

test('transition rejects malformed expected update timestamps before acquiring a connection', async () => {
  const { records, calls } = fixture();
  await assert.rejects(records.transition({ context, productKey: 'topups', recordId: '31',
    fromStatuses: ['requested'], toStatus: 'confirmed', expectedUpdatedAt: 'not-a-date' }), /Invalid expected record update timestamp/);
  assert.equal(calls.length, 0);
});

test('transitionMany updates multiple tenant records and audit events in one transaction', async () => {
  const { records, calls } = fixture();
  const updated = await records.transitionMany({
    context,
    transitions: [
      { productKey: 'store', recordId: '32', fromStatuses: ['awaiting_payment'], toStatus: 'paid', result: { paymentId: '31' } },
      { productKey: 'payments', recordId: '31', fromStatuses: ['pending'], toStatus: 'succeeded', result: { providerEventId: 'evt_1' } }
    ]
  });
  assert.equal(updated.length, 2);
  assert.equal(calls.filter(call => call.sql === 'BEGIN').length, 1);
  assert.equal(calls.filter(call => call.sql === 'COMMIT').length, 1);
  assert.equal(calls.filter(call => call.sql.includes('UPDATE product_engine_records')).length, 2);
  assert.equal(calls.filter(call => call.sql.includes('product_engine.record_transitioned')).length, 2);
  const updates = calls.filter(call => call.sql.includes('UPDATE product_engine_records'));
  assert.deepEqual(updates.map(call => call.params[0]), ['31', '32']);
});

test('transitionMany rolls back every record transition when any audit write fails', async () => {
  const { records, calls } = fixture({ failProjectEvent: true });
  await assert.rejects(records.transitionMany({
    context,
    transitions: [
      { productKey: 'payments', recordId: '31', fromStatuses: ['pending'], toStatus: 'succeeded' },
      { productKey: 'store', recordId: '32', fromStatuses: ['awaiting_payment'], toStatus: 'paid' }
    ]
  }), /audit insert failed/);
  assert.equal(calls.filter(call => call.sql === 'BEGIN').length, 1);
  assert.equal(calls.filter(call => call.sql === 'ROLLBACK').length, 1);
  assert.equal(calls.some(call => call.sql === 'COMMIT'), false);
});

test('transitionMany rejects duplicate record targets and malformed batches before connecting', async () => {
  const { records, calls } = fixture();
  await assert.rejects(records.transitionMany({
    context,
    transitions: [
      { productKey: 'payments', recordId: '31', fromStatuses: ['pending'], toStatus: 'succeeded' },
      { productKey: 'store', recordId: '31', fromStatuses: ['awaiting_payment'], toStatus: 'paid' }
    ]
  }), /same record more than once/);
  await assert.rejects(records.transitionMany({ context, transitions: [] }), /between 2 and 10/);
  assert.equal(calls.length, 0);
});

test('transitionMany rolls back the first update when a later record state no longer matches', async () => {
  const { records, calls } = fixture({ failSecondUpdate: true });
  await assert.rejects(records.transitionMany({
    context,
    transitions: [
      { productKey: 'payments', recordId: '31', fromStatuses: ['pending'], toStatus: 'succeeded' },
      { productKey: 'store', recordId: '32', fromStatuses: ['awaiting_payment'], toStatus: 'paid' }
    ]
  }), /Atomic record transition rejected/);
  assert.equal(calls.filter(call => call.sql.includes('UPDATE product_engine_records')).length, 2);
  assert.equal(calls.filter(call => call.sql === 'ROLLBACK').length, 1);
  assert.equal(calls.some(call => call.sql === 'COMMIT'), false);
});

test('transitionMany rejects non-canonical numeric IDs before opening a transaction', async () => {
  const { records, calls } = fixture();
  await assert.rejects(records.transitionMany({
    context,
    transitions: [
      { productKey: 'payments', recordId: '031', fromStatuses: ['pending'], toStatus: 'succeeded' },
      { productKey: 'store', recordId: '32', fromStatuses: ['awaiting_payment'], toStatus: 'paid' }
    ]
  }), /Invalid atomic record transition/);
  assert.equal(calls.length, 0);
});


test('generic product record payloads and results redact credentials before persistence', async () => {
  const { records, calls } = fixture();
  await records.create({
    context,
    productKey: 'custom',
    recordType: 'custom_request',
    idempotencyKey: 'custom-safe-0001',
    payload: {
      description: 'Normal customer request',
      credentials: { accessToken: 'raw-access-token' },
      note: 'Bearer abc.def.ghi'
    },
    result: { provider: { api_key: 'sk_test_12345678901234567890' } }
  });
  const insert = calls.find(call => call.sql.includes('INSERT INTO product_engine_records'));
  const persistedPayload = JSON.parse(insert.params[9]);
  const persistedResult = JSON.parse(insert.params[10]);
  assert.equal(persistedPayload.credentials.accessToken, '[REDACTED]');
  assert.equal(persistedPayload.note, 'Bearer [REDACTED]');
  assert.equal(persistedResult.provider.api_key, '[REDACTED]');
  assert.equal(/raw-access-token|sk_test_|Bearer abc/.test(insert.params[9] + insert.params[10]), false);
});

test('generic product record transitions redact credential-like result data before persistence', async () => {
  const { records, calls } = fixture();
  await records.transition({
    context,
    productKey: 'payments',
    recordId: '31',
    fromStatuses: ['pending'],
    toStatus: 'succeeded',
    result: { receipt: 'Bearer abc.def.ghi', credentials: { password: 'do-not-persist' } }
  });
  const update = calls.find(call => call.sql.includes('UPDATE product_engine_records'));
  const persistedResult = JSON.parse(update.params[7]);
  assert.equal(persistedResult.receipt, 'Bearer [REDACTED]');
  assert.equal(persistedResult.credentials.password, '[REDACTED]');
  assert.equal(update.params[7].includes('abc.def.ghi'), false);
  assert.equal(update.params[7].includes('do-not-persist'), false);
});
