'use strict';

const { getActionOutputSchema } = require('./product-engine-output-schemas');

const OUTPUT_CONTRACT_VERSION = '1.0.0';
const PROJECTION_STATUS = Object.freeze({
  PENDING: 'pending',
  DEFINED: 'defined'
});

function freezeDeep(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) freezeDeep(child);
  return Object.freeze(value);
}

function defineContract(productKey, action, workflowResult, notes = {}) {
  const { sensitivePaths = [], ...resultShape } = workflowResult;
  return freezeDeep({
    contractVersion: OUTPUT_CONTRACT_VERSION,
    capabilityKey: 'product.' + productKey + '.' + action,
    productKey,
    action,
    workflowResult: resultShape,
    sensitivePaths,
    customerProjection: null,
    customerProjectionStatus: PROJECTION_STATUS.PENDING,
    outputSchema: getActionOutputSchema(productKey, action),
    outputSchemaStatus: getActionOutputSchema(productKey, action) ? 'defined' : 'not_defined',
    evidenceStatus: 'source_observed',
    ...notes
  });
}

const definitions = [
  defineContract('media', 'search_catalog', { kind: 'array', itemFields: ['itemId', 'title', 'kind', 'summary', 'sourceId', 'accessType', 'sourceName'] }, { customerProjection: { kind: 'allowlisted_customer_output' }, customerProjectionStatus: PROJECTION_STATUS.DEFINED }),
  defineContract('media', 'view_details', { kind: 'object', fields: ['itemId', 'title', 'kind', 'summary', 'sourceId', 'accessType', 'sourceName'] }, { customerProjection: { kind: 'allowlisted_customer_output' }, customerProjectionStatus: PROJECTION_STATUS.DEFINED }),
  defineContract('media', 'request_access', { kind: 'envelope', fields: ['created', 'access'], recordFields: ['access'], sensitivePaths: ['access.result.accessUrl'] }, { customerProjection: { kind: 'envelope', fields: ['created', 'access'], accessFields: ['id', 'status'], accessResultFields: ['accessType', 'accessUrl', 'expiresAt'] }, customerProjectionStatus: PROJECTION_STATUS.DEFINED }),
  defineContract('media', 'request_provider_options', { kind: 'envelope', fields: ['created', 'request'], recordFields: ['request'] }, { customerProjection: { kind: 'allowlisted_customer_output' }, customerProjectionStatus: PROJECTION_STATUS.DEFINED }),
  defineContract('media', 'approve_provider_option', { kind: 'envelope', fields: ['approved', 'providerBindingCreated', 'request'], recordFields: ['request'] }, { customerProjection: { kind: 'allowlisted_customer_output' }, customerProjectionStatus: PROJECTION_STATUS.DEFINED }),

  defineContract('topups', 'browse_offers', { kind: 'array', itemFields: ['offerId', 'title', 'amountMinor', 'currency'] }, { customerProjection: { kind: 'allowlisted_customer_output' }, customerProjectionStatus: PROJECTION_STATUS.DEFINED }),
  defineContract('topups', 'request_quote', { kind: 'envelope', fields: ['created', 'order', 'pending'], recordFields: ['order'] }, { customerProjection: { kind: 'allowlisted_customer_output' }, customerProjectionStatus: PROJECTION_STATUS.DEFINED }),
  defineContract('topups', 'confirm_order', { kind: 'record' }, { customerProjection: { kind: 'allowlisted_customer_output' }, customerProjectionStatus: PROJECTION_STATUS.DEFINED }),
  defineContract('topups', 'track_order', { kind: 'record' }, { customerProjection: { kind: 'allowlisted_customer_output' }, customerProjectionStatus: PROJECTION_STATUS.DEFINED }),
  defineContract('topups', 'request_refund', { kind: 'record' }, { customerProjection: { kind: 'allowlisted_customer_output' }, customerProjectionStatus: PROJECTION_STATUS.DEFINED }),

  defineContract('store', 'browse_products', { kind: 'array', itemFields: ['productId', 'title', 'description', 'priceMinor', 'currency', 'inStock'] }, { customerProjection: { kind: 'allowlisted_customer_output' }, customerProjectionStatus: PROJECTION_STATUS.DEFINED }),
  defineContract('store', 'view_cart', { kind: 'object', fields: ['revision', 'items'], itemFields: ['productId', 'title', 'quantity', 'unitAmountMinor', 'currency', 'inStock', 'unavailable'] }, { customerProjection: { kind: 'object', fields: ['revision', 'items'], itemFields: ['productId', 'title', 'quantity', 'unitAmountMinor', 'currency', 'inStock', 'unavailable'] }, customerProjectionStatus: PROJECTION_STATUS.DEFINED }),
  defineContract('store', 'add_to_cart', { kind: 'object', fields: ['items', 'revision', 'updatedAt'], itemFields: ['productId', 'quantity'] }, { customerProjection: { kind: 'allowlisted_customer_output' }, customerProjectionStatus: PROJECTION_STATUS.DEFINED }),
  defineContract('store', 'remove_from_cart', { kind: 'object', fields: ['items', 'revision', 'updatedAt'], itemFields: ['productId', 'quantity'] }, { customerProjection: { kind: 'allowlisted_customer_output' }, customerProjectionStatus: PROJECTION_STATUS.DEFINED }),
  defineContract('store', 'request_checkout_quote', { kind: 'envelope', fields: ['created', 'order', 'pending'], recordFields: ['order'] }, { customerProjection: { kind: 'allowlisted_customer_output' }, customerProjectionStatus: PROJECTION_STATUS.DEFINED }),
  defineContract('store', 'confirm_checkout', { kind: 'record' }, { customerProjection: { kind: 'allowlisted_customer_output' }, customerProjectionStatus: PROJECTION_STATUS.DEFINED }),
  defineContract('store', 'create_payment', { kind: 'envelope', fields: ['created', 'payment'], recordFields: ['payment'], sensitivePaths: ['payment.result.checkoutUrl', 'payment.result.providerReference'] }, { customerProjection: { kind: 'envelope', fields: ['created', 'payment'], paymentFields: ['id', 'status'], paymentResultFields: ['checkoutUrl'] }, customerProjectionStatus: PROJECTION_STATUS.DEFINED }),
  defineContract('store', 'cancel_order', { kind: 'record' }, { customerProjection: { kind: 'allowlisted_customer_output' }, customerProjectionStatus: PROJECTION_STATUS.DEFINED }),
  defineContract('store', 'track_order', { kind: 'record' }, { customerProjection: { kind: 'allowlisted_customer_output' }, customerProjectionStatus: PROJECTION_STATUS.DEFINED }),

  defineContract('restaurant', 'browse_menu', { kind: 'array', itemFields: ['itemId', 'title', 'description', 'priceMinor', 'currency', 'available'] }, { customerProjection: { kind: 'allowlisted_customer_output' }, customerProjectionStatus: PROJECTION_STATUS.DEFINED }),
  defineContract('restaurant', 'request_order_quote', { kind: 'envelope', fields: ['created', 'order', 'pending'], recordFields: ['order'] }, { customerProjection: { kind: 'allowlisted_customer_output' }, customerProjectionStatus: PROJECTION_STATUS.DEFINED }),
  defineContract('restaurant', 'confirm_order', { kind: 'record' }, { customerProjection: { kind: 'allowlisted_customer_output' }, customerProjectionStatus: PROJECTION_STATUS.DEFINED }),
  defineContract('restaurant', 'track_order', { kind: 'record' }, { customerProjection: { kind: 'allowlisted_customer_output' }, customerProjectionStatus: PROJECTION_STATUS.DEFINED }),
  defineContract('restaurant', 'cancel_order', { kind: 'record' }, { customerProjection: { kind: 'allowlisted_customer_output' }, customerProjectionStatus: PROJECTION_STATUS.DEFINED }),

  defineContract('booking', 'search_availability', { kind: 'array', itemFields: ['slotId', 'startsAt', 'endsAt', 'currency', 'amountMinor'] }, { customerProjection: { kind: 'array', itemFields: ['slotId', 'startsAt', 'endsAt', 'currency', 'amountMinor'] }, customerProjectionStatus: PROJECTION_STATUS.DEFINED }),
  defineContract('booking', 'request_reservation', { kind: 'envelope', fields: ['created', 'reservation', 'pending?'], recordFields: ['reservation'] }, { customerProjection: { kind: 'allowlisted_customer_output' }, customerProjectionStatus: PROJECTION_STATUS.DEFINED }),
  defineContract('booking', 'confirm_reservation', { kind: 'record' }, { customerProjection: { kind: 'allowlisted_customer_output' }, customerProjectionStatus: PROJECTION_STATUS.DEFINED }),
  defineContract('booking', 'reconcile_reservation', { kind: 'record' }, { customerProjection: { kind: 'allowlisted_customer_output' }, customerProjectionStatus: PROJECTION_STATUS.DEFINED }),
  defineContract('booking', 'cancel_reservation', { kind: 'record' }, { customerProjection: { kind: 'allowlisted_customer_output' }, customerProjectionStatus: PROJECTION_STATUS.DEFINED }),

  defineContract('services', 'submit_request', { kind: 'envelope', fields: ['created', 'request'], recordFields: ['request'] }, { customerProjection: { kind: 'allowlisted_customer_output' }, customerProjectionStatus: PROJECTION_STATUS.DEFINED }),
  defineContract('services', 'request_quote', { kind: 'record' }, { customerProjection: { kind: 'allowlisted_customer_output' }, customerProjectionStatus: PROJECTION_STATUS.DEFINED }),
  defineContract('services', 'confirm_quote', { kind: 'record' }, { customerProjection: { kind: 'allowlisted_customer_output' }, customerProjectionStatus: PROJECTION_STATUS.DEFINED }),
  defineContract('services', 'track_request', { kind: 'record' }, { customerProjection: { kind: 'allowlisted_customer_output' }, customerProjectionStatus: PROJECTION_STATUS.DEFINED }),
  defineContract('services', 'accept_delivery', { kind: 'record' }, { customerProjection: { kind: 'allowlisted_customer_output' }, customerProjectionStatus: PROJECTION_STATUS.DEFINED }),

  defineContract('support', 'open_ticket', { kind: 'envelope', fields: ['created', 'ticket'], recordFields: ['ticket'] }, { customerProjection: { kind: 'envelope', fields: ['created', 'ticket'], ticketFields: ['id', 'status'], ticketPayloadFields: ['subject', 'category'], ticketResultFields: ['messageCount'] }, customerProjectionStatus: PROJECTION_STATUS.DEFINED }),
  defineContract('support', 'list_tickets', { kind: 'array', itemKind: 'persisted_record' }, { customerProjection: { kind: 'array', itemFields: ['id', 'status'], payloadFields: ['subject', 'category'], resultFields: ['messageCount'] }, customerProjectionStatus: PROJECTION_STATUS.DEFINED }),
  defineContract('support', 'get_ticket', { kind: 'object', fields: ['ticket', 'messages'], recordFields: ['ticket', 'messages[]'] }, { customerProjection: { kind: 'object', fields: ['ticket', 'messages'], ticketFields: ['id', 'status'], messageFields: ['id', 'status'], messagePayloadFields: ['ticketId', 'senderType', 'body'] }, customerProjectionStatus: PROJECTION_STATUS.DEFINED }),
  defineContract('support', 'reply', { kind: 'object', fields: ['ticketId'], messageSpread: true, messageSource: 'persisted_record' }, { customerProjection: { kind: 'object', fields: ['created', 'message', 'ticketId'], messageFields: ['id', 'status'], messagePayloadFields: ['ticketId', 'senderType', 'body'] }, customerProjectionStatus: PROJECTION_STATUS.DEFINED }),
  defineContract('support', 'escalate', { kind: 'record' }, { customerProjection: { kind: 'allowlisted_customer_output' }, customerProjectionStatus: PROJECTION_STATUS.DEFINED }),
  defineContract('support', 'close_ticket', { kind: 'record' }, { customerProjection: { kind: 'allowlisted_customer_output' }, customerProjectionStatus: PROJECTION_STATUS.DEFINED }),

  defineContract('payments', 'create_payment', { kind: 'envelope', fields: ['created', 'payment'], recordFields: ['payment'], sensitivePaths: ['payment.result.checkoutUrl', 'payment.result.providerReference'] }, { customerProjection: { kind: 'envelope', fields: ['created', 'payment'], paymentFields: ['id', 'status'], paymentResultFields: ['checkoutUrl'] }, customerProjectionStatus: PROJECTION_STATUS.DEFINED }),
  defineContract('payments', 'reconcile_payment', { kind: 'record' }, { customerProjection: { kind: 'allowlisted_customer_output' }, customerProjectionStatus: PROJECTION_STATUS.DEFINED }),

  defineContract('custom', 'submit_requirements', { kind: 'envelope', fields: ['created', 'request'], recordFields: ['request'] }, { customerProjection: { kind: 'allowlisted_customer_output' }, customerProjectionStatus: PROJECTION_STATUS.DEFINED }),
  defineContract('custom', 'update_requirements', { kind: 'record' }, { customerProjection: { kind: 'allowlisted_customer_output' }, customerProjectionStatus: PROJECTION_STATUS.DEFINED }),
  defineContract('custom', 'submit_specification', { kind: 'record' }, { customerProjection: { kind: 'allowlisted_customer_output' }, customerProjectionStatus: PROJECTION_STATUS.DEFINED })
];

const contracts = new Map(definitions.map(item => [
  item.productKey + '.' + item.action, item
]));

if (contracts.size !== definitions.length) {
  throw new Error('Duplicate customer output contract definition.');
}

function getActionOutputContract(productKey, action) {
  return contracts.get(String(productKey) + '.' + String(action)) || null;
}

function listActionOutputContracts() {
  return definitions.map(item => JSON.parse(JSON.stringify(item)));
}

module.exports = {
  OUTPUT_CONTRACT_VERSION,
  PROJECTION_STATUS,
  getActionOutputContract,
  listActionOutputContracts
};
