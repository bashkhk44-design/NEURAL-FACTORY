'use strict';

const CUSTOMER_PROJECTIONS = Object.freeze({
  'booking.search_availability': Object.freeze({
    kind: 'array',
    itemFields: Object.freeze(['slotId', 'startsAt', 'endsAt', 'currency', 'amountMinor'])
  }),
  'store.view_cart': Object.freeze({
    kind: 'object',
    fields: Object.freeze(['revision', 'items']),
    itemFields: Object.freeze([
      'productId', 'title', 'quantity', 'unitAmountMinor',
      'currency', 'inStock', 'unavailable'
    ])
  }),
  'payments.create_payment': Object.freeze({ kind: 'envelope', fields: Object.freeze(['created', 'payment']) }),
  'store.create_payment': Object.freeze({ kind: 'envelope', fields: Object.freeze(['created', 'payment']) }),
  'media.request_access': Object.freeze({ kind: 'envelope', fields: Object.freeze(['created', 'access']) })
});

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value) &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value));
}

function requireIsoTimestamp(value, label) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) {
    throw new TypeError(label + ' must be a normalized UTC timestamp.');
  }
  const timestamp = new Date(value);
  if (!Number.isFinite(timestamp.getTime()) || timestamp.toISOString() !== value) {
    throw new TypeError(label + ' must be a valid normalized UTC timestamp.');
  }
  return value;
}

function projectBookingAvailability(result) {
  if (!Array.isArray(result) || result.length > 100) {
    throw new TypeError('Booking availability output must be an array of at most 100 slots.');
  }
  return result.map(slot => {
    if (!isPlainObject(slot) ||
        typeof slot.slotId !== 'string' || !/^[A-Za-z0-9._:-]{1,160}$/.test(slot.slotId) ||
        !/^[A-Z]{3}$/.test(String(slot.currency || '')) ||
        !Number.isSafeInteger(slot.amountMinor) || slot.amountMinor < 0) {
      throw new TypeError('Booking availability output contains an invalid slot.');
    }
    const startsAt = requireIsoTimestamp(slot.startsAt, 'Booking slot start');
    const endsAt = requireIsoTimestamp(slot.endsAt, 'Booking slot end');
    if (Date.parse(endsAt) <= Date.parse(startsAt)) {
      throw new TypeError('Booking slot end must be later than its start.');
    }
    return {
      slotId: slot.slotId,
      startsAt,
      endsAt,
      currency: slot.currency,
      amountMinor: slot.amountMinor
    };
  });
}

function projectStoreCart(result) {
  if (!isPlainObject(result) || !Number.isSafeInteger(result.revision) ||
      result.revision < 0 || !Array.isArray(result.items) || result.items.length > 20) {
    throw new TypeError('Store cart output is invalid.');
  }
  const seen = new Set();
  const items = result.items.map(item => {
    if (!isPlainObject(item) ||
        typeof item.productId !== 'string' ||
        !/^[A-Za-z0-9_-]{1,80}$/.test(item.productId) ||
        seen.has(item.productId) ||
        !Number.isSafeInteger(item.quantity) || item.quantity < 1 || item.quantity > 99) {
      throw new TypeError('Store cart output contains an invalid item.');
    }
    seen.add(item.productId);
    const projected = {
      productId: item.productId,
      quantity: item.quantity
    };
    if (item.title !== undefined) {
      if (typeof item.title !== 'string' || !item.title.trim() || item.title.length > 120) {
        throw new TypeError('Store cart item title is invalid.');
      }
      projected.title = item.title;
    }
    if (item.unitAmountMinor !== undefined) {
      if (!Number.isSafeInteger(item.unitAmountMinor) || item.unitAmountMinor < 0) {
        throw new TypeError('Store cart item amount is invalid.');
      }
      projected.unitAmountMinor = item.unitAmountMinor;
    }
    if (item.currency !== undefined) {
      if (!/^[A-Z]{3}$/.test(String(item.currency))) {
        throw new TypeError('Store cart item currency is invalid.');
      }
      projected.currency = item.currency;
    }
    if (item.unitAmountMinor !== undefined && item.currency === undefined) {
      throw new TypeError('Store cart item currency is required with an amount.');
    }
    if (item.inStock !== undefined) {
      if (typeof item.inStock !== 'boolean') throw new TypeError('Store cart stock flag is invalid.');
      projected.inStock = item.inStock;
    }
    if (item.unavailable !== undefined) {
      if (typeof item.unavailable !== 'boolean') throw new TypeError('Store cart availability flag is invalid.');
      projected.unavailable = item.unavailable;
    }
    if (item.unavailable !== true && (typeof projected.title !== 'string' || !projected.title.trim())) {
      throw new TypeError('Available store cart items require a customer-facing title.');
    }
    return projected;
  });
  return { revision: result.revision, items };
}

function projectPaymentCreation(result) {
  if (!isPlainObject(result) || typeof result.created !== 'boolean' ||
      !isPlainObject(result.payment) ||
      !/^[1-9]\\d{0,18}$/.test(String(result.payment.id || '')) ||
      typeof result.payment.status !== 'string' ||
      !/^[a-z][a-z0-9_]{0,63}$/.test(result.payment.status) ||
      !isPlainObject(result.payment.result)) {
    throw new TypeError('Payment creation output is invalid.');
  }
  const safeResult = {};
  const checkoutUrl = result.payment.result.checkoutUrl;
  if (checkoutUrl !== undefined && checkoutUrl !== null) {
    if (typeof checkoutUrl !== 'string' || checkoutUrl.length > 2000) {
      throw new TypeError('Payment checkout URL is invalid.');
    }
    let parsed;
    try { parsed = new URL(checkoutUrl); }
    catch (_) { throw new TypeError('Payment checkout URL must be a valid HTTPS URL.'); }
    if (parsed.protocol !== 'https:' || !parsed.hostname || parsed.username || parsed.password) {
      throw new TypeError('Payment checkout URL must use HTTPS without embedded credentials.');
    }
    safeResult.checkoutUrl = parsed.toString();
  }
  return {
    created: result.created,
    payment: {
      id: String(result.payment.id),
      status: result.payment.status,
      result: safeResult
    }
  };
}

function projectMediaAccess(result, now = Date.now()) {
  if (!isPlainObject(result) || typeof result.created !== 'boolean' ||
      !isPlainObject(result.access) ||
      !/^[1-9]\\d{0,18}$/.test(String(result.access.id || '')) ||
      typeof result.access.status !== 'string' ||
      !/^[a-z][a-z0-9_]{0,63}$/.test(result.access.status) ||
      !isPlainObject(result.access.result)) {
    throw new TypeError('Media access output is invalid.');
  }
  const safeResult = {};
  if (result.access.status === 'authorized') {
    const accessType = result.access.result.accessType;
    if (!['free', 'paid'].includes(accessType)) {
      throw new TypeError('Media access type is invalid.');
    }
    safeResult.accessType = accessType;
    if (accessType === 'free') {
      const expiresAt = result.access.result.expiresAt;
      const accessUrl = result.access.result.accessUrl;
      const expiry = typeof expiresAt === 'string' ? Date.parse(expiresAt) : NaN;
      if (!Number.isFinite(expiry) || expiry <= now ||
          typeof accessUrl !== 'string' || accessUrl.length > 2000) {
        throw new TypeError('Free media access URL or expiry is invalid.');
      }
      let parsed;
      try { parsed = new URL(accessUrl); }
      catch (_) { throw new TypeError('Media access URL must be a valid HTTPS URL.'); }
      if (parsed.protocol !== 'https:' || !parsed.hostname || parsed.username || parsed.password) {
        throw new TypeError('Media access URL must use HTTPS without embedded credentials.');
      }
      safeResult.accessUrl = parsed.toString();
      safeResult.expiresAt = new Date(expiry).toISOString();
    }
  }
  return {
    created: result.created,
    access: {
      id: String(result.access.id),
      status: result.access.status,
      result: safeResult
    }
  };
}

function projectCustomerOutput(productKey, action, result, options = {}) {
  const key = String(productKey) + '.' + String(action);
  if (key === 'booking.search_availability') return projectBookingAvailability(result);
  if (key === 'store.view_cart') return projectStoreCart(result);
  if (key === 'payments.create_payment' || key === 'store.create_payment') {
    return projectPaymentCreation(result);
  }
  if (key === 'media.request_access') return projectMediaAccess(result, options.now);
  return null;
}

module.exports = {
  CUSTOMER_PROJECTIONS,
  projectBookingAvailability,
  projectStoreCart,
  projectPaymentCreation,
  projectMediaAccess,
  projectCustomerOutput
};
