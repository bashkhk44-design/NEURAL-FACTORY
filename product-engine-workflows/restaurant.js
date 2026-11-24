'use strict';

const PRODUCT_KEY = 'restaurant';
const RECORD_TYPE = 'restaurant_order';
const KEY = /^[A-Za-z0-9_-]{8,120}$/;
const ITEM_ID = /^[A-Za-z0-9_-]{1,80}$/;

function requireAdapter(adapter, methods) {
  if (!adapter || methods.some(name => typeof adapter[name] !== 'function')) {
    throw new Error('An approved restaurant menu and order adapter is not configured.');
  }
  return adapter;
}
function text(value, label, max = 120) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max) {
    throw new TypeError(label + ' is invalid.');
  }
  return value.trim();
}
function validateItems(items) {
  if (!Array.isArray(items) || items.length < 1 || items.length > 30) {
    throw new TypeError('A restaurant order must contain 1 to 30 distinct menu items.');
  }
  const seen = new Set();
  return items.map(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new TypeError('Menu item is invalid.');
    const itemId = text(String(item.itemId || ''), 'Menu item ID', 80);
    const quantity = Number(item.quantity);
    if (!ITEM_ID.test(itemId) || seen.has(itemId) || !Number.isInteger(quantity) || quantity < 1 || quantity > 50) {
      throw new TypeError('Menu item IDs must be unique and quantities must be from 1 to 50.');
    }
    seen.add(itemId);
    return { itemId, quantity };
  });
}
function validateQuote(value, requested, now = Date.now()) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      !Number.isSafeInteger(value.amountMinor) || value.amountMinor <= 0 ||
      !/^[A-Z]{3}$/.test(String(value.currency || '')) ||
      !Array.isArray(value.items) || value.items.length !== requested.length ||
      typeof value.expiresAt !== 'string' || !Number.isFinite(Date.parse(value.expiresAt)) ||
      Date.parse(value.expiresAt) <= now) {
    throw new Error('Restaurant returned an invalid or expired order quote.');
  }
  const expected = new Map(requested.map(item => [item.itemId, item.quantity]));
  let total = 0;
  const items = value.items.map(item => {
    const itemId = text(String(item.itemId || ''), 'Quoted menu item ID', 80);
    const quantity = Number(item.quantity), unit = Number(item.unitAmountMinor), line = Number(item.lineAmountMinor);
    if (!expected.has(itemId) || expected.get(itemId) !== quantity ||
        !Number.isSafeInteger(unit) || unit <= 0 || !Number.isSafeInteger(unit * quantity) ||
        !Number.isSafeInteger(line) || line !== unit * quantity || !Number.isSafeInteger(total + line)) {
      throw new Error('Restaurant returned inconsistent order line items.');
    }
    expected.delete(itemId); total += line;
    return { itemId, title: text(String(item.title || itemId), 'Menu item title'), quantity,
      unitAmountMinor: unit, lineAmountMinor: line };
  });
  if (expected.size || total !== value.amountMinor) throw new Error('Restaurant order total does not match its line items.');
  return { items, amountMinor: total, currency: value.currency, expiresAt: new Date(value.expiresAt).toISOString() };
}

function createRestaurantWorkflow({ records, restaurant = null, clock = () => Date.now() }) {
  if (typeof clock !== 'function') throw new TypeError('A restaurant workflow clock is required.');
  if (!records || ['create','findByIdempotencyKey','get','transition'].some(k => typeof records[k] !== 'function')) {
    throw new TypeError('The shared product-engine records repository is required.');
  }
  async function getOrder(context, id) {
    if (!/^\d+$/.test(String(id || ''))) throw new TypeError('A valid restaurant order ID is required.');
    const record = await records.get({ context, productKey: PRODUCT_KEY, recordId: String(id) });
    if (!record || record.record_type !== RECORD_TYPE) throw new Error('Restaurant order was not found in this project.');
    return record;
  }
  async function move(context, record, fromStatuses, toStatus, result) {
    return records.transition({ context, productKey: PRODUCT_KEY, recordId: String(record.id), fromStatuses, toStatus, result });
  }
  async function handle({ action, payload = {}, context }) {
    if (!context || !context.tenant || !context.project) throw new TypeError('Verified project and tenant context is required.');
    if (action === 'browse_menu') {
      const adapter = requireAdapter(restaurant, ['listMenu']);
      const rows = await adapter.listMenu({ context, query: typeof payload.query === 'string' ? payload.query.trim().slice(0, 80) : '' });
      if (!Array.isArray(rows)) throw new Error('Restaurant returned an invalid menu.');
      return rows.slice(0, 100).map(item => {
        const itemId = text(String(item?.itemId || ''), 'Menu item ID', 80);
        if (!ITEM_ID.test(itemId) || !Number.isSafeInteger(item.priceMinor) || item.priceMinor < 0 ||
            !/^[A-Z]{3}$/.test(String(item.currency || ''))) throw new Error('Restaurant returned an invalid menu item.');
        return { itemId, title: text(String(item.title || ''), 'Menu item title'),
          description: typeof item.description === 'string' ? item.description.slice(0, 300) : '',
          priceMinor: item.priceMinor, currency: item.currency, available: item.available === true };
      });
    }
    if (action === 'request_order_quote') {
      const items = validateItems(payload.items);
      const fulfillment = payload.fulfillment;
      if (!['pickup','delivery','dine_in'].includes(fulfillment)) throw new TypeError('Fulfillment must be pickup, delivery, or dine_in.');
      const note = payload.note == null || payload.note === '' ? '' : text(String(payload.note), 'Order note', 500);
      const idempotencyKey = text(String(payload.idempotencyKey || ''), 'Idempotency key', 120);
      if (!KEY.test(idempotencyKey)) throw new TypeError('Idempotency key is invalid.');
      const requestPayload = { items, fulfillment, note };
      const existing = await records.findByIdempotencyKey({ context, productKey: PRODUCT_KEY,
        recordType: RECORD_TYPE, idempotencyKey, payload: requestPayload });
      if (existing) return { created: false, order: existing, pending: ['quoting','quote_reconciliation_required'].includes(existing.status) };
      const adapter = requireAdapter(restaurant, ['quoteOrder']);
      const reservation = await records.create({ context, productKey: PRODUCT_KEY, recordType: RECORD_TYPE,
        status: 'quoting', idempotencyKey, payload: requestPayload, result: {} });
      if (!reservation.created) return { created: false, order: reservation.record, pending: true };
      try {
        const quote = validateQuote(await adapter.quoteOrder({ context, orderId: String(reservation.record.id), ...requestPayload, idempotencyKey }), items, clock());
        return { created: true, order: await move(context, reservation.record, ['quoting'], 'quoted', { quote }) };
      } catch (error) {
        try { await move(context, reservation.record, ['quoting'], 'quote_reconciliation_required', { quoteReconciliationRequired: true }); } catch (_) {}
        throw error;
      }
    }
    if (action === 'confirm_order') {
      if (payload.confirmed !== true) throw new Error('Explicit customer confirmation is required before sending the restaurant order.');
      const adapter = requireAdapter(restaurant, ['submitOrder']);
      const record = await getOrder(context, payload.orderId);
      if (record.status !== 'quoted') throw new Error('Only a quoted restaurant order can be confirmed.');
      if (!record.result?.quote || Date.parse(record.result.quote.expiresAt) <= clock()) throw new Error('Restaurant order quote has expired.');
      await move(context, record, ['quoted'], 'submitting', record.result);
      try {
        const response = await adapter.submitOrder({ context, orderId: String(record.id), ...record.payload,
          quote: record.result.quote, idempotencyKey: record.idempotency_key });
        if (!response || !['accepted','rejected','pending'].includes(response.status)) throw new Error('Restaurant returned an invalid order status.');
        const ref = response.restaurantReference == null ? null : text(String(response.restaurantReference), 'Restaurant reference', 160);
        return await move(context, record, ['submitting'],
          response.status === 'pending' ? 'status_reconciliation_required' : response.status,
          { ...record.result, restaurantReference: ref, rejectionReason: response.status === 'rejected' && typeof response.reason === 'string' ? response.reason.slice(0,200) : null });
      } catch (error) {
        try { await move(context, record, ['submitting'], 'status_reconciliation_required', { ...record.result, statusReconciliationRequired: true }); } catch (_) {}
        throw error;
      }
    }
    if (action === 'track_order') {
      const record = await getOrder(context, payload.orderId);
      if (['quoting', 'quote_reconciliation_required'].includes(record.status)) {
        const adapter = requireAdapter(restaurant, ['getQuoteStatus', 'quoteOrder']);
        let response = await adapter.getQuoteStatus({
          context, orderId: String(record.id), idempotencyKey: record.idempotency_key
        });
        if (!response || !['pending', 'not_found', 'quoted', 'expired'].includes(response.status)) {
          throw new Error('Restaurant returned an invalid quote reconciliation status.');
        }
        if (response.status === 'pending') return record;
        if (response.status === 'not_found') {
          response = {
            status: 'quoted',
            quote: await adapter.quoteOrder({
              context, orderId: String(record.id), ...record.payload, idempotencyKey: record.idempotency_key
            })
          };
        }
        if (response.status === 'expired') {
          return move(context, record, [record.status], 'failed', {
            ...record.result, quoteFailureReason: 'expired'
          });
        }
        const quote = validateQuote(response.quote, record.payload.items, clock());
        return move(context, record, [record.status], 'quoted', { quote, quoteReconciled: true });
      }
      if (['status_reconciliation_required', 'submitting', 'cancellation_reconciliation_required'].includes(record.status)) {
        const adapter = requireAdapter(restaurant, ['getOrderStatus']);
        const response = await adapter.getOrderStatus({ context, orderId: String(record.id),
          restaurantReference: record.result?.restaurantReference || null, idempotencyKey: record.idempotency_key });
        if (!response || !['accepted','preparing','ready','completed','rejected','cancelled','cancellation_rejected','not_found','pending'].includes(response.status)) {
          throw new Error('Restaurant returned an invalid order status.');
        }
        if (response.status === 'not_found' || response.status === 'pending') return record;
        return move(context, record, [record.status], response.status, {
          ...record.result, statusReconciled: true,
          restaurantReference: response.restaurantReference == null ? record.result?.restaurantReference : text(String(response.restaurantReference), 'Restaurant reference', 160)
        });
      }
      return record;
    }
    if (action === 'cancel_order') {
      if (payload.confirmed !== true) throw new Error('Explicit customer confirmation is required before cancellation.');
      const adapter = requireAdapter(restaurant, ['cancelOrder']);
      const record = await getOrder(context, payload.orderId);
      if (!['quoted','accepted'].includes(record.status)) throw new Error('This restaurant order can no longer be cancelled automatically.');
      await move(context, record, [record.status], 'cancelling', record.result);
      try {
        const response = await adapter.cancelOrder({ context, orderId: String(record.id),
          restaurantReference: record.result?.restaurantReference || null,
          idempotencyKey: 'cancel_' + record.id });
        if (!response || !['cancelled','rejected','pending'].includes(response.status)) throw new Error('Restaurant returned an invalid cancellation status.');
        return move(context, record, ['cancelling'],
          response.status === 'pending' ? 'cancellation_reconciliation_required' :
            response.status === 'cancelled' ? 'cancelled' : 'cancellation_rejected', record.result);
      } catch (error) {
        try { await move(context, record, ['cancelling'], 'cancellation_reconciliation_required', { ...record.result, cancellationReconciliationRequired: true }); } catch (_) {}
        throw error;
      }
    }
    throw new Error('Unsupported restaurant action.');
  }
  return Object.freeze({ handle });
}
module.exports = { createRestaurantWorkflow, validateRestaurantItems: validateItems, validateRestaurantQuote: validateQuote };
