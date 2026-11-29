'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  CUSTOMER_PROJECTIONS,
  projectBookingAvailability,
  projectStoreCart,
  projectCustomerOutput
} = require('../product-engine-customer-projections');

test('booking availability projection allowlists validated customer fields', () => {
  const projected = projectBookingAvailability([{
    slotId: 'slot-42',
    startsAt: '2026-11-26T10:00:00.000Z',
    endsAt: '2026-11-26T11:00:00.000Z',
    currency: 'TRY',
    amountMinor: 2500,
    providerSecret: 'must-not-leak',
    accessUrl: 'https://private.example'
  }]);
  assert.deepEqual(projected, [{
    slotId: 'slot-42',
    startsAt: '2026-11-26T10:00:00.000Z',
    endsAt: '2026-11-26T11:00:00.000Z',
    currency: 'TRY',
    amountMinor: 2500
  }]);
  assert.doesNotMatch(JSON.stringify(projected), /providerSecret|must-not-leak|accessUrl|private.example/);
});

test('booking availability projection accepts an empty result', () => {
  assert.deepEqual(projectBookingAvailability([]), []);
});

test('booking availability projection rejects malformed slots and loose timestamps', () => {
  const valid = {
    slotId: 'slot-42',
    startsAt: '2026-11-26T10:00:00.000Z',
    endsAt: '2026-11-26T11:00:00.000Z',
    currency: 'TRY',
    amountMinor: 2500
  };
  for (const invalid of [
    { ...valid, slotId: '../secret' },
    { ...valid, startsAt: 'November 26, 2026 10:00' },
    { ...valid, endsAt: '2026-11-26T09:00:00.000Z' },
    { ...valid, amountMinor: -1 },
    { ...valid, currency: 'try' }
  ]) {
    assert.throws(() => projectBookingAvailability([invalid]), /invalid|normalized|later/i);
  }
  assert.throws(() => projectBookingAvailability({}), /array/);
});

test('store cart projection strips internal fields and preserves only validated display data', () => {
  const projected = projectStoreCart({
    revision: 3,
    items: [
      {
        productId: 'sku-1',
        title: 'Blue shirt',
        quantity: 2,
        unitAmountMinor: 1200,
        currency: 'TRY',
        inStock: true,
        providerReference: 'private-ref',
        internalCost: 400
      },
      { productId: 'sku-2', quantity: 1, unavailable: true, providerSecret: 'secret' }
    ],
    tenantId: 'must-not-leak'
  });
  assert.deepEqual(projected, {
    revision: 3,
    items: [
      {
        productId: 'sku-1',
        quantity: 2,
        title: 'Blue shirt',
        unitAmountMinor: 1200,
        currency: 'TRY',
        inStock: true
      },
      { productId: 'sku-2', quantity: 1, unavailable: true }
    ]
  });
  assert.doesNotMatch(JSON.stringify(projected), /providerReference|internalCost|tenantId|providerSecret|secret/);
});

test('store cart projection accepts an empty cart and rejects malformed items', () => {
  assert.deepEqual(projectStoreCart({ revision: 0, items: [] }), { revision: 0, items: [] });
  for (const invalid of [
    { revision: -1, items: [] },
    { revision: 0, items: [{ productId: 'sku-1', quantity: 0, title: 'X' }] },
    { revision: 0, items: [{ productId: 'sku-1', quantity: 1, title: 'X' }, { productId: 'sku-1', quantity: 2, title: 'Y' }] },
    { revision: 0, items: [{ productId: 'sku-1', quantity: 1 }] },
    { revision: 0, items: [{ productId: 'sku-1', quantity: 1, title: 'X', unitAmountMinor: 10 }] }
  ]) {
    assert.throws(() => projectStoreCart(invalid));
  }
});

test('customer projection lookup is explicit and leaves unsupported actions pending', () => {
  assert.deepEqual(projectCustomerOutput('booking', 'search_availability', []), []);
  assert.deepEqual(projectCustomerOutput('store', 'view_cart', { revision: 0, items: [] }), { revision: 0, items: [] });
  assert.equal(projectCustomerOutput('payments', 'create_payment', {}), null);
  assert.deepEqual(Object.keys(CUSTOMER_PROJECTIONS).sort(), [
    'booking.search_availability', 'store.view_cart'
  ]);
});
