'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createProductEngineConversationRepository } = require('../product-engine-conversation-repository');

function createPool({ dispatchRow = true } = {}) {
  const calls = [];
  const client = {
    async query(sql, values) {
      calls.push({ sql, values });
      if (/RETURNING id, session_id, bot_id, project_id, client_id, telegram_user_id/.test(sql)) {
        return dispatchRow
          ? { rowCount: 1, rows: [{
            id: '41', session_id: '12', bot_id: '3', project_id: '2',
            client_id: '1', telegram_user_id: '90001'
          }] }
          : { rowCount: 0, rows: [] };
      }
      if (/RETURNING id/.test(sql) && /INSERT INTO product_engine_result_notifications/.test(sql)) {
        return { rowCount: 1, rows: [{ id: '91' }] };
      }
      return { rowCount: 0, rows: [] };
    },
    release() { calls.push({ sql: 'RELEASE' }); }
  };
  return {
    calls,
    pool: {
      async connect() { return client; },
      async query() { throw new Error('unexpected pool query'); }
    }
  };
}

const payload = {
  resultId: 'dispatch-41',
  correlationId: 'tg:3:77',
  status: 'succeeded',
  message: 'تم تنفيذ طلبك بنجاح.'
};

test('dispatch completion and notification insertion share one database transaction and trusted tenant scope', async () => {
  const { pool, calls } = createPool();
  const repository = createProductEngineConversationRepository({ pool });
  const result = await repository.completeOutboxWithNotification({
    id: '41', workerId: 'dispatch-worker', leaseGeneration: '7',
    leaseSeconds: 30, notificationKind: 'execution_result', payload
  });
  assert.deepEqual(result, { completed: true, notificationId: '91' });
  const beginIndex = calls.findIndex(call => call.sql === 'BEGIN');
  const completeIndex = calls.findIndex(call => /UPDATE product_engine_conversation_outbox/.test(call.sql));
  const insertIndex = calls.findIndex(call => /INSERT INTO product_engine_result_notifications/.test(call.sql));
  const commitIndex = calls.findIndex(call => call.sql === 'COMMIT');
  assert.ok(beginIndex >= 0 && beginIndex < completeIndex);
  assert.ok(completeIndex < insertIndex && insertIndex < commitIndex);
  assert.match(calls[completeIndex].sql, /locked_by = \$2 AND lease_generation = \$3/);
  assert.match(calls[completeIndex].sql, /locked_at >= NOW\(\)/);
  assert.deepEqual(calls[insertIndex].values.slice(0, 7), [
    '41', '12', '3', '2', '1', '90001', 'execution_result'
  ]);
  assert.equal(calls.at(-1).sql, 'RELEASE');
});

test('stale dispatch lease creates no notification', async () => {
  const { pool, calls } = createPool({ dispatchRow: false });
  const repository = createProductEngineConversationRepository({ pool });
  const result = await repository.completeOutboxWithNotification({
    id: '41', workerId: 'old-worker', leaseGeneration: '6',
    leaseSeconds: 30, notificationKind: 'execution_result', payload
  });
  assert.equal(result, null);
  assert.equal(calls.some(call => /INSERT INTO product_engine_result_notifications/.test(call.sql)), false);
  assert.ok(calls.some(call => call.sql === 'ROLLBACK'));
});

test('atomic notification completion rejects secrets and invalid result envelopes before opening a transaction', async () => {
  const { pool, calls } = createPool();
  const repository = createProductEngineConversationRepository({ pool });
  await assert.rejects(repository.completeOutboxWithNotification({
    id: '41', workerId: 'dispatch-worker', leaseGeneration: '7',
    notificationKind: 'execution_result',
    payload: { ...payload, apiToken: 'must-not-persist' }
  }), /Secret material is not allowed/);
  await assert.rejects(repository.completeOutboxWithNotification({
    id: '41', workerId: 'dispatch-worker', leaseGeneration: '7',
    notificationKind: 'execution_result',
    payload: { resultId: 'r', status: 'unknown', message: 'bad' }
  }), /envelope is invalid/);
  assert.equal(calls.length, 0);
});
