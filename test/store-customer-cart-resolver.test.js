'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createConversationServerValueResolver } = require('../customer-bot-worker');

const scope = {
  projectId: '41', clientId: '9', telegramUserId: '7001', botId: '77'
};
const schema = {
  productKey: 'store', action: 'request_checkout_quote',
  fields: [{ name: 'items', type: 'items', source: 'server', required: true,
    itemIdKey: 'productId', minItems: 1, maxItems: 20, minQuantity: 1, maxQuantity: 99 }]
};

test('resolves checkout items from the persistent cart using verified bot and tenant scope', async () => {
  const calls = [];
  const resolver = createConversationServerValueResolver({
    pool: { async query(sql, params) {
      calls.push({ sql, params });
      return { rowCount: 1, rows: [{ items: [{ productId: 'shirt-blue', quantity: 2 }] }] };
    } }
  });
  const values = await resolver({ scope, schema });
  assert.deepEqual(values, { items: [{ productId: 'shirt-blue', quantity: 2 }] });
  assert.deepEqual(calls[0].params, ['41', '9', '7001', '77']);
  assert.match(calls[0].sql, /b\.active = TRUE/);
  assert.match(calls[0].sql, /cart\.telegram_user_id = \$3/);
});

test('fails closed when the customer cart is empty or malformed', async () => {
  const empty = createConversationServerValueResolver({
    pool: { async query() { return { rowCount: 0, rows: [] }; } }
  });
  await assert.rejects(empty({ scope, schema }), /cart is empty or invalid/);
  const malformed = createConversationServerValueResolver({
    pool: { async query() {
      return { rowCount: 1, rows: [{ items: [{ productId: 'shirt-blue', quantity: 0 }] }] };
    } }
  });
  await assert.rejects(malformed({ scope, schema }), /invalid item/);
});
