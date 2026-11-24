'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createProductEngineTelegramAuthorizers } = require('../product-engine-telegram-authorizers');

const adminContext = {
  from: { id: 7001 },
  chat: { id: 7001, type: 'private' }
};

test('authorizes only the configured owner in a matching private Telegram chat', () => {
  const auth = createProductEngineTelegramAuthorizers({ adminId: '7001' });
  assert.equal(auth.authorizeActor(adminContext, { role: 'owner', projectId: '42' }), true);
  assert.equal(auth.authorizeActor({
    from: { id: 7001 }, chat: { id: -100, type: 'supergroup' }
  }, { role: 'owner', projectId: '42' }), false);
  assert.equal(auth.authorizeActor({
    from: { id: 8002 }, chat: { id: 8002, type: 'private' }
  }, { role: 'owner', projectId: '42' }), false);
});

test('rejects unsupported roles and malformed project identifiers', () => {
  const auth = createProductEngineTelegramAuthorizers({ adminId: '7001' });
  assert.equal(auth.authorizeActor(adminContext, { role: 'staff', projectId: '42' }), false);
  assert.equal(auth.authorizeActor(adminContext, { role: 'owner', projectId: '42;DROP' }), false);
  assert.equal(auth.authorizeStaff({}), false);
});

test('owner workflow authorization accepts the project owner and configured administrator only', () => {
  const auth = createProductEngineTelegramAuthorizers({ adminId: '7001' });
  const ownerContext = {
    tenant: { telegramUserId: '9001' },
    actor: { telegramUserId: '9001' },
    project: { id: '42' }
  };
  assert.equal(auth.authorizeOwner({
    context: ownerContext, actorTelegramUserId: '9001', projectId: '42'
  }), true);
  assert.equal(auth.authorizeOwner({
    context: { ...ownerContext, actor: { telegramUserId: '8002' } },
    actorTelegramUserId: '8002', projectId: '42'
  }), false);
  assert.equal(auth.authorizeOwner({
    context: { ...ownerContext, actor: { telegramUserId: '7001' } },
    actorTelegramUserId: '7001', projectId: '42'
  }), true);
  assert.equal(auth.authorizeOwner({
    context: ownerContext, actorTelegramUserId: '9001', projectId: '99'
  }), false);
  assert.equal(auth.authorizeOwner({
    context: { ...ownerContext, tenant: { telegramUserId: '9002' } },
    actorTelegramUserId: '9001', projectId: '42'
  }), false);
});

test('rejects missing or invalid configured administrator IDs', () => {
  for (const adminId of [undefined, null, '', 'admin', '-1']) {
    assert.throws(() => createProductEngineTelegramAuthorizers({ adminId }), /numeric configured Telegram administrator ID/);
  }
});
