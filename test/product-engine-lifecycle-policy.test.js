'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  REGISTRY, getLifecycle, assertInitialStatus, assertTransition, assertTransitionBatch
} = require('../product-engine-lifecycle-policy');

test('registry covers the active engine record types and is immutable', () => {
  assert.equal(Object.keys(REGISTRY).length, 11);
  assert.ok(Object.isFrozen(REGISTRY));
  assert.ok(Object.isFrozen(getLifecycle('topups', 'topup_order').transitions));
  assert.equal(getLifecycle('games', 'product_game'), null);
});

test('initial states are type-aware and reject syntactically valid but wrong states', () => {
  assert.equal(assertInitialStatus('topups', 'topup_order', 'quoting'), true);
  assert.equal(assertInitialStatus('support', 'support_message', 'recorded'), true);
  assert.throws(() => assertInitialStatus('topups', 'topup_order', 'requested'), /Initial status/);
  assert.throws(() => assertInitialStatus('support', 'support_ticket', 'waiting_for_staff'), /Initial status/);
  assert.throws(() => assertInitialStatus('games', 'product_game', 'requested'), /Unregistered/);
});

test('allowed lifecycle edges succeed and invalid/backward/self edges fail closed', () => {
  assert.equal(assertTransition('store', 'store_order', 'awaiting_payment', 'payment_pending'), true);
  assert.equal(assertTransition('restaurant', 'restaurant_order', 'accepted', 'completed'), true);
  assert.equal(assertTransition('booking', 'booking_reservation', 'confirming', 'confirmed'), true);
  assert.throws(() => assertTransition('store', 'store_order', 'paid', 'awaiting_payment'), /not allowed/);
  assert.throws(() => assertTransition('support', 'support_ticket', 'open', 'open'), /not allowed/);
  assertTransition('topups', 'topup_order', 'provider_pending', 'provider_pending');
  assertTransition('services', 'service_request', 'in_progress', 'in_progress');
  assertTransition('custom', 'custom_project_request', 'collecting_requirements', 'collecting_requirements');
  assert.throws(() => assertTransition('services', 'service_request', 'delivery_reconciliation_required', 'delivered'), /not allowed/);
  assertTransition('booking', 'booking_reservation', 'cancellation_reconciliation_required', 'confirmed');
  assert.throws(() => assertTransition('booking', 'booking_reservation', 'cancellation_reconciliation_required', 'slot_unavailable'), /not allowed/);
});

test('booking reconciliation outcomes remain operation-specific', () => {
  assertTransition('booking', 'booking_reservation', 'reservation_reconciliation_required', 'held');
  assertTransition('booking', 'booking_reservation', 'confirmation_reconciliation_required', 'confirmed');
  assertTransition('booking', 'booking_reservation', 'cancellation_reconciliation_required', 'cancelled');
  assert.throws(() => assertTransition('booking', 'booking_reservation', 'cancellation_reconciliation_required', 'slot_unavailable'), /not allowed/);
});

test('support legacy waiting state and service legacy delivery reconciliation are not writable', () => {
  assert.equal(getLifecycle('support', 'support_ticket').transitions.waiting_for_staff, undefined);
  assert.equal(getLifecycle('services', 'service_request').transitions.delivery_reconciliation_required, undefined);
});

test('linked payment creation and settlement require matching store-order atomic pairs', () => {
  assert.equal(assertTransitionBatch([
    { productKey: 'payments', recordType: 'payment', recordId: '1', fromStatus: 'creating', toStatus: 'provider_request_pending' },
    { productKey: 'store', recordType: 'store_order', recordId: '2', fromStatus: 'awaiting_payment', toStatus: 'payment_pending' }
  ]), true);
  assert.equal(assertTransitionBatch([
    { productKey: 'payments', recordType: 'payment', recordId: '1', fromStatus: 'pending', toStatus: 'succeeded' },
    { productKey: 'store', recordType: 'store_order', recordId: '2', fromStatus: 'payment_pending', toStatus: 'paid' }
  ]), true);
  assert.throws(() => assertTransitionBatch([
    { productKey: 'payments', recordType: 'payment', recordId: '1', fromStatus: 'pending', toStatus: 'succeeded' },
    { productKey: 'store', recordType: 'store_order', recordId: '2', fromStatus: 'payment_pending', toStatus: 'payment_failed' }
  ]), /atomic pair/);
});

test('webhook batches cannot settle creation-uncertain payments', () => {
  assert.throws(() => assertTransitionBatch([
    { productKey: 'payments', recordType: 'payment', recordId: '1',
      fromStatus: 'creation_reconciliation_required', toStatus: 'succeeded' },
    { productKey: 'payments', recordType: 'payment_event', recordId: '3',
      fromStatus: 'received', toStatus: 'applied' }
  ]), /webhook cannot settle/);
  assert.equal(assertTransitionBatch([
    { productKey: 'payments', recordType: 'payment', recordId: '1',
      fromStatus: 'reconciliation_required', toStatus: 'succeeded' },
    { productKey: 'payments', recordType: 'payment_event', recordId: '3',
      fromStatus: 'received', toStatus: 'applied' }
  ]), true);
});

test('batch rejects duplicate record targets and invalid individual edges', () => {
  assert.throws(() => assertTransitionBatch([
    { productKey: 'payments', recordType: 'payment', recordId: '1', fromStatus: 'creating', toStatus: 'pending' },
    { productKey: 'payments', recordType: 'payment_event', recordId: '1', fromStatus: 'received', toStatus: 'applied' }
  ]), /same record twice/);
  assert.throws(() => assertTransitionBatch([
    { productKey: 'payments', recordType: 'payment', fromStatus: 'creating', toStatus: 'paid' }
  ]), /not allowed/);
});
