'use strict';

const { createHash } = require('node:crypto');
const { redactString } = require('../lib/secret-redaction');

const PRODUCT_KEY = 'payments';
const PAYMENT_TYPE = 'payment';
const EVENT_TYPE = 'payment_event';
const KEY = /^[A-Za-z0-9_-]{8,120}$/;
const CURRENCIES = /^[A-Z]{3}$/;

function bounded(value, label, max) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max) {
    throw new TypeError(label + ' is invalid.');
  }
  return value.trim();
}
function requireAdapter(adapter, methods) {
  if (!adapter || methods.some(method => typeof adapter[method] !== 'function')) {
    throw new Error('An approved payment provider adapter is not configured.');
  }
  return adapter;
}
function rejectCredentialLikeText(value, label) {
  if (value != null && redactString(String(value)).redacted) {
    throw new TypeError(label + ' must not contain credentials or secrets.');
  }
}
function validateMoney(amountMinor, currency) {
  if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0 || !CURRENCIES.test(String(currency || ''))) {
    throw new TypeError('Payment amount or currency is invalid.');
  }
}
function validateCheckoutUrl(value) {
  const raw = bounded(String(value || ''), 'Checkout URL', 2000);
  let parsed;
  try { parsed = new URL(raw); }
  catch { throw new Error('Provider checkout URL must be a valid HTTPS URL.'); }
  if (parsed.protocol !== 'https:' || !parsed.hostname || parsed.username || parsed.password) {
    throw new Error('Provider checkout URL must use HTTPS and cannot include embedded credentials.');
  }
  return parsed.toString();
}
function createPaymentsWorkflow({ records, provider = null, resolveWebhookContext = null }) {
  if (!records || ['create','findByIdempotencyKey','get','transition'].some(k => typeof records[k] !== 'function')) {
    throw new TypeError('The shared product-engine records repository is required.');
  }
  async function getPayment(context, id) {
    if (!/^\d+$/.test(String(id || ''))) throw new TypeError('A valid payment ID is required.');
    const record = await records.get({ context, productKey: PRODUCT_KEY, recordId: String(id) });
    if (!record || record.record_type !== PAYMENT_TYPE) throw new Error('Payment was not found in this project.');
    return record;
  }
  async function transition(context, record, from, to, result) {
    return records.transition({ context, productKey: PRODUCT_KEY, recordId: String(record.id),
      fromStatuses: from, toStatus: to, result });
  }
  async function getStoreOrder(context, id) {
    if (!/^[1-9]\d*$/.test(String(id || ''))) throw new TypeError('A valid store order ID is required.');
    const order = await records.get({ context, productKey: 'store', recordId: String(id) });
    if (!order || order.record_type !== 'store_order') {
      throw new Error('Linked store order was not found in this project.');
    }
    return order;
  }
  function validateLinkedStoreOrder(order, amountMinor, currency, expectedStatus) {
    const quote = order.result?.quote;
    if (order.status !== expectedStatus ||
        !quote || quote.amountMinor !== amountMinor || quote.currency !== currency ||
        !Number.isSafeInteger(quote.amountMinor) || quote.amountMinor <= 0 ||
        !/^[A-Z]{3}$/.test(String(quote.currency || '')) ||
        typeof order.result?.reservationReference !== 'string' ||
        !order.result.reservationReference.trim()) {
      throw new Error('Store order state, reservation, amount, or currency does not match the payment request.');
    }
    return quote;
  }
  async function handle({ action, payload = {}, context }) {
    if (action === 'create_payment') {
      if (!context?.tenant || !context?.project) throw new TypeError('Verified project and tenant context is required.');
      const amountMinor = payload.amountMinor;
      const currency = bounded(String(payload.currency || ''), 'Currency', 3);
      validateMoney(amountMinor, currency);
      const description = bounded(String(payload.description || ''), 'Payment description', 500);
      const reference = payload.reference == null ? null : bounded(String(payload.reference), 'Payment reference', 120);
      rejectCredentialLikeText(description, 'Payment description');
      rejectCredentialLikeText(reference, 'Payment reference');
      const idempotencyKey = bounded(String(payload.idempotencyKey || ''), 'Idempotency key', 120);
      if (!KEY.test(idempotencyKey)) throw new TypeError('Idempotency key is invalid.');
      const storeOrderId = payload.storeOrderId == null ? null : String(payload.storeOrderId);
      const paymentPayload = {
        amountMinor, currency, description, reference,
        ...(storeOrderId ? { storeOrderId } : {})
      };
      const existing = await records.findByIdempotencyKey({ context, productKey: PRODUCT_KEY,
        recordType: PAYMENT_TYPE, idempotencyKey, payload: paymentPayload });
      if (existing) return { created: false, payment: existing };
      let storeOrder = null;
      if (storeOrderId) {
        if (typeof records.transitionMany !== 'function') {
          throw new Error('Atomic record transition support is required for linked store payments.');
        }
        storeOrder = await getStoreOrder(context, storeOrderId);
        validateLinkedStoreOrder(storeOrder, amountMinor, currency, 'awaiting_payment');
      }
      const adapter = requireAdapter(provider, ['createPayment','getPaymentStatus']);
      const created = await records.create({ context, productKey: PRODUCT_KEY, recordType: PAYMENT_TYPE,
        status: 'creating', idempotencyKey, payload: paymentPayload, result: {} });
      if (!created.created) return { created: false, payment: created.record };
      if (storeOrder) {
        try {
          await records.transitionMany({
            context,
            transitions: [
              { productKey: PRODUCT_KEY, recordId: String(created.record.id),
                fromStatuses: ['creating'], toStatus: 'provider_request_pending', result: { storeOrderId } },
              { productKey: 'store', recordId: String(storeOrder.id),
                fromStatuses: ['awaiting_payment'], toStatus: 'payment_pending',
                result: { ...storeOrder.result, paymentId: String(created.record.id) } }
            ]
          });
        } catch (error) {
          try {
            await transition(context, created.record, ['creating'], 'failed',
              { creationFailureReason: 'store_order_unavailable' });
          } catch (_) {}
          throw error;
        }
      }
      try {
        const response = await adapter.createPayment({ context, paymentId: String(created.record.id),
          amountMinor, currency, description, reference, idempotencyKey: 'payment_' + created.record.id,
          metadata: { paymentId: String(created.record.id) } });
        if (!response || !['pending','requires_action'].includes(response.status)) {
          throw new Error('Payment provider returned an invalid creation status.');
        }
        const providerReference = bounded(String(response.providerReference || ''), 'Provider payment reference', 180);
        rejectCredentialLikeText(providerReference, 'Provider payment reference');
        const checkoutUrl = response.checkoutUrl == null ? null : validateCheckoutUrl(response.checkoutUrl);
        const result = await transition(context, created.record, ['creating','provider_request_pending'], 'pending',
          { providerReference, checkoutUrl, providerStatus: response.status,
            ...(storeOrderId ? { storeOrderId } : {}) });
        return { created: true, payment: result };
      } catch (error) {
        const latest = await getPayment(context, created.record.id).catch(() => null);
        if (latest && ['succeeded', 'failed'].includes(latest.status)) {
          return { created: true, payment: latest };
        }
        try {
          await transition(context, created.record, ['creating','provider_request_pending'],
            'creation_reconciliation_required', { creationReconciliationRequired: true });
        } catch (_) {}
        throw error;
      }
    }
    if (action === 'reconcile_payment') {
      if (!context?.tenant || !context?.project) throw new TypeError('Verified project and tenant context is required.');
      const record = await getPayment(context, payload.paymentId);
      if (!['creating','provider_request_pending','creation_reconciliation_required','pending','reconciliation_required'].includes(record.status)) return record;
      const adapter = requireAdapter(provider, ['createPayment','getPaymentStatus']);
      const status = await adapter.getPaymentStatus({ context, paymentId: String(record.id),
        providerReference: record.result?.providerReference || null, idempotencyKey: 'payment_' + record.id });
      if (!status || !['pending','succeeded','failed','not_found'].includes(status.status)) {
        throw new Error('Payment provider returned an invalid reconciliation status.');
      }
      if (status.status === 'not_found') return record;
      const providerReference = record.result?.providerReference || (status.providerReference
        ? bounded(String(status.providerReference), 'Provider payment reference', 180) : null);
      rejectCredentialLikeText(providerReference, 'Provider payment reference');
      if (status.status === 'pending') {
        if (record.status === 'pending' && (!providerReference || providerReference === record.result?.providerReference)) return record;
        return transition(context, record, [record.status], 'pending',
          { ...record.result, ...(providerReference ? { providerReference } : {}), providerStatus: 'pending' });
      }
      const paymentResult = {
        ...record.result,
        ...(providerReference ? { providerReference } : {}),
        providerStatus: status.status
      };
      if (record.payload.storeOrderId) {
        if (typeof records.transitionMany !== 'function') {
          throw new Error('Atomic record transition support is required for linked store payment reconciliation.');
        }
        const order = await getStoreOrder(context, record.payload.storeOrderId);
        validateLinkedStoreOrder(order, record.payload.amountMinor, record.payload.currency, 'payment_pending');
        if (String(order.result.paymentId || '') !== String(record.id)) {
          throw new Error('Store order is not linked to this payment record.');
        }
        const orderStatus = status.status === 'succeeded' ? 'paid' : 'payment_failed';
        const updatedRecords = await records.transitionMany({
          context,
          transitions: [
            {
              productKey: PRODUCT_KEY,
              recordId: String(record.id),
              fromStatuses: [record.status],
              toStatus: status.status,
              result: { ...paymentResult, storeOrderId: String(order.id) }
            },
            {
              productKey: 'store',
              recordId: String(order.id),
              fromStatuses: ['payment_pending'],
              toStatus: orderStatus,
              result: { ...order.result, paymentId: String(record.id) }
            }
          ]
        });
        const updatedPayment = updatedRecords.find(item => String(item.id) === String(record.id));
        if (!updatedPayment) throw new Error('Atomic payment reconciliation did not return the updated payment record.');
        return updatedPayment;
      }
      return transition(context, record, [record.status], status.status, paymentResult);
    }
    if (action === 'process_webhook') {
      const adapter = requireAdapter(provider, ['verifyWebhook']);
      if (typeof resolveWebhookContext !== 'function') throw new Error('Trusted webhook tenant resolver is not configured.');
      if (typeof payload.rawBody !== 'string' || Buffer.byteLength(payload.rawBody, 'utf8') > 65536 ||
          !payload.headers || typeof payload.headers !== 'object' || Array.isArray(payload.headers)) {
        throw new TypeError('Raw webhook body or headers are invalid.');
      }
      const event = await adapter.verifyWebhook({ rawBody: payload.rawBody, headers: payload.headers });
      if (!event || event.verified !== true || !['payment.succeeded','payment.failed'].includes(event.type)) {
        throw new Error('Payment webhook signature or event type is invalid.');
      }
      const eventId = bounded(String(event.eventId || ''), 'Provider event ID', 180);
      const providerReference = bounded(String(event.providerReference || ''), 'Provider payment reference', 180);
      rejectCredentialLikeText(providerReference, 'Provider payment reference');
      const internalPaymentId = event.paymentId ?? event.metadata?.paymentId ?? null;
      if (internalPaymentId !== null && !/^[1-9]\d{0,18}$/.test(String(internalPaymentId))) {
        throw new Error('Verified webhook internal payment ID is invalid.');
      }
      validateMoney(event.amountMinor, event.currency);
      const resolved = await resolveWebhookContext({
        providerReference,
        paymentId: internalPaymentId === null ? null : String(internalPaymentId),
        event
      });
      const webhookContext = resolved?.context;
      if (!webhookContext?.tenant || !webhookContext?.project || !/^[1-9]\d{0,18}$/.test(String(resolved?.paymentId || ''))) {
        throw new Error('Webhook tenant and payment context could not be verified.');
      }
      if (internalPaymentId !== null && String(resolved.paymentId) !== String(internalPaymentId)) {
        throw new Error('Webhook internal payment ID does not match the resolved tenant record.');
      }
      const payment = await getPayment(webhookContext, resolved.paymentId);
      const storedProviderReference = payment.result?.providerReference || null;
      const earlyWebhook = internalPaymentId !== null &&
        String(payment.id) === String(internalPaymentId) &&
        ['creating','provider_request_pending','creation_reconciliation_required','reconciliation_required'].includes(payment.status);
      if (storedProviderReference ? storedProviderReference !== providerReference : !earlyWebhook) {
        throw new Error('Payment provider reference was not found for the resolved tenant.');
      }
      if (payment.payload.amountMinor !== event.amountMinor || payment.payload.currency !== event.currency) {
        throw new Error('Verified payment amount or currency does not match the payment intent.');
      }
      const eventPayload = { eventId, providerReference, type: event.type,
        amountMinor: event.amountMinor, currency: event.currency };
      const eventKey = 'evt_' + createHash('sha256').update(eventId).digest('hex');
      const prior = await records.findByIdempotencyKey({ context: webhookContext, productKey: PRODUCT_KEY,
        recordType: EVENT_TYPE, idempotencyKey: eventKey, payload: eventPayload });
      if (prior?.status === 'applied') return { duplicate: true, payment };
      const eventRecord = prior || (await records.create({ context: webhookContext, productKey: PRODUCT_KEY,
        recordType: EVENT_TYPE, status: 'received', idempotencyKey: eventKey,
        payload: eventPayload, result: {} })).record;
      if (eventRecord.status === 'applied') return { duplicate: true, payment };
      const target = event.type === 'payment.succeeded' ? 'succeeded' : 'failed';
      if (typeof records.transitionMany !== 'function') {
        throw new Error('Atomic record transition support is required to apply a payment webhook safely.');
      }
      const transitions = [];
      let storeOrder = null;
      let storeOrderTarget = null;
      if (payment.payload.storeOrderId) {
        storeOrder = await getStoreOrder(webhookContext, payment.payload.storeOrderId);
        storeOrderTarget = target === 'succeeded' ? 'paid' : 'payment_failed';
        if (String(storeOrder.result.paymentId || '') !== String(payment.id)) {
          throw new Error('Store order is not linked to this payment record.');
        }
        validateLinkedStoreOrder(
          storeOrder, payment.payload.amountMinor, payment.payload.currency,
          storeOrder.status === storeOrderTarget ? storeOrderTarget : 'payment_pending'
        );
        if (storeOrder.status === storeOrderTarget && payment.status !== target) {
          throw new Error('Store order settlement conflicts with the payment record state.');
        }
        if (payment.status !== target) {
          if (payment.status !== 'pending' && payment.status !== 'provider_request_pending' && payment.status !== 'reconciliation_required') {
            throw new Error('Payment is not in a state that accepts provider settlement.');
          }
          transitions.push({
            productKey: PRODUCT_KEY,
            recordId: String(payment.id),
            fromStatuses: ['pending','provider_request_pending','reconciliation_required'],
            toStatus: target,
            result: { ...payment.result, providerEventId: eventId, providerStatus: target,
              storeOrderId: String(storeOrder.id) }
          });
        }
        if (storeOrder.status !== storeOrderTarget) {
          if (storeOrder.status !== 'payment_pending') {
            throw new Error('Store order is not awaiting a verified payment settlement.');
          }
          transitions.push({
            productKey: 'store',
            recordId: String(storeOrder.id),
            fromStatuses: ['payment_pending'],
            toStatus: storeOrderTarget,
            result: { ...storeOrder.result, paymentId: String(payment.id) }
          });
        }
      } else if (payment.status !== target) {
        if (payment.status !== 'pending' && payment.status !== 'provider_request_pending' && payment.status !== 'reconciliation_required') {
          throw new Error('Payment is not in a state that accepts provider settlement.');
        }
        transitions.push({
          productKey: PRODUCT_KEY,
          recordId: String(payment.id),
          fromStatuses: ['pending','provider_request_pending','reconciliation_required'],
          toStatus: target,
          result: { ...payment.result, providerReference, providerEventId: eventId, providerStatus: target }
        });
      }
      if (transitions.length === 0) {
        await transition(webhookContext, eventRecord, ['received'], 'applied', { paymentId: String(payment.id) });
        return { duplicate: true, payment };
      }
      transitions.push({
        productKey: PRODUCT_KEY,
        recordId: String(eventRecord.id),
        fromStatuses: ['received'],
        toStatus: 'applied',
        result: { paymentId: String(payment.id) }
      });
      const updatedRecords = await records.transitionMany({ context: webhookContext, transitions });
      const updatedPayment = updatedRecords.find(record => String(record.id) === String(payment.id)) || payment;
      return { duplicate: payment.status === target, payment: updatedPayment };
    }
    throw new Error('Unsupported payments action.');
  }
  return Object.freeze({ handle });
}
module.exports = { createPaymentsWorkflow, validatePaymentMoney: validateMoney };
