'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  createTelegramPrivilegedProductEngineDispatcher
} = require('../product-engine-telegram-privileged');

function setup({ allowed = true, tenant = null } = {}) {
  const calls = [];
  const service = {
    async dispatchPrivileged(input) {
      calls.push(input);
      return { accepted: true };
    }
  };
  const pool = {
    async query(sql, params) {
      calls.push({ sql, params });
      return tenant === null
        ? { rowCount: 1, rows: [{ project_id: '42', client_id: '7', telegram_user_id: '9001' }] }
        : tenant;
    }
  };
  const authorizeActor = async (ctx, details) => {
    calls.push({ authorization: details, sender: ctx.from.id });
    return allowed;
  };
  return {
    calls,
    dispatcher: createTelegramPrivilegedProductEngineDispatcher({
      service, pool, authorizeActor
    })
  };
}

const ownerCtx = {
  from: { id: 7001 },
  chat: { id: 7001, type: 'private' }
};

test('privileged dispatcher derives actor from private Telegram context and tenant from DB', async () => {
  const { calls, dispatcher } = setup();
  const result = await dispatcher.dispatch(ownerCtx, {
    projectId: '42',
    productKey: 'custom',
    action: 'approve_specification',
    payload: { requestId: '12', clientTelegramUserId: 'attacker-value' }
  });
  assert.deepEqual(result, { accepted: true });
  const dispatch = calls.find(call => call && call.context);
  assert.equal(dispatch.context.tenant.telegramUserId, '9001');
  assert.equal(dispatch.context.tenant.clientId, '7');
  assert.equal(dispatch.context.actor.telegramUserId, '7001');
  assert.equal(dispatch.context.project.id, '42');
  assert.equal(dispatch.payload.clientTelegramUserId, 'attacker-value');
  assert.equal(calls.find(call => call.authorization)?.authorization.role, 'owner');
});

test('privileged dispatcher scopes staff replies to support and uses the staff role', async () => {
  const { calls, dispatcher } = setup();
  await dispatcher.dispatch(ownerCtx, {
    projectId: '42',
    productKey: 'support',
    action: 'staff_reply',
    payload: { ticketId: '15', message: 'تمت معالجة طلبك', idempotencyKey: 'staff_reply_0001' }
  });
  const authorization = calls.find(call => call.authorization)?.authorization;
  const dispatch = calls.find(call => call && call.context);
  assert.equal(authorization.role, 'staff');
  assert.equal(authorization.projectId, '42');
  assert.equal(dispatch.context.tenant.telegramUserId, '9001');
  assert.equal(dispatch.context.actor.telegramUserId, '7001');
  assert.equal(dispatch.productKey, 'support');
  assert.equal(dispatch.action, 'staff_reply');
});

test('privileged dispatcher rejects non-private or mismatched Telegram chat context', async () => {
  const { calls, dispatcher } = setup();
  await assert.rejects(
    dispatcher.dispatch({ from: { id: 7001 }, chat: { id: -100, type: 'supergroup' } }, {
      projectId: '42', productKey: 'custom', action: 'approve_specification'
    }),
    /private Telegram sender/
  );
  assert.equal(calls.length, 0);
});

test('privileged dispatcher rejects unauthorized actors before tenant lookup', async () => {
  const { calls, dispatcher } = setup({ allowed: false });
  await assert.rejects(
    dispatcher.dispatch(ownerCtx, {
      projectId: '42', productKey: 'custom', action: 'approve_specification'
    }),
    /authorization failed/
  );
  assert.equal(calls.some(call => call && call.sql), false);
  assert.equal(calls.some(call => call && call.context), false);
});

test('privileged dispatcher rejects customer actions and mismatched role/product pairs', async () => {
  const { calls, dispatcher } = setup();
  for (const input of [
    { projectId: '42', productKey: 'custom', action: 'submit_requirements' },
    { projectId: '42', productKey: 'support', action: 'approve_specification' },
    { projectId: '42', productKey: 'custom', action: 'staff_reply' }
  ]) {
    await assert.rejects(dispatcher.dispatch(ownerCtx, input), /only explicitly privileged/);
  }
  assert.equal(calls.length, 0);
});

test('privileged dispatcher fails closed when project tenant cannot be resolved', async () => {
  const { calls, dispatcher } = setup({ tenant: { rowCount: 0, rows: [] } });
  await assert.rejects(
    dispatcher.dispatch(ownerCtx, {
      projectId: '42', productKey: 'custom', action: 'approve_specification'
    }),
    /could not be authoritatively resolved/
  );
  assert.equal(calls.some(call => call && call.clientTelegramUserId), false);
});

test('privileged dispatcher rejects a tenant resolver result for a different project', async () => {
  const { calls, dispatcher } = setup({
    tenant: { rowCount: 1, rows: [{ project_id: '99', client_id: '7', telegram_user_id: '9001' }] }
  });
  await assert.rejects(
    dispatcher.dispatch(ownerCtx, {
      projectId: '42', productKey: 'custom', action: 'approve_specification'
    }),
    /could not be authoritatively resolved/
  );
  assert.equal(calls.some(call => call && call.clientTelegramUserId), false);
});

test('privileged dispatcher rejects malformed project identifiers', async () => {
  const { calls, dispatcher } = setup();
  await assert.rejects(
    dispatcher.dispatch(ownerCtx, {
      projectId: '42; DROP TABLE clients', productKey: 'custom', action: 'approve_specification'
    }),
    /valid project ID/
  );
  assert.equal(calls.length, 0);
});
