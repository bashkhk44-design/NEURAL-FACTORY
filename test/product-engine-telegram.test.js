'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createTelegramProductEngineDispatcher } = require('../product-engine-telegram');

const trustedBot = { projectId: '42', botId: '17', clientTelegramUserId: '80001' };
const privateContext = { from: { id: 123456 }, chat: { id: 123456, type: 'private' } };

test('Telegram dispatcher binds project and bot identity from trusted construction context', async () => {
  const calls = [];
  const dispatcher = createTelegramProductEngineDispatcher({
    ...trustedBot,
    service: { dispatch: async input => { calls.push(input); return 'ok'; } }
  });
  const payload = { projectId: '999', botId: '999', clientTelegramUserId: '999999', requestedBy: 'untrusted' };
  const result = await dispatcher.dispatch(privateContext, {
    productKey: 'custom',
    action: 'submit_requirements',
    payload
  });

  assert.equal(result, 'ok');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].clientTelegramUserId, '80001');
  assert.equal(calls[0].actorTelegramUserId, '123456');
  assert.equal(calls[0].projectId, '42');
  assert.equal(calls[0].botId, '17');
  assert.equal(calls[0].payload, payload);
});

test('Telegram dispatcher requires trusted project and bot identity at construction', () => {
  const service = { dispatch: async () => 'unused' };
  assert.throws(() => createTelegramProductEngineDispatcher({ service }), /trusted database project ID/);
  assert.throws(() => createTelegramProductEngineDispatcher({ service, projectId: '42' }), /trusted database bot ID/);
  assert.throws(() => createTelegramProductEngineDispatcher({ service, projectId: '../42', botId: '17' }), /trusted database project ID/);
  assert.throws(() => createTelegramProductEngineDispatcher({ service, projectId: '42', botId: '17; DROP TABLE', clientTelegramUserId: '80001' }), /trusted database bot ID/);
  assert.throws(() => createTelegramProductEngineDispatcher({ service, projectId: '42', botId: '17' }), /trusted database client Telegram ID/);
});

test('Telegram dispatcher rejects missing or invalid Telegram sender before service dispatch', async () => {
  let calls = 0;
  const dispatcher = createTelegramProductEngineDispatcher({
    ...trustedBot,
    service: { dispatch: async () => { calls += 1; } }
  });

  for (const ctx of [null, {}, { from: {} }, { from: { id: 0 } },
    { from: { id: -1 } }, { from: { id: '123' } }, { from: { id: Number.MAX_SAFE_INTEGER + 1 } }]) {
    await assert.rejects(dispatcher.dispatch(ctx, {
      productKey: 'custom', action: 'submit_requirements'
    }), /verified Telegram sender/);
  }
  assert.equal(calls, 0);
});

test('Telegram dispatcher accepts only the sender private chat', async () => {
  let calls = 0;
  const dispatcher = createTelegramProductEngineDispatcher({
    ...trustedBot,
    service: { dispatch: async () => { calls += 1; } }
  });
  for (const ctx of [
    { from: { id: 123456 }, chat: { id: -100123456, type: 'supergroup' } },
    { from: { id: 123456 }, chat: { id: 654321, type: 'private' } },
    { from: { id: 123456 }, chat: { id: 123456, type: 'group' } }
  ]) {
    await assert.rejects(dispatcher.dispatch(ctx, {
      productKey: 'custom', action: 'submit_requirements'
    }), /sender private chat/);
  }
  assert.equal(calls, 0);
});

test('Telegram dispatcher requires a usable service and action descriptor', async () => {
  assert.throws(
    () => createTelegramProductEngineDispatcher({ ...trustedBot, service: {} }),
    /service with dispatch/
  );
  const dispatcher = createTelegramProductEngineDispatcher({
    ...trustedBot, service: { dispatch: async () => 'unexpected' }
  });
  await assert.rejects(dispatcher.dispatch(privateContext, {
    productKey: '', action: 'submit_requirements'
  }), /product key and action/);
});

test('client Telegram dispatcher refuses privileged owner and staff actions', async () => {
  let calls = 0;
  const dispatcher = createTelegramProductEngineDispatcher({
    ...trustedBot,
    service: { dispatch: async () => { calls += 1; } }
  });
  for (const [productKey, action] of [
    ['custom', 'approve_specification'],
    ['support', 'staff_reply']
  ]) {
    await assert.rejects(dispatcher.dispatch(privateContext, {
      productKey, action, payload: {}
    }), /separate authorized dispatcher/);
  }
  assert.equal(calls, 0);
});
