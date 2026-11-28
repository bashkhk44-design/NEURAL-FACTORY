'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHmac } = require('node:crypto');
const {
  createLocalMediaAdapter,
  createLocalTopupsAdapter,
  createLocalBookingAdapter,
  createLocalServicesAdapter,
  createLocalPaymentsAdapter,
  createPaymentWebhookContextResolver,
  createLocalProductEngineAdapters
} = require('../product-engine-provider-adapters');
const { createProductEngineService } = require('../product-engine-service');

const context = {
  tenant: { clientId: '9', telegramUserId: '7001' },
  actor: { telegramUserId: '7001' },
  project: { id: '42' }
};
const now = Date.parse('2026-11-24T12:00:00.000Z');

test('local media fixture only exposes currently approved territorial rights and HTTPS assets', async () => {
  const asset = {
    itemId: 'licensed-film', title: 'Licensed film', sourceId: 'source-1',
    kind: 'movie', accessType: 'free', accessUrl: 'https://media.example.invalid/asset',
    expiresAt: new Date(now + 60_000).toISOString(),
    source: {
      name: 'Customer licensed catalog', status: 'approved',
      rightsBasis: 'customer_authorized', rightsReference: 'license-2026-01',
      allowedTerritories: ['TR'], validFrom: new Date(now - 60_000).toISOString(),
      validUntil: new Date(now + 86_400_000).toISOString()
    }
  };
  const adapter = createLocalMediaAdapter({ assets: [asset], clock: () => now });
  const rows = await adapter.searchCatalog({ context, query: 'licensed', territory: 'TR' });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].source.status, 'approved');
  assert.deepEqual(await adapter.searchCatalog({ context, query: 'licensed', territory: 'SY' }), []);
  const details = await adapter.getCatalogItem({ context, itemId: asset.itemId, territory: 'TR' });
  assert.equal(details.title, 'Licensed film');
  assert.equal(details.sourceName, 'Customer licensed catalog');
  assert.equal('accessUrl' in details, false);
  await assert.rejects(adapter.getCatalogItem({ context, itemId: asset.itemId, territory: 'SY' }),
    /no currently valid, rights-approved catalog item/);
  const expired = createLocalMediaAdapter({
    assets: [{ ...asset, expiresAt: new Date(now - 1).toISOString() }],
    clock: () => now
  });
  assert.deepEqual(await expired.searchCatalog({ context, query: 'licensed', territory: 'TR' }), []);
  await assert.rejects(expired.getCatalogItem({ context, itemId: asset.itemId, territory: 'TR' }),
    /no currently valid, rights-approved catalog item/);
  const resolved = await adapter.resolveAuthorizedAsset({
    context, itemId: asset.itemId, sourceId: asset.sourceId, territory: 'TR'
  });
  assert.equal(resolved.accessUrl, asset.accessUrl);
  const unlicensed = createLocalMediaAdapter({ assets: [{ ...asset, source: { ...asset.source, status: 'pending' } }], clock: () => now });
  await assert.rejects(unlicensed.resolveAuthorizedAsset({
    context, itemId: asset.itemId, sourceId: asset.sourceId, territory: 'TR'
  }), /no currently valid, rights-approved asset/);
});

test('local top-up adapter quotes but never reports a real or simulated fulfilment success', async () => {
  const adapter = createLocalTopupsAdapter({
    offers: [{ offerId: 'demo-credit', title: 'Demo credit', amountMinor: 500, currency: 'TRY' }],
    clock: () => now
  });
  const offers = await adapter.listOffers({ context });
  assert.equal(offers.length, 1);
  const quote = await adapter.quote({
    context, offerId: 'demo-credit', quantity: 2, idempotencyKey: 'topup-local-0001'
  });
  assert.equal(quote.amountMinor, 1000);
  const submitted = await adapter.submit({
    context, order: { id: '77' }, idempotencyKey: 'topup-local-0001'
  });
  assert.equal(submitted.status, 'pending');
  assert.notEqual(submitted.status, 'fulfilled');
  assert.equal((await adapter.getStatus({ context })).status, 'pending');
  assert.equal((await adapter.refund({ context })).status, 'pending');
});

test('local booking adapter holds a slot once, confirms it, and prevents a second tenant-scoped claim', async () => {
  const slot = {
    slotId: 'slot-1', serviceId: 'consultation',
    startsAt: new Date(now + 3_600_000).toISOString(),
    endsAt: new Date(now + 5_400_000).toISOString(),
    amountMinor: 0, currency: 'TRY'
  };
  const adapter = createLocalBookingAdapter({ slots: [slot], clock: () => now });
  assert.equal((await adapter.searchAvailability({
    context, serviceId: 'consultation',
    from: new Date(now).toISOString(), to: new Date(now + 86_400_000).toISOString()
  })).length, 1);
  const held = await adapter.reserveSlot({
    context, serviceId: 'consultation', slotId: 'slot-1', idempotencyKey: 'booking-local-0001'
  });
  assert.equal(held.status, 'held');
  assert.equal((await adapter.reserveSlot({
    context, serviceId: 'consultation', slotId: 'slot-1', idempotencyKey: 'booking-local-0002'
  })).status, 'unavailable');
  const otherTenant = {
    tenant: { clientId: '10', telegramUserId: '8002' },
    actor: { telegramUserId: '8002' }, project: { id: '43' }
  };
  assert.equal((await adapter.confirmHold({ context: otherTenant, holdReference: held.holdReference })).status, 'rejected');
  assert.equal((await adapter.getReservationStatus({ context: otherTenant, holdReference: held.holdReference })).status, 'not_found');
  assert.equal((await adapter.cancelReservation({ context: otherTenant, holdReference: held.holdReference })).status, 'rejected');
  const confirmed = await adapter.confirmHold({ context, holdReference: held.holdReference });
  assert.equal(confirmed.status, 'confirmed');
  assert.equal((await adapter.getReservationStatus({
    context, holdReference: held.holdReference
  })).status, 'confirmed');
  assert.equal((await adapter.cancelReservation({
    context, holdReference: held.holdReference
  })).status, 'cancelled');
});

test('local service adapter quotes and stays pending instead of claiming external delivery', async () => {
  const adapter = createLocalServicesAdapter({
    services: [{ serviceId: 'setup', title: 'Setup', amountMinor: 900, currency: 'TRY', summary: 'Local trial only' }],
    clock: () => now
  });
  const quote = await adapter.quoteService({ context, serviceId: 'setup' });
  assert.equal(quote.amountMinor, 900);
  assert.match(quote.summary, /Local trial/);
  assert.equal((await adapter.submitService({ context, requestId: '12' })).status, 'pending');
  assert.equal((await adapter.getServiceStatus({ context, requestId: '12' })).status, 'pending');
});

test('local payment adapter can only verify signed failure events and never emits payment success', async () => {
  const secret = 'local-only-test-signing-secret-0123456789';
  const adapter = createLocalPaymentsAdapter({ secret, clock: () => now });
  const created = await adapter.createPayment({ context, paymentId: '88' });
  assert.equal(created.status, 'pending');
  assert.equal((await adapter.getPaymentStatus({ context, paymentId: '88' })).status, 'pending');
  const signed = adapter.signFailureEvent({
    eventId: 'evt-local-1', paymentId: '88', providerReference: created.providerReference,
    amountMinor: 1000, currency: 'TRY'
  });
  const event = await adapter.verifyWebhook({
    rawBody: signed.rawBody,
    headers: { 'x-local-signature': signed.signature }
  });
  assert.equal(event.type, 'payment.failed');
  assert.equal(event.verified, true);

  const successBody = JSON.stringify({
    type: 'payment.succeeded', eventId: 'evt-local-2', paymentId: '88',
    providerReference: created.providerReference, amountMinor: 1000, currency: 'TRY'
  });
  const successSignature = createHmac('sha256', secret).update(successBody).digest('hex');
  await assert.rejects(adapter.verifyWebhook({
    rawBody: successBody, headers: { 'x-local-signature': successSignature }
  }), /deliberately refuses to emit payment success/);
  await assert.rejects(adapter.verifyWebhook({
    rawBody: signed.rawBody, headers: { 'x-local-signature': '0'.repeat(64) }
  }), /signature is invalid/);
});

test('payment webhook tenant resolver requires an internal payment ID and resolves the tenant from PostgreSQL', async () => {
  const calls = [];
  const resolver = createPaymentWebhookContextResolver({
    pool: {
      async query(sql, params) {
        calls.push({ sql, params });
        return {
          rowCount: 1,
          rows: [{
            payment_id: '88', project_id: '42', client_id: '9',
            telegram_user_id: '7001', provider_reference: 'local-payment-88'
          }]
        };
      }
    }
  });
  assert.equal(await resolver({ paymentId: null }), null);
  const resolved = await resolver({
    paymentId: '88', event: { providerReference: 'local-payment-88' }
  });
  assert.deepEqual(resolved.context, {
    tenant: { clientId: '9', telegramUserId: '7001' },
    actor: null, project: { id: '42' }, botId: null
  });
  assert.equal(calls.length, 1);
  assert.match(calls[0].sql, /r\.product_key = 'payments'/);
  assert.deepEqual(calls[0].params, ['88']);
});

test('local providers require explicit local_simulation opt-in and do not mark contract-only engines ready', () => {
  const pool = {
    async query() { return { rowCount: 0, rows: [] }; },
    async connect() { throw new Error('No transaction expected during service construction'); }
  };
  const localProviders = createLocalProductEngineAdapters({
    pool,
    payments: { secret: 'local-only-test-signing-secret-0123456789' }
  });
  assert.throws(() => createProductEngineService({
    pool, localProviders, authorizeOwner: async () => true, authorizeStaff: async () => true
  }), /explicit local_simulation opt-in/);
  const service = createProductEngineService({
    pool, localProviders, allowLocalSimulation: true,
    authorizeOwner: async () => true,
    authorizeStaff: async () => true
  });
  assert.equal(service.providerMode, 'local_simulation');
  assert.ok(service.engineReadiness.every(engine => engine.ready === false));
  for (const key of ['media', 'topups', 'store', 'restaurant', 'booking', 'services', 'support', 'payments', 'custom']) {
    assert.equal(service.engineReadiness.find(engine => engine.productKey === key).adapterReadiness.ready, true, key);
  }
});
