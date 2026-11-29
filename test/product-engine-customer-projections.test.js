'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  CUSTOMER_PROJECTIONS,
  projectBookingAvailability,
  projectStoreCart,
  projectPaymentCreation,
  projectMediaAccess,
  projectSupportOutput,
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


test('payment creation projection exposes only a validated HTTPS checkout URL and safe record fields', () => {
  const projected = projectPaymentCreation({
    created: true,
    payment: {
      id: '42',
      status: 'pending',
      result: {
        checkoutUrl: 'https://pay.example/checkout/42',
        providerReference: 'provider-secret',
        internalToken: 'must-not-leak'
      },
      payload: { amountMinor: 12500, currency: 'TRY' },
      client_id: 'private-tenant'
    }
  });
  assert.deepEqual(projected, {
    created: true,
    payment: {
      id: '42',
      status: 'pending',
      result: { checkoutUrl: 'https://pay.example/checkout/42' }
    }
  });
  assert.doesNotMatch(JSON.stringify(projected), /provider-secret|internalToken|private-tenant|amountMinor/);
});

test('payment creation projection rejects unsafe or malformed checkout URLs', () => {
  const base = { created: true, payment: { id: '42', status: 'pending', result: {} } };
  for (const checkoutUrl of [
    'http://pay.example/checkout/42',
    'https://user:pass@pay.example/checkout/42',
    'javascript:alert(1)',
    'not-a-url',
    'x'.repeat(2001)
  ]) {
    assert.throws(() => projectPaymentCreation({
      ...base, payment: { ...base.payment, result: { checkoutUrl } }
    }), /checkout URL/i);
  }
  const stripped = projectPaymentCreation({
    ...base, payment: { ...base.payment, providerReference: 'private' }
  });
  assert.doesNotMatch(JSON.stringify(stripped), /providerReference|private/);
});

test('media access projection exposes only active free HTTPS links and strips rights references', () => {
  const projected = projectMediaAccess({
    created: true,
    access: {
      id: '91',
      status: 'authorized',
      result: {
        accessType: 'free',
        accessUrl: 'https://cdn.example.test/temporary-token',
        expiresAt: '2099-01-01T00:00:00.000Z',
        sourceRightsReference: 'private-rights-reference'
      },
      payload: { sourceId: 'private-source' }
    }
  }, Date.parse('2026-11-29T00:00:00.000Z'));
  assert.deepEqual(projected, {
    created: true,
    access: {
      id: '91',
      status: 'authorized',
      result: {
        accessType: 'free',
        accessUrl: 'https://cdn.example.test/temporary-token',
        expiresAt: '2099-01-01T00:00:00.000Z'
      }
    }
  });
  assert.doesNotMatch(JSON.stringify(projected), /private-rights-reference|private-source|payload/);
});

test('media access projection rejects expired or unsafe free access links and withholds paid links', () => {
  const base = { created: true, access: { id: '91', status: 'authorized', result: {
    accessType: 'free', accessUrl: 'https://cdn.example.test/file',
    expiresAt: '2099-01-01T00:00:00.000Z', sourceRightsReference: 'secret'
  } } };
  assert.throws(() => projectMediaAccess(base, Date.parse('2100-01-01T00:00:00.000Z')), /expiry/i);
  for (const accessUrl of ['http://cdn.example.test/file', 'https://user:pass@cdn.example.test/file', 'javascript:alert(1)']) {
    assert.throws(() => projectMediaAccess({
      ...base, access: { ...base.access, result: { ...base.access.result, accessUrl } }
    }), /HTTPS/i);
  }
  const paid = projectMediaAccess({
    ...base, access: { ...base.access, result: {
      accessType: 'paid', accessUrl: 'https://must-not-leak.example/file',
      expiresAt: '2099-01-01T00:00:00.000Z'
    } }
  });
  assert.deepEqual(paid.access.result, { accessType: 'paid' });
  assert.doesNotMatch(JSON.stringify(paid), /must-not-leak/);
});


function supportTicket(overrides = {}) {
  return {
    id: '71', record_type: 'support_ticket', status: 'open',
    payload: { subject: 'Cannot access account', category: 'account' },
    result: { messageCount: 2, privateStaffNote: 'do not expose' },
    client_id: 'private-client', project_id: 'private-project',
    bot_id: 'private-bot', idempotency_key: 'private-idempotency',
    created_at: new Date('2026-11-28T10:00:00.000Z'),
    updated_at: new Date('2026-11-28T11:00:00.000Z'),
    ...overrides
  };
}

function supportMessage(overrides = {}) {
  return {
    id: '72', record_type: 'support_message', status: 'recorded',
    payload: { ticketId: '71', senderType: 'customer', body: 'Login fails' },
    result: { internalDeliveryId: 'private-delivery' },
    client_id: 'private-client', project_id: 'private-project',
    bot_id: 'private-bot', idempotency_key: 'private-message-key',
    created_at: new Date('2026-11-28T10:05:00.000Z'),
    updated_at: new Date('2026-11-28T10:05:00.000Z'),
    ...overrides
  };
}

test('support ticket and message projections expose only tenant-safe customer fields', () => {
  const ticket = supportTicket();
  const message = supportMessage();
  const opened = projectSupportOutput('open_ticket', { created: true, ticket });
  assert.deepEqual(opened.ticket, {
    id: '71', status: 'open',
    createdAt: '2026-11-28T10:00:00.000Z',
    updatedAt: '2026-11-28T11:00:00.000Z',
    payload: { subject: 'Cannot access account', category: 'account' },
    result: { messageCount: 2 }
  });
  const listed = projectSupportOutput('list_tickets', [ticket]);
  assert.equal(listed.length, 1);
  const detail = projectSupportOutput('get_ticket', { ticket, messages: [message] });
  assert.equal(detail.messages[0].payload.body, 'Login fails');
  const reply = projectSupportOutput('reply', { created: true, message, ticketId: '71' });
  assert.equal(reply.message.payload.senderType, 'customer');
  assert.equal(reply.ticketId, '71');
  assert.doesNotMatch(JSON.stringify([opened, listed, detail, reply]),
    /private-client|private-project|private-bot|idempotency|privateStaffNote|private-delivery/);
});

test('support projections reject malformed ticket/message records and oversized collections', () => {
  assert.throws(() => projectSupportOutput('list_tickets', Array(51).fill(supportTicket())));
  assert.throws(() => projectSupportOutput('list_tickets', [supportTicket({
    payload: { subject: 'Bad category', category: 'internal' }
  })]));
  assert.throws(() => projectSupportOutput('get_ticket', {
    ticket: supportTicket(),
    messages: [supportMessage({ payload: { ticketId: '71', senderType: 'system', body: 'hidden' } })]
  }));
  assert.throws(() => projectSupportOutput('reply', {
    created: true, ticketId: '71', message: supportMessage({
      payload: { ticketId: '71', senderType: 'customer', body: 'x'.repeat(4001) }
    })
  }));
});

test('customer projection lookup is explicit and leaves unsupported actions pending', () => {
  assert.deepEqual(projectCustomerOutput('booking', 'search_availability', []), []);
  assert.deepEqual(projectCustomerOutput('store', 'view_cart', { revision: 0, items: [] }), { revision: 0, items: [] });
  assert.deepEqual(projectCustomerOutput('payments', 'create_payment', { created: true, payment: { id: '1', status: 'pending', result: {} } }), { created: true, payment: { id: '1', status: 'pending', result: {} } });
  assert.deepEqual(projectCustomerOutput('media', 'request_access', { created: true, access: { id: '1', status: 'authorization_failed', result: {} } }), { created: true, access: { id: '1', status: 'authorization_failed', result: {} } });
  assert.deepEqual(projectCustomerOutput('support', 'list_tickets', []), []);
  assert.throws(() => projectCustomerOutput('services', 'submit_request', {}), /invalid/);
  assert.equal(projectCustomerOutput('services', 'unknown_action', {}), null);
  assert.deepEqual(Object.keys(CUSTOMER_PROJECTIONS).sort(), [
    'booking.search_availability', 'media.request_access', 'payments.create_payment',
    'store.create_payment', 'store.view_cart', 'support.get_ticket', 'support.list_tickets',
    'support.open_ticket', 'support.reply'
  ]);
});
