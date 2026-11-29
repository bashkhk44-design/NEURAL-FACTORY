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

test('recognizes media access results and delivers only validated temporary HTTPS links', () => {
  const event = { productKey: 'media', action: 'request_access' };
  const authorized = formatProductEngineResultNotification({
    result: { created: true, access: { id: '91', status: 'authorized', result: {
      accessType: 'free', accessUrl: 'https://private.example/file',
      expiresAt: '2099-01-01T00:00:00.000Z', sourceRightsReference: 'must-not-leak'
    } } },
    event, record
  });
  const failed = formatProductEngineResultNotification({
    result: { created: true, access: { id: '91', status: 'authorization_failed', result: { reason: 'source_unverified' } } },
    event, record
  });
  assert.equal(authorized.payload.status, 'succeeded');
  assert.match(authorized.payload.message, /https:\/\/private\.example\/file/);
  assert.equal(failed.payload.status, 'failed');
  assert.doesNotMatch(failed.payload.message, /private\.example/);
});

test('formats media detail results without exposing private asset URLs', () => {
  const formatted = formatProductEngineResultNotification({
    result: {
      itemId: 'movie-1', title: 'Example Film', kind: 'movie',
      sourceName: 'Licensed Library', summary: 'A licensed film',
      accessType: 'free', accessUrl: 'https://private.example/file'
    },
    event: { productKey: 'media', action: 'view_details' },
    record
  });
  assert.equal(formatted.payload.status, 'succeeded');
  assert.match(formatted.payload.message, /تفاصيل العنصر: Example Film/);
  assert.match(formatted.payload.message, /A licensed film/);
  assert.match(formatted.payload.message, /\/media-access movie-1/);
  assert.doesNotMatch(formatted.payload.message, /private\.example|accessUrl/);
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



test('payment notification consumes a safe projection and never exposes provider references', () => {
  const checkoutUrl = 'https://pay.example/checkout/session-42';
  const formatted = formatProductEngineResultNotification({
    result: { created: true, payment: { id: '42', status: 'pending', result: {
      checkoutUrl, providerReference: 'private-provider-ref'
    }, client_id: 'private-tenant' } },
    event: { productKey: 'payments', action: 'create_payment' },
    record
  });
  assert.equal(formatted.payload.status, 'needs_customer_action');
  assert.ok(formatted.payload.message.includes(checkoutUrl));
  assert.doesNotMatch(formatted.payload.message, /private-provider-ref|private-tenant/);
});

test('payment and media notifications fail closed on unsafe capability URLs', () => {
  assert.throws(() => formatProductEngineResultNotification({
    result: { created: true, payment: { id: '42', status: 'pending', result: {
      checkoutUrl: 'https://user:password@pay.example/checkout'
    } } },
    event: { productKey: 'payments', action: 'create_payment' },
    record
  }), /checkout URL/i);
  assert.throws(() => formatProductEngineResultNotification({
    result: { created: true, access: { id: '91', status: 'authorized', result: {
      accessType: 'free', accessUrl: 'http://cdn.example/file',
      expiresAt: '2099-01-01T00:00:00.000Z'
    } } },
    event: { productKey: 'media', action: 'request_access' },
    record
  }), /HTTPS/i);
});

test('formats media catalog search results without exposing access URLs', () => {
  const formatted = formatProductEngineResultNotification({
    result: [
      { itemId: 'movie-1', title: 'Example Film', kind: 'movie',
        sourceId: 'licensed-1', sourceName: 'Licensed Library',
        accessType: 'free', accessUrl: 'https://private.example/watch' }
    ],
    event: { productKey: 'media', action: 'search_catalog' },
    record
  });
  assert.equal(formatted.payload.status, 'succeeded');
  assert.match(formatted.payload.message, /Example Film/);
  assert.match(formatted.payload.message, /Licensed Library/);
  assert.match(formatted.payload.message, /movie-1/);
  assert.match(formatted.payload.message, /\/media-access/);
  assert.match(formatted.payload.message, /\/media-details/);
  assert.doesNotMatch(formatted.payload.message, /private\.example|accessUrl/);
});

test('reports an empty media search as a successful empty catalog result', () => {
  const formatted = formatProductEngineResultNotification({
    result: [],
    event: { productKey: 'media', action: 'search_catalog' },
    record
  });
  assert.equal(formatted.payload.status, 'succeeded');
  assert.match(formatted.payload.message, /لم نعثر على عناصر متاحة/);
});

test('formats Store cart viewing with safe product labels and quantities', () => {
  const formatted = formatProductEngineResultNotification({
    result: { revision: 2, items: [
      { productId: 'sku-1', title: 'Blue shirt', quantity: 2 },
      { productId: 'sku-2', title: 'Cap', quantity: 1, unavailable: true }
    ] },
    event: { productKey: 'store', action: 'view_cart' },
    record
  });
  assert.equal(formatted.payload.status, 'succeeded');
  assert.match(formatted.payload.message, /Blue shirt × 2/);
  assert.match(formatted.payload.message, /Cap × 1 — لم يعد متاحاً/);
  assert.ok(formatted.payload.message.includes('\n'));
  assert.equal(formatted.payload.message.includes('\\n'), false);
  assert.doesNotMatch(formatted.payload.message, /priceMinor|internalCost|token/);
});

test('formats Store cart mutation outcomes without claiming payment or order completion', () => {
  const added = formatProductEngineResultNotification({
    result: { items: [{ productId: 'sku-1', quantity: 2 }], revision: 1, updatedAt: null },
    event: { productKey: 'store', action: 'add_to_cart' },
    record
  });
  const removed = formatProductEngineResultNotification({
    result: { items: [], revision: 2, updatedAt: null },
    event: { productKey: 'store', action: 'remove_from_cart' },
    record
  });
  assert.equal(added.payload.status, 'succeeded');
  assert.equal(removed.payload.status, 'succeeded');
  assert.match(added.payload.message, /تم تحديث سلتك/);
  assert.match(removed.payload.message, /تم حذف المنتج/);
});

test('formats an empty Store cart explicitly', () => {
  const formatted = formatProductEngineResultNotification({
    result: { revision: 0, items: [] },
    event: { productKey: 'store', action: 'view_cart' },
    record
  });
  assert.match(formatted.payload.message, /سلتك فارغة/);
});

test('quoted Store order notification directs the same customer to confirm the order', () => {
  const formatted = formatProductEngineResultNotification({
    result: { created: true, order: { id: '88', record_type: 'store_order', status: 'quoted' } },
    event: { productKey: 'store', action: 'request_checkout_quote' },
    record
  });
  assert.equal(formatted.payload.status, 'needs_customer_action');
  assert.match(formatted.payload.message, /رقم الطلب: 88/);
  assert.ok(formatted.payload.message.includes('/confirm 88'));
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

test('formats booking availability slots with customer-safe time, slot ID, and price', () => {
  const formatted = formatProductEngineResultNotification({
    result: [{
      slotId: 'slot-42',
      startsAt: '2026-11-26T10:00:00.000Z',
      endsAt: '2026-11-26T11:00:00.000Z',
      amountMinor: 2500,
      currency: 'TRY',
      providerSecret: 'must-not-leak'
    }],
    event: { productKey: 'booking', action: 'search_availability' },
    record
  });
  assert.equal(formatted.payload.status, 'succeeded');
  assert.match(formatted.payload.message, /المواعيد المتاحة/);
  assert.match(formatted.payload.message, /slot-42/);
  assert.match(formatted.payload.message, /2500 TRY/);
  assert.doesNotMatch(formatted.payload.message, /providerSecret|must-not-leak/);
});

test('reports an empty booking availability search without implying a reservation', () => {
  const formatted = formatProductEngineResultNotification({
    result: [],
    event: { productKey: 'booking', action: 'search_availability' },
    record
  });
  assert.equal(formatted.payload.status, 'succeeded');
  assert.match(formatted.payload.message, /لا توجد مواعيد متاحة/);
  assert.doesNotMatch(formatted.payload.message, /تم الحجز/);
});


test('formats Store catalog truncation notice on a real new line', () => {
  const formatted = formatProductEngineResultNotification({
    result: Array.from({ length: 21 }, (_, index) => ({
      productId: 'sku-' + index,
      title: 'Product ' + index,
      priceMinor: 100,
      currency: 'TRY',
      inStock: true
    })),
    event: { productKey: 'store', action: 'browse_products' },
    record
  });
  assert.match(formatted.payload.message, /\nتم عرض أول 20 منتجات فقط\./);
  assert.equal(formatted.payload.message.includes('\\nتم عرض أول'), false);
});

test('provider options show quoted costs and never imply an external provider was connected', () => {
 const formatted = formatProductEngineResultNotification({
  result: { created: true, request: { id: '52', record_type: 'media_provider_request', status: 'options_presented', result: { options: [
   { optionId: 'option-a', providerName: 'Provider A', capability: 'catalog', amountMinor: 1250, currency: 'USD', priceUnit: 'per-job', expiresAt: '2026-06-02T00:00:00.000Z' }
  ] } } },
  record, event: { productKey: 'media', action: 'request_provider_options' }
 });
 assert.equal(formatted.payload.status, 'needs_customer_action');
 assert.match(formatted.payload.message, /1250 USD/);
 assert.match(formatted.payload.message, /لا يتم الربط/);
});
test('provider approval notification states that binding remains a separate step', () => {
 const formatted = formatProductEngineResultNotification({
  result: { approved: true, providerBindingCreated: false, request: { id: '52', record_type: 'media_provider_request', status: 'customer_approved', result: { providerBindingCreated: false } } },
  record, event: { productKey: 'media', action: 'approve_provider_option' }
 });
 assert.equal(formatted.payload.status, 'needs_customer_action');
 assert.match(formatted.payload.message, /لم يتم ربط حساب/);
});


function supportTicketFixture() {
  return {
    id: '71', record_type: 'support_ticket', status: 'open',
    payload: { subject: 'Cannot access account', category: 'account' },
    result: { messageCount: 1, privateStaffNote: 'do not expose' },
    client_id: 'private-client', project_id: 'private-project',
    bot_id: 'private-bot', idempotency_key: 'private-ticket-key'
  };
}

function supportMessageFixture() {
  return {
    id: '72', record_type: 'support_message', status: 'recorded',
    payload: { ticketId: '71', senderType: 'customer', body: 'Login fails' },
    result: { internalDeliveryId: 'private-delivery' },
    client_id: 'private-client', project_id: 'private-project',
    bot_id: 'private-bot', idempotency_key: 'private-message-key'
  };
}

test('support notifications consume customer-safe ticket and message projections', () => {
  const ticket = supportTicketFixture();
  const message = supportMessageFixture();
  const cases = [
    { action: 'open_ticket', result: { created: true, ticket } },
    { action: 'list_tickets', result: [ticket] },
    { action: 'get_ticket', result: { ticket, messages: [message] } },
    { action: 'reply', result: { created: true, message, ticketId: '71' } }
  ];
  for (const item of cases) {
    const formatted = formatProductEngineResultNotification({
      result: item.result, record,
      event: { productKey: 'support', action: item.action }
    });
    assert.doesNotMatch(JSON.stringify(formatted),
      /private-client|private-project|private-bot|idempotency|privateStaffNote|private-delivery/);
  }
});

test('support notification projection rejects malformed ticket and message records', () => {
  assert.throws(() => formatProductEngineResultNotification({
    result: [{ ...supportTicketFixture(), payload: { subject: 'Bad', category: 'internal' } }],
    event: { productKey: 'support', action: 'list_tickets' }, record
  }), /customer fields are invalid/);
  assert.throws(() => formatProductEngineResultNotification({
    result: { ticket: supportTicketFixture(), messages: [{
      ...supportMessageFixture(), payload: { ticketId: '71', senderType: 'system', body: 'hidden' }
    }] },
    event: { productKey: 'support', action: 'get_ticket' }, record
  }), /customer fields are invalid/);
});

test('booking result formatting fails closed when a projected slot is malformed', () => {
  assert.throws(() => formatProductEngineResultNotification({
    result: [{ slotId: 'bad/id', startsAt: '2026-11-26T10:00:00.000Z',
      endsAt: '2026-11-26T11:00:00.000Z', currency: 'TRY', amountMinor: 2500 }],
    event: { productKey: 'booking', action: 'search_availability' },
    record
  }), /invalid slot/);
});

test('Store cart notification rejects malformed projected cart data', () => {
  assert.throws(() => formatProductEngineResultNotification({
    result: { revision: 1, items: [{ productId: 'sku-1', quantity: 0, title: 'Bad item' }] },
    event: { productKey: 'store', action: 'view_cart' },
    record
  }), /invalid item/);
});
