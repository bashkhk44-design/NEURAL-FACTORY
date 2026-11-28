'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { listProductEngines } = require('../product-engine-registry');
const { getConversationActionSchema } = require('../product-engine-conversation-schemas');
const { PRODUCT_KEYS } = require('../product-engine-workflow-handlers');

test('every customer action declared by the nine engines has one Telegram conversation schema', () => {
  const engines = listProductEngines();
  assert.deepEqual(engines.map(engine => engine.productKey), PRODUCT_KEYS);

  for (const engine of engines) {
    assert.ok(engine.customerActions.length > 0, engine.productKey + ' must expose customer actions');
    for (const action of engine.customerActions) {
      const schema = getConversationActionSchema(engine.productKey, action);
      assert.ok(schema, engine.productKey + '.' + action + ' has no Telegram conversation schema');
      assert.equal(schema.productKey, engine.productKey);
      assert.equal(schema.action, action);
      assert.ok(Array.isArray(schema.fields), engine.productKey + '.' + action + ' fields must be declared');
    }
  }
});

test('the complete nine-engine customer action inventory remains explicit and schema-backed', () => {
  const engines = new Map(listProductEngines().map(engine => [engine.productKey, engine]));
  const expected = [
    'media:search_catalog', 'media:view_details', 'media:request_access',
    'media:request_provider_options', 'media:approve_provider_option',
    'topups:browse_offers', 'topups:request_quote', 'topups:confirm_order',
    'topups:track_order', 'topups:request_refund',
    'store:browse_products', 'store:view_cart', 'store:add_to_cart',
    'store:remove_from_cart', 'store:request_checkout_quote', 'store:confirm_checkout',
    'store:create_payment', 'store:cancel_order', 'store:track_order',
    'restaurant:browse_menu', 'restaurant:request_order_quote', 'restaurant:confirm_order',
    'restaurant:track_order', 'restaurant:cancel_order',
    'booking:search_availability', 'booking:request_reservation', 'booking:confirm_reservation',
    'booking:reconcile_reservation', 'booking:cancel_reservation',
    'services:submit_request', 'services:request_quote', 'services:confirm_quote',
    'services:track_request', 'services:accept_delivery',
    'support:open_ticket', 'support:list_tickets', 'support:get_ticket',
    'support:reply', 'support:escalate', 'support:close_ticket',
    'payments:create_payment', 'payments:reconcile_payment',
    'custom:submit_requirements', 'custom:update_requirements', 'custom:submit_specification'
  ];

  const expectedByEngine = new Map();
  for (const key of expected) {
    const [productKey, action] = key.split(':');
    if (!expectedByEngine.has(productKey)) expectedByEngine.set(productKey, []);
    expectedByEngine.get(productKey).push(action);
  }
  assert.deepEqual([...expectedByEngine.keys()], PRODUCT_KEYS);
  for (const [productKey, actions] of expectedByEngine) {
    assert.deepEqual(engines.get(productKey).customerActions, actions, productKey + ' customer action inventory changed');
  }

  for (const key of expected) {
    const [productKey, action] = key.split(':');
    const engine = engines.get(productKey);
    assert.ok(engine, productKey + ' must be registered');
    assert.ok(engine.customerActions.includes(action), key + ' must be declared by its engine');
    assert.ok(getConversationActionSchema(productKey, action), key + ' must have a conversation schema');
  }
});
