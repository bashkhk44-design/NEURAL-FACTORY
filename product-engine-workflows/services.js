'use strict';

const PRODUCT_KEY = 'services';
const RECORD_TYPE = 'service_request';
const KEY = /^[A-Za-z0-9_-]{8,120}$/;

function requireAdapter(adapter, methods) {
  if (!adapter || methods.some(method => typeof adapter[method] !== 'function')) {
    throw new Error('An approved service provider adapter is not configured.');
  }
  return adapter;
}
function bounded(value, label, max) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max) {
    throw new TypeError(label + ' is invalid.');
  }
  return value.trim();
}
function validateQuote(quote, now = Date.now()) {
  if (!quote || typeof quote !== 'object' || Array.isArray(quote) ||
      !Number.isSafeInteger(quote.amountMinor) || quote.amountMinor < 0 ||
      !/^[A-Z]{3}$/.test(String(quote.currency || '')) ||
      typeof quote.expiresAt !== 'string' || !Number.isFinite(Date.parse(quote.expiresAt)) ||
      Date.parse(quote.expiresAt) <= now ||
      typeof quote.summary !== 'string' || !quote.summary.trim() || quote.summary.length > 1000) {
    throw new Error('Service provider returned an invalid or expired quote.');
  }
  return { amountMinor: quote.amountMinor, currency: quote.currency,
    summary: quote.summary.trim(), expiresAt: new Date(quote.expiresAt).toISOString() };
}
function createServicesWorkflow({ records, services = null, clock = () => Date.now() }) {
  if (typeof clock !== 'function') throw new TypeError('A services workflow clock is required.');
  if (!records || ['create','findByIdempotencyKey','get','transition'].some(k => typeof records[k] !== 'function')) {
    throw new TypeError('The shared product-engine records repository is required.');
  }
  async function getRequest(context, id) {
    if (!/^\d+$/.test(String(id || ''))) throw new TypeError('A valid service request ID is required.');
    const record = await records.get({ context, productKey: PRODUCT_KEY, recordId: String(id) });
    if (!record || record.record_type !== RECORD_TYPE) throw new Error('Service request was not found in this project.');
    return record;
  }
  function move(context, record, fromStatuses, toStatus, result) {
    return records.transition({ context, productKey: PRODUCT_KEY, recordId: String(record.id), fromStatuses, toStatus, result });
  }
  async function handle({ action, payload = {}, context }) {
    if (!context || !context.tenant || !context.project) throw new TypeError('Verified project and tenant context is required.');
    if (action === 'submit_request') {
      const serviceId = bounded(String(payload.serviceId || ''), 'Service ID', 100);
      const description = bounded(String(payload.description || ''), 'Service description', 4000);
      const customerData = payload.customerData == null ? {} : payload.customerData;
      if (!customerData || typeof customerData !== 'object' || Array.isArray(customerData) ||
          JSON.stringify(customerData).length > 12000) throw new TypeError('Customer service details are invalid or too large.');
      const idempotencyKey = bounded(String(payload.idempotencyKey || ''), 'Idempotency key', 120);
      if (!KEY.test(idempotencyKey)) throw new TypeError('Idempotency key is invalid.');
      const requestPayload = { serviceId, description, customerData };
      const existing = await records.findByIdempotencyKey({ context, productKey: PRODUCT_KEY,
        recordType: RECORD_TYPE, idempotencyKey, payload: requestPayload });
      if (existing) return { created: false, request: existing };
      const created = await records.create({ context, productKey: PRODUCT_KEY, recordType: RECORD_TYPE,
        status: 'requested', idempotencyKey, payload: requestPayload, result: {} });
      return { created: created.created, request: created.record };
    }
    if (action === 'request_quote') {
      const adapter = requireAdapter(services, ['quoteService']);
      const record = await getRequest(context, payload.requestId);
      if (record.status !== 'requested') throw new Error('Only a newly submitted service request can be quoted.');
      await move(context, record, ['requested'], 'quoting', record.result || {});
      try {
        const quote = validateQuote(await adapter.quoteService({ context, requestId: String(record.id), ...record.payload }), clock());
        return move(context, record, ['quoting'], 'quoted', { quote });
      } catch (error) {
        try { await move(context, record, ['quoting'], 'quote_reconciliation_required', { quoteReconciliationRequired: true }); } catch (_) {}
        throw error;
      }
    }
    if (action === 'confirm_quote') {
      if (payload.confirmed !== true) throw new Error('Explicit customer confirmation is required before service execution.');
      const record = await getRequest(context, payload.requestId);
      if (record.status !== 'quoted' || !record.result?.quote ||
          Date.parse(record.result.quote.expiresAt) <= clock()) throw new Error('Service quote is missing, expired, or no longer confirmable.');
      const adapter = requireAdapter(services, ['submitService']);
      await move(context, record, ['quoted'], 'submitting', record.result);
      try {
        const response = await adapter.submitService({ context, requestId: String(record.id),
          service: record.payload, quote: record.result.quote, idempotencyKey: 'service_' + record.id });
        if (!response || !['accepted','pending','rejected'].includes(response.status)) throw new Error('Service provider returned an invalid submission status.');
        const reference = response.providerReference == null ? null :
          bounded(String(response.providerReference), 'Provider reference', 160);
        return move(context, record, ['submitting'],
          response.status === 'pending' ? 'execution_reconciliation_required' : response.status,
          { ...record.result, providerReference: reference });
      } catch (error) {
        try { await move(context, record, ['submitting'], 'execution_reconciliation_required',
          { ...record.result, executionReconciliationRequired: true }); } catch (_) {}
        throw error;
      }
    }
    if (action === 'track_request') {
      const record = await getRequest(context, payload.requestId);
      if (['submitting','execution_reconciliation_required','accepted','in_progress','delivery_reconciliation_required'].includes(record.status)) {
        const adapter = requireAdapter(services, ['getServiceStatus']);
        const response = await adapter.getServiceStatus({ context, requestId: String(record.id),
          providerReference: record.result?.providerReference || null, idempotencyKey: 'service_' + record.id });
        if (!response || !['accepted','in_progress','delivered','completed','rejected','pending','not_found'].includes(response.status)) {
          throw new Error('Service provider returned an invalid status.');
        }
        if (['pending','not_found'].includes(response.status)) return record;
        return move(context, record, [record.status], response.status === 'completed' ? 'delivered' : response.status,
          { ...record.result, providerStatusChecked: true,
            delivery: response.status === 'delivered' || response.status === 'completed'
              ? (typeof response.delivery === 'string' ? response.delivery.slice(0, 4000) : null) : record.result?.delivery });
      }
      return record;
    }
    if (action === 'accept_delivery') {
      if (payload.accepted !== true) throw new Error('Explicit customer acceptance is required.');
      const record = await getRequest(context, payload.requestId);
      if (record.status !== 'delivered') throw new Error('Only a delivered service can be accepted.');
      return move(context, record, ['delivered'], 'completed', { ...record.result, customerAccepted: true });
    }
    throw new Error('Unsupported services action.');
  }
  return Object.freeze({ handle });
}
module.exports = { createServicesWorkflow, validateServiceQuote: validateQuote };
