'use strict';

const { projectRemainingCustomerOutput } = require('./product-engine-remaining-customer-projections');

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
  'media.request_access': Object.freeze({ kind: 'envelope', fields: Object.freeze(['created', 'access']) }),
  'support.open_ticket': Object.freeze({ kind: 'envelope', fields: Object.freeze(['created', 'ticket']) }),
  'support.list_tickets': Object.freeze({ kind: 'array', itemKind: 'support_ticket' }),
  'support.get_ticket': Object.freeze({ kind: 'object', fields: Object.freeze(['ticket', 'messages']) }),
  'support.reply': Object.freeze({ kind: 'object', fields: Object.freeze(['created', 'message', 'ticketId']) })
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
      !/^[1-9]\d{0,18}$/.test(String(result.payment.id || '')) ||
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
      !/^[1-9]\d{0,18}$/.test(String(result.access.id || '')) ||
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


function projectRecordTimestamp(value, label) {
  if (value === undefined || value === null) return undefined;
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) throw new TypeError(label + ' is invalid.');
  return date.toISOString();
}

function projectSupportRecord(record, expectedType) {
  if (!isPlainObject(record) ||
      !/^[1-9]\d{0,18}$/.test(String(record.id || '')) ||
      record.record_type !== expectedType ||
      typeof record.status !== 'string' ||
      !/^[a-z][a-z0-9_]{0,63}$/.test(record.status) ||
      !isPlainObject(record.payload) ||
      !isPlainObject(record.result)) {
    throw new TypeError('Support record output is invalid.');
  }
  const projected = { id: String(record.id), status: record.status };
  const createdAt = projectRecordTimestamp(record.created_at, 'Support record created_at');
  const updatedAt = projectRecordTimestamp(record.updated_at, 'Support record updated_at');
  if (createdAt !== undefined) projected.createdAt = createdAt;
  if (updatedAt !== undefined) projected.updatedAt = updatedAt;

  if (expectedType === 'support_ticket') {
    if (typeof record.payload.subject !== 'string' || !record.payload.subject.trim() ||
        record.payload.subject.length > 160 ||
        !['account', 'technical', 'billing', 'order', 'other'].includes(record.payload.category)) {
      throw new TypeError('Support ticket customer fields are invalid.');
    }
    projected.payload = {
      subject: record.payload.subject,
      category: record.payload.category
    };
    if (record.result.messageCount !== undefined) {
      if (!Number.isSafeInteger(record.result.messageCount) || record.result.messageCount < 0) {
        throw new TypeError('Support ticket message count is invalid.');
      }
      projected.result = { messageCount: record.result.messageCount };
    }
    return projected;
  }

  if (!/^\d+$/.test(String(record.payload.ticketId || '')) ||
      !['customer', 'staff'].includes(record.payload.senderType) ||
      typeof record.payload.body !== 'string' ||
      !record.payload.body.trim() || record.payload.body.length > 4000) {
    throw new TypeError('Support message customer fields are invalid.');
  }
  projected.payload = {
    ticketId: String(record.payload.ticketId),
    senderType: record.payload.senderType,
    body: record.payload.body
  };
  return projected;
}

function projectSupportOutput(action, result) {
  if (action === 'open_ticket') {
    if (!isPlainObject(result) || typeof result.created !== 'boolean') {
      throw new TypeError('Support ticket creation output is invalid.');
    }
    return {
      created: result.created,
      ticket: projectSupportRecord(result.ticket, 'support_ticket')
    };
  }
  if (action === 'list_tickets') {
    if (!Array.isArray(result) || result.length > 50) {
      throw new TypeError('Support ticket list output is invalid.');
    }
    return result.map(item => projectSupportRecord(item, 'support_ticket'));
  }
  if (action === 'get_ticket') {
    if (!isPlainObject(result) || !Array.isArray(result.messages) || result.messages.length > 50) {
      throw new TypeError('Support ticket detail output is invalid.');
    }
    return {
      ticket: projectSupportRecord(result.ticket, 'support_ticket'),
      messages: result.messages.map(item => projectSupportRecord(item, 'support_message'))
    };
  }
  if (action === 'reply') {
    if (!isPlainObject(result) || typeof result.created !== 'boolean' ||
        !/^\d+$/.test(String(result.ticketId || ''))) {
      throw new TypeError('Support reply output is invalid.');
    }
    return {
      created: result.created,
      message: projectSupportRecord(result.message, 'support_message'),
      ticketId: String(result.ticketId)
    };
  }
  return null;
}

function projectCustomerOutput(productKey, action, result, options = {}) {
  const key = String(productKey) + '.' + String(action);
  if (key === 'booking.search_availability') return projectBookingAvailability(result);
  if (key === 'store.view_cart') return projectStoreCart(result);
  if (key === 'payments.create_payment' || key === 'store.create_payment') {
    return projectPaymentCreation(result);
  }
  if (key === 'media.request_access') return projectMediaAccess(result, options.now);
  if (['open_ticket', 'list_tickets', 'get_ticket', 'reply'].includes(action) && key.startsWith('support.')) {
    return projectSupportOutput(action, result);
  }
  return projectRemainingCustomerOutput(productKey, action, result);
}

module.exports = {
  CUSTOMER_PROJECTIONS,
  projectBookingAvailability,
  projectStoreCart,
  projectPaymentCreation,
  projectMediaAccess,
  projectSupportOutput,
  projectCustomerOutput
};
