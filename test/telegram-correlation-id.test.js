'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  createTelegramCorrelationId, isCorrelationId,
  attachTelegramCorrelationId, getTelegramCorrelationId
} = require('../lib/telegram-correlation-id');

test('Telegram correlation id is deterministic and scoped to bot plus update', () => {
  assert.equal(createTelegramCorrelationId({ botId: '17', updateId: 901 }), 'tg:17:901');
  assert.equal(createTelegramCorrelationId({ botId: 17, updateId: '901' }), 'tg:17:901');
  assert.notEqual(
    createTelegramCorrelationId({ botId: 17, updateId: 901 }),
    createTelegramCorrelationId({ botId: 18, updateId: 901 })
  );
  assert.notEqual(
    createTelegramCorrelationId({ botId: 17, updateId: 901 }),
    createTelegramCorrelationId({ botId: 17, updateId: 902 })
  );
});

test('Telegram correlation id rejects malformed source identities', () => {
  assert.throws(() => createTelegramCorrelationId({ botId: '0', updateId: 1 }), /valid Telegram bot/);
  assert.throws(() => createTelegramCorrelationId({ botId: 'x', updateId: 1 }), /valid Telegram bot/);
  assert.throws(() => createTelegramCorrelationId({ botId: 1, updateId: -1 }), /valid Telegram bot/);
  assert.equal(isCorrelationId('tg:17:901'), true);
  assert.equal(isCorrelationId('Authorization:Bearer secret'), false);
});

test('correlation context is attached to the in-memory update without changing Telegram JSON', () => {
  const update = { update_id: 901, message: { text: '/start' } };
  const before = JSON.stringify(update);
  attachTelegramCorrelationId(update, 'tg:17:901');
  assert.equal(getTelegramCorrelationId(update), 'tg:17:901');
  assert.equal(JSON.stringify(update), before);
  assert.equal(Object.keys(update).includes('correlationId'), false);
  assert.throws(() => attachTelegramCorrelationId(update, 'bad id'), /valid correlationId/);
});
