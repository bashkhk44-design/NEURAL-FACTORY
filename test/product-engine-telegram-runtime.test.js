'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createProductEngineTelegramRuntime, createConversationOutboxDispatch } = require('../product-engine-telegram-runtime');

function createPool() {
  const calls = [];
  return {
    calls,
    async query(sql, params) {
      calls.push({ sql, params });
      throw new Error('Database access is not expected during composition');
    },
    async connect() {
      throw new Error('Database connection is not expected during composition');
    }
  };
}

test('composes customer and privileged Telegram dispatchers without database access', () => {
  const pool = createPool();
  const runtime = createProductEngineTelegramRuntime({
    pool,
    adminId: '123456789'
  });

  assert.deepEqual(runtime.productKeys, [
    'media', 'topups', 'store', 'restaurant', 'booking',
    'services', 'support', 'payments', 'custom'
  ]);
  assert.equal(typeof runtime.service.dispatch, 'function');
  assert.equal(typeof runtime.service.dispatchPrivileged, 'function');
  assert.equal(typeof runtime.createCustomerDispatcher, 'function');
  assert.equal(typeof runtime.staffRepository.grantStaff, 'function');
  assert.equal(typeof runtime.staffRepository.revokeStaff, 'function');
  assert.equal(typeof runtime.createCustomerDispatcher({ projectId: '7', botId: '12', clientTelegramUserId: '123456789' }).dispatch, 'function');
  assert.equal(typeof runtime.privileged.dispatch, 'function');
  assert.equal(Object.isFrozen(runtime), true);
  assert.equal(Object.isFrozen(runtime.productKeys), true);
  assert.equal(pool.calls.length, 0);
});

test('conversation outbox dispatch keeps the bot owner separate from the Telegram shopper', async () => {
  const calls = [];
  const dispatch = createConversationOutboxDispatch({
    async dispatch(input) { calls.push(input); return 'accepted'; }
  });
  const result = await dispatch({
    clientTelegramUserId: '80001',
    actorTelegramUserId: '90001',
    projectId: '41',
    botId: '77',
    correlationId: 'tg:77:123',
    productKey: 'store',
    action: 'view_cart',
    payload: {}
  });
  assert.equal(result, 'accepted');
  assert.deepEqual(calls[0], {
    clientTelegramUserId: '80001',
    actorTelegramUserId: '90001',
    projectId: '41',
    botId: '77',
    correlationId: 'tg:77:123',
    productKey: 'store',
    action: 'view_cart',
    payload: {}
  });
  await assert.rejects(dispatch({
    clientTelegramUserId: '80001', projectId: '41', botId: '77',
    productKey: 'store', action: 'view_cart', payload: {}
  }), /actorTelegramUserId is invalid/);
});

test('fails closed when the PostgreSQL pool or configured owner identity is invalid', () => {
  assert.throws(() => createProductEngineTelegramRuntime({
    pool: { query() {}, connect() {} },
    adminId: 'not-a-number'
  }), /numeric configured Telegram administrator ID/);

  assert.throws(() => createProductEngineTelegramRuntime({
    pool: { query() {} },
    adminId: '123456789'
  }), /PostgreSQL pool with query\/connect is required/);
});

test('keeps staff authorization denied until a project grant exists', async () => {
  const pool = createPool();
  pool.query = async (sql, params) => {
    pool.calls.push({ sql, params });
    if (sql.includes('FROM project_staff')) return { rowCount: 0, rows: [] };
    throw new Error('Unexpected tenant resolution after denied staff authorization');
  };
  const runtime = createProductEngineTelegramRuntime({
    pool,
    adminId: '123456789'
  });

  await assert.rejects(
    runtime.privileged.dispatch({
      from: { id: 123456789 },
      chat: { id: 123456789, type: 'private' }
    }, {
      projectId: '1',
      productKey: 'support',
      action: 'staff_reply',
      payload: { ticketId: '1', message: 'test' }
    }),
    /Privileged Telegram authorization failed/
  );
  assert.equal(pool.calls.length, 1);
});
