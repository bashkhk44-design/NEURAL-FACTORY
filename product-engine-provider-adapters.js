'use strict';

const { createHmac, createHash, timingSafeEqual } = require('node:crypto');

const LOCAL_MODE = 'local_simulation';
const QUOTE_TTL_MS = 5 * 60 * 1000;
const HOLD_TTL_MS = 5 * 60 * 1000;

function requireContext(context) {
  const projectId = String(context?.project?.id || '');
  const clientId = String(context?.tenant?.clientId || '');
  const telegramUserId = String(context?.tenant?.telegramUserId || '');
  if (!/^\d+$/.test(projectId) || !/^\d+$/.test(clientId) || !/^\d+$/.test(telegramUserId)) {
    throw new TypeError('Local provider requires a verified project and tenant context.');
  }
  return { projectId, clientId, telegramUserId };
}

function freezeProvider(name, methods) {
  return Object.freeze({ providerMode: LOCAL_MODE, providerName: name, ...methods });
}

function createLocalMediaAdapter({ assets = [], clock = () => Date.now() } = {}) {
  if (!Array.isArray(assets) || typeof clock !== 'function') throw new TypeError('Media assets and clock are invalid.');
  function matching(asset, context, itemId, sourceId, territory) {
    const tenant = requireContext(context);
    return asset.itemId === itemId && asset.sourceId === sourceId &&
      (!asset.projectId || String(asset.projectId) === tenant.projectId) &&
      (!asset.clientId || String(asset.clientId) === tenant.clientId) &&
      Number.isFinite(Date.parse(asset.expiresAt)) && Date.parse(asset.expiresAt) > clock() &&
      asset.source?.status === 'approved' &&
      ['owned', 'licensed', 'customer_authorized'].includes(asset.source.rightsBasis) &&
      typeof asset.source.rightsReference === 'string' && asset.source.rightsReference.trim() &&
      Array.isArray(asset.source.allowedTerritories) && asset.source.allowedTerritories.length > 0 && asset.source.allowedTerritories.includes(territory) &&
      (!asset.source.validFrom || Date.parse(asset.source.validFrom) <= clock()) &&
      (!asset.source.validUntil || Date.parse(asset.source.validUntil) > clock());
  }
  return freezeProvider('local-media-rights-fixture', {
    async searchCatalog({ context, query, territory, limit = 50 }) {
      requireContext(context);
      const needle = String(query || '').toLowerCase();
      return assets.filter(asset => matching(asset, context, asset.itemId, asset.sourceId, territory) &&
        (!needle || String(asset.title || '').toLowerCase().includes(needle)))
        .slice(0, Math.min(50, Math.max(0, limit)))
        .map(asset => ({
          itemId: asset.itemId, title: asset.title, kind: asset.kind || 'other',
          summary: asset.summary || '', sourceId: asset.sourceId,
          accessType: asset.accessType === 'paid' ? 'paid' : 'free',
          source: { ...asset.source, sourceId: asset.sourceId }
        }));
    },
    async getCatalogItem({ context, itemId, territory }) {
      const asset = assets.find(item => matching(item, context, itemId, item.sourceId, territory));
      if (!asset) throw new Error('Local media fixture has no currently valid, rights-approved catalog item.');
      return {
        itemId: asset.itemId,
        title: asset.title,
        kind: asset.kind || 'other',
        summary: asset.summary || '',
        sourceId: asset.sourceId,
        sourceName: asset.source.name,
        accessType: asset.accessType === 'paid' ? 'paid' : 'free',
        source: { ...asset.source, sourceId: asset.sourceId }
      };
    },
    async resolveAuthorizedAsset({ context, itemId, sourceId, territory }) {
      const asset = assets.find(item => matching(item, context, itemId, sourceId, territory));
      if (!asset || typeof asset.accessUrl !== 'string' ||
          !asset.accessUrl.startsWith('https://') ||
          !Number.isFinite(Date.parse(asset.expiresAt)) || Date.parse(asset.expiresAt) <= clock()) {
        throw new Error('Local media fixture has no currently valid, rights-approved asset.');
      }
      return {
        itemId: asset.itemId,
        source: { ...asset.source, sourceId: asset.sourceId },
        accessUrl: asset.accessUrl,
        expiresAt: new Date(asset.expiresAt).toISOString(),
        accessType: asset.accessType === 'paid' ? 'paid' : 'free'
      };
    }
  });
}

function tenantQuoteKey(context, idempotencyKey) {
  const tenant = requireContext(context);
  return [tenant.projectId, tenant.clientId, String(idempotencyKey)].join(':');
}

function createLocalTopupsAdapter({ offers = [], clock = () => Date.now() } = {}) {
  if (!Array.isArray(offers) || typeof clock !== 'function') throw new TypeError('Top-up offers and clock are invalid.');
  const quotes = new Map();
  function findOffer(offerId) { return offers.find(item => item.offerId === offerId) || null; }
  return freezeProvider('local-topups-pending-only', {
    async listOffers({ context, query = '' }) {
      requireContext(context);
      const needle = String(query).toLowerCase();
      return offers.filter(item => !needle || String(item.title || '').toLowerCase().includes(needle))
        .map(item => ({ offerId: item.offerId, title: item.title, amountMinor: item.amountMinor, currency: item.currency }));
    },
    async quote({ context, offerId, quantity = 1, idempotencyKey }) {
      requireContext(context);
      const offer = findOffer(offerId);
      if (!offer || !Number.isSafeInteger(offer.amountMinor) || offer.amountMinor <= 0 ||
          !/^[A-Z]{3}$/.test(String(offer.currency || ''))) throw new Error('Local top-up offer is not configured.');
      const amountMinor = offer.amountMinor * Number(quantity);
      if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0) throw new Error('Local top-up quote amount is invalid.');
      const quote = {
        offerId, title: String(offer.title || offerId), amountMinor, currency: offer.currency,
        expiresAt: new Date(clock() + QUOTE_TTL_MS).toISOString()
      };
      quotes.set(tenantQuoteKey(context, idempotencyKey), quote);
      return quote;
    },
    async submit({ context, order, idempotencyKey }) {
      requireContext(context);
      return { status: 'pending', providerReference: 'local-topup-' + String(order.id || idempotencyKey).slice(0, 120) };
    },
    async getQuoteStatus({ context, idempotencyKey }) {
      requireContext(context);
      const quote = quotes.get(tenantQuoteKey(context, idempotencyKey));
      return quote ? { status: 'quoted', quote } : { status: 'not_found' };
    },
    async getRefundStatus({ context }) { requireContext(context); return { status: 'pending', providerReference: null }; },
    async getStatus({ context }) { requireContext(context); return { status: 'pending', providerReference: null }; },
    async refund({ context }) { requireContext(context); return { status: 'pending', providerReference: null }; }
  });
}

function createLocalBookingAdapter({ slots = [], clock = () => Date.now() } = {}) {
  if (!Array.isArray(slots) || typeof clock !== 'function') throw new TypeError('Booking slots and clock are invalid.');
  const holds = new Map();
  const idempotency = new Map();
  function scope(context, serviceId, slotId) {
    const tenant = requireContext(context);
    return [tenant.projectId, tenant.clientId, serviceId, slotId].join(':');
  }
  function tenantIdempotencyKey(context, key) {
    const tenant = requireContext(context);
    return [tenant.projectId, tenant.clientId, String(key)].join(':');
  }
  function ownsHold(context, hold) {
    const tenant = requireContext(context);
    return Boolean(hold && hold.slotKey.startsWith(tenant.projectId + ':' + tenant.clientId + ':'));
  }
  function expire() {
    for (const [key, hold] of holds) if (hold.expiresAt <= clock() && hold.status === 'held') hold.status = 'expired';
  }
  return freezeProvider('local-booking-slot-fixture', {
    async searchAvailability({ context, serviceId, from, to }) {
      requireContext(context);
      expire();
      return slots.filter(slot => slot.serviceId === serviceId &&
        Date.parse(slot.startsAt) >= Date.parse(from) && Date.parse(slot.startsAt) < Date.parse(to) &&
        ![...holds.values()].some(hold => hold.slotKey === scope(context, serviceId, slot.slotId) &&
          ['held', 'confirmed'].includes(hold.status)))
        .map(slot => ({ ...slot }));
    },
    async reserveSlot({ context, serviceId, slotId, idempotencyKey }) {
      const key = scope(context, serviceId, slotId);
      const scopedIdempotencyKey = tenantIdempotencyKey(context, idempotencyKey);
      const prior = idempotency.get(scopedIdempotencyKey);
      if (prior) return { status: prior.status, holdReference: prior.holdReference, expiresAt: prior.expiresAt };
      expire();
      if (!slots.some(slot => slot.serviceId === serviceId && slot.slotId === slotId) ||
          [...holds.values()].some(hold => hold.slotKey === key && ['held', 'confirmed'].includes(hold.status))) {
        return { status: 'unavailable' };
      }
      const holdReference = 'local-hold-' + createHash('sha256').update(scopedIdempotencyKey).digest('hex').slice(0, 32);
      const expiresAt = clock() + HOLD_TTL_MS;
      const hold = { slotKey: key, holdReference, expiresAt, status: 'held', bookingReference: null };
      holds.set(holdReference, hold);
      idempotency.set(scopedIdempotencyKey, hold);
      return { status: 'held', holdReference, expiresAt: new Date(expiresAt).toISOString() };
    },
    async confirmHold({ context, holdReference }) {
      requireContext(context);
      expire();
      const hold = holds.get(String(holdReference));
      if (!ownsHold(context, hold) || hold.status !== 'held') return { status: 'rejected' };
      hold.status = 'confirmed';
      hold.bookingReference = 'local-booking-' + holdReference.slice(-100);
      return { status: 'confirmed', bookingReference: hold.bookingReference };
    },
    async getReservationStatus({ context, holdReference, bookingReference }) {
      requireContext(context);
      expire();
      const hold = holds.get(String(holdReference || '')) ||
        [...holds.values()].find(item => item.bookingReference === bookingReference && ownsHold(context, item));
      if (!ownsHold(context, hold)) return { status: 'not_found' };
      return { status: hold.status, bookingReference: hold.bookingReference };
    },
    async cancelReservation({ context, holdReference, bookingReference }) {
      requireContext(context);
      const hold = holds.get(String(holdReference || '')) ||
        [...holds.values()].find(item => item.bookingReference === bookingReference && ownsHold(context, item));
      if (!ownsHold(context, hold) || !['held', 'confirmed'].includes(hold.status)) return { status: 'rejected' };
      hold.status = 'cancelled';
      return { status: 'cancelled' };
    }
  });
}

function createLocalServicesAdapter({ services = [], clock = () => Date.now() } = {}) {
  if (!Array.isArray(services) || typeof clock !== 'function') throw new TypeError('Service fixtures and clock are invalid.');
  return freezeProvider('local-services-pending-only', {
    async quoteService({ context, serviceId }) {
      requireContext(context);
      const definition = services.find(item => item.serviceId === serviceId);
      if (!definition) throw new Error('Local service fixture is not configured.');
      return {
        amountMinor: definition.amountMinor,
        currency: definition.currency,
        summary: String(definition.summary || definition.title || definition.serviceId).slice(0, 1000),
        expiresAt: new Date(clock() + QUOTE_TTL_MS).toISOString()
      };
    },
    async submitService({ context, requestId }) {
      requireContext(context);
      return { status: 'pending', providerReference: 'local-service-' + String(requestId) };
    },
    async getServiceStatus({ context }) {
      requireContext(context);
      return { status: 'pending' };
    }
  });
}

function createLocalPaymentsAdapter({ secret, clock = () => Date.now() } = {}) {
  if (typeof secret !== 'string' || Buffer.byteLength(secret, 'utf8') < 32) {
    throw new TypeError('Local payment simulation requires a dedicated 32-byte minimum signing secret.');
  }
  if (typeof clock !== 'function') throw new TypeError('Payment simulation clock is invalid.');
  return freezeProvider('local-payments-failure-only', {
    async createPayment({ context, paymentId }) {
      requireContext(context);
      return { status: 'pending', providerReference: 'local-payment-' + String(paymentId) };
    },
    async getPaymentStatus({ context, paymentId }) {
      requireContext(context);
      return { status: 'pending', providerReference: 'local-payment-' + String(paymentId) };
    },
    async verifyWebhook({ rawBody, headers }) {
      if (typeof rawBody !== 'string' || !headers || typeof headers !== 'object') throw new TypeError('Local webhook input is invalid.');
      const supplied = String(headers['x-local-signature'] || '');
      const expected = createHmac('sha256', secret).update(rawBody, 'utf8').digest('hex');
      const left = Buffer.from(supplied, 'hex');
      const right = Buffer.from(expected, 'hex');
      if (!/^[a-f0-9]{64}$/i.test(supplied) || left.length !== right.length || !timingSafeEqual(left, right)) {
        throw new Error('Local webhook signature is invalid.');
      }
      const event = JSON.parse(rawBody);
      if (event.type !== 'payment.failed') {
        throw new Error('Local payment simulation deliberately refuses to emit payment success.');
      }
      if (!event.eventId || !event.paymentId || !event.providerReference ||
          !Number.isSafeInteger(event.amountMinor) || !/^[A-Z]{3}$/.test(String(event.currency || ''))) {
        throw new Error('Local payment failure event is malformed.');
      }
      return { ...event, verified: true };
    },
    signFailureEvent(event) {
      const body = JSON.stringify({ ...event, type: 'payment.failed' });
      return { rawBody: body, signature: createHmac('sha256', secret).update(body, 'utf8').digest('hex') };
    }
  });
}

function createPaymentWebhookContextResolver({ pool } = {}) {
  if (!pool || typeof pool.query !== 'function') throw new TypeError('A PostgreSQL query interface is required.');
  return async function resolvePaymentWebhookContext({ paymentId, event } = {}) {
    if (!/^[1-9]\d{0,18}$/.test(String(paymentId || ''))) return null;
    const result = await pool.query(`
      SELECT r.id AS payment_id, r.project_id, r.client_id,
             c.telegram_user_id, r.result->>'providerReference' AS provider_reference
      FROM product_engine_records r
      JOIN client_projects p ON p.id = r.project_id AND p.client_id = r.client_id
      JOIN clients c ON c.id = p.client_id
      WHERE r.id = $1 AND r.product_key = 'payments'
        AND r.record_type = 'payment'
      LIMIT 1
    `, [String(paymentId)]);
    if (result.rowCount !== 1 || result.rows?.length !== 1) return null;
    const row = result.rows[0];
    if (row.provider_reference && String(row.provider_reference) !== String(event?.providerReference || '')) return null;
    return {
      paymentId: String(row.payment_id),
      context: {
        tenant: { clientId: String(row.client_id), telegramUserId: String(row.telegram_user_id) },
        actor: null,
        project: { id: String(row.project_id) },
        botId: null
      }
    };
  };
}

function createLocalProductEngineAdapters({ pool, media = {}, topups = {}, booking = {}, services = {}, payments = {} } = {}) {
  if (!pool || typeof pool.query !== 'function') throw new TypeError('A PostgreSQL query interface is required for local payment webhook tenant resolution.');
  const adapters = {
    media: createLocalMediaAdapter(media),
    topups: createLocalTopupsAdapter(topups),
    booking: createLocalBookingAdapter(booking),
    services: createLocalServicesAdapter(services),
    payments: createLocalPaymentsAdapter(payments)
  };
  return Object.freeze({
    mode: LOCAL_MODE,
    adapters: Object.freeze(adapters),
    resolvePaymentWebhookContext: createPaymentWebhookContextResolver({ pool })
  });
}

module.exports = {
  LOCAL_MODE,
  createLocalMediaAdapter,
  createLocalTopupsAdapter,
  createLocalBookingAdapter,
  createLocalServicesAdapter,
  createLocalPaymentsAdapter,
  createPaymentWebhookContextResolver,
  createLocalProductEngineAdapters
};
