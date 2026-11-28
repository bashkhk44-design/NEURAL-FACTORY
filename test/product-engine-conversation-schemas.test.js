'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { listProductEngines } = require('../product-engine-registry');
const {
  PRODUCT_KEYS,
  getConversationActionSchema,
  listConversationActionSchemas,
  validateConversationAnswer,
  validateConversationServerValues,
  buildActionPayload
} = require('../product-engine-conversation-schemas');

test('conversation schema registry covers every customer action and excludes privileged/internal actions', () => {
  const engines = listProductEngines();
  const schemas = listConversationActionSchemas();
  assert.deepEqual(new Set(schemas.map(item => item.productKey)), new Set(PRODUCT_KEYS));
  for (const engine of engines) {
    const declared = [...engine.customerActions].sort();
    const defined = schemas.filter(item => item.productKey === engine.productKey)
      .map(item => item.action).sort();
    assert.deepEqual(defined, declared, engine.productKey + ' conversation schema parity');
    for (const action of [...engine.privilegedActions, ...engine.internalActions]) {
      assert.equal(getConversationActionSchema(engine.productKey, action), null);
    }
  }
});

test('conversation schema snapshots cannot mutate the canonical definitions', () => {
  const snapshot = listConversationActionSchemas();
  const store = snapshot.find(item => item.productKey === 'store' && item.action === 'request_checkout_quote');
  store.fields[0].maxItems = 999;
  assert.equal(
    getConversationActionSchema('store', 'request_checkout_quote').fields[0].maxItems,
    20
  );
});

test('user-entered values are normalized and strictly validated', () => {
  const media = getConversationActionSchema('media', 'search_catalog');
  assert.equal(validateConversationAnswer(media, 'query', '  movies  '), 'movies');
  assert.equal(validateConversationAnswer(media, 'territory', 'tr'), 'TR');

  const payment = getConversationActionSchema('payments', 'create_payment');
  assert.equal(validateConversationAnswer(payment, 'amountMinor', '2500'), 2500);
  assert.equal(validateConversationAnswer(payment, 'currency', 'try'), 'TRY');
  assert.throws(() => validateConversationAnswer(payment, 'amountMinor', '2.5'), /integer/);
  assert.throws(() => validateConversationAnswer(payment, 'currency', 'US'), /ISO 4217/);

  const booking = getConversationActionSchema('booking', 'search_availability');
  assert.equal(
    validateConversationAnswer(booking, 'from', '2026-11-23T10:00:00Z'),
    '2026-11-23T10:00:00.000Z'
  );
  assert.throws(() => validateConversationAnswer(booking, 'from', 'not-a-date'), /explicit timezone|valid date\/time/);
  assert.throws(() => validateConversationAnswer(booking, 'from', '2026-11-23T10:00:00'), /explicit timezone/);
  assert.throws(() => buildActionPayload({
    productKey: 'booking', action: 'search_availability',
    answers: { from: '2026-11-24T10:00:00Z', to: '2026-11-23T10:00:00Z' },
    serverValues: { serviceId: 'service-1' }
  }), /ordered and no longer than 93 days/);

  const custom = getConversationActionSchema('custom', 'submit_requirements');
  assert.deepEqual(
    validateConversationAnswer(custom, 'features', ['catalog', 'checkout', 'support']),
    ['catalog', 'checkout', 'support']
  );
  assert.deepEqual(
    validateConversationAnswer(custom, 'references', ['https://example.com/docs']),
    ['https://example.com/docs']
  );
  assert.deepEqual(
    validateConversationAnswer(custom, 'references', 'https://example.com/brief\nhttps://example.org/spec'),
    ['https://example.com/brief', 'https://example.org/spec']
  );
  assert.throws(
    () => validateConversationAnswer(custom, 'references', ['javascript:alert(1)']),
    /HTTP or HTTPS/
  );
});

test('payload builder obtains IDs and item selections only from server state', () => {
  const payload = buildActionPayload({
    productKey: 'store',
    action: 'request_checkout_quote',
    answers: {},
    serverValues: {
      items: [
        { productId: 'sku-1', quantity: '2' },
        { productId: 'sku-2', quantity: 1 }
      ]
    },
    idempotencyKey: 'checkout-key-0001'
  });
  assert.deepEqual(payload, {
    items: [
      { productId: 'sku-1', quantity: 2 },
      { productId: 'sku-2', quantity: 1 }
    ],
    idempotencyKey: 'checkout-key-0001'
  });
  assert.throws(() => buildActionPayload({
    productKey: 'store',
    action: 'request_checkout_quote',
    answers: { items: [{ productId: 'user-supplied', quantity: 1 }] },
    idempotencyKey: 'checkout-key-0001'
  }), /Unexpected or non-user-editable/);
  assert.throws(() => buildActionPayload({
    productKey: 'store',
    action: 'request_checkout_quote',
    answers: {},
    serverValues: { items: [{ productId: 'sku-1', quantity: 1 }] }
  }), /idempotency key/);
});

test('confirmation gates cannot be bypassed through ordinary user answers', () => {
  const action = getConversationActionSchema('topups', 'confirm_order');
  assert.throws(() => buildActionPayload({
    productKey: 'topups', action: 'confirm_order',
    answers: { confirmed: true },
    serverValues: { orderId: 'order-77' }
  }), /Unexpected or non-user-editable/);
  assert.throws(() => buildActionPayload({
    productKey: 'topups', action: 'confirm_order',
    answers: {}, serverValues: { orderId: 'order-77' }, confirmed: false
  }), /Explicit confirmation/);
  assert.deepEqual(buildActionPayload({
    productKey: 'topups', action: 'confirm_order',
    answers: {}, serverValues: { orderId: 'order-77' }, confirmed: true
  }), { confirmed: true, orderId: 'order-77' });
  assert.equal(action.requiresConfirmation, true);
});

test('restaurant customer schema does not expose unreviewed delivery address flow', () => {
  const restaurant = getConversationActionSchema('restaurant', 'request_order_quote');
  assert.deepEqual(restaurant.fields.find(item => item.name === 'fulfillment').values, ['pickup', 'dine_in']);
  assert.deepEqual(restaurant.blockedFulfillmentValues, ['delivery']);
  assert.throws(() => validateConversationAnswer(restaurant, 'fulfillment', 'delivery'), /allowed selection/);
});

test('optional fields use reviewed defaults and secret-bearing fields are rejected', () => {
  const support = buildActionPayload({
    productKey: 'support',
    action: 'open_ticket',
    answers: { subject: 'Need help', message: 'Cannot access account' },
    idempotencyKey: 'support-ticket-0001'
  });
  assert.equal(support.category, 'other');
  assert.equal(support.idempotencyKey, 'support-ticket-0001');

  assert.throws(() => buildActionPayload({
    productKey: 'custom',
    action: 'submit_requirements',
    answers: {
      title: 'Portal', productType: 'web', audience: 'customers',
      features: ['catalog'], apiToken: 'do-not-collect'
    },
    idempotencyKey: 'custom-request-0001'
  }), /Secret material/);
});

test('unknown actions and malformed answer containers fail closed', () => {
  assert.equal(getConversationActionSchema('games', 'play'), null);
  assert.throws(() => buildActionPayload({
    productKey: 'support', action: 'staff_reply', answers: {}, serverValues: {}
  }), /No customer conversation schema/);
  assert.throws(() => buildActionPayload({
    productKey: 'support', action: 'open_ticket', answers: [], serverValues: {}
  }), /plain object/);
});

test('validates and normalizes server-issued values before a conversation can persist them', () => {
  const media = getConversationActionSchema('media', 'request_access');
  assert.deepEqual(validateConversationServerValues(media, {
    itemId: 'catalog-item-1',
    sourceId: 'catalog-source-1'
  }), { itemId: 'catalog-item-1', sourceId: 'catalog-source-1' });
  assert.throws(() => validateConversationServerValues(media, {
    itemId: 'catalog-item-1'
  }), /Missing server-issued sourceId/);
  assert.throws(() => validateConversationServerValues(media, {
    itemId: 'bad id',
    sourceId: 'catalog-source-1'
  }), /Server-issued itemId is invalid/);
  assert.throws(() => validateConversationServerValues(media, {
    itemId: 'catalog-item-1',
    sourceId: 'catalog-source-1',
    forgedId: 'customer-value'
  }), /Unexpected server-managed/);
  const store = getConversationActionSchema('store', 'request_checkout_quote');
  assert.deepEqual(validateConversationServerValues(store, {
    items: [{ productId: 'sku-1', quantity: '2' }]
  }), { items: [{ productId: 'sku-1', quantity: 2 }] });
});

test('Store payment action accepts only a server-issued order reference', () => {
  const schema = getConversationActionSchema('store', 'create_payment');
  assert.equal(schema.visibility, 'contextual');
  assert.equal(schema.requiresConfirmation, true);
  assert.deepEqual(validateConversationServerValues(schema, { orderId: '77' }), { orderId: '77' });
  assert.throws(() => buildActionPayload({ productKey: 'store', action: 'create_payment', answers: {}, serverValues: { orderId: '77' } }), /Explicit confirmation/);
  assert.deepEqual(buildActionPayload({ productKey: 'store', action: 'create_payment', answers: {}, serverValues: { orderId: '77' }, confirmed: true }), { confirmed: true, orderId: '77' });
  assert.throws(() => validateConversationServerValues(schema, {}), /Missing server-issued orderId/);
  assert.throws(() => validateConversationServerValues(schema, { orderId: '77', amountMinor: 1 }), /Unexpected server-managed/);
});

test('media provider discovery and approval actions have bounded inputs and explicit confirmation', () => {
 const discovery = getConversationActionSchema('media', 'request_provider_options');
 const approval = getConversationActionSchema('media', 'approve_provider_option');
 assert.ok(discovery);
 assert.ok(approval);
 assert.equal(discovery.fields.find(field => field.name === 'idempotencyKey').source, 'server_generated');
 assert.equal(approval.requiresConfirmation, true);
 assert.equal(approval.fields.find(field => field.name === 'confirmed').source, 'confirmation');
});
