'use strict';

const VERSION = '1.0.0';
const ROOT = 'https://json-schema.org/draft/2020-12/schema';

const string = (extra = {}) => ({ type: 'string', ...extra });
const integer = (minimum = 0) => ({ type: 'integer', minimum });
const nullableDateTime = { anyOf: [string({ format: 'date-time' }), { type: 'null' }] };
const object = (properties, required = Object.keys(properties)) => ({
  type: 'object', properties, required, additionalProperties: false
});
const array = (items, maxItems) => ({
  type: 'array', items, ...(maxItems === undefined ? {} : { maxItems })
});
const schema = (key, shape) => Object.freeze({
  $schema: ROOT,
  $id: 'urn:neural-factory:customer-output:' + VERSION + ':' + key.replace('.', ':'),
  title: 'Customer output for ' + key,
  ...shape
});

const recordProperties = {
  id: string({ pattern: '^[1-9][0-9]{0,18}$' }),
  status: string({ pattern: '^[a-z][a-z0-9_]{0,63}$' }),
  createdAt: string({ format: 'date-time' }),
  updatedAt: string({ format: 'date-time' })
};
const record = object(recordProperties, ['id', 'status']);
const paymentRecord = object({
  ...recordProperties,
  amountMinor: integer(0),
  currency: string({ pattern: '^[A-Z]{3}$' })
}, ['id', 'status', 'amountMinor', 'currency']);

const providerOption = object({
  optionId: string({ pattern: '^[A-Za-z0-9_-]{1,80}$' }),
  providerName: string({ minLength: 1, maxLength: 120 }),
  capability: string({ minLength: 1, maxLength: 120 }),
  amountMinor: integer(0),
  currency: string({ pattern: '^[A-Z]{3}$' }),
  priceUnit: string({ minLength: 1, maxLength: 40 }),
  expiresAt: string({ format: 'date-time' }),
  limitations: array(string({ maxLength: 160 }), 10)
}, ['optionId', 'providerName', 'capability', 'amountMinor', 'currency', 'priceUnit', 'expiresAt']);

const mediaProviderRecord = object({
  ...recordProperties,
  result: object({
    providerBindingCreated: { type: 'boolean' },
    selectedOptionId: string({ pattern: '^[A-Za-z0-9_-]{1,80}$' }),
    options: array(providerOption, 10)
  }, [])
}, ['id', 'status']);

const supportTicket = object({
  ...recordProperties,
  payload: object({
    subject: string({ minLength: 1, maxLength: 160 }),
    category: { type: 'string', enum: ['account', 'technical', 'billing', 'order', 'other'] }
  }),
  result: object({ messageCount: integer(0) }, [])
}, ['id', 'status', 'payload']);

const supportMessage = object({
  ...recordProperties,
  payload: object({
    ticketId: string({ pattern: '^\\d+$' }),
    senderType: { type: 'string', enum: ['customer', 'staff'] },
    body: string({ minLength: 1, maxLength: 4000 })
  })
}, ['id', 'status', 'payload']);

const paymentEnvelope = object({
  created: { type: 'boolean' },
  payment: object({
    id: string({ pattern: '^[1-9][0-9]{0,18}$' }),
    status: string({ pattern: '^[a-z][a-z0-9_]{0,63}$' }),
    result: object({
      checkoutUrl: string({ format: 'uri', maxLength: 2000, pattern: '^https://' })
    }, [])
  }, ['id', 'status', 'result'])
});

const mediaAccessEnvelope = object({
  created: { type: 'boolean' },
  access: object({
    id: string({ pattern: '^[1-9][0-9]{0,18}$' }),
    status: string({ pattern: '^[a-z][a-z0-9_]{0,63}$' }),
    // Access details are status-dependent: denied results are empty, paid
    // results expose only accessType, and active free results include URL/expiry.
    result: object({
      accessType: { type: 'string', enum: ['free', 'paid'] },
      accessUrl: string({ format: 'uri', maxLength: 2000, pattern: '^https://' }),
      expiresAt: string({ format: 'date-time' })
    }, [])
  }, ['id', 'status', 'result'])
});

const catalogItem = (idField, fields) => object({
  [idField]: string({ minLength: 1, maxLength: 160 }),
  ...fields
}, [idField]);
const mediaItem = catalogItem('itemId', {
  title: string({ maxLength: 240 }),
  kind: string({ maxLength: 240 }),
  summary: string({ maxLength: 1000 }),
  sourceId: string({ maxLength: 240 }),
  accessType: string({ maxLength: 240 }),
  sourceName: string({ maxLength: 240 })
});
const topupOffer = catalogItem('offerId', {
  title: string({ maxLength: 240 }),
  amountMinor: integer(0),
  currency: string({ pattern: '^[A-Z]{3}$' })
});
const storeProduct = catalogItem('productId', {
  title: string({ maxLength: 240 }),
  description: string({ maxLength: 1000 }),
  priceMinor: integer(0),
  currency: string({ pattern: '^[A-Z]{3}$' }),
  inStock: { type: 'boolean' }
});
const restaurantItem = catalogItem('itemId', {
  title: string({ maxLength: 240 }),
  description: string({ maxLength: 1000 }),
  priceMinor: integer(0),
  currency: string({ pattern: '^[A-Z]{3}$' }),
  available: { type: 'boolean' }
});

const mutationCartItem = object({
  productId: string({ pattern: '^[A-Za-z0-9_-]{1,80}$' }),
  quantity: integer(1)
}, ['productId', 'quantity']);
const cartViewItem = object({
  productId: string({ pattern: '^[A-Za-z0-9_-]{1,80}$' }),
  quantity: integer(1),
  title: string({ minLength: 1, maxLength: 120 }),
  unitAmountMinor: integer(0),
  currency: string({ pattern: '^[A-Z]{3}$' }),
  inStock: { type: 'boolean' },
  unavailable: { type: 'boolean' }
}, ['productId', 'quantity']);

const bookingSlot = object({
  slotId: string({ pattern: '^[A-Za-z0-9._:-]{1,160}$' }),
  startsAt: string({ format: 'date-time' }),
  endsAt: string({ format: 'date-time' }),
  currency: string({ pattern: '^[A-Z]{3}$' }),
  amountMinor: integer(0)
});

const contracts = new Map();
function add(key, shape) {
  if (contracts.has(key)) throw new Error('Duplicate customer output schema: ' + key);
  contracts.set(key, schema(key, shape));
}
function list(items, maxItems = 50) { return { type: 'array', items, maxItems }; }
function recordEnvelope(field, recordShape = record, extra = {}) {
  return object({
    created: { type: 'boolean' },
    [field]: recordShape,
    ...extra
  }, ['created', field]);
}
function recordArray(recordShape = record) { return list(recordShape, 50); }

add('media.search_catalog', list(mediaItem));
add('media.view_details', mediaItem);
add('media.request_access', mediaAccessEnvelope);
add('media.request_provider_options', recordEnvelope('request', mediaProviderRecord));
add('media.approve_provider_option', object({
  approved: { type: 'boolean' },
  providerBindingCreated: { type: 'boolean' },
  request: mediaProviderRecord
}));
add('topups.browse_offers', list(topupOffer));
add('topups.request_quote', recordEnvelope('order', record, { pending: { type: 'boolean' } }));
add('topups.confirm_order', record);
add('topups.track_order', record);
add('topups.request_refund', record);
add('store.browse_products', list(storeProduct));
add('store.view_cart', object({
  revision: integer(0),
  items: array(cartViewItem, 20)
}));
add('store.add_to_cart', object({
  items: array(mutationCartItem, 20),
  revision: integer(0),
  updatedAt: nullableDateTime
}));
add('store.remove_from_cart', object({
  items: array(mutationCartItem, 20),
  revision: integer(0),
  updatedAt: nullableDateTime
}));
add('store.request_checkout_quote', recordEnvelope('order', record, { pending: { type: 'boolean' } }));
add('store.confirm_checkout', record);
add('store.create_payment', paymentEnvelope);
add('store.cancel_order', record);
add('store.track_order', record);
add('restaurant.browse_menu', list(restaurantItem));
add('restaurant.request_order_quote', recordEnvelope('order', record, { pending: { type: 'boolean' } }));
add('restaurant.confirm_order', record);
add('restaurant.track_order', record);
add('restaurant.cancel_order', record);
add('booking.search_availability', list(bookingSlot, 100));
add('booking.request_reservation', recordEnvelope('reservation', record, { pending: { type: 'boolean' } }));
add('booking.confirm_reservation', record);
add('booking.reconcile_reservation', record);
add('booking.cancel_reservation', record);
add('services.submit_request', recordEnvelope('request'));
add('services.request_quote', record);
add('services.confirm_quote', record);
add('services.track_request', record);
add('services.accept_delivery', record);
add('support.open_ticket', recordEnvelope('ticket', supportTicket));
add('support.list_tickets', recordArray(supportTicket));
add('support.get_ticket', object({
  ticket: supportTicket,
  messages: array(supportMessage, 50)
}));
add('support.reply', object({
  created: { type: 'boolean' },
  message: supportMessage,
  ticketId: string({ pattern: '^\\d+$' })
}));
add('support.escalate', record);
add('support.close_ticket', record);
add('payments.create_payment', paymentEnvelope);
add('payments.reconcile_payment', paymentRecord);
add('custom.submit_requirements', recordEnvelope('request'));
add('custom.update_requirements', record);
add('custom.submit_specification', record);

function freezeDeep(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) freezeDeep(child);
  return Object.freeze(value);
}
for (const [key, value] of contracts) contracts.set(key, freezeDeep(value));

function getActionOutputSchema(productKey, action) {
  return contracts.get(String(productKey) + '.' + String(action)) || null;
}
function listActionOutputSchemas() {
  return [...contracts.values()].map(value => JSON.parse(JSON.stringify(value)));
}

module.exports = {
  OUTPUT_SCHEMA_VERSION: VERSION,
  getActionOutputSchema,
  listActionOutputSchemas
};