'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createConversationOutboxDispatch } = require('../product-engine-telegram-runtime');

test('conversation outbox dispatch binds verified tenant identity and routes through service dispatch', async () => {
  const calls = [];
  const dispatch = createConversationOutboxDispatch({
    dispatch: async input => {
      calls.push(input);
      return { accepted: true };
    }
  });
  const result = await dispatch({
    clientTelegramUserId: '7001',
    actorTelegramUserId: '9001',
    projectId: '81',
    botId: '92',
    productKey: 'store',
    action: 'browse_products',
    payload: { category: 'books' },
    correlationId: 'tg:92:17'
  });
  assert.deepEqual(result, { accepted: true });
  assert.deepEqual(calls, [{
    clientTelegramUserId: '7001',
    actorTelegramUserId: '9001',
    projectId: '81',
    botId: '92',
    productKey: 'store',
    action: 'browse_products',
    payload: { category: 'books' },
    correlationId: 'tg:92:17'
  }]);
});

test('conversation outbox dispatch rejects incomplete trusted tenant scope before service invocation', async () => {
  let called = false;
  const dispatch = createConversationOutboxDispatch({
    dispatch: async () => { called = true; }
  });
  await assert.rejects(
    dispatch({
      clientTelegramUserId: '7001',
      actorTelegramUserId: '9001',
      projectId: '',
      botId: '92',
      productKey: 'store',
      action: 'browse_products',
      payload: {}
    }),
    /projectId is invalid/
  );
  assert.equal(called, false);
});

test('conversation outbox dispatch requires a real engine service', () => {
  assert.throws(() => createConversationOutboxDispatch({}), /service with dispatch/);
});
