'use strict';

const RECORD_TYPES = Object.freeze({
  'media.request_provider_options': 'media_provider_request',
  'media.approve_provider_option': 'media_provider_request',
  'topups.request_quote': 'topup_order',
  'topups.confirm_order': 'topup_order',
  'topups.track_order': 'topup_order',
  'topups.request_refund': 'topup_order',
  'store.add_to_cart': 'store_cart',
  'store.remove_from_cart': 'store_cart',
  'store.request_checkout_quote': 'store_order',
  'store.confirm_checkout': 'store_order',
  'store.cancel_order': 'store_order',
  'store.track_order': 'store_order',
  'restaurant.request_order_quote': 'restaurant_order',
  'restaurant.confirm_order': 'restaurant_order',
  'restaurant.track_order': 'restaurant_order',
  'restaurant.cancel_order': 'restaurant_order',
  'booking.request_reservation': 'booking_reservation',
  'booking.confirm_reservation': 'booking_reservation',
  'booking.reconcile_reservation': 'booking_reservation',
  'booking.cancel_reservation': 'booking_reservation',
  'services.submit_request': 'service_request',
  'services.request_quote': 'service_request',
  'services.confirm_quote': 'service_request',
  'services.track_request': 'service_request',
  'services.accept_delivery': 'service_request',
  'support.escalate': 'support_ticket',
  'support.close_ticket': 'support_ticket',
  'payments.reconcile_payment': 'payment',
  'custom.submit_requirements': 'custom_project_request',
  'custom.update_requirements': 'custom_project_request',
  'custom.submit_specification': 'custom_project_request'
});

function plain(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value) &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value));
}

function recordTime(value, label) {
  if (value === undefined || value === null) return undefined;
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) throw new TypeError(label + ' is invalid.');
  return date.toISOString();
}

function projectRecord(record, expectedType) {
  if (!plain(record) || !/^[1-9][0-9]{0,18}$/.test(String(record.id || '')) ||
      record.record_type !== expectedType ||
      typeof record.status !== 'string' || !/^[a-z][a-z0-9_]{0,63}$/.test(record.status)) {
    throw new TypeError('Customer workflow record is invalid.');
  }
  const output = { id: String(record.id), status: record.status };
  const createdAt = recordTime(record.created_at, 'Record created_at');
  const updatedAt = recordTime(record.updated_at, 'Record updated_at');
  if (createdAt !== undefined) output.createdAt = createdAt;
  if (updatedAt !== undefined) output.updatedAt = updatedAt;
  if (expectedType === 'payment') {
    if (!plain(record.payload) || !Number.isSafeInteger(record.payload.amountMinor) ||
        record.payload.amountMinor < 0 || !/^[A-Z]{3}$/.test(String(record.payload.currency || ''))) {
      throw new TypeError('Payment record money fields are invalid.');
    }
    output.amountMinor = record.payload.amountMinor;
    output.currency = record.payload.currency;
  }
  return output;
}

function projectCatalogArray(result, kind) {
  const schemas = {
    'media.search_catalog': { id: 'itemId', fields: ['itemId','title','kind','summary','sourceId','accessType','sourceName'] },
    'topups.browse_offers': { id: 'offerId', fields: ['offerId','title','amountMinor','currency'] },
    'store.browse_products': { id: 'productId', fields: ['productId','title','description','priceMinor','currency','inStock'] },
    'restaurant.browse_menu': { id: 'itemId', fields: ['itemId','title','description','priceMinor','currency','available'] }
  };
  const schema = schemas[kind];
  if (!schema || !Array.isArray(result) || result.length > 50) {
    throw new TypeError('Customer catalog output is invalid.');
  }
  return result.map(item => {
    if (!plain(item) || typeof item[schema.id] !== 'string' || !item[schema.id].trim() ||
        item[schema.id].length > 160) throw new TypeError('Customer catalog item identity is invalid.');
    const output = { [schema.id]: item[schema.id] };
    for (const field of schema.fields) {
      if (field === schema.id || item[field] === undefined || item[field] === null) continue;
      const value = item[field];
      if (['title','description','summary','sourceId','sourceName','kind','accessType'].includes(field)) {
        if (typeof value !== 'string' || value.length > (field === 'summary' || field === 'description' ? 1000 : 240)) {
          throw new TypeError('Customer catalog text field is invalid: ' + field);
        }
        output[field] = value;
      } else if (['amountMinor','priceMinor'].includes(field)) {
        if (!Number.isSafeInteger(value) || value < 0) throw new TypeError('Customer catalog amount is invalid.');
        output[field] = value;
      } else if (field === 'currency') {
        if (!/^[A-Z]{3}$/.test(String(value))) throw new TypeError('Customer catalog currency is invalid.');
        output[field] = value;
      } else if (['inStock','available'].includes(field)) {
        if (typeof value !== 'boolean') throw new TypeError('Customer catalog availability is invalid.');
        output[field] = value;
      }
    }
    return output;
  });
}

function projectMediaProviderRequest(record) {
  const projected = projectRecord(record, 'media_provider_request');
  if (record.result?.providerBindingCreated !== undefined) {
    if (typeof record.result.providerBindingCreated !== 'boolean') throw new TypeError('Media provider binding status is invalid.');
    projected.result = { providerBindingCreated: record.result.providerBindingCreated };
  }
  if (record.result?.selectedOptionId !== undefined) {
    if (typeof record.result.selectedOptionId !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(record.result.selectedOptionId)) {
      throw new TypeError('Selected media provider option ID is invalid.');
    }
    projected.result = { ...(projected.result || {}), selectedOptionId: record.result.selectedOptionId };
  }
  if (record.result?.options !== undefined) {
    if (!Array.isArray(record.result.options) || record.result.options.length < 1 || record.result.options.length > 10) {
      throw new TypeError('Media provider options are invalid.');
    }
    const options = record.result.options.map(option => {
      if (!plain(option) || !/^[A-Za-z0-9_-]{1,80}$/.test(String(option.optionId || '')) ||
          typeof option.providerName !== 'string' || !option.providerName.trim() || option.providerName.length > 120 ||
          typeof option.capability !== 'string' || !option.capability.trim() || option.capability.length > 120 ||
          !Number.isSafeInteger(option.amountMinor) || option.amountMinor < 0 ||
          !/^[A-Z]{3}$/.test(String(option.currency || '')) ||
          typeof option.priceUnit !== 'string' || !option.priceUnit.trim() || option.priceUnit.length > 40 ||
          typeof option.expiresAt !== 'string' || !Number.isFinite(Date.parse(option.expiresAt))) {
        throw new TypeError('Media provider option fields are invalid.');
      }
      const item = {
        optionId: option.optionId, providerName: option.providerName,
        capability: option.capability, amountMinor: option.amountMinor,
        currency: option.currency, priceUnit: option.priceUnit,
        expiresAt: new Date(option.expiresAt).toISOString()
      };
      if (option.limitations !== undefined) {
        if (!Array.isArray(option.limitations) || option.limitations.length > 10 ||
            option.limitations.some(value => typeof value !== 'string' || value.length > 160)) {
          throw new TypeError('Media provider option limitations are invalid.');
        }
        item.limitations = [...option.limitations];
      }
      return item;
    });
    projected.result = { ...(projected.result || {}), options };
  }
  return projected;
}

function projectRemainingCustomerOutput(productKey, action, result) {
  const key = String(productKey) + '.' + String(action);
  if (key === 'media.search_catalog' || key === 'topups.browse_offers' ||
      key === 'store.browse_products' || key === 'restaurant.browse_menu') {
    return projectCatalogArray(result, key);
  }
  if (key === 'media.view_details') {
    if (!plain(result)) throw new TypeError('Media detail output is invalid.');
    const rows = projectCatalogArray([result], 'media.search_catalog');
    return rows[0];
  }
  if (key === 'store.add_to_cart' || key === 'store.remove_from_cart') {
    if (!plain(result) || !Array.isArray(result.items) || result.items.length > 20 ||
        !Number.isSafeInteger(result.revision) || result.revision < 0) {
      throw new TypeError('Store cart mutation output is invalid.');
    }
    const seen = new Set();
    const items = result.items.map(item => {
      if (!plain(item) || typeof item.productId !== 'string' ||
          !/^[A-Za-z0-9_-]{1,80}$/.test(item.productId) || seen.has(item.productId) ||
          !Number.isSafeInteger(item.quantity) || item.quantity < 1 || item.quantity > 99) {
        throw new TypeError('Store cart mutation item is invalid.');
      }
      seen.add(item.productId);
      return { productId: item.productId, quantity: item.quantity };
    });
    const output = { items, revision: result.revision };
    if (result.updatedAt !== undefined && result.updatedAt !== null) {
      const date = result.updatedAt instanceof Date ? result.updatedAt : new Date(result.updatedAt);
      if (!Number.isFinite(date.getTime())) throw new TypeError('Store cart mutation timestamp is invalid.');
      output.updatedAt = date.toISOString();
    } else output.updatedAt = null;
    return output;
  }
  const recordType = RECORD_TYPES[key];
  if (!recordType || recordType === 'store_cart') return null;
  if (key === 'media.approve_provider_option') {
    if (!plain(result) || typeof result.approved !== 'boolean' ||
        typeof result.providerBindingCreated !== 'boolean') {
      throw new TypeError('Media provider approval output is invalid.');
    }
    return {
      approved: result.approved,
      providerBindingCreated: result.providerBindingCreated,
      request: projectMediaProviderRequest(result.request)
    };
  }
  if (['topups.request_quote','store.request_checkout_quote','restaurant.request_order_quote',
       'booking.request_reservation','services.submit_request','custom.submit_requirements'].includes(key)) {
    const recordKey = key.startsWith('booking.') ? 'reservation' :
      key.startsWith('services.') || key.startsWith('custom.') ? 'request' :
      key.startsWith('topups.') || key.startsWith('store.') || key.startsWith('restaurant.') ? 'order' : 'record';
    if (!plain(result) || typeof result.created !== 'boolean' || !result[recordKey]) {
      throw new TypeError('Customer workflow creation envelope is invalid.');
    }
    const output = { created: result.created, [recordKey]: projectRecord(result[recordKey], recordType) };
    if (result.pending !== undefined) {
      if (typeof result.pending !== 'boolean') throw new TypeError('Workflow pending flag is invalid.');
      output.pending = result.pending;
    }
    return output;
  }
  if (key === 'media.request_provider_options') {
    if (!plain(result) || typeof result.created !== 'boolean') throw new TypeError('Media provider request envelope is invalid.');
    return { created: result.created, request: projectMediaProviderRequest(result.request) };
  }
  return projectRecord(result, recordType);
}

module.exports = { projectRemainingCustomerOutput };
