'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createTopupsWorkflow } = require('../product-engine-workflows/topups');

const context = {
  tenant: { clientId: '9', telegramUserId: '7001' },
  project: { id: '41', specVersion: 1 },
  actor: { telegramUserId: '777' }
};

function fixture({ provider = {}, initial = [], clock = () => Date.now() } = {}) {
  const rows = new Map(initial.map(record => [String(record.id), { ...record }]));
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
        if (existing.record_type !== input.recordType ||
            JSON.stringify(existing.payload) !== JSON.stringify(input.payload)) {
          throw new Error('Idempotency key was already used for a different request.');
        }
        return { created: false, record: existing };
      }
      const record = {
        id: String(nextId++), project_id: input.context.project.id,
        client_id: input.context.tenant.clientId, product_key: input.productKey,
        record_type: input.recordType, status: input.status,
        idempotency_key: input.idempotencyKey,
        payload: input.payload, result: input.result
      };
      rows.set(record.id, record);
      return { created: true, record };
    },
    async findByIdempotencyKey(input) {
      calls.push({ method: 'findByIdempotencyKey', input });
      const row = [...rows.values()].find(record =>
        record.project_id === input.context.project.id &&
        record.client_id === input.context.tenant.clientId &&
        record.product_key === input.productKey &&
        record.record_type === input.recordType &&
        record.idempotency_key === input.idempotencyKey
      );
      if (row && JSON.stringify(row.payload) !== JSON.stringify(input.payload)) {
        throw new Error('Idempotency key was already used for a different request.');
      }
      return row || null;
    },
    async get(input) {
      calls.push({ method: 'get', input });
      const row = rows.get(String(input.recordId));
      return row && row.project_id === input.context.project.id ? row : null;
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
  return { workflow: createTopupsWorkflow({ records, provider, clock }), rows, calls };
}

function quote() {
  return {
    offerId: 'pubg_60',
    title: 'PUBG 60 UC',
    amountMinor: 1250,
    currency: 'TRY',
    expiresAt: new Date(Date.now() + 5 * 60_000).toISOString()
  };
}

async function createQuotedOrder(workflow) {
  return workflow.handle({
    action: 'request_quote',
    context,
    payload: {
      offerId: 'pubg_60', accountId: 'player-123', region: 'TR',
      quantity: 1, idempotencyKey: 'topup-order-0001'
    }
  });
}

test('top-up workflow fails closed when no approved provider adapter is configured', async () => {
  const { workflow } = fixture();
  await assert.rejects(
    workflow.handle({ action: 'browse_offers', context, payload: {} }),
    /approved top-up provider adapter is not configured/
  );
  await assert.rejects(
    workflow.handle({ action: 'request_quote', context, payload: {
      offerId: 'pubg_60', accountId: 'player-123', idempotencyKey: 'topup-order-0001'
    } }),
    /approved top-up provider adapter is not configured/
  );
});

test('idempotent quote replay returns the stored order even if provider is unavailable', async () => {
  const existing = {
    id: '88', project_id: '41', client_id: '9', product_key: 'topups',
    record_type: 'topup_order', status: 'quoted',
    idempotency_key: 'topup-order-0001',
    payload: { offerId: 'pubg_60', accountId: 'player-123', region: 'TR', quantity: 1 },
    result: { quote: quote() }
  };
  const { workflow } = fixture({ initial: [existing] });
  const replay = await workflow.handle({
    action: 'request_quote',
    context,
    payload: {
      offerId: 'pubg_60', accountId: 'player-123', region: 'TR',
      quantity: 1, idempotencyKey: 'topup-order-0001'
    }
  });
  assert.equal(replay.created, false);
  assert.equal(replay.order.id, '88');
});

test('quote retry rejects idempotency-key reuse with changed account data before provider call', async () => {
  const existing = {
    id: '89', project_id: '41', client_id: '9', product_key: 'topups',
    record_type: 'topup_order', status: 'quoted',
    idempotency_key: 'topup-order-0001',
    payload: { offerId: 'pubg_60', accountId: 'player-123', region: 'TR', quantity: 1 },
    result: { quote: quote() }
  };
  let quoteCalls = 0;
  const { workflow } = fixture({
    initial: [existing],
    provider: { quote: async () => { quoteCalls++; return quote(); } }
  });
  await assert.rejects(workflow.handle({
    action: 'request_quote', context,
    payload: {
      offerId: 'pubg_60', accountId: 'attacker-player', region: 'TR',
      quantity: 1, idempotencyKey: 'topup-order-0001'
    }
  }), /already used for a different request/);
  assert.equal(quoteCalls, 0);
});

test('browse offers returns only validated public offer fields', async () => {
  const { workflow } = fixture({
    provider: { listOffers: async () => [
      { offerId: 'pubg_60', title: 'PUBG 60 UC', amountMinor: 1250, currency: 'TRY', secret: 'must-not-leak' }
    ] }
  });
  const offers = await workflow.handle({ action: 'browse_offers', context, payload: { query: 'PUBG' } });
  assert.deepEqual(offers, [{
    offerId: 'pubg_60', title: 'PUBG 60 UC', amountMinor: 1250, currency: 'TRY'
  }]);
});

test('quote creation validates account, amount, currency, expiry and persists idempotently', async () => {
  let quoteCalls = 0;
  const { workflow, rows, calls } = fixture({ provider: { quote: async () => { quoteCalls++; return quote(); } } });
  const result = await createQuotedOrder(workflow);
  assert.equal(result.created, true);
  assert.equal(result.order.status, 'quoted');
  assert.equal(result.order.payload.accountId, 'player-123');
  assert.equal(result.order.result.quote.amountMinor, 1250);
  assert.equal(calls.find(call => call.method === 'create').input.context, context);
  assert.equal(calls.find(call => call.method === 'create').input.status, 'quoting');
  assert.ok(calls.some(call => call.method === 'transition' &&
    call.input.fromStatuses.includes('quoting') && call.input.toStatus === 'quoted'));
  const replay = await createQuotedOrder(workflow);
  assert.equal(replay.created, false);
  assert.equal(replay.order.id, result.order.id);
  assert.equal(quoteCalls, 1);
  assert.equal(rows.size, 1);
  await assert.rejects(workflow.handle({
    action: 'request_quote', context,
    payload: { offerId: 'pubg_60', accountId: '', idempotencyKey: 'topup-order-0002' }
  }), /Game or service account ID is invalid/);
});


test('concurrent quote requests reserve one idempotency key before provider call', async () => {
  let quoteCalls = 0;
  const { workflow, rows } = fixture({
    provider: {
      quote: async () => {
        quoteCalls++;
        await new Promise(resolve => setImmediate(resolve));
        return quote();
      }
    }
  });
  const payload = {
    offerId: 'pubg_60', accountId: 'player-123', region: 'TR',
    quantity: 1, idempotencyKey: 'topup-concurrent-quote-01'
  };
  const results = await Promise.all([
    workflow.handle({ action: 'request_quote', context, payload }),
    workflow.handle({ action: 'request_quote', context, payload })
  ]);
  assert.equal(quoteCalls, 1);
  assert.equal(results.filter(result => result.created).length, 1);
  assert.equal(results.filter(result => !result.created).length, 1);
  assert.equal(results[0].order.id, results[1].order.id);
  assert.equal(rows.size, 1);
  assert.equal(rows.get(results[0].order.id).status, 'quoted');
});

test('ambiguous quote provider failure is reconciled by lookup without repeating quote', async () => {
  let quoteCalls = 0;
  let quoteStatusCalls = 0;
  const { workflow, rows } = fixture({
    provider: {
      quote: async () => {
        quoteCalls++;
        throw new Error('quote provider timeout');
      },
      getQuoteStatus: async input => {
        quoteStatusCalls++;
        assert.equal(input.idempotencyKey, 'topup-quote-timeout-01');
        return { status: 'quoted', quote: quote() };
      }
    }
  });
  const payload = {
    offerId: 'pubg_60', accountId: 'player-123', region: 'TR',
    quantity: 1, idempotencyKey: 'topup-quote-timeout-01'
  };
  await assert.rejects(workflow.handle({ action: 'request_quote', context, payload }),
    /quote provider timeout/);
  const record = [...rows.values()][0];
  assert.equal(record.status, 'quote_reconciliation_required');
  const replay = await workflow.handle({ action: 'request_quote', context, payload });
  assert.equal(replay.created, false);
  assert.equal(replay.pending, true);
  const reconciled = await workflow.handle({
    action: 'track_order', context, payload: { orderId: record.id }
  });
  assert.equal(reconciled.status, 'quoted');
  assert.equal(reconciled.result.quote.amountMinor, 1250);
  assert.equal(quoteCalls, 1);
  assert.equal(quoteStatusCalls, 1);
});

test('stale quoting reservation is reconciled to failed only after provider confirms no quote', async () => {
  const initial = [{
    id: '91', project_id: '41', client_id: '9', product_key: 'topups',
    record_type: 'topup_order', status: 'quoting',
    idempotency_key: 'topup-stale-quote-01',
    payload: { offerId: 'pubg_60', accountId: 'player-123', region: 'TR', quantity: 1 },
    result: {}
  }];
  const { workflow, rows } = fixture({
    initial,
    provider: {
      getQuoteStatus: async () => ({ status: 'not_found' })
    }
  });
  const result = await workflow.handle({
    action: 'track_order', context, payload: { orderId: '91' }
  });
  assert.equal(result.status, 'failed');
  assert.equal(result.result.quoteFailureReason, 'not_found');
  assert.equal(rows.get('91').status, 'failed');
});

test('top-up submission requires explicit confirmation and records provider-pending state', async () => {
  let submissions = 0;
  const { workflow, rows } = fixture({
    provider: {
      quote: async () => quote(),
      submit: async input => {
        submissions++;
        assert.equal(input.idempotencyKey, 'topup-order-0001');
        assert.equal(input.order.amountMinor, 1250);
        return { status: 'pending', providerReference: 'provider-77' };
      }
    }
  });
  const { order } = await createQuotedOrder(workflow);
  await assert.rejects(workflow.handle({
    action: 'confirm_order', context, payload: { orderId: order.id }
  }), /Explicit customer confirmation/);
  assert.equal(submissions, 0);
  const submitted = await workflow.handle({
    action: 'confirm_order', context, payload: { orderId: order.id, confirmed: true }
  });
  assert.equal(submitted.status, 'provider_pending');
  assert.equal(submitted.result.providerReference, 'provider-77');
  assert.equal(rows.get(order.id).status, 'provider_pending');
});

test('concurrent top-up confirmations submit at most once', async () => {
  let submissions = 0;
  const { workflow, rows } = fixture({
    provider: {
      quote: async () => quote(),
      submit: async () => {
        submissions++;
        await new Promise(resolve => setImmediate(resolve));
        return { status: 'fulfilled', providerReference: 'provider-concurrent-1' };
      }
    }
  });
  const { order } = await createQuotedOrder(workflow);
  const results = await Promise.allSettled([
    workflow.handle({ action: 'confirm_order', context, payload: { orderId: order.id, confirmed: true } }),
    workflow.handle({ action: 'confirm_order', context, payload: { orderId: order.id, confirmed: true } })
  ]);
  assert.equal(submissions, 1);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(results.filter(result => result.status === 'rejected').length, 1);
  assert.equal(rows.get(order.id).status, 'fulfilled');
});

test('ambiguous provider submission is marked for reconciliation, not blindly retried', async () => {
  let submissions = 0;
  let lookupKey = null;
  const { workflow, rows } = fixture({
    provider: {
      quote: async () => quote(),
      submit: async () => { submissions++; throw new Error('provider timeout'); },
      getStatus: async input => {
        lookupKey = input.idempotencyKey;
        return { status: 'fulfilled', providerReference: 'provider-88' };
      }
    }
  });
  const { order } = await createQuotedOrder(workflow);
  await assert.rejects(workflow.handle({
    action: 'confirm_order', context, payload: { orderId: order.id, confirmed: true }
  }), /provider timeout/);
  assert.equal(rows.get(order.id).status, 'reconciliation_required');
  const reconciled = await workflow.handle({
    action: 'track_order', context, payload: { orderId: order.id }
  });
  assert.equal(submissions, 1);
  assert.equal(lookupKey, 'topup-order-0001');
  assert.equal(reconciled.status, 'fulfilled');
});

test('refund requires a fulfilled order and explicit confirmation, then reconciles pending refunds', async () => {
  const initial = [{
    id: '55', project_id: '41', client_id: '9', product_key: 'topups',
    record_type: 'topup_order', status: 'fulfilled',
    idempotency_key: 'topup-refund-0055', payload: { accountId: 'player-123' },
    result: { providerReference: 'provider-55', quote: quote() }
  }];
  let refundCalls = 0;
  const { workflow, rows } = fixture({
    initial,
    provider: {
      refund: async input => {
        refundCalls++;
        assert.equal(input.idempotencyKey, 'refund_55');
        return { status: 'pending', providerReference: 'refund-55' };
      },
      getRefundStatus: async input => {
        assert.equal(input.idempotencyKey, 'refund_55');
        assert.equal(input.providerReference, 'refund-55');
        return { status: 'refunded', providerReference: 'refund-55' };
      }
    }
  });
  await assert.rejects(workflow.handle({
    action: 'request_refund', context, payload: { orderId: '55' }
  }), /Explicit customer confirmation/);
  assert.equal(refundCalls, 0);
  const pending = await workflow.handle({
    action: 'request_refund', context, payload: { orderId: '55', confirmed: true }
  });
  assert.equal(pending.status, 'refund_pending');
  const refunded = await workflow.handle({
    action: 'track_order', context, payload: { orderId: '55' }
  });
  assert.equal(refunded.status, 'refunded');
  assert.equal(rows.get('55').status, 'refunded');
});

test('order reads remain project scoped and unsupported actions fail closed', async () => {
  const { workflow } = fixture();
  await assert.rejects(workflow.handle({
    action: 'track_order', context: { ...context, project: { id: '999' } },
    payload: { orderId: '55' }
  }), /not found in this project/);
  await assert.rejects(workflow.handle({
    action: 'delete_order', context, payload: {}
  }), /Unsupported top-up action/);
});

test('provider references are constrained and unsafe values force reconciliation', async () => {
  const { workflow, rows } = fixture({
    provider: {
      quote: async () => quote(),
      submit: async () => ({ status: 'pending', providerReference: 'Bearer private-secret' })
    }
  });
  const { order } = await createQuotedOrder(workflow);
  await assert.rejects(workflow.handle({
    action: 'confirm_order', context, payload: { orderId: order.id, confirmed: true }
  }), /invalid provider reference/);
  assert.equal(rows.get(order.id).status, 'reconciliation_required');
});

test('top-up quote expiry uses the injected workflow clock', async () => {
  let now = Date.parse('2026-11-24T10:00:00.000Z');
  const provider = {
    listOffers: async () => [],
    quote: async ({ offerId }) => ({
      offerId, amountMinor: 500, currency: 'TRY',
      expiresAt: new Date(now + 60_000).toISOString()
    }),
    submit: async () => ({ status: 'pending' })
  };
  const { workflow } = fixture({ provider, clock: () => now });
  const requested = await workflow.handle({
    action: 'request_quote', context,
    payload: {
      offerId: 'demo-credit', accountId: 'acct-1', quantity: 1,
      idempotencyKey: 'topup-clock-0001'
    }
  });
  assert.equal(requested.order.status, 'quoted');
  now += 60_001;
  await assert.rejects(workflow.handle({
    action: 'confirm_order', context,
    payload: { orderId: String(requested.order.id), confirmed: true }
  }), /quote has expired/);
});
