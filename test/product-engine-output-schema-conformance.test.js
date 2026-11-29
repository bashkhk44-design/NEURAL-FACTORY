'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { projectCustomerOutput } = require('../product-engine-customer-projections');
const { listActionOutputSchemas } = require('../product-engine-output-schemas');

function assertSchema(schema, value, path = '$') {
  if (Array.isArray(schema.anyOf)) {
    const matches = schema.anyOf.some(candidate => {
      try { assertSchema(candidate, value, path); return true; }
      catch (_) { return false; }
    });
    assert.ok(matches, path + ' does not match any allowed schema branch');
    return;
  }

  const type = schema.type;
  const validType = type === 'object' ? value !== null && typeof value === 'object' && !Array.isArray(value) :
    type === 'array' ? Array.isArray(value) :
      type === 'integer' ? Number.isSafeInteger(value) :
        type === 'string' ? typeof value === 'string' :
          type === 'boolean' ? typeof value === 'boolean' :
            type === 'null' ? value === null :
              type === 'number' ? typeof value === 'number' && Number.isFinite(value) : true;
  assert.ok(validType, path + ' must be ' + type);

  if (type === 'object') {
    for (const key of schema.required || []) {
      assert.ok(Object.prototype.hasOwnProperty.call(value, key), path + '.' + key + ' is required');
    }
    for (const key of Object.keys(value)) {
      assert.ok(schema.additionalProperties !== false ||
        Object.prototype.hasOwnProperty.call(schema.properties || {}, key),
      path + '.' + key + ' is not declared');
    }
    for (const [key, child] of Object.entries(schema.properties || {})) {
      if (Object.prototype.hasOwnProperty.call(value, key)) assertSchema(child, value[key], path + '.' + key);
    }
  }

  if (type === 'array') {
    if (schema.maxItems !== undefined) assert.ok(value.length <= schema.maxItems, path + ' exceeds maxItems');
    value.forEach((item, index) => assertSchema(schema.items, item, path + '[' + index + ']'));
  }

  if (type === 'string') {
    if (schema.minLength !== undefined) assert.ok(value.length >= schema.minLength, path + ' is too short');
    if (schema.maxLength !== undefined) assert.ok(value.length <= schema.maxLength, path + ' is too long');
    if (schema.pattern) assert.ok(new RegExp(schema.pattern).test(value), path + ' does not match pattern');
    if (schema.enum) assert.ok(schema.enum.includes(value), path + ' is not an allowed enum value');
    if (schema.format === 'date-time') {
      const date = new Date(value);
      assert.ok(Number.isFinite(date.getTime()) && /^\\d{4}-\\d{2}-\\d{2}T/.test(value),
        path + ' is not a date-time');
    }
    if (schema.format === 'uri') {
      assert.doesNotThrow(() => new URL(value), path + ' is not a URI');
    }
  }

  if (type === 'integer' && schema.minimum !== undefined) {
    assert.ok(value >= schema.minimum, path + ' is below minimum');
  }
}

function record(recordType, extra = {}) {
  return {
    id: '123',
    record_type: recordType,
    status: 'pending',
    created_at: '2026-11-29T10:00:00.000Z',
    updated_at: '2026-11-29T10:01:00.000Z',
    payload: {},
    result: {},
    client_id: 'private-client',
    project_id: 'private-project',
    bot_id: 'private-bot',
    idempotency_key: 'private-idempotency',
    ...extra
  };
}

function supportTicket() {
  return record('support_ticket', {
    payload: { subject: 'Cannot access account', category: 'account' },
    result: { messageCount: 2 }
  });
}

function supportMessage() {
  return record('support_message', {
    id: '124',
    status: 'recorded',
    payload: { ticketId: '123', senderType: 'customer', body: 'Login fails' }
  });
}

const RECORD_TYPES = {
  'topups': 'topup_order',
  'store': 'store_order',
  'restaurant': 'restaurant_order',
  'booking': 'booking_reservation',
  'services': 'service_request',
  'support': 'support_ticket',
  'payments': 'payment',
  'custom': 'custom_project_request'
};

function inputFor(key) {
  if (key === 'booking.search_availability') return [{
    slotId: 'slot-42',
    startsAt: '2026-11-30T10:00:00.000Z',
    endsAt: '2026-11-30T11:00:00.000Z',
    currency: 'TRY',
    amountMinor: 2500
  }];
  if (key === 'store.view_cart') return {
    revision: 3,
    items: [{ productId: 'sku-1', title: 'Blue shirt', quantity: 2, unitAmountMinor: 1200, currency: 'TRY', inStock: true }]
  };
  if (key === 'payments.create_payment' || key === 'store.create_payment') return {
    created: true,
    payment: { id: '42', status: 'pending', result: { checkoutUrl: 'https://pay.example/checkout/42' } }
  };
  if (key === 'media.request_access') return {
    created: true,
    access: { id: '91', status: 'authorized', result: {
      accessType: 'free',
      accessUrl: 'https://cdn.example.test/temporary-token',
      expiresAt: '2099-01-01T00:00:00.000Z'
    } }
  };
  if (key === 'support.open_ticket') return { created: true, ticket: supportTicket() };
  if (key === 'support.list_tickets') return [supportTicket()];
  if (key === 'support.get_ticket') return { ticket: supportTicket(), messages: [supportMessage()] };
  if (key === 'support.reply') return { created: true, message: supportMessage(), ticketId: '123' };

  if (key === 'media.search_catalog') return [{ itemId: 'm1', title: 'Title', kind: 'movie', summary: 'Summary', sourceId: 's1', accessType: 'free', sourceName: 'Source' }];
  if (key === 'media.view_details') return { itemId: 'm1', title: 'Title', kind: 'movie', summary: 'Summary', sourceId: 's1', accessType: 'free', sourceName: 'Source' };
  if (key === 'media.request_provider_options') return { created: true, request: record('media_provider_request') };
  if (key === 'media.approve_provider_option') return {
    approved: true, providerBindingCreated: false, request: record('media_provider_request')
  };
  if (key === 'topups.browse_offers') return [{ offerId: 'o1', title: 'Offer', amountMinor: 100, currency: 'USD' }];
  if (key === 'store.browse_products') return [{ productId: 'p1', title: 'Product', description: 'Desc', priceMinor: 100, currency: 'USD', inStock: true }];
  if (key === 'restaurant.browse_menu') return [{ itemId: 'r1', title: 'Meal', description: 'Desc', priceMinor: 100, currency: 'USD', available: true }];
  if (key === 'store.add_to_cart' || key === 'store.remove_from_cart') return {
    items: [{ productId: 'p1', quantity: 2 }],
    revision: 1,
    updatedAt: '2026-11-29T10:00:00.000Z'
  };

  const [product, action] = key.split('.');
  const row = record(RECORD_TYPES[product], product === 'payments' ? {
    payload: { amountMinor: 500, currency: 'USD', providerReference: 'private-provider-ref' }
  } : {});
  if (['topups.request_quote', 'store.request_checkout_quote', 'restaurant.request_order_quote'].includes(key)) {
    return { created: true, order: row, pending: false };
  }
  if (key === 'booking.request_reservation') return { created: true, reservation: row, pending: false };
  if (key === 'services.submit_request' || key === 'custom.submit_requirements') return { created: true, request: row };
  return row;
}

test('representative projected outputs from all 45 customer actions conform to their JSON Schemas', () => {
  const schemas = listActionOutputSchemas();
  assert.equal(schemas.length, 45);
  const seen = new Set();

  for (const outputSchema of schemas) {
    const key = outputSchema.title.replace('Customer output for ', '');
    assert.ok(!seen.has(key), 'duplicate output schema: ' + key);
    seen.add(key);
    const [product, action] = key.split('.');
    const projected = projectCustomerOutput(product, action, inputFor(key), {
      now: Date.parse('2026-11-29T00:00:00.000Z')
    });
    assert.notEqual(projected, null, key + ' must have a customer projection');
    assertSchema(outputSchema, projected, key);
    assert.doesNotMatch(JSON.stringify(projected),
      /private-client|private-project|private-bot|private-idempotency|private-provider-ref/);
  }

  assert.equal(seen.size, 45);
});

test('media access output schemas accept denied and paid states without inventing access links', () => {
  const denied = projectCustomerOutput('media', 'request_access', {
    created: true,
    access: { id: '91', status: 'authorization_failed', result: {} }
  });
  assertSchema(
    listActionOutputSchemas().find(item => item.title.endsWith('media.request_access')),
    denied,
    'media.request_access.denied'
  );

  const paid = projectCustomerOutput('media', 'request_access', {
    created: true,
    access: { id: '92', status: 'authorized', result: { accessType: 'paid' } }
  });
  assertSchema(
    listActionOutputSchemas().find(item => item.title.endsWith('media.request_access')),
    paid,
    'media.request_access.paid'
  );
});
