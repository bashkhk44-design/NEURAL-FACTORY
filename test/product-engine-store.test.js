'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createStoreWorkflow } = require('../product-engine-workflows/store');

const context = {
  tenant: { clientId: '9', telegramUserId: '7001' },
  project: { id: '41' },
  actor: { telegramUserId: '777' }
};

function quote(items = [{ productId: 'shirt-blue', title: 'Blue shirt', quantity: 2, unitAmountMinor: 500, lineAmountMinor: 1000 }]) {
  return {
    items, amountMinor: items.reduce((sum, item) => sum + item.lineAmountMinor, 0),
    currency: 'TRY', expiresAt: new Date(Date.now() + 5 * 60_000).toISOString()
  };
}

function fixture({ catalog = {}, payments = null, initial = [], clock = () => Date.now() } = {}) {
  const rows = new Map(initial.map(row => [String(row.id), { ...row }]));
  const calls = [];
  let nextId = 100;
  const records = {
    async create(input) {
      calls.push({ method: 'create', input });
      const existing = [...rows.values()].find(row =>
        row.project_id === input.context.project.id &&
        row.product_key === input.productKey &&
        row.idempotency_key === input.idempotencyKey
      );
      if (existing) {
        if (JSON.stringify(existing.payload) !== JSON.stringify(input.payload)) {
          throw new Error('Idempotency key was already used for a different request.');
        }
        return { created: false, record: existing };
      }
      const record = {
        id: String(nextId++), project_id: input.context.project.id,
        client_id: input.context.tenant.clientId, product_key: input.productKey,
        record_type: input.recordType, status: input.status,
        idempotency_key: input.idempotencyKey, payload: input.payload, result: input.result
      };
      rows.set(record.id, record);
      return { created: true, record };
    },
    async findByIdempotencyKey(input) {
      calls.push({ method: 'findByIdempotencyKey', input });
      const found = [...rows.values()].find(row =>
        row.project_id === input.context.project.id &&
        row.client_id === input.context.tenant.clientId &&
        row.product_key === input.productKey &&
        row.record_type === input.recordType &&
        row.idempotency_key === input.idempotencyKey
      );
      if (found && JSON.stringify(found.payload) !== JSON.stringify(input.payload)) {
        throw new Error('Idempotency key was already used for a different request.');
      }
      return found || null;
    },
    async get(input) {
      calls.push({ method: 'get', input });
      const row = rows.get(String(input.recordId));
      return row && row.project_id === input.context.project.id &&
        row.client_id === input.context.tenant.clientId ? row : null;
    },
    async transition(input) {
      calls.push({ method: 'transition', input });
      const row = rows.get(String(input.recordId));
      if (!row || !input.fromStatuses.includes(row.status)) {
        throw new Error('Record not found or transition is not allowed.');
      }
      row.status = input.toStatus;
      row.result = input.result;
      return row;
    }
  };
  return { workflow: createStoreWorkflow({ records, catalog, payments, clock }), rows, calls };
}

async function createQuote(workflow, idempotencyKey = 'store-cart-0001') {
  return workflow.handle({
    action: 'request_checkout_quote', context,
    payload: {
      items: [{ productId: 'shirt-blue', quantity: 2 }],
      idempotencyKey
    }
  });
}

test('store workflow fails closed without an approved catalog adapter', async () => {
  const { workflow } = fixture();
  await assert.rejects(workflow.handle({ action: 'browse_products', context, payload: {} }),
    /approved store catalog and inventory adapter/);
  await assert.rejects(createQuote(workflow), /approved store catalog and inventory adapter/);
});

test('browse products exposes only validated public catalog fields', async () => {
  const { workflow } = fixture({
    catalog: { listProducts: async () => [{
      productId: 'shirt-blue', title: 'Blue shirt', description: 'Cotton',
      priceMinor: 500, currency: 'TRY', inStock: true, internalCost: 100, secret: 'hidden'
    }] }
  });
  const products = await workflow.handle({ action: 'browse_products', context, payload: { query: 'shirt' } });
  assert.deepEqual(products, [{
    productId: 'shirt-blue', title: 'Blue shirt', description: 'Cotton',
    priceMinor: 500, currency: 'TRY', inStock: true
  }]);
});

test('cart actions normalize timestamps and strip adapter-only fields', async () => {
  const { workflow } = fixture({
    catalog: {
      setCartItem: async () => ({
        items: [{ productId: 'shirt-blue', quantity: 2, providerSecret: 'hidden' }],
        revision: 4,
        updatedAt: new Date('2026-11-29T10:00:00.000Z'),
        providerReference: 'internal'
      }),
      getCart: async () => ({
        items: [{ productId: 'shirt-blue', quantity: 2, providerSecret: 'hidden' }],
        revision: 4,
        updatedAt: '2026-11-29T10:00:00.000Z',
        providerReference: 'internal'
      }),
      listProducts: async () => [{
        productId: 'shirt-blue', title: 'Blue shirt',
        priceMinor: 500, currency: 'TRY', inStock: true
      }],
      removeCartItem: async () => ({
        items: [], revision: 5, updatedAt: null, providerReference: 'internal'
      })
    }
  });

  const added = await workflow.handle({
    action: 'add_to_cart', context,
    payload: { productId: 'shirt-blue', quantity: 2 }
  });
  assert.deepEqual(added, {
    items: [{ productId: 'shirt-blue', quantity: 2 }],
    revision: 4,
    updatedAt: '2026-11-29T10:00:00.000Z'
  });

  const viewed = await workflow.handle({ action: 'view_cart', context });
  assert.deepEqual(viewed.items, [{
    productId: 'shirt-blue', title: 'Blue shirt', quantity: 2,
    unitAmountMinor: 500, currency: 'TRY', inStock: true
  }]);

  const removed = await workflow.handle({
    action: 'remove_from_cart', context,
    payload: { productId: 'shirt-blue' }
  });
  assert.deepEqual(removed, { items: [], revision: 5, updatedAt: null });
});

test('cart actions reject malformed adapter snapshots instead of returning untyped data', async () => {
  const invalidSnapshots = [
    { items: 'not-an-array', revision: 1 },
    { items: [{ productId: 'shirt-blue', quantity: 0 }], revision: 1 },
    { items: [{ productId: 'shirt-blue', quantity: 1 }, { productId: 'shirt-blue', quantity: 2 }], revision: 1 },
    { items: [], revision: -1 },
    { items: [], revision: 1, updatedAt: 'not-a-date' },
    { items: [], revision: 1, updatedAt: 'November 29, 2026' }
  ];
  for (const snapshot of invalidSnapshots) {
    const { workflow } = fixture({
      catalog: { setCartItem: async () => snapshot }
    });
    await assert.rejects(workflow.handle({
      action: 'add_to_cart', context,
      payload: { productId: 'shirt-blue', quantity: 1 }
    }), /Store catalog returned an invalid cart/);
  }
});

test('customer can add, view, and remove durable cart items through Store workflow actions', async () => {
  const calls = [];
  const { workflow } = fixture({
    catalog: {
      async setCartItem(input) {
        calls.push({ method: 'setCartItem', input });
        return { items: [{ productId: input.productId, quantity: input.quantity }], revision: 1 };
      },
      async getCart(input) {
        calls.push({ method: 'getCart', input });
        return { items: [{ productId: 'shirt-blue', quantity: 2 }], revision: 1 };
      },
      async listProducts(input) {
        calls.push({ method: 'listProducts', input });
        return [{ productId: 'shirt-blue', title: 'Blue shirt', priceMinor: 500, currency: 'TRY', inStock: true }];
      },
      async removeCartItem(input) {
        calls.push({ method: 'removeCartItem', input });
        return { items: [], revision: 2 };
      }
    }
  });

  const added = await workflow.handle({
    action: 'add_to_cart', context,
    payload: { productId: 'shirt-blue', quantity: 2 }
  });
  assert.deepEqual(added.items, [{ productId: 'shirt-blue', quantity: 2 }]);
  const viewed = await workflow.handle({ action: 'view_cart', context });
  assert.deepEqual(viewed.items, [{
    productId: 'shirt-blue', title: 'Blue shirt', quantity: 2,
    unitAmountMinor: 500, currency: 'TRY', inStock: true
  }]);
  const removed = await workflow.handle({
    action: 'remove_from_cart', context, payload: { productId: 'shirt-blue' }
  });
  assert.deepEqual(removed.items, []);
  assert.deepEqual(calls.map(call => call.method), [
    'setCartItem', 'getCart', 'listProducts', 'removeCartItem'
  ]);
  assert.ok(calls.every(call => call.input.context === context));
});

test('customer cart workflow rejects malformed product identifiers and quantities', async () => {
  const { workflow } = fixture({ catalog: { setCartItem: async () => { throw new Error('must not run'); } } });
  await assert.rejects(workflow.handle({
    action: 'add_to_cart', context,
    payload: { productId: '../escape', quantity: 1 }
  }), /cart product or quantity is invalid/);
  await assert.rejects(workflow.handle({
    action: 'add_to_cart', context,
    payload: { productId: 'shirt-blue', quantity: 100 }
  }), /cart product or quantity is invalid/);
});

test('checkout quote reserves idempotency before catalog call and validates exact totals', async () => {
  let quoteCalls = 0;
  const { workflow, rows, calls } = fixture({
    catalog: { quoteCart: async () => { quoteCalls++; return quote(); } }
  });
  const first = await createQuote(workflow);
  assert.equal(first.created, true);
  assert.equal(first.order.status, 'quoted');
  assert.equal(first.order.result.quote.amountMinor, 1000);
  assert.equal(calls.find(call => call.method === 'create').input.status, 'quoting');
  assert.equal(quoteCalls, 1);
  const replay = await createQuote(workflow);
  assert.equal(replay.created, false);
  assert.equal(replay.order.id, first.order.id);
  assert.equal(quoteCalls, 1);
  assert.equal(rows.size, 1);
});

test('concurrent checkout quote requests call catalog once for the same idempotency key', async () => {
  let quoteCalls = 0;
  const { workflow, rows } = fixture({
    catalog: { quoteCart: async () => {
      quoteCalls++;
      await new Promise(resolve => setImmediate(resolve));
      return quote();
    } }
  });
  const payload = {
    items: [{ productId: 'shirt-blue', quantity: 2 }],
    idempotencyKey: 'store-concurrent-01'
  };
  const results = await Promise.all([
    workflow.handle({ action: 'request_checkout_quote', context, payload }),
    workflow.handle({ action: 'request_checkout_quote', context, payload })
  ]);
  assert.equal(quoteCalls, 1);
  assert.equal(results.filter(item => item.created).length, 1);
  assert.equal(results.filter(item => !item.created).length, 1);
  assert.equal(results[0].order.id, results[1].order.id);
  assert.equal(rows.size, 1);
});

test('checkout quote rejects inconsistent totals and does not create a payable quote', async () => {
  const { workflow, rows } = fixture({
    catalog: { quoteCart: async () => ({ ...quote(), amountMinor: 999 }) }
  });
  await assert.rejects(createQuote(workflow), /does not match its line items/);
  assert.equal([...rows.values()][0].status, 'quote_reconciliation_required');
});

test('Store order persistence includes the verified shopper identity and isolates idempotency keys', async () => {
  const { workflow, calls } = fixture({ catalog: { quoteCart: async () => quote() } });
  await createQuote(workflow, 'store-shopper-idem-001');
  const created = calls.find(call => call.method === 'create');
  assert.equal(created.input.payload.customerTelegramUserId, '777');
  const otherCustomer = { ...context, actor: { telegramUserId: '778' } };
  await assert.rejects(workflow.handle({
    action: 'request_checkout_quote',
    context: otherCustomer,
    payload: {
      items: [{ productId: 'shirt-blue', quantity: 2 }],
      idempotencyKey: 'store-shopper-idem-001'
    }
  }), /Idempotency key was already used for a different request/);
});

test('Store orders are bound to the Telegram shopper and cannot be read or changed by another shopper', async () => {
  const { workflow } = fixture({ catalog: {
    quoteCart: async () => quote(),
    reserveStock: async () => ({ status: 'reserved', reservationReference: 'owner-check' })
  } });
  const { order } = await createQuote(workflow, 'store-owner-scope-0001');
  const otherCustomer = {
    ...context,
    actor: { telegramUserId: '778' }
  };
  await assert.rejects(workflow.handle({
    action: 'track_order', context: otherCustomer, payload: { orderId: order.id }
  }), /does not belong to this Telegram customer/);
  await assert.rejects(workflow.handle({
    action: 'confirm_checkout', context: otherCustomer,
    payload: { orderId: order.id, confirmed: true }
  }), /does not belong to this Telegram customer/);
});

test('Store order creation requires a verified Telegram shopper identity', async () => {
  const { workflow, rows } = fixture({ catalog: { quoteCart: async () => quote() } });
  await assert.rejects(workflow.handle({
    action: 'request_checkout_quote',
    context: { tenant: context.tenant, project: context.project },
    payload: {
      items: [{ productId: 'shirt-blue', quantity: 2 }],
      idempotencyKey: 'store-no-actor-0001'
    }
  }), /verified Telegram customer identity/);
  assert.equal(rows.size, 0);
});

test('checkout requires explicit confirmation and reserves inventory only once', async () => {
  let reserveCalls = 0;
  const { workflow, rows } = fixture({
    catalog: {
      quoteCart: async () => quote(),
      reserveStock: async input => {
        reserveCalls++;
        assert.equal(input.idempotencyKey, 'store-cart-0001');
        return { status: 'reserved', reservationReference: 'stock-res-100' };
      }
    }
  });
  const { order } = await createQuote(workflow);
  await assert.rejects(workflow.handle({
    action: 'confirm_checkout', context, payload: { orderId: order.id }
  }), /Explicit customer confirmation/);
  assert.equal(reserveCalls, 0);
  const confirmed = await workflow.handle({
    action: 'confirm_checkout', context,
    payload: { orderId: order.id, confirmed: true }
  });
  assert.equal(confirmed.status, 'awaiting_payment');
  assert.equal(confirmed.result.reservationReference, 'stock-res-100');
  assert.equal(reserveCalls, 1);
});

test('ambiguous stock reservation is reconciled without repeating reserveStock', async () => {
  let reserveCalls = 0;
  let statusCalls = 0;
  const { workflow, rows } = fixture({
    catalog: {
      quoteCart: async () => quote(),
      reserveStock: async () => { reserveCalls++; throw new Error('inventory timeout'); },
      getReservationStatus: async input => {
        statusCalls++;
        assert.equal(input.idempotencyKey, 'store-cart-0001');
        return { status: 'reserved', reservationReference: 'stock-res-recovered' };
      }
    }
  });
  const { order } = await createQuote(workflow);
  await assert.rejects(workflow.handle({
    action: 'confirm_checkout', context,
    payload: { orderId: order.id, confirmed: true }
  }), /inventory timeout/);
  assert.equal(rows.get(order.id).status, 'stock_reconciliation_required');
  const recovered = await workflow.handle({
    action: 'track_order', context, payload: { orderId: order.id }
  });
  assert.equal(recovered.status, 'awaiting_payment');
  assert.equal(recovered.result.reservationReference, 'stock-res-recovered');
  assert.equal(reserveCalls, 1);
  assert.equal(statusCalls, 1);
});

test('store quote expiry uses the injected clock consistently', async () => {
  let now = 1_900_000_000_000;
  let reserveCalls = 0;
  const { workflow } = fixture({
    clock: () => now,
    catalog: {
      quoteCart: async () => ({
        ...quote(),
        expiresAt: new Date(now + 10_000).toISOString()
      }),
      reserveStock: async () => {
        reserveCalls++;
        return { status: 'reserved', reservationReference: 'stock-res-expiry' };
      }
    }
  });
  const { order } = await createQuote(workflow);
  assert.equal(order.status, 'quoted');
  now += 10_001;
  await assert.rejects(workflow.handle({
    action: 'confirm_checkout', context,
    payload: { orderId: order.id, confirmed: true }
  }), /quote has expired/);
  assert.equal(reserveCalls, 0);
});

test('out-of-stock result fails the order without marking it payable', async () => {
  const { workflow } = fixture({
    catalog: {
      quoteCart: async () => quote(),
      reserveStock: async () => ({ status: 'out_of_stock' })
    }
  });
  const { order } = await createQuote(workflow);
  const result = await workflow.handle({
    action: 'confirm_checkout', context,
    payload: { orderId: order.id, confirmed: true }
  });
  assert.equal(result.status, 'failed');
  assert.equal(result.result.stockFailureReason, 'out_of_stock');
});

test('customer cancellation releases reserved stock and supports reconciliation', async () => {
  let releaseCalls = 0;
  let statusCalls = 0;
  const { workflow, rows } = fixture({
    initial: [{
      id: '55', project_id: '41', client_id: '9', product_key: 'store',
      record_type: 'store_order', status: 'awaiting_payment',
      idempotency_key: 'store-cancel-0055',
      payload: { items: [{ productId: 'shirt-blue', quantity: 2 }], customerTelegramUserId: '777' },
      result: { reservationReference: 'stock-res-55' }
    }],
    catalog: {
      releaseStock: async input => {
        releaseCalls++;
        assert.equal(input.idempotencyKey, 'release_55');
        return { status: 'pending', reference: 'release-55' };
      },
      getReleaseStatus: async () => {
        statusCalls++;
        return { status: 'released', reference: 'release-55' };
      }
    }
  });
  await assert.rejects(workflow.handle({
    action: 'cancel_order', context, payload: { orderId: '55' }
  }), /Explicit customer confirmation/);
  assert.equal(releaseCalls, 0);
  const pending = await workflow.handle({
    action: 'cancel_order', context, payload: { orderId: '55', confirmed: true }
  });
  assert.equal(pending.status, 'cancellation_reconciliation_required');
  const cancelled = await workflow.handle({
    action: 'track_order', context, payload: { orderId: '55' }
  });
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(releaseCalls, 1);
  assert.equal(statusCalls, 1);
  assert.equal(rows.get('55').status, 'cancelled');
});

test('cart validation rejects duplicates, invalid quantities, and cross-project order reads', async () => {
  const { workflow } = fixture({ catalog: { quoteCart: async () => quote() } });
  await assert.rejects(workflow.handle({
    action: 'request_checkout_quote', context,
    payload: { items: [
      { productId: 'shirt-blue', quantity: 1 },
      { productId: 'shirt-blue', quantity: 2 }
    ], idempotencyKey: 'store-cart-0002' }
  }), /valid and unique/);
  await assert.rejects(workflow.handle({
    action: 'track_order', context: { ...context, project: { id: '999' } },
    payload: { orderId: '55' }
  }), /not found in this project/);
});


test('definitively missing stock reservation is retried with the same order idempotency key', async () => {
  let reserveCalls = 0;
  const { workflow } = fixture({
    initial: [{
      id: '56', project_id: '41', client_id: '9', product_key: 'store',
      record_type: 'store_order', status: 'stock_reconciliation_required',
      idempotency_key: 'store-retry-0056',
      payload: { items: [{ productId: 'shirt-blue', quantity: 2 }], customerTelegramUserId: '777' },
      result: { stockReconciliationRequired: true }
    }],
    catalog: {
      getReservationStatus: async () => ({ status: 'not_found' }),
      reserveStock: async input => {
        reserveCalls++;
        assert.equal(input.orderId, '56');
        assert.equal(input.idempotencyKey, 'store-retry-0056');
        return { status: 'reserved', reservationReference: 'stock-res-retry-56' };
      }
    }
  });
  const recovered = await workflow.handle({
    action: 'track_order', context, payload: { orderId: '56' }
  });
  assert.equal(recovered.status, 'awaiting_payment');
  assert.equal(recovered.result.reservationReference, 'stock-res-retry-56');
  assert.equal(reserveCalls, 1);
});

test('a still-reserved stock hold is released idempotently during cancellation recovery', async () => {
  let releaseCalls = 0;
  const { workflow } = fixture({
    initial: [{
      id: '57', project_id: '41', client_id: '9', product_key: 'store',
      record_type: 'store_order', status: 'cancellation_reconciliation_required',
      idempotency_key: 'store-cancel-retry-57',
      payload: { items: [{ productId: 'shirt-blue', quantity: 2 }], customerTelegramUserId: '777' },
      result: { reservationReference: 'stock-res-57' }
    }],
    catalog: {
      getReleaseStatus: async () => ({
        status: 'reserved', reservationReference: 'stock-res-57'
      }),
      releaseStock: async input => {
        releaseCalls++;
        assert.equal(input.orderId, '57');
        assert.equal(input.reservationReference, 'stock-res-57');
        assert.equal(input.idempotencyKey, 'release_57');
        return { status: 'released', reference: 'release-57' };
      }
    }
  });
  const recovered = await workflow.handle({
    action: 'track_order', context, payload: { orderId: '57' }
  });
  assert.equal(recovered.status, 'cancelled');
  assert.equal(recovered.result.cancellationReconciliationRequired, false);
  assert.equal(releaseCalls, 1);
});

test('store cancellation blocks payment-pending orders and releases stock after payment failure', async () => {
  let releaseCalls = 0;
  const { workflow, rows } = fixture({
    catalog: {
      quoteCart: async () => quote(),
      reserveStock: async () => ({ status: 'reserved', reservationReference: 'stock-payment-1' }),
      releaseStock: async () => { releaseCalls++; return { status: 'released', reference: 'release-payment-1' }; }
    }
  });
  const { order } = await createQuote(workflow, 'store-payment-state-01');
  await workflow.handle({
    action: 'confirm_checkout', context,
    payload: { orderId: order.id, confirmed: true }
  });
  rows.get(String(order.id)).status = 'payment_pending';
  await assert.rejects(workflow.handle({
    action: 'cancel_order', context, payload: { orderId: order.id, confirmed: true }
  }), /unpaid or payment-failed order/);
  assert.equal(releaseCalls, 0);
  rows.get(String(order.id)).status = 'payment_failed';
  const cancelled = await workflow.handle({
    action: 'cancel_order', context, payload: { orderId: order.id, confirmed: true }
  });
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(releaseCalls, 1);
});

test('Store checkout delegates payment creation using the saved quote and order identity', async () => {
  const paymentCalls = [];
  const { workflow } = fixture({
    catalog: {
      quoteCart: async () => quote(),
      reserveStock: async () => ({ status: 'reserved', reservationReference: 'stock-payment-delegate' })
    },
    payments: {
      handle: async input => {
        paymentCalls.push(input);
        return { created: true, payment: { id: '501', status: 'pending' } };
      }
    }
  });
  const { order } = await createQuote(workflow, 'store-payment-delegate-01');
  await workflow.handle({
    action: 'confirm_checkout', context,
    payload: { orderId: order.id, confirmed: true }
  });
  const result = await workflow.handle({
    action: 'create_payment', context, payload: { orderId: order.id }
  });
  assert.equal(result.payment.status, 'pending');
  assert.equal(paymentCalls.length, 1);
  assert.equal(paymentCalls[0].action, 'create_payment');
  assert.equal(paymentCalls[0].payload.storeOrderId, String(order.id));
  assert.equal(paymentCalls[0].payload.amountMinor, 1000);
  assert.equal(paymentCalls[0].payload.currency, 'TRY');
  assert.equal(paymentCalls[0].payload.idempotencyKey, 'store-payment-' + String(order.id));
});

test('Store checkout does not initiate payment while order is not awaiting payment', async () => {
  const paymentCalls = [];
  const { workflow } = fixture({
    catalog: { quoteCart: async () => quote() },
    payments: { handle: async input => { paymentCalls.push(input); return {}; } }
  });
  const { order } = await createQuote(workflow, 'store-payment-not-ready-01');
  await assert.rejects(workflow.handle({
    action: 'create_payment', context, payload: { orderId: order.id }
  }), /no active payment/);
  assert.equal(paymentCalls.length, 0);
});
