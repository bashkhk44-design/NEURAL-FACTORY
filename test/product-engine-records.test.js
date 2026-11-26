'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { ACTIVE_PRODUCT_KEYS, createProductEngineRecords } = require('../product-engine-records');

function fixture({ duplicateRecord = null, lookupRecord = null, failProjectEvent = false, failSecondUpdate = false, recordStates = {} } = {}) {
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
              : { rowCount: 1, rows: [{ id: '31', project_id: '41', client_id: '9', product_key: 'topups', record_type: 'topup_order', status: 'quoting' }] };
          }
          if (sql.includes('FROM product_engine_records') && sql.includes('FOR SHARE')) {
            return duplicateRecord
              ? { rowCount: 1, rows: [duplicateRecord] }
              : { rowCount: 0, rows: [] };
          }
          if (sql.includes('SELECT record_type, status') && sql.includes('FOR UPDATE')) {
            const id = String(params[0]);
            const row = recordStates[id] || (id === '32'
              ? { record_type: 'store_order', status: 'payment_pending' }
              : { record_type: 'topup_order', status: 'quoting' });
            return { rowCount: 1, rows: [row] };
          }
          if (sql.includes('INSERT INTO project_events') && failProjectEvent) {
            throw new Error('audit insert failed');
          }
          if (sql.includes('UPDATE product_engine_records')) {
            updateCount++;
            if (failSecondUpdate && updateCount === 2) return { rowCount: 0, rows: [] };
            return { rowCount: 1, rows: [{ id: params[0], project_id: '41', client_id: '9', product_key: params[3], record_type: recordStates[String(params[0])]?.record_type || 'topup_order', status: params[6] }] };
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
  const result = await records.create({ context, productKey: 'topups', recordType: 'topup_order', status: 'quoting', idempotencyKey: 'order-000001', payload: { offerId: 'pubg-60' } });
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
  assert.deepEqual(insert.params.slice(0, 8), ['41', '9', '7001', 'topups', 'topup_order', 'quoting', 'order-000001', '777']);
});

test('idempotency returns the original request and rejects key reuse with different content', async () => {
  const duplicateRecord = {
    id: '31', project_id: '41', client_id: '9', product_key: 'topups',
    record_type: 'topup_order', status: 'quoting',
    payload: { offerId: 'pubg-60', region: 'TR' }
  };
  const { records, calls } = fixture({ duplicateRecord });
  const replay = await records.create({
    context, productKey: 'topups', recordType: 'topup_order', status: 'quoting',
    idempotencyKey: 'order-000001',
    payload: { region: 'TR', offerId: 'pubg-60' }
  });
  assert.equal(replay.created, false);
  assert.equal(replay.record.id, '31');
  assert.equal(calls.some(call => call.sql.includes('INSERT INTO project_events')), false);
  await assert.rejects(records.create({
    context, productKey: 'topups', recordType: 'topup_order', status: 'quoting',
    idempotencyKey: 'order-000001',
    payload: { region: 'TR', offerId: 'pubg-600' }
  }), /already used for a different request/);
});

test('create rejects missing trusted tenant identity and malformed payloads', async () => {
  const { records } = fixture();
  await assert.rejects(records.create({ context: { project: { id: '41' }, tenant: { clientId: '9' } }, productKey: 'store', recordType: 'order' }), /Verified project and tenant context/);
  await assert.rejects(records.create({ context, productKey: 'store', recordType: 'store_order', status: 'quoting', payload: ['not-object'] }), /plain JSON object/);
  await assert.rejects(records.create({ context, productKey: 'store', recordType: 'store_order', status: 'quoting', idempotencyKey: 'bad' }), /Invalid idempotency key/);
});

test('create requires an explicit lifecycle initial state', async () => {
  const { records, calls } = fixture();
  await assert.rejects(records.create({
    context, productKey: 'topups', recordType: 'topup_order',
    idempotencyKey: 'order-000003', payload: {}
  }), /Invalid record type or status/);
  assert.equal(calls.some(call => call.sql.includes('INSERT INTO product_engine_records')), false);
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
  const record = await records.transition({ context, productKey: 'topups', recordId: '31', fromStatuses: ['quoting'], toStatus: 'quoted', result: { providerReference: 'ref-1' } });
  assert.equal(record.status, 'quoted');
  assert.ok(calls.some(call => call.sql === 'BEGIN'));
  assert.ok(calls.some(call => call.sql === 'COMMIT'));
  const update = calls.find(call => call.sql.includes('UPDATE product_engine_records'));
  assert.equal(update.params[4], 'quoting');
  const updateCall = calls.find(call => call.sql.includes('UPDATE product_engine_records'));
  assert.equal(updateCall.params[8], '777');
  assert.equal(updateCall.params[9], null);
  assert.match(updateCall.sql, /updated_at = \$10::timestamptz/);
  const audit = calls.find(call => call.sql.includes('product_engine.record_transitioned'));
  assert.equal(audit.params[4], '777');
  assert.match(audit.sql, /actorTelegramUserId/);
});

test('repository rejects an invalid edge even when caller supplies a broad current-state list', async () => {
  const { records, calls } = fixture();
  await assert.rejects(records.transition({
    context, productKey: 'topups', recordId: '31',
    fromStatuses: ['quoting', 'quoted', 'submitting'], toStatus: 'fulfilled'
  }), /Lifecycle transition is not allowed/);
  assert.equal(calls.some(call => call.sql.includes('UPDATE product_engine_records')), false);
  assert.ok(calls.some(call => call.sql === 'ROLLBACK'));
});

test('repository rejects a wrong initial state before inserting a record', async () => {
  const { records, calls } = fixture();
  await assert.rejects(records.create({
    context, productKey: 'topups', recordType: 'topup_order', status: 'requested',
    idempotencyKey: 'order-000002', payload: {}
  }), /Initial status is not allowed/);
  assert.equal(calls.some(call => call.sql.includes('INSERT INTO product_engine_records')), false);
});

test('transition rolls back the status update when its audit event cannot be written', async () => {
  const { records, calls } = fixture({ failProjectEvent: true });
  await assert.rejects(records.transition({
    context, productKey: 'topups', recordId: '31',
    fromStatuses: ['quoting'], toStatus: 'quoted'
  }), /audit insert failed/);
  assert.ok(calls.some(call => call.sql === 'BEGIN'));
  assert.ok(calls.some(call => call.sql === 'ROLLBACK'));
  assert.equal(calls.some(call => call.sql === 'COMMIT'), false);
});

test('transition supports optimistic concurrency using the expected update timestamp', async () => {
  const { records, calls } = fixture();
  const expectedUpdatedAt = '2026-11-23T01:00:00.000Z';
  await records.transition({ context, productKey: 'topups', recordId: '31',
    fromStatuses: ['quoting'], toStatus: 'quoted', expectedUpdatedAt });
  const update = calls.find(call => call.sql.includes('UPDATE product_engine_records'));
  assert.equal(update.params[9], expectedUpdatedAt);
  assert.match(update.sql, /\$10::timestamptz IS NULL OR updated_at = \$10::timestamptz/);
});

test('transition accepts native Date timestamps returned by node-postgres', async () => {
  const { records, calls } = fixture();
  const expectedUpdatedAt = new Date('2026-11-23T01:00:00.000Z');
  await records.transition({ context, productKey: 'topups', recordId: '31',
    fromStatuses: ['quoting'], toStatus: 'quoted', expectedUpdatedAt });
  const update = calls.find(call => call.sql.includes('UPDATE product_engine_records'));
  assert.equal(update.params[9], expectedUpdatedAt);
});

test('transition rejects malformed expected update timestamps before acquiring a connection', async () => {
  const { records, calls } = fixture();
  await assert.rejects(records.transition({ context, productKey: 'topups', recordId: '31',
    fromStatuses: ['quoting'], toStatus: 'quoted', expectedUpdatedAt: 'not-a-date' }), /Invalid expected record update timestamp/);
  assert.equal(calls.length, 0);
});

test('transitionMany updates multiple tenant records and audit events in one transaction', async () => {
  const { records, calls } = fixture({ recordStates: {
    '31': { record_type: 'payment', status: 'pending' },
    '32': { record_type: 'store_order', status: 'payment_pending' }
  } });
  const updated = await records.transitionMany({
    context,
    transitions: [
      { productKey: 'store', recordId: '32', fromStatuses: ['payment_pending'], toStatus: 'paid', result: { paymentId: '31' } },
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
  const { records, calls } = fixture({ failProjectEvent: true, recordStates: {
    '31': { record_type: 'payment', status: 'pending' },
    '32': { record_type: 'store_order', status: 'payment_pending' }
  } });
  await assert.rejects(records.transitionMany({
    context,
    transitions: [
      { productKey: 'payments', recordId: '31', fromStatuses: ['pending'], toStatus: 'succeeded' },
      { productKey: 'store', recordId: '32', fromStatuses: ['payment_pending'], toStatus: 'paid' }
    ]
  }), /audit insert failed/);
  assert.equal(calls.filter(call => call.sql === 'BEGIN').length, 1);
  assert.equal(calls.filter(call => call.sql === 'ROLLBACK').length, 1);
  assert.equal(calls.some(call => call.sql === 'COMMIT'), false);
});

test('transitionMany rejects a mismatched linked payment outcome before any update', async () => {
  const { records, calls } = fixture({ recordStates: {
    '31': { record_type: 'payment', status: 'pending' },
    '32': { record_type: 'store_order', status: 'payment_pending' }
  } });
  await assert.rejects(records.transitionMany({
    context,
    transitions: [
      { productKey: 'payments', recordId: '31', fromStatuses: ['pending'], toStatus: 'succeeded' },
      { productKey: 'store', recordId: '32', fromStatuses: ['payment_pending'], toStatus: 'payment_failed' }
    ]
  }), /atomic pair/);
  assert.equal(calls.some(call => call.sql.includes('UPDATE product_engine_records')), false);
  assert.ok(calls.some(call => call.sql === 'ROLLBACK'));
});

test('transitionMany rejects duplicate record targets and malformed batches before connecting', async () => {
  const { records, calls } = fixture();
  await assert.rejects(records.transitionMany({
    context,
    transitions: [
      { productKey: 'payments', recordId: '31', fromStatuses: ['pending'], toStatus: 'succeeded' },
      { productKey: 'store', recordId: '31', fromStatuses: ['payment_pending'], toStatus: 'paid' }
    ]
  }), /same record more than once/);
  await assert.rejects(records.transitionMany({ context, transitions: [] }), /between 2 and 10/);
  assert.equal(calls.length, 0);
});

test('transitionMany rolls back the first update when a later record state no longer matches', async () => {
  const { records, calls } = fixture({ failSecondUpdate: true, recordStates: {
    '31': { record_type: 'payment', status: 'pending' },
    '32': { record_type: 'store_order', status: 'payment_pending' }
  } });
  await assert.rejects(records.transitionMany({
    context,
    transitions: [
      { productKey: 'payments', recordId: '31', fromStatuses: ['pending'], toStatus: 'succeeded' },
      { productKey: 'store', recordId: '32', fromStatuses: ['payment_pending'], toStatus: 'paid' }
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
