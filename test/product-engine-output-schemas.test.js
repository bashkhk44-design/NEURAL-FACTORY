'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  OUTPUT_SCHEMA_VERSION,
  listActionOutputSchemas,
  getActionOutputSchema
} = require('../product-engine-output-schemas');
const { listConversationActionSchemas } = require('../product-engine-conversation-schemas');

function visitSchema(node, path = '$') {
  if (!node || typeof node !== 'object' || Array.isArray(node)) return;
  if (node.type === 'object') {
    assert.equal(node.additionalProperties, false, path + ' must reject undeclared fields');
    assert.ok(node.properties && typeof node.properties === 'object', path + ' must declare properties');
    assert.ok(Array.isArray(node.required), path + ' must declare required fields');
    for (const key of node.required) {
      assert.ok(Object.prototype.hasOwnProperty.call(node.properties, key),
        path + ' requires undeclared field ' + key);
    }
    for (const [key, value] of Object.entries(node.properties)) visitSchema(value, path + '.' + key);
  }
  if (node.type === 'array') {
    assert.ok(node.items, path + ' must declare item schema');
    visitSchema(node.items, path + '[]');
  }
  if (Array.isArray(node.anyOf)) node.anyOf.forEach((item, index) => visitSchema(item, path + '.anyOf[' + index + ']'));
}

test('strict output schemas cover every customer action exactly once', () => {
  const schemas = listActionOutputSchemas();
  const actions = listConversationActionSchemas();
  assert.equal(OUTPUT_SCHEMA_VERSION, '1.0.0');
  assert.equal(schemas.length, 45);
  assert.equal(schemas.length, actions.length);
  const ids = new Set(schemas.map(item => item.$id));
  assert.equal(ids.size, 45);
  for (const action of actions) {
    const output = getActionOutputSchema(action.productKey, action.action);
    assert.ok(output, 'missing output schema for ' + action.productKey + '.' + action.action);
    assert.equal(output.$schema, 'https://json-schema.org/draft/2020-12/schema');
    visitSchema(output, action.productKey + '.' + action.action);
  }
});

test('payment and media access schemas constrain customer-visible URLs to HTTPS', () => {
  const payment = getActionOutputSchema('payments', 'create_payment');
  const media = getActionOutputSchema('media', 'request_access');
  assert.equal(payment.properties.payment.properties.result.properties.checkoutUrl.pattern, '^https://');
  assert.equal(media.properties.access.properties.result.properties.accessUrl.pattern, '^https://');
  assert.deepEqual(
    getActionOutputSchema('store', 'create_payment').properties,
    getActionOutputSchema('payments', 'create_payment').properties
  );
});

test('privileged and unknown actions have no customer output schema', () => {
  assert.equal(getActionOutputSchema('custom', 'approve_specification'), null);
  assert.equal(getActionOutputSchema('support', 'staff_reply'), null);
  assert.equal(getActionOutputSchema('games', 'play'), null);
});
