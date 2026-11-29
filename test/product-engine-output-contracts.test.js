'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  OUTPUT_CONTRACT_VERSION,
  PROJECTION_STATUS,
  getActionOutputContract,
  listActionOutputContracts
} = require('../product-engine-output-contracts');
const {
  OUTPUT_SCHEMA_VERSION,
  getActionOutputSchema,
  listActionOutputSchemas
} = require('../product-engine-output-schemas');
const {
  listConversationActionSchemas
} = require('../product-engine-conversation-schemas');
const {
  createUniversalCapabilityAdapter
} = require('../universal-capability-adapter');

test('versioned output registry has exactly one evidence-backed entry for every customer action', () => {
  const contracts = listActionOutputContracts();
  const inputs = listConversationActionSchemas();
  assert.equal(OUTPUT_CONTRACT_VERSION, '1.0.0');
  assert.equal(contracts.length, 45);
  assert.equal(contracts.length, inputs.length);
  const outputSchemas = listActionOutputSchemas();
  assert.equal(OUTPUT_SCHEMA_VERSION, '1.0.0');
  assert.equal(outputSchemas.length, 45);

  const keys = new Set();
  for (const contract of contracts) {
    assert.equal(contract.contractVersion, OUTPUT_CONTRACT_VERSION);
    assert.equal(contract.evidenceStatus, 'source_observed');
    assert.equal(contract.outputSchemaStatus, 'defined');
    assert.ok(contract.outputSchema);
    assert.equal(contract.outputSchema.$schema, 'https://json-schema.org/draft/2020-12/schema');
    const projectionDefined = ['booking.search_availability', 'store.view_cart', 'payments.create_payment', 'store.create_payment', 'media.request_access', 'support.open_ticket', 'support.list_tickets', 'support.get_ticket', 'support.reply', 'media.search_catalog', 'media.view_details', 'media.request_provider_options', 'media.approve_provider_option', 'topups.browse_offers', 'topups.request_quote', 'topups.confirm_order', 'topups.track_order', 'topups.request_refund', 'store.browse_products', 'store.add_to_cart', 'store.remove_from_cart', 'store.request_checkout_quote', 'store.confirm_checkout', 'store.cancel_order', 'store.track_order', 'restaurant.browse_menu', 'restaurant.request_order_quote', 'restaurant.confirm_order', 'restaurant.track_order', 'restaurant.cancel_order', 'booking.request_reservation', 'booking.confirm_reservation', 'booking.reconcile_reservation', 'booking.cancel_reservation', 'services.submit_request', 'services.request_quote', 'services.confirm_quote', 'services.track_request', 'services.accept_delivery', 'support.escalate', 'support.close_ticket', 'payments.reconcile_payment', 'custom.submit_requirements', 'custom.update_requirements', 'custom.submit_specification'].includes(
      contract.productKey + '.' + contract.action
    );
    assert.equal(contract.customerProjectionStatus,
      projectionDefined ? PROJECTION_STATUS.DEFINED : PROJECTION_STATUS.PENDING);
    assert.equal(contract.customerProjection !== null, projectionDefined);
    assert.ok(contract.capabilityKey.startsWith('product.'));
    assert.ok(['array', 'object', 'record', 'record_array', 'envelope'].includes(contract.workflowResult.kind));
    assert.ok(!keys.has(contract.capabilityKey), 'duplicate output contract: ' + contract.capabilityKey);
    assert.deepEqual(contract.outputSchema, getActionOutputSchema(contract.productKey, contract.action));
    keys.add(contract.capabilityKey);
  }

  assert.equal(new Set(outputSchemas.map(item => item.$id)).size, 45);
  for (const input of inputs) {
    const contract = getActionOutputContract(input.productKey, input.action);
    assert.ok(contract, 'missing output contract for ' + input.productKey + '.' + input.action);
    assert.ok(getActionOutputSchema(input.productKey, input.action),
      'missing output schema for ' + input.productKey + '.' + input.action);
  }
});

test('output registry excludes privileged and internal actions', () => {
  const customerKeys = new Set(listActionOutputContracts().map(item => item.capabilityKey));
  const capabilities = createUniversalCapabilityAdapter({ readiness: () => false }).listCapabilities();
  for (const capability of capabilities.filter(item => item.accessScope !== 'customer')) {
    assert.equal(customerKeys.has(capability.capabilityKey), false);
  }
});

test('record envelopes and sensitive result paths are explicitly distinguished from safe projections', () => {
  const mediaAccess = getActionOutputContract('media', 'request_access');
  const payment = getActionOutputContract('payments', 'create_payment');
  const storeCart = getActionOutputContract('store', 'add_to_cart');
  const storeViewCart = getActionOutputContract('store', 'view_cart');
  const supportList = getActionOutputContract('support', 'list_tickets');
  const supportReply = getActionOutputContract('support', 'reply');

  assert.deepEqual(mediaAccess.workflowResult.recordFields, ['access']);
  assert.deepEqual(mediaAccess.sensitivePaths, ['access.result.accessUrl']);
  assert.deepEqual(payment.sensitivePaths, [
    'payment.result.checkoutUrl',
    'payment.result.providerReference'
  ]);
  assert.equal(mediaAccess.customerProjectionStatus, PROJECTION_STATUS.DEFINED);
  assert.deepEqual(mediaAccess.customerProjection.accessResultFields, ['accessType', 'accessUrl', 'expiresAt']);
  assert.equal(payment.customerProjectionStatus, PROJECTION_STATUS.DEFINED);
  assert.deepEqual(payment.customerProjection.paymentResultFields, ['checkoutUrl']);
  assert.deepEqual(storeCart.workflowResult.itemFields, ['productId', 'quantity']);
  assert.equal(storeCart.customerProjectionStatus, PROJECTION_STATUS.DEFINED);
  assert.equal(storeViewCart.customerProjectionStatus, PROJECTION_STATUS.DEFINED);
  assert.deepEqual(storeViewCart.customerProjection.fields, ['revision', 'items']);
  const booking = getActionOutputContract('booking', 'search_availability');
  assert.equal(booking.customerProjectionStatus, PROJECTION_STATUS.DEFINED);
  assert.deepEqual(booking.customerProjection.itemFields,
    ['slotId', 'startsAt', 'endsAt', 'currency', 'amountMinor']);
  assert.equal(supportList.workflowResult.kind, 'array');
  assert.equal(supportList.workflowResult.itemKind, 'persisted_record');
  assert.equal(supportReply.workflowResult.kind, 'object');
  assert.equal(supportReply.workflowResult.messageSpread, true);
  assert.deepEqual(supportReply.workflowResult.fields, ['ticketId']);
  assert.equal(supportList.customerProjectionStatus, PROJECTION_STATUS.DEFINED);
  assert.deepEqual(supportList.customerProjection.payloadFields, ['subject', 'category']);
  const supportDetail = getActionOutputContract('support', 'get_ticket');
  assert.equal(supportDetail.customerProjectionStatus, PROJECTION_STATUS.DEFINED);
  assert.deepEqual(supportDetail.customerProjection.messagePayloadFields, ['ticketId', 'senderType', 'body']);
  assert.equal(supportReply.customerProjectionStatus, PROJECTION_STATUS.DEFINED);
});

test('unknown and non-customer actions have no output contract', () => {
  assert.equal(getActionOutputContract('store', 'staff_reply'), null);
  assert.equal(getActionOutputContract('games', 'play'), null);
  assert.equal(getActionOutputContract('store', 'unknown_action'), null);
  assert.equal(getActionOutputSchema('store', 'staff_reply'), null);
  assert.equal(getActionOutputSchema('games', 'play'), null);
});
