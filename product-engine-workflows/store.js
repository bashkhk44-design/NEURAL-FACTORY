'use strict';

const PRODUCT_KEY = 'store';
const RECORD_TYPE = 'store_order';
const IDEMPOTENCY_KEY = /^[A-Za-z0-9_-]{8,120}$/;
const REFERENCE = /^[A-Za-z0-9._:-]{1,160}$/;

function requireAdapter(adapter, methods) {
  if (!adapter || methods.some(method => typeof adapter[method] !== 'function')) {
    throw new Error('An approved store catalog and inventory adapter is not configured.');
  }
  return adapter;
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

function validateItems(items) {
  if (!Array.isArray(items) || items.length < 1 || items.length > 20) {
    throw new TypeError('Cart must contain between 1 and 20 distinct products.');
  }
  const seen = new Set();
  return items.map(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new TypeError('Cart item is invalid.');
    }
    const productId = requireText(String(item.productId || ''), 'Product ID', 80);
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(productId) || seen.has(productId)) {
      throw new TypeError('Cart product IDs must be valid and unique.');
    }
    seen.add(productId);
    const quantity = Number(item.quantity);
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 99) {
      throw new TypeError('Product quantity must be an integer from 1 to 99.');
    }
    return { productId, quantity };
  });
}

function validateCartSnapshot(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      !Array.isArray(value.items) || value.items.length > 20 ||
      !Number.isSafeInteger(value.revision) || value.revision < 0) {
    throw new Error('Store catalog returned an invalid cart snapshot.');
  }
  const seen = new Set();
  const items = value.items.map(item => {
    const productId = requireText(String(item?.productId || ''), 'Cart product ID', 80);
    const quantity = Number(item?.quantity);
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(productId) || seen.has(productId) ||
        !Number.isInteger(quantity) || quantity < 1 || quantity > 99) {
      throw new Error('Store catalog returned an invalid cart item.');
    }
    seen.add(productId);
    return { productId, quantity };
  });
  let updatedAt = null;
  if (value.updatedAt !== undefined && value.updatedAt !== null) {
    const isDate = value.updatedAt instanceof Date;
    const isIsoTimestamp = typeof value.updatedAt === 'string' &&
      /^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d{1,9})?(?:Z|[+-]\\d{2}:\\d{2})$/.test(value.updatedAt);
    if (!isDate && !isIsoTimestamp) {
      throw new Error('Store catalog returned an invalid cart timestamp.');
    }
    const timestamp = isDate ? value.updatedAt : new Date(value.updatedAt);
    if (!Number.isFinite(timestamp.getTime())) {
      throw new Error('Store catalog returned an invalid cart timestamp.');
    }
    updatedAt = timestamp.toISOString();
  }
  return { items, revision: value.revision, updatedAt };
}

function validateQuote(value, expectedItems, now = Date.now()) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      !Number.isSafeInteger(value.amountMinor) || value.amountMinor <= 0 ||
      !/^[A-Z]{3}$/.test(String(value.currency || '')) ||
      typeof value.expiresAt !== 'string' || !Number.isFinite(Date.parse(value.expiresAt)) ||
      Date.parse(value.expiresAt) <= now ||
      !Array.isArray(value.items) || value.items.length !== expectedItems.length) {
    throw new Error('Store catalog returned an invalid or expired checkout quote.');
  }
  const expected = new Map(expectedItems.map(item => [item.productId, item.quantity]));
  let total = 0;
  const items = value.items.map(item => {
    const productId = requireText(String(item?.productId || ''), 'Quoted product ID', 80);
    const quantity = Number(item?.quantity);
    const unitAmountMinor = Number(item?.unitAmountMinor);
    const lineAmountMinor = Number(item?.lineAmountMinor);
    if (!expected.has(productId) || expected.get(productId) !== quantity ||
        !Number.isSafeInteger(unitAmountMinor) || unitAmountMinor <= 0 ||
        !Number.isSafeInteger(unitAmountMinor * quantity) ||
        !Number.isSafeInteger(lineAmountMinor) || lineAmountMinor !== unitAmountMinor * quantity ||
        !Number.isSafeInteger(total + lineAmountMinor)) {
      throw new Error('Store catalog returned inconsistent checkout line items.');
    }
    expected.delete(productId);
    total += lineAmountMinor;
    return {
      productId, title: requireText(String(item.title || productId), 'Product title', 120),
      quantity, unitAmountMinor, lineAmountMinor
    };
  });
  if (expected.size || total !== value.amountMinor) {
    throw new Error('Store catalog checkout total does not match its line items.');
  }
  return {
    items, amountMinor: value.amountMinor, currency: value.currency,
    expiresAt: new Date(value.expiresAt).toISOString()
  };
}

function validateReference(value, label) {
  if (typeof value !== 'string' || !REFERENCE.test(value)) {
    throw new Error('Store inventory returned an invalid ' + label + '.');
  }
  return value;
}

function customerTelegramUserId(context) {
  const value = String(context?.actor?.telegramUserId || '');
  if (!/^\d{1,20}$/.test(value)) {
    throw new TypeError('A verified Telegram customer identity is required for Store orders.');
  }
  return value;
}

function createStoreWorkflow({ records, catalog = null, payments = null, clock = () => Date.now() }) {
  if (typeof clock !== 'function') throw new TypeError('A store workflow clock is required.');
  if (!records || typeof records.create !== 'function' ||
      typeof records.findByIdempotencyKey !== 'function' ||
      typeof records.get !== 'function' || typeof records.transition !== 'function') {
    throw new TypeError('The shared product-engine records repository is required.');
  }

  async function getOrder(context, recordId) {
    const record = await records.get({
      context, productKey: PRODUCT_KEY, recordId: requireOrderId(recordId)
    });
    if (!record || record.record_type !== RECORD_TYPE) {
      throw new Error('Store order was not found in this project.');
    }
    if (String(record.payload?.customerTelegramUserId || '') !== customerTelegramUserId(context)) {
      throw new Error('Store order does not belong to this Telegram customer.');
    }
    return record;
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

    if (action === 'view_cart') {
      const adapter = requireAdapter(catalog, ['getCart', 'listProducts']);
      const cart = validateCartSnapshot(await adapter.getCart({ context }));
      const products = await adapter.listProducts({ context });
      const byId = new Map(products.map(product => [product.productId, product]));
      return {
        revision: cart.revision,
        items: cart.items.map(item => {
          const product = byId.get(item.productId);
          if (!product) return { ...item, unavailable: true };
          return {
            productId: item.productId, title: product.title,
            quantity: item.quantity, unitAmountMinor: product.priceMinor,
            currency: product.currency, inStock: product.inStock === true
          };
        })
      };
    }

    if (action === 'add_to_cart') {
      const adapter = requireAdapter(catalog, ['setCartItem']);
      const productId = requireText(String(payload.productId || ''), 'Product ID', 80);
      const quantity = Number(payload.quantity);
      if (!/^[A-Za-z0-9_-]{1,80}$/.test(productId) ||
          !Number.isInteger(quantity) || quantity < 1 || quantity > 99) {
        throw new TypeError('Store cart product or quantity is invalid.');
      }
      return validateCartSnapshot(await adapter.setCartItem({ context, productId, quantity }));
    }

    if (action === 'remove_from_cart') {
      const adapter = requireAdapter(catalog, ['removeCartItem']);
      const productId = requireText(String(payload.productId || ''), 'Product ID', 80);
      if (!/^[A-Za-z0-9_-]{1,80}$/.test(productId)) {
        throw new TypeError('Store cart product ID is invalid.');
      }
      return validateCartSnapshot(await adapter.removeCartItem({ context, productId }));
    }

    if (action === 'browse_products') {
      const adapter = requireAdapter(catalog, ['listProducts']);
      const query = typeof payload.query === 'string' ? payload.query.trim().slice(0, 80) : '';
      const products = await adapter.listProducts({ context, query });
      if (!Array.isArray(products)) throw new Error('Store catalog returned an invalid product list.');
      return products.slice(0, 50).map(product => {
        const productId = requireText(String(product?.productId || ''), 'Product ID', 80);
        if (!/^[A-Za-z0-9_-]{1,80}$/.test(productId) ||
            !Number.isSafeInteger(product.priceMinor) || product.priceMinor < 0 ||
            !/^[A-Z]{3}$/.test(String(product.currency || ''))) {
          throw new Error('Store catalog returned an invalid product.');
        }
        return {
          productId, title: requireText(String(product.title || ''), 'Product title', 120),
          description: typeof product.description === 'string' ? product.description.slice(0, 500) : '',
          priceMinor: product.priceMinor, currency: product.currency,
          inStock: product.inStock === true
        };
      });
    }

    if (action === 'request_checkout_quote') {
      const items = validateItems(payload.items);
      const idempotencyKey = requireText(String(payload.idempotencyKey || ''), 'Idempotency key', 120);
      if (!IDEMPOTENCY_KEY.test(idempotencyKey)) throw new TypeError('Idempotency key is invalid.');
      const requestPayload = {
        items,
        customerTelegramUserId: customerTelegramUserId(context)
      };
      const existing = await records.findByIdempotencyKey({
        context, productKey: PRODUCT_KEY, recordType: RECORD_TYPE,
        idempotencyKey, payload: requestPayload
      });
      if (existing) {
        return {
          created: false, order: existing,
          pending: ['quoting', 'quote_reconciliation_required'].includes(existing.status)
        };
      }
      const adapter = requireAdapter(catalog, ['quoteCart']);
      const reservation = await records.create({
        context, productKey: PRODUCT_KEY, recordType: RECORD_TYPE,
        status: 'quoting', idempotencyKey, payload: requestPayload, result: {}
      });
      if (!reservation.created) {
        return {
          created: false, order: reservation.record,
          pending: ['quoting', 'quote_reconciliation_required'].includes(reservation.record.status)
        };
      }
      try {
        const quote = validateQuote(await adapter.quoteCart({
          context, items, idempotencyKey
        }), items, clock());
        const order = await transition(context, reservation.record, ['quoting'], 'quoted', { quote });
        return { created: true, order };
      } catch (error) {
        try {
          await transition(context, reservation.record, ['quoting'],
            'quote_reconciliation_required', { quoteReconciliationRequired: true });
        } catch (_) {}
        throw error;
      }
    }

    if (action === 'confirm_checkout') {
      if (payload.confirmed !== true) {
        throw new Error('Explicit customer confirmation is required before reserving store inventory.');
      }
      const adapter = requireAdapter(catalog, ['reserveStock']);
      const record = await getOrder(context, payload.orderId);
      if (record.status !== 'quoted') throw new Error('Only a quoted store order can be confirmed.');
      const quote = record.result?.quote;
      if (!quote || !Number.isFinite(Date.parse(quote.expiresAt)) || Date.parse(quote.expiresAt) <= clock()) {
        throw new Error('Store checkout quote has expired; request a new quote.');
      }
      await transition(context, record, ['quoted'], 'reserving_stock', record.result);
      try {
        const response = await adapter.reserveStock({
          context, orderId: String(record.id), items: record.payload.items,
          idempotencyKey: record.idempotency_key
        });
        if (!response || !['reserved', 'out_of_stock'].includes(response.status)) {
          throw new Error('Store inventory returned an invalid reservation status.');
        }
        if (response.status === 'out_of_stock') {
          return transition(context, record, ['reserving_stock'], 'failed', {
            ...record.result, stockFailureReason: 'out_of_stock'
          });
        }
        const reservationReference = validateReference(response.reservationReference, 'reservation reference');
        return transition(context, record, ['reserving_stock'], 'awaiting_payment', {
          ...record.result, reservationReference
        });
      } catch (error) {
        try {
          await transition(context, record, ['reserving_stock'],
            'stock_reconciliation_required', { ...record.result, stockReconciliationRequired: true });
        } catch (_) {}
        throw error;
      }
    }

    if (action === 'create_payment') {
      if (!payments || typeof payments.handle !== 'function') {
        throw new Error('The shared Payments workflow is not configured for Store checkout.');
      }
      const record = await getOrder(context, payload.orderId);
      if (record.status !== 'awaiting_payment') {
        throw new Error('Only an order with reserved stock and no active payment can start payment.');
      }
      const quote = record.result?.quote;
      if (!quote || !Number.isSafeInteger(quote.amountMinor) || quote.amountMinor <= 0 ||
          !/^[A-Z]{3}$/.test(String(quote.currency || '')) ||
          typeof record.result?.reservationReference !== 'string' ||
          !record.result.reservationReference.trim()) {
        throw new Error('Store order does not contain a valid reserved checkout quote.');
      }
      return payments.handle({
        action: 'create_payment',
        context,
        payload: {
          amountMinor: quote.amountMinor,
          currency: quote.currency,
          description: 'Store order ' + String(record.id),
          idempotencyKey: 'store-payment-' + String(record.id),
          storeOrderId: String(record.id)
        }
      });
    }

    if (action === 'cancel_order') {
      if (payload.confirmed !== true) {
        throw new Error('Explicit customer confirmation is required before cancelling a store order.');
      }
      const adapter = requireAdapter(catalog, ['releaseStock']);
      const record = await getOrder(context, payload.orderId);
      if (!['awaiting_payment', 'payment_failed'].includes(record.status)) {
        throw new Error('Only an unpaid or payment-failed order with reserved stock can be cancelled.');
      }
      await transition(context, record, [record.status], 'cancellation_requested', record.result);
      try {
        const response = await adapter.releaseStock({
          context, orderId: String(record.id),
          reservationReference: record.result.reservationReference,
          idempotencyKey: 'release_' + String(record.id)
        });
        if (!response || !['released', 'pending'].includes(response.status)) {
          throw new Error('Store inventory returned an invalid stock-release status.');
        }
        const next = response.status === 'released' ? 'cancelled' : 'cancellation_reconciliation_required';
        const releaseReference = response.reference == null ? null
          : validateReference(response.reference, 'stock-release reference');
        return transition(context, record, ['cancellation_requested'], next, {
          ...record.result, stockReleaseReference: releaseReference
        });
      } catch (error) {
        try {
          await transition(context, record, ['cancellation_requested'],
            'cancellation_reconciliation_required', { ...record.result, cancellationReconciliationRequired: true });
        } catch (_) {}
        throw error;
      }
    }

    if (action === 'track_order') {
      const record = await getOrder(context, payload.orderId);
      if (['quoting', 'quote_reconciliation_required'].includes(record.status)) {
        const adapter = requireAdapter(catalog, ['getQuoteStatus']);
        const response = await adapter.getQuoteStatus({
          context, idempotencyKey: record.idempotency_key
        });
        if (!response || !['pending', 'quoted', 'failed', 'not_found'].includes(response.status)) {
          throw new Error('Store catalog returned an invalid quote reconciliation status.');
        }
        if (response.status === 'pending') return record;
        if (response.status === 'quoted') {
          const quote = validateQuote(response.quote, record.payload.items);
          return transition(context, record, [record.status], 'quoted', { quote });
        }
        return transition(context, record, [record.status], 'failed', {
          quoteFailureReason: response.status
        });
      }
      if (['reserving_stock', 'stock_reconciliation_required'].includes(record.status)) {
        const adapter = requireAdapter(catalog, ['getReservationStatus', 'reserveStock']);
        let response = await adapter.getReservationStatus({
          context, orderId: String(record.id), idempotencyKey: record.idempotency_key
        });
        if (!response || !['pending', 'not_found', 'reserved', 'out_of_stock'].includes(response.status)) {
          throw new Error('Store inventory returned an invalid reservation reconciliation status.');
        }
        if (response.status === 'pending') return record;
        if (response.status === 'not_found') {
          response = await adapter.reserveStock({
            context, orderId: String(record.id), items: record.payload.items,
            idempotencyKey: record.idempotency_key
          });
          if (!response || !['reserved', 'out_of_stock'].includes(response.status)) {
            throw new Error('Store inventory returned an invalid retried reservation status.');
          }
        }
        if (response.status === 'out_of_stock') {
          return transition(context, record, [record.status], 'failed', {
            ...record.result, stockFailureReason: 'out_of_stock'
          });
        }
        const reservationReference = validateReference(response.reservationReference, 'reservation reference');
        return transition(context, record, [record.status], 'awaiting_payment', {
          ...record.result, reservationReference, stockReconciliationRequired: false
        });
      }
      if (['cancellation_requested', 'cancellation_reconciliation_required'].includes(record.status)) {
        const adapter = requireAdapter(catalog, ['getReleaseStatus', 'releaseStock']);
        let response = await adapter.getReleaseStatus({
          context, orderId: String(record.id), idempotencyKey: 'release_' + String(record.id)
        });
        if (!response || !['pending', 'not_found', 'reserved', 'released'].includes(response.status)) {
          throw new Error('Store inventory returned an invalid stock-release reconciliation status.');
        }
        if (response.status === 'pending' || response.status === 'not_found') return record;
        if (response.status === 'reserved') {
          response = await adapter.releaseStock({
            context, orderId: String(record.id),
            reservationReference: response.reservationReference,
            idempotencyKey: 'release_' + String(record.id)
          });
          if (!response || !['pending', 'released'].includes(response.status)) {
            throw new Error('Store inventory returned an invalid retried stock-release status.');
          }
          if (response.status === 'pending') return record;
        }
        return transition(context, record, [record.status], 'cancelled', {
          ...record.result,
          stockReleaseReference: response.reference == null ? null
            : validateReference(response.reference, 'stock-release reference'),
          cancellationReconciliationRequired: false
        });
      }
      return record;
    }

    throw new Error('Unsupported store action.');
  }

  return Object.freeze({ handle });
}

module.exports = { createStoreWorkflow, validateItems, validateQuote };
