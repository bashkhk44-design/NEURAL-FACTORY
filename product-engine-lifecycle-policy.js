'use strict';

// Pure, fail-closed lifecycle contract for product_engine_records.
// This module deliberately performs no I/O and has no runtime dependencies.

function freezeLifecycle(initial, edges, terminal = []) {
  const transitions = {};
  for (const [from, targets] of Object.entries(edges)) {
    transitions[from] = Object.freeze([...new Set(targets)]);
  }
  return Object.freeze({
    initial: Object.freeze([...initial]),
    transitions: Object.freeze(transitions),
    terminal: Object.freeze([...new Set(terminal)])
  });
}

const REGISTRY = Object.freeze({
  'media:media_access': freezeLifecycle(['resolving'], {
    resolving: ['authorized', 'authorization_failed']
  }, ['authorized', 'authorization_failed']),

  'topups:topup_order': freezeLifecycle(['quoting'], {
    quoting: ['quoted', 'quote_reconciliation_required', 'failed'],
    quote_reconciliation_required: ['quoted', 'failed'],
    quoted: ['submitting'],
    submitting: ['provider_pending', 'fulfilled', 'failed', 'reconciliation_required'],
    provider_pending: ['provider_pending', 'fulfilled', 'failed'],
    reconciliation_required: ['provider_pending', 'fulfilled', 'failed'],
    fulfilled: ['refund_requested'],
    refund_requested: ['refund_pending', 'refunded', 'refund_rejected', 'refund_reconciliation_required'],
    refund_pending: ['refund_pending', 'refunded', 'refund_rejected'],
    refund_reconciliation_required: ['refund_pending', 'refunded', 'refund_rejected']
  }, ['failed', 'refunded', 'refund_rejected']),

  'store:store_order': freezeLifecycle(['quoting'], {
    quoting: ['quoted', 'quote_reconciliation_required', 'failed'],
    quote_reconciliation_required: ['quoted', 'failed'],
    quoted: ['reserving_stock'],
    reserving_stock: ['awaiting_payment', 'failed', 'stock_reconciliation_required'],
    stock_reconciliation_required: ['awaiting_payment', 'failed'],
    awaiting_payment: ['payment_pending', 'cancellation_requested'],
    payment_pending: ['paid', 'payment_failed'],
    payment_failed: ['cancellation_requested'],
    cancellation_requested: ['cancelled', 'cancellation_reconciliation_required'],
    cancellation_reconciliation_required: ['cancelled']
  }, ['failed', 'paid', 'cancelled']),

  'restaurant:restaurant_order': freezeLifecycle(['quoting'], {
    quoting: ['quoted', 'quote_reconciliation_required', 'failed'],
    quote_reconciliation_required: ['quoted', 'failed'],
    quoted: ['submitting', 'cancelling'],
    submitting: ['accepted', 'preparing', 'ready', 'completed', 'rejected', 'cancelled', 'cancellation_rejected', 'status_reconciliation_required'],
    status_reconciliation_required: ['accepted', 'preparing', 'ready', 'completed', 'rejected', 'cancelled', 'cancellation_rejected'],
    accepted: ['preparing', 'ready', 'completed', 'cancelling'],
    preparing: ['ready', 'completed'],
    ready: ['completed'],
    cancelling: ['cancelled', 'cancellation_rejected', 'cancellation_reconciliation_required'],
    cancellation_reconciliation_required: ['cancelled', 'cancellation_rejected', 'accepted', 'preparing', 'ready', 'completed']
  }, ['completed', 'rejected', 'cancelled', 'cancellation_rejected', 'failed']),

  'booking:booking_reservation': freezeLifecycle(['reserving'], {
    reserving: ['held', 'slot_unavailable', 'expired', 'reservation_reconciliation_required'],
    reservation_reconciliation_required: ['held', 'slot_unavailable', 'expired'],
    held: ['confirming', 'cancelling'],
    confirming: ['confirmed', 'rejected', 'confirmation_reconciliation_required', 'held'],
    confirmation_reconciliation_required: ['confirmed', 'rejected', 'held'],
    confirmed: ['cancelling'],
    cancelling: ['cancelled', 'cancellation_rejected', 'cancellation_reconciliation_required', 'held', 'confirmed', 'expired'],
    cancellation_reconciliation_required: ['cancelled', 'held', 'confirmed', 'expired']
  }, ['slot_unavailable', 'expired', 'rejected', 'cancelled', 'cancellation_rejected']),

  'services:service_request': freezeLifecycle(['requested'], {
    requested: ['quoting'],
    quoting: ['quoted', 'quote_reconciliation_required'],
    quoted: ['submitting'],
    submitting: ['accepted', 'in_progress', 'delivered', 'rejected', 'execution_reconciliation_required'],
    execution_reconciliation_required: ['accepted', 'in_progress', 'delivered', 'rejected'],
    accepted: ['accepted', 'in_progress', 'delivered', 'rejected'],
    in_progress: ['in_progress', 'delivered', 'rejected'],
    delivered: ['completed']
  }, ['rejected', 'completed']),

  'support:support_ticket': freezeLifecycle(['open'], {
    open: ['message_write_failed', 'answered', 'escalated', 'closed'],
    message_write_failed: ['open'],
    answered: ['open', 'escalated', 'closed'],
    escalated: ['open', 'answered', 'closed']
  }, ['closed']),

  'support:support_message': freezeLifecycle(['recorded'], {}, ['recorded']),

  'payments:payment': freezeLifecycle(['creating'], {
    creating: ['provider_request_pending', 'pending', 'creation_reconciliation_required', 'succeeded', 'failed'],
    provider_request_pending: ['pending', 'creation_reconciliation_required', 'succeeded', 'failed'],
    creation_reconciliation_required: ['pending', 'succeeded', 'failed'],
    pending: ['pending', 'succeeded', 'failed'],
    reconciliation_required: ['pending', 'succeeded', 'failed']
  }, ['succeeded', 'failed']),

  'payments:payment_event': freezeLifecycle(['received'], {
    received: ['applied']
  }, ['applied']),

  'custom:custom_project_request': freezeLifecycle(['collecting_requirements'], {
    collecting_requirements: ['collecting_requirements', 'spec_submitted'],
    spec_submitted: ['spec_approved']
  }, ['spec_approved'])
});

function lifecycleKey(productKey, recordType) {
  if (typeof productKey !== 'string' || typeof recordType !== 'string') {
    throw new TypeError('Product key and record type are required.');
  }
  return productKey + ':' + recordType;
}

function getLifecycle(productKey, recordType) {
  return REGISTRY[lifecycleKey(productKey, recordType)] || null;
}

function assertInitialStatus(productKey, recordType, status) {
  const lifecycle = getLifecycle(productKey, recordType);
  if (!lifecycle) throw new TypeError('Unregistered product engine record type.');
  if (!lifecycle.initial.includes(status)) {
    throw new TypeError('Initial status is not allowed for this product engine record type.');
  }
  return true;
}

function assertTransition(productKey, recordType, fromStatus, toStatus) {
  const lifecycle = getLifecycle(productKey, recordType);
  if (!lifecycle) throw new TypeError('Unregistered product engine record type.');
  const allowed = lifecycle.transitions[fromStatus] || [];
  if (!allowed.includes(toStatus)) {
    throw new TypeError('Lifecycle transition is not allowed for this product engine record type.');
  }
  return true;
}

function assertTransitionBatch(transitions) {
  if (!Array.isArray(transitions) || transitions.length < 1 || transitions.length > 10) {
    throw new TypeError('Lifecycle transition batch must contain between 1 and 10 transitions.');
  }
  const normalized = transitions.map(item => {
    if (!item || typeof item !== 'object') throw new TypeError('Invalid lifecycle transition.');
    assertTransition(item.productKey, item.recordType, item.fromStatus, item.toStatus);
    return item;
  });
  const ids = normalized.map(item => String(item.recordId || ''));
  if (ids.some(Boolean) && new Set(ids.filter(Boolean)).size !== ids.filter(Boolean).length) {
    throw new TypeError('Lifecycle transition batch cannot target the same record twice.');
  }

  const payment = normalized.find(item => item.productKey === 'payments' && item.recordType === 'payment');
  const paymentEvent = normalized.find(item => item.productKey === 'payments' && item.recordType === 'payment_event');
  const storeOrder = normalized.find(item => item.productKey === 'store' && item.recordType === 'store_order');
  if (payment && paymentEvent && ['succeeded', 'failed'].includes(payment.toStatus) &&
      !['pending', 'provider_request_pending', 'reconciliation_required'].includes(payment.fromStatus)) {
    throw new TypeError('Verified payment webhook cannot settle this payment source state.');
  }
  if (payment && storeOrder) {
    const creationPair = payment.fromStatus === 'creating' &&
      payment.toStatus === 'provider_request_pending' &&
      storeOrder.fromStatus === 'awaiting_payment' &&
      storeOrder.toStatus === 'payment_pending';
    const settlementPair = ['succeeded', 'failed'].includes(payment.toStatus) &&
      ['pending', 'provider_request_pending', 'creation_reconciliation_required', 'reconciliation_required'].includes(payment.fromStatus) &&
      storeOrder.fromStatus === 'payment_pending' &&
      storeOrder.toStatus === (payment.toStatus === 'succeeded' ? 'paid' : 'payment_failed');
    if (!creationPair && !settlementPair) {
      throw new TypeError('Linked payment and store order lifecycle transitions do not form a valid atomic pair.');
    }
  }
  return true;
}

module.exports = Object.freeze({
  REGISTRY,
  getLifecycle,
  assertInitialStatus,
  assertTransition,
  assertTransitionBatch
});
