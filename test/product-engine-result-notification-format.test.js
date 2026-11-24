'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  findStatus,
  formatProductEngineResultNotification
} = require('../product-engine-result-notification-format');

const record = { id: '41' };

test('formats explicit successful outcomes without exposing raw engine result data', () => {
  for (const result of [
    { status: 'completed', accessToken: 'must-not-leak' },
    { order: { status: 'confirmed', providerReference: 'private-ref' } },
    { request: { status: 'completed' } }
  ]) {
    const formatted = formatProductEngineResultNotification({ result, record });
    assert.equal(formatted.payload.status, 'succeeded');
    assert.match(formatted.payload.message, /الحالة الحالية/);
    assert.doesNotMatch(JSON.stringify(formatted), /must-not-leak|private-ref/);
    assert.equal(formatted.payload.resultId, 'dispatch-41');
  }
});

test('does not claim success when the dispatch result has no recognized outcome', () => {
  for (const result of [null, {}, { accepted: true }, { status: 'provider_unknown' }]) {
    const formatted = formatProductEngineResultNotification({ result, record });
    assert.equal(formatted.payload.status, 'needs_customer_action');
    assert.match(formatted.payload.message, /لم نتأكد بعد من نتيجته النهائية/);
  }
});

test('does not treat intermediate or review states as completed work', () => {
  for (const status of ['quoted', 'submitted', 'created', 'open', 'pending', 'processing']) {
    const formatted = formatProductEngineResultNotification({ result: { status }, record });
    assert.equal(formatted.payload.status, 'needs_customer_action', status);
    assert.match(formatted.payload.message, /يحتاج إلى متابعة/);
  }
});

test('maps rejected and failed engine outcomes to distinct customer messages', () => {
  const rejected = formatProductEngineResultNotification({
    result: { request: { status: 'rejected' } }, record
  });
  const failed = formatProductEngineResultNotification({
    result: { order: { status: 'out_of_stock' } }, record
  });
  assert.equal(rejected.payload.status, 'rejected');
  assert.equal(failed.payload.status, 'failed');
  assert.notEqual(rejected.payload.message, failed.payload.message);
});

test('maps customer-action and pending states without reporting completion', () => {
  for (const status of ['awaiting_payment', 'pending', 'processing', 'spec_submitted']) {
    const formatted = formatProductEngineResultNotification({ result: { status }, record });
    assert.equal(formatted.payload.status, 'needs_customer_action');
    assert.match(formatted.payload.message, /يحتاج إلى متابعة/);
  }
});

test('uses only explicitly whitelisted status locations and rejects missing dispatch identity', () => {
  assert.equal(findStatus({ metadata: { status: 'completed' } }), null);
  assert.throws(() => formatProductEngineResultNotification({ result: { status: 'completed' }, record: {} }),
    /trusted dispatch record ID/);
});

test('recognizes the media engine access result and its authorization failure', () => {
  const authorized = formatProductEngineResultNotification({
    result: { access: { status: 'authorized', accessUrl: 'https://private.example/file' } },
    record
  });
  const failed = formatProductEngineResultNotification({
    result: { access: { status: 'authorization_failed' } },
    record
  });
  assert.equal(authorized.payload.status, 'succeeded');
  assert.equal(failed.payload.status, 'failed');
  assert.doesNotMatch(JSON.stringify(authorized), /private\.example/);
});

test('includes only validated HTTPS checkout links for pending payments', () => {
  const checkoutUrl = 'https://pay.example/checkout/session-42';
  const formatted = formatProductEngineResultNotification({
    result: { payment: { status: 'pending', result: { checkoutUrl } } },
    record
  });
  assert.equal(formatted.payload.status, 'needs_customer_action');
  assert.ok(formatted.payload.message.includes(checkoutUrl));
  for (const unsafe of [
    'http://pay.example/checkout/42',
    'https://user:password@pay.example/checkout/42',
    'javascript:alert(1)'
  ]) {
    const rejected = formatProductEngineResultNotification({
      result: { payment: { status: 'pending', result: { checkoutUrl: unsafe } } },
      record
    });
    assert.ok(!rejected.payload.message.includes(unsafe));
  }
});


test('awaiting-payment Store order notification includes the scoped customer payment command', () => {
  const formatted = formatProductEngineResultNotification({
    result: {
      id: '77',
      product_key: 'store',
      record_type: 'store_order',
      status: 'awaiting_payment'
    },
    record
  });
  assert.equal(formatted.payload.status, 'needs_customer_action');
  assert.match(formatted.payload.message, /رقم الطلب: 77/);
  assert.match(formatted.payload.message, /\/pay 77/);
});

test('payment continuation locator is not exposed for other products or record types', () => {
  for (const result of [
    { id: '77', product_key: 'payments', record_type: 'payment', status: 'awaiting_payment' },
    { id: '77', product_key: 'store', record_type: 'other', status: 'awaiting_payment' },
    { id: 'bad-id', product_key: 'store', record_type: 'store_order', status: 'awaiting_payment' }
  ]) {
    const formatted = formatProductEngineResultNotification({ result, record });
    assert.doesNotMatch(formatted.payload.message, /\/pay/);
  }
});
