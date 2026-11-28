'use strict';

const PRODUCT_KEYS = Object.freeze([
  'media', 'topups', 'store', 'restaurant', 'booking',
  'services', 'support', 'payments', 'custom'
]);

const IDENTITY = /^[A-Za-z0-9._:-]{1,160}$/;
const IDEMPOTENCY = /^[A-Za-z0-9_-]{8,120}$/;
const SECRET_FIELD = /(?:token|secret|password|api[_-]?key|authorization|private[_-]?key|credential|card[_-]?number|cvv)/i;

function deepFreeze(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const nested of Object.values(value)) deepFreeze(nested);
  return Object.freeze(value);
}

function field(name, type, options = {}) {
  return deepFreeze({ name, type, source: 'user', required: true, ...options });
}
function serverRef(name, referenceType = 'id', options = {}) {
  return Object.freeze({ name, type: 'reference', referenceType, source: 'server', required: true, ...options });
}
function idempotency() {
  return Object.freeze({ name: 'idempotencyKey', type: 'idempotency', source: 'server_generated', required: true });
}
function confirmation(name = 'confirmed') {
  return Object.freeze({ name, type: 'boolean', source: 'confirmation', required: true });
}
function defineAction(productKey, action, fields, visibility = 'menu', options = {}) {
  return deepFreeze({
    productKey, action, visibility,
    requiresConfirmation: fields.some(item => item.source === 'confirmation'),
    fields,
    ...options
  });
}

const schemas = [
  defineAction('media', 'search_catalog', [
    field('query', 'text', { min: 1, max: 120 }),
    field('territory', 'country_code')
  ]),
  defineAction('media', 'view_details', [
    serverRef('itemId', 'catalog_item'),
    field('territory', 'country_code')
  ], 'contextual'),
  defineAction('media', 'request_access', [
    serverRef('itemId', 'catalog_item'),
    serverRef('sourceId', 'catalog_source'),
    field('territory', 'country_code'),
    confirmation(),
    idempotency()
  ], 'contextual'),
  defineAction('media', 'request_provider_options', [
    field('capability', 'text', { min: 1, max: 120 }),
    field('territory', 'country_code'),
    field('requirements', 'text', { required: false, max: 500 }),
    idempotency()
  ]),
  defineAction('media', 'approve_provider_option', [
    field('requestId', 'text', { min: 1, max: 32 }),
    field('optionId', 'text', { min: 1, max: 80 }),
    confirmation()
  ], 'contextual'),

  defineAction('topups', 'browse_offers', [
    field('query', 'text', { required: false, max: 80 })
  ]),
  defineAction('topups', 'request_quote', [
    serverRef('offerId', 'topup_offer'),
    field('accountId', 'text', { min: 1, max: 128 }),
    field('region', 'text', { required: false, max: 32 }),
    field('quantity', 'integer', { required: false, min: 1, max: 20, defaultValue: 1 }),
    idempotency()
  ]),
  defineAction('topups', 'confirm_order', [confirmation(), serverRef('orderId', 'topup_order')], 'contextual'),
  defineAction('topups', 'track_order', [serverRef('orderId', 'topup_order')], 'contextual'),
  defineAction('topups', 'request_refund', [confirmation(), serverRef('orderId', 'topup_order')], 'contextual'),

  defineAction('store', 'browse_products', [
    field('query', 'text', { required: false, max: 80 })
  ]),
  defineAction('store', 'view_cart', []),
  defineAction('store', 'add_to_cart', [
    field('productId', 'text', { min: 1, max: 80 }),
    field('quantity', 'integer', { min: 1, max: 99 })
  ]),
  defineAction('store', 'remove_from_cart', [
    field('productId', 'text', { min: 1, max: 80 })
  ]),
  defineAction('store', 'request_checkout_quote', [
    field('items', 'items', { source: 'server', itemIdKey: 'productId', minItems: 1, maxItems: 20, minQuantity: 1, maxQuantity: 99 }),
    idempotency()
  ]),
  defineAction('store', 'confirm_checkout', [confirmation(), serverRef('orderId', 'store_order')], 'contextual'),
  defineAction('store', 'create_payment', [confirmation(), serverRef('orderId', 'store_order')], 'contextual'),
  defineAction('store', 'cancel_order', [confirmation(), serverRef('orderId', 'store_order')], 'contextual'),
  defineAction('store', 'track_order', [serverRef('orderId', 'store_order')], 'contextual'),

  defineAction('restaurant', 'browse_menu', [
    field('query', 'text', { required: false, max: 80 })
  ]),
  defineAction('restaurant', 'request_order_quote', [
    field('items', 'items', { source: 'server', itemIdKey: 'itemId', minItems: 1, maxItems: 30, minQuantity: 1, maxQuantity: 50 }),
    field('fulfillment', 'enum', { values: ['pickup', 'dine_in'] }),
    field('note', 'text', { required: false, max: 500 }),
    idempotency()
  ], 'menu', { blockedFulfillmentValues: ['delivery'] }),
  defineAction('restaurant', 'confirm_order', [confirmation(), serverRef('orderId', 'restaurant_order')], 'contextual'),
  defineAction('restaurant', 'track_order', [serverRef('orderId', 'restaurant_order')], 'contextual'),
  defineAction('restaurant', 'cancel_order', [confirmation(), serverRef('orderId', 'restaurant_order')], 'contextual'),

  defineAction('booking', 'search_availability', [
    serverRef('serviceId', 'booking_service'),
    field('from', 'datetime'),
    field('to', 'datetime')
  ]),
  defineAction('booking', 'request_reservation', [
    serverRef('serviceId', 'booking_service'),
    serverRef('slotId', 'booking_slot'),
    field('customerNote', 'text', { required: false, max: 500 }),
    idempotency()
  ], 'contextual'),
  defineAction('booking', 'confirm_reservation', [confirmation(), serverRef('reservationId', 'reservation')], 'contextual'),
  defineAction('booking', 'reconcile_reservation', [serverRef('reservationId', 'reservation')], 'contextual'),
  defineAction('booking', 'cancel_reservation', [confirmation(), serverRef('reservationId', 'reservation')], 'contextual'),

  defineAction('services', 'submit_request', [
    serverRef('serviceId', 'service'),
    field('description', 'text', { min: 1, max: 4000 }),
    idempotency()
  ]),
  defineAction('services', 'request_quote', [serverRef('requestId', 'service_request')], 'contextual'),
  defineAction('services', 'confirm_quote', [confirmation(), serverRef('requestId', 'service_request')], 'contextual'),
  defineAction('services', 'track_request', [serverRef('requestId', 'service_request')], 'contextual'),
  defineAction('services', 'accept_delivery', [confirmation('accepted'), serverRef('requestId', 'service_request')], 'contextual'),

  defineAction('support', 'open_ticket', [
    field('subject', 'text', { min: 1, max: 160 }),
    field('message', 'text', { min: 1, max: 4000 }),
    field('category', 'enum', { required: false, values: ['account', 'technical', 'billing', 'order', 'other'], defaultValue: 'other' }),
    idempotency()
  ]),
  defineAction('support', 'list_tickets', [
    field('status', 'enum', { required: false, values: ['open', 'waiting_for_staff', 'answered', 'escalated', 'closed'] }),
    field('limit', 'integer', { required: false, min: 1, max: 50, defaultValue: 20 })
  ]),
  defineAction('support', 'get_ticket', [serverRef('ticketId', 'support_ticket')], 'contextual'),
  defineAction('support', 'reply', [
    serverRef('ticketId', 'support_ticket'),
    field('message', 'text', { min: 1, max: 4000 }),
    idempotency()
  ], 'contextual'),
  defineAction('support', 'escalate', [
    serverRef('ticketId', 'support_ticket'),
    field('reason', 'text', { required: false, max: 240 })
  ], 'contextual'),
  defineAction('support', 'close_ticket', [confirmation(), serverRef('ticketId', 'support_ticket')], 'contextual'),

  defineAction('payments', 'create_payment', [
    field('amountMinor', 'integer', { min: 1, max: Number.MAX_SAFE_INTEGER }),
    field('currency', 'currency'),
    field('description', 'text', { min: 1, max: 500 }),
    field('reference', 'text', { required: false, max: 120 }),
    idempotency()
  ]),
  defineAction('payments', 'reconcile_payment', [serverRef('paymentId', 'payment')], 'contextual'),

  defineAction('custom', 'submit_requirements', [
    field('title', 'text', { min: 1, max: 120 }),
    field('productType', 'text', { min: 1, max: 80 }),
    field('audience', 'text', { min: 1, max: 500 }),
    field('features', 'string_list', { minItems: 1, maxItems: 30, itemMax: 240 }),
    field('constraints', 'text', { required: false, max: 1500 }),
    field('references', 'url_list', { required: false, maxItems: 10 }),
    idempotency()
  ]),
  defineAction('custom', 'update_requirements', [
    serverRef('requestId', 'custom_request'),
    field('title', 'text', { min: 1, max: 120 }),
    field('productType', 'text', { min: 1, max: 80 }),
    field('audience', 'text', { min: 1, max: 500 }),
    field('features', 'string_list', { minItems: 1, maxItems: 30, itemMax: 240 }),
    field('constraints', 'text', { required: false, max: 1500 }),
    field('references', 'url_list', { required: false, maxItems: 10 })
  ], 'contextual'),
  defineAction('custom', 'submit_specification', [serverRef('requestId', 'custom_request')], 'contextual')
];

const schemaMap = new Map(schemas.map(item => [item.productKey + ':' + item.action, item]));
if (schemaMap.size !== schemas.length) throw new Error('Duplicate product-engine conversation action schema.');

function getConversationActionSchema(productKey, action) {
  return schemaMap.get(String(productKey) + ':' + String(action)) || null;
}

function rejectSecretFields(value, path = 'answer', depth = 0) {
  if (depth > 20) throw new TypeError(path + ' exceeds maximum nesting depth');
  if (!value || typeof value !== 'object') return;
  for (const [key, nested] of Object.entries(value)) {
    if (SECRET_FIELD.test(key)) throw new TypeError('Secret material cannot be collected in Telegram conversations');
    rejectSecretFields(nested, path + '.' + key, depth + 1);
  }
}

function validateConversationAnswer(schema, fieldName, rawValue) {
  if (!schema || !Array.isArray(schema.fields)) throw new TypeError('A known conversation action schema is required');
  const definition = schema.fields.find(item => item.name === fieldName);
  if (!definition || definition.source !== 'user') throw new Error('This field is not a user-entered conversation answer');
  if (rawValue === undefined || rawValue === null || rawValue === '') {
    if (!definition.required) return undefined;
    throw new TypeError(fieldName + ' is required');
  }

  if (definition.type === 'text') {
    if (typeof rawValue !== 'string') throw new TypeError(fieldName + ' must be text');
    const value = rawValue.trim();
    if (value.length < (definition.min || 0) || value.length > (definition.max || 4000)) {
      throw new TypeError(fieldName + ' length is outside the allowed range');
    }
    return value;
  }
  if (definition.type === 'integer') {
    const textValue = typeof rawValue === 'number' ? String(rawValue) : String(rawValue).trim();
    if (!/^\d+$/.test(textValue)) throw new TypeError(fieldName + ' must be an integer');
    const value = Number(textValue);
    if (!Number.isSafeInteger(value) || value < (definition.min || 0) || value > (definition.max || Number.MAX_SAFE_INTEGER)) {
      throw new TypeError(fieldName + ' is outside the allowed numeric range');
    }
    return value;
  }
  if (definition.type === 'enum') {
    if (typeof rawValue !== 'string' || !definition.values.includes(rawValue)) {
      throw new TypeError(fieldName + ' is not an allowed selection');
    }
    return rawValue;
  }
  if (definition.type === 'country_code') {
    const value = String(rawValue).trim().toUpperCase();
    if (!/^[A-Z]{2}$/.test(value)) throw new TypeError(fieldName + ' must be an ISO alpha-2 country code');
    return value;
  }
  if (definition.type === 'currency') {
    const value = String(rawValue).trim().toUpperCase();
    if (!/^[A-Z]{3}$/.test(value)) throw new TypeError(fieldName + ' must be an ISO 4217 currency code');
    return value;
  }
  if (definition.type === 'datetime') {
    if (typeof rawValue !== 'string' || !/(?:Z|[+-]\d{2}:\d{2})$/i.test(rawValue.trim())) {
      throw new TypeError(fieldName + ' must include an explicit timezone');
    }
    const value = new Date(rawValue);
    if (!Number.isFinite(value.getTime())) throw new TypeError(fieldName + ' must be a valid date/time');
    return value.toISOString();
  }
  if (definition.type === 'string_list') {
    const values = Array.isArray(rawValue) ? rawValue : String(rawValue).split(String.fromCharCode(10));
    if (values.length < (definition.minItems || 0) || values.length > definition.maxItems) {
      throw new TypeError(fieldName + ' item count is outside the allowed range');
    }
    return values.map(item => {
      if (typeof item !== 'string' || !item.trim() || item.trim().length > definition.itemMax) {
        throw new TypeError(fieldName + ' contains an invalid item');
      }
      return item.trim();
    });
  }
  if (definition.type === 'url_list') {
    const values = Array.isArray(rawValue)
      ? rawValue
      : typeof rawValue === 'string'
        ? rawValue.split(/\r?\n/).map(item => item.trim()).filter(Boolean)
        : null;
    if (!values || values.length > definition.maxItems) {
      throw new TypeError(fieldName + ' must be a bounded URL list');
    }
    return values.map(item => {
      if (typeof item !== 'string' || !item.trim()) {
        throw new TypeError(fieldName + ' contains an invalid URL');
      }
      let url;
      try { url = new URL(item.trim()); } catch (_) { throw new TypeError(fieldName + ' contains an invalid URL'); }
      if (!['http:', 'https:'].includes(url.protocol) || !url.hostname || url.username || url.password) {
        throw new TypeError(fieldName + ' URLs must use HTTP or HTTPS');
      }
      return url.toString();
    });
  }
  throw new TypeError('Unsupported conversation field type: ' + definition.type);
}

function validateServerValue(definition, value) {
  if (definition.type === 'reference') {
    const normalized = String(value ?? '');
    if (!IDENTITY.test(normalized)) throw new TypeError('Server-issued ' + definition.name + ' is invalid');
    return normalized;
  }
  if (definition.type === 'items') {
    if (!Array.isArray(value) || value.length < definition.minItems || value.length > definition.maxItems) {
      throw new TypeError(definition.name + ' must be a bounded server-managed item list');
    }
    const seen = new Set();
    return value.map(item => {
      const itemId = String(item?.[definition.itemIdKey] ?? '');
      const quantity = Number(item?.quantity);
      if (!IDENTITY.test(itemId) || seen.has(itemId) || !Number.isInteger(quantity) ||
          quantity < definition.minQuantity || quantity > definition.maxQuantity) {
        throw new TypeError(definition.name + ' contains an invalid item or quantity');
      }
      seen.add(itemId);
      return { [definition.itemIdKey]: itemId, quantity };
    });
  }
  throw new TypeError('Unsupported server-managed field type: ' + definition.type);
}


function validateConversationServerValues(schema, serverValues = {}) {
  if (!schema || !Array.isArray(schema.fields)) {
    throw new TypeError('A known conversation action schema is required');
  }
  if (!serverValues || typeof serverValues !== 'object' || Array.isArray(serverValues) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(serverValues))) {
    throw new TypeError('Server conversation values must be a plain object');
  }
  rejectSecretFields(serverValues);
  const definitions = schema.fields.filter(item => item.source === 'server');
  const allowed = new Set(definitions.map(item => item.name));
  for (const key of Object.keys(serverValues)) {
    if (!allowed.has(key)) throw new TypeError('Unexpected server-managed conversation field: ' + key);
  }
  const normalized = {};
  for (const definition of definitions) {
    const value = serverValues[definition.name];
    if (value === undefined) {
      if (definition.required) throw new TypeError('Missing server-issued ' + definition.name);
      continue;
    }
    normalized[definition.name] = validateServerValue(definition, value);
  }
  return deepFreeze(normalized);
}

function buildActionPayload({
  productKey, action, answers = {}, serverValues = {},
  idempotencyKey = null, confirmed = false
} = {}) {
  const schema = getConversationActionSchema(productKey, action);
  if (!schema) throw new Error('No customer conversation schema exists for this action.');
  if (!answers || typeof answers !== 'object' || Array.isArray(answers) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(answers))) throw new TypeError('Conversation answers must be a plain object');
  if (!serverValues || typeof serverValues !== 'object' || Array.isArray(serverValues) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(serverValues))) throw new TypeError('Server conversation values must be a plain object');
  rejectSecretFields(answers);

  const allowedAnswers = new Set(schema.fields.filter(item => item.source === 'user').map(item => item.name));
  for (const key of Object.keys(answers)) {
    if (!allowedAnswers.has(key)) throw new TypeError('Unexpected or non-user-editable conversation field: ' + key);
  }
  const validatedServerValues = validateConversationServerValues(schema, serverValues);

  const payload = {};
  for (const definition of schema.fields) {
    if (definition.source === 'user') {
      let value = answers[definition.name];
      if ((value === undefined || value === null || value === '') && !definition.required) {
        value = definition.defaultValue;
        if (value === undefined) continue;
      }
      const validated = validateConversationAnswer(schema, definition.name, value);
      if (validated !== undefined) payload[definition.name] = validated;
    } else if (definition.source === 'server') {
      if (validatedServerValues[definition.name] === undefined) {
        if (definition.required) throw new TypeError('Missing server-issued ' + definition.name);
        continue;
      }
      payload[definition.name] = validatedServerValues[definition.name];
    } else if (definition.source === 'server_generated') {
      if (!IDEMPOTENCY.test(String(idempotencyKey || ''))) {
        throw new TypeError('A server-generated idempotency key is required');
      }
      payload[definition.name] = String(idempotencyKey);
    } else if (definition.source === 'confirmation') {
      if (confirmed !== true) throw new Error('Explicit confirmation is required for this action');
      payload[definition.name] = true;
    }
  }
  if (productKey === 'booking' && action === 'search_availability') {
    const from = Date.parse(payload.from);
    const to = Date.parse(payload.to);
    if (to <= from || to - from > 93 * 86400000) {
      throw new TypeError('Booking availability range must be ordered and no longer than 93 days');
    }
  }
  if (Buffer.byteLength(JSON.stringify(payload), 'utf8') > 32 * 1024) {
    throw new RangeError('Conversation action payload exceeds 32 KiB');
  }
  return deepFreeze(payload);
}

function listConversationActionSchemas() {
  return schemas.map(schema => JSON.parse(JSON.stringify(schema)));
}

module.exports = {
  PRODUCT_KEYS,
  getConversationActionSchema,
  listConversationActionSchemas,
  validateConversationAnswer,
  validateConversationServerValues,
  buildActionPayload
};
