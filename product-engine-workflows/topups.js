'use strict';

const PRODUCT_KEY = 'topups';
const RECORD_TYPE = 'topup_order';
const IDEMPOTENCY_KEY = /^[A-Za-z0-9_-]{8,120}$/;
const OFFER_KEY = /^[A-Za-z0-9_-]{1,120}$/;
const PROVIDER_REFERENCE = /^[A-Za-z0-9._:-]{1,160}$/;

function requireProvider(provider, methods) {
  if (!provider || methods.some(method => typeof provider[method] !== 'function')) {
    throw new Error('An approved top-up provider adapter is not configured.');
  }
  return provider;
}

function requireText(value, label, max = 128) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max) {
    throw new TypeError(label + ' is invalid.');
  }
  return value.trim();
}

function requireOrderId(value) {
  if (!/^\d+$/.test(String(value || ''))) throw new TypeError('A valid order ID is required.');
  return String(value);
}

function requireIdempotencyKey(value) {
  if (!IDEMPOTENCY_KEY.test(String(value || ''))) throw new TypeError('A valid idempotency key is required.');
  return String(value);
}

function validateQuote(quote, expectedOfferId, now = Date.now()) {
  if (!quote || typeof quote !== 'object' || Array.isArray(quote) ||
      quote.offerId !== expectedOfferId ||
      !Number.isSafeInteger(quote.amountMinor) || quote.amountMinor <= 0 ||
      !/^[A-Z]{3}$/.test(String(quote.currency || '')) ||
      typeof quote.expiresAt !== 'string' || !Number.isFinite(Date.parse(quote.expiresAt)) ||
      Date.parse(quote.expiresAt) <= now) {
    throw new Error('Top-up provider returned an invalid or expired quote.');
  }
  return {
    offerId: expectedOfferId,
    title: typeof quote.title === 'string' ? quote.title.slice(0, 120) : expectedOfferId,
    amountMinor: quote.amountMinor,
    currency: quote.currency,
    expiresAt: new Date(quote.expiresAt).toISOString()
  };
}

function validateProviderStatus(value, allowed, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      !allowed.includes(value.status)) {
    throw new Error('Top-up provider returned an invalid ' + label + ' status.');
  }
  const reference = value.providerReference == null
    ? null : requireText(String(value.providerReference), 'Provider reference', 160);
  if (reference !== null && !PROVIDER_REFERENCE.test(reference)) {
    throw new Error('Top-up provider returned an invalid provider reference.');
  }
  return { status: value.status, providerReference: reference };
}

function safeRecord(record) {
  if (!record || record.record_type !== RECORD_TYPE) throw new Error('Top-up order was not found in this project.');
  return record;
}

function refundIdempotencyKey(record) {
  return 'refund_' + String(record.id);
}

function createTopupsWorkflow({ records, provider = null, clock = () => Date.now() }) {
  if (typeof clock !== 'function') throw new TypeError('A top-up workflow clock is required.');
  if (!records || typeof records.create !== 'function' ||
      typeof records.findByIdempotencyKey !== 'function' ||
      typeof records.get !== 'function' || typeof records.transition !== 'function') {
    throw new TypeError('The shared product-engine records repository is required.');
  }

  async function getOrder(context, recordId) {
    const record = await records.get({
      context, productKey: PRODUCT_KEY, recordId: requireOrderId(recordId)
    });
    return safeRecord(record);
  }

  async function transition(context, record, fromStatuses, toStatus, result) {
    return records.transition({
      context, productKey: PRODUCT_KEY, recordId: String(record.id),
      fromStatuses, toStatus, result
    });
  }

  async function handle({ action, payload = {}, context }) {
    if (!context || !context.tenant || !context.project) {
      throw new TypeError('Verified project and tenant context is required.');
    }

    if (action === 'browse_offers') {
      const adapter = requireProvider(provider, ['listOffers']);
      const query = typeof payload.query === 'string' ? payload.query.trim().slice(0, 80) : '';
      const offers = await adapter.listOffers({ context, query });
      if (!Array.isArray(offers)) throw new Error('Top-up provider returned an invalid offers list.');
      return offers.slice(0, 50).map(offer => {
        if (!offer || typeof offer !== 'object' || Array.isArray(offer)) {
          throw new Error('Top-up provider returned an invalid offer.');
        }
        const offerId = requireText(String(offer.offerId || ''), 'Offer ID', 120);
        if (!OFFER_KEY.test(offerId) || !Number.isSafeInteger(offer.amountMinor) ||
            offer.amountMinor <= 0 || !/^[A-Z]{3}$/.test(String(offer.currency || ''))) {
          throw new Error('Top-up provider returned an invalid offer.');
        }
        return {
          offerId,
          title: requireText(String(offer.title || offerId), 'Offer title', 120),
          amountMinor: offer.amountMinor,
          currency: offer.currency
        };
      });
    }

    if (action === 'request_quote') {
      const offerId = requireText(payload.offerId, 'Offer ID', 120);
      if (!OFFER_KEY.test(offerId)) throw new TypeError('Offer ID is invalid.');
      const accountId = requireText(payload.accountId, 'Game or service account ID', 128);
      const region = payload.region == null ? null : requireText(payload.region, 'Region', 32);
      const quantity = payload.quantity == null ? 1 : Number(payload.quantity);
      if (!Number.isInteger(quantity) || quantity < 1 || quantity > 20) {
        throw new TypeError('Top-up quantity must be an integer from 1 to 20.');
      }
      const idempotencyKey = requireIdempotencyKey(payload.idempotencyKey);
      const requestPayload = { offerId, accountId, region, quantity };
      const existing = await records.findByIdempotencyKey({
        context, productKey: PRODUCT_KEY, recordType: RECORD_TYPE,
        idempotencyKey, payload: requestPayload
      });
      if (existing) {
        return {
          created: false,
          order: existing,
          pending: ['quoting', 'quote_reconciliation_required'].includes(existing.status)
        };
      }
      const adapter = requireProvider(provider, ['quote']);
      // Reserve the idempotency key in PostgreSQL before calling the provider.
      // Only the transaction that creates this reservation may request a quote.
      const reservation = await records.create({
        context,
        productKey: PRODUCT_KEY,
        recordType: RECORD_TYPE,
        status: 'quoting',
        idempotencyKey,
        payload: requestPayload,
        result: {}
      });
      if (!reservation.created) {
        return {
          created: false,
          order: reservation.record,
          pending: ['quoting', 'quote_reconciliation_required'].includes(reservation.record.status)
        };
      }

      try {
        const quote = validateQuote(await adapter.quote({
          context, offerId, accountId, region, quantity, idempotencyKey
        }), offerId, clock());
        const order = await transition(
          context, reservation.record, ['quoting'], 'quoted', { quote }
        );
        return { created: true, order };
      } catch (error) {
        // Never blindly repeat an ambiguous provider quote. A provider adapter
        // may reconcile this state using the same idempotency key.
        try {
          await transition(context, reservation.record, ['quoting'],
            'quote_reconciliation_required', { quoteReconciliationRequired: true });
        } catch (_) {
          // Keep the original provider/validation error; the durable reservation
          // remains visible for operator reconciliation if this write also fails.
        }
        throw error;
      }
    }

    if (action === 'confirm_order') {
      if (payload.confirmed !== true) {
        throw new Error('Explicit customer confirmation is required before submitting a top-up.');
      }
      const adapter = requireProvider(provider, ['submit']);
      const record = await getOrder(context, payload.orderId);
      if (record.status !== 'quoted') throw new Error('Only a quoted top-up order can be confirmed.');
      const quote = record.result?.quote;
      if (!quote || !Number.isFinite(Date.parse(quote.expiresAt)) || Date.parse(quote.expiresAt) <= clock()) {
        throw new Error('Top-up quote has expired; request a new quote.');
      }
      await transition(context, record, ['quoted'], 'submitting', record.result);
      try {
        const response = validateProviderStatus(await adapter.submit({
          context,
          order: {
            id: String(record.id),
            ...record.payload,
            amountMinor: quote.amountMinor,
            currency: quote.currency
          },
          idempotencyKey: record.idempotency_key
        }), ['pending', 'fulfilled', 'failed'], 'submission');
        const status = response.status === 'pending' ? 'provider_pending' : response.status;
        return await transition(context, record, ['submitting'], status, {
          ...record.result, providerReference: response.providerReference
        });
      } catch (error) {
        await transition(context, record, ['submitting'], 'reconciliation_required', {
          ...record.result, reconciliationRequired: true
        });
        throw error;
      }
    }

    if (action === 'track_order') {
      const record = await getOrder(context, payload.orderId);
      const refundStates = ['refund_requested', 'refund_pending', 'refund_reconciliation_required'];
      if (['quoting', 'quote_reconciliation_required'].includes(record.status)) {
        const adapter = requireProvider(provider, ['getQuoteStatus']);
        const response = await adapter.getQuoteStatus({
          context,
          offerId: record.payload.offerId,
          accountId: record.payload.accountId,
          region: record.payload.region,
          quantity: record.payload.quantity,
          idempotencyKey: record.idempotency_key
        });
        if (!response || !['pending', 'quoted', 'failed', 'not_found'].includes(response.status)) {
          throw new Error('Top-up provider returned an invalid quote reconciliation status.');
        }
        if (response.status === 'pending') return record;
        if (response.status === 'quoted') {
          const quote = validateQuote(response.quote, record.payload.offerId, clock());
          return transition(context, record, [record.status], 'quoted', { quote });
        }
        return transition(context, record, [record.status], 'failed', {
          quoteReconciliationRequired: false,
          quoteFailureReason: response.status
        });
      }
      if (refundStates.includes(record.status)) {
        const adapter = requireProvider(provider, ['getRefundStatus']);
        const response = validateProviderStatus(await adapter.getRefundStatus({
          context, providerReference: record.result?.refundProviderReference || null,
          idempotencyKey: refundIdempotencyKey(record)
        }), ['pending', 'refunded', 'rejected'], 'refund');
        const next = response.status === 'pending' ? 'refund_pending'
          : response.status === 'refunded' ? 'refunded' : 'refund_rejected';
        return transition(context, record, refundStates, next, {
          ...record.result, refundProviderReference: response.providerReference
        });
      }
      if (!['submitting', 'provider_pending', 'reconciliation_required'].includes(record.status)) {
        return record;
      }
      const adapter = requireProvider(provider, ['getStatus']);
      const response = validateProviderStatus(await adapter.getStatus({
        context, providerReference: record.result?.providerReference || null,
        idempotencyKey: record.idempotency_key
      }), ['pending', 'fulfilled', 'failed'], 'order');
      const next = response.status === 'pending' ? 'provider_pending' : response.status;
      return transition(context, record,
        ['submitting', 'provider_pending', 'reconciliation_required'], next, {
          ...record.result, providerReference: response.providerReference,
          reconciliationRequired: false
        });
    }

    if (action === 'request_refund') {
      if (payload.confirmed !== true) {
        throw new Error('Explicit customer confirmation is required before requesting a refund.');
      }
      const adapter = requireProvider(provider, ['refund']);
      const record = await getOrder(context, payload.orderId);
      if (record.status !== 'fulfilled') throw new Error('Only a fulfilled top-up order can be refunded.');
      await transition(context, record, ['fulfilled'], 'refund_requested', record.result);
      try {
        const response = validateProviderStatus(await adapter.refund({
          context,
          providerReference: record.result?.providerReference || null,
          idempotencyKey: refundIdempotencyKey(record)
        }), ['pending', 'refunded', 'rejected'], 'refund');
        const next = response.status === 'pending' ? 'refund_pending'
          : response.status === 'refunded' ? 'refunded' : 'refund_rejected';
        return transition(context, record, ['refund_requested'], next, {
          ...record.result, refundProviderReference: response.providerReference
        });
      } catch (error) {
        await transition(context, record, ['refund_requested'], 'refund_reconciliation_required', {
          ...record.result, refundReconciliationRequired: true
        });
        throw error;
      }
    }

    throw new Error('Unsupported top-up action.');
  }

  return Object.freeze({ handle });
}

module.exports = { createTopupsWorkflow };
