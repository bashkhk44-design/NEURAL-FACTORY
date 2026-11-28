'use strict';

// This is the canonical runtime dependency manifest for all nine product
// engines. Keep it aligned with the adapter calls in product-engine-workflows.
const PRODUCT_ENGINE_DEPENDENCY_CONTRACTS = Object.freeze({
  media: Object.freeze({
    adapters: Object.freeze({ media: Object.freeze(['searchCatalog', 'getCatalogItem', 'resolveAuthorizedAsset']) })
  }),
  topups: Object.freeze({
    adapters: Object.freeze({ topups: Object.freeze([
      'listOffers', 'quote', 'submit', 'getQuoteStatus',
      'getRefundStatus', 'getStatus', 'refund'
    ]) })
  }),
  store: Object.freeze({
    adapters: Object.freeze({ store: Object.freeze([
      'listProducts', 'getCart', 'setCartItem', 'removeCartItem',
      'quoteCart', 'reserveStock', 'releaseStock',
      'getQuoteStatus', 'getReservationStatus', 'getReleaseStatus'
    ]) })
  }),
  restaurant: Object.freeze({
    authorizers: Object.freeze(['authorizeOwner']),
    adapters: Object.freeze({ restaurant: Object.freeze([
      'listMenu', 'quoteOrder', 'getQuoteStatus', 'submitOrder', 'getOrderStatus', 'cancelOrder'
    ]) })
  }),
  booking: Object.freeze({
    adapters: Object.freeze({ booking: Object.freeze([
      'searchAvailability', 'reserveSlot', 'confirmHold',
      'getReservationStatus', 'cancelReservation'
    ]) })
  }),
  services: Object.freeze({
    adapters: Object.freeze({ services: Object.freeze([
      'quoteService', 'submitService', 'getServiceStatus'
    ]) })
  }),
  support: Object.freeze({
    authorizers: Object.freeze(['authorizeStaff'])
  }),
  payments: Object.freeze({
    adapters: Object.freeze({ payments: Object.freeze([
      'createPayment', 'getPaymentStatus', 'verifyWebhook'
    ]) }),
    resolvers: Object.freeze(['resolvePaymentWebhookContext'])
  }),
  custom: Object.freeze({
    authorizers: Object.freeze(['authorizeOwner'])
  })
});

const REQUIRED_RECORD_METHODS = Object.freeze([
  'create', 'findByIdempotencyKey', 'get', 'list', 'transition'
]);

function inspectProductEngineDependencies({
  productKey,
  adapters = {},
  records = null,
  authorizeOwner = null,
  authorizeStaff = null
} = {}) {
  const contract = PRODUCT_ENGINE_DEPENDENCY_CONTRACTS[productKey];
  if (!contract) {
    return Object.freeze({
      productKey: String(productKey || ''),
      ready: false,
      missing: Object.freeze(['known_product_engine_contract'])
    });
  }

  const missing = [];
  if (['store', 'payments'].includes(productKey) && (!records || typeof records.transitionMany !== 'function')) {
    missing.push('records.transitionMany');
  }
  if (!records || REQUIRED_RECORD_METHODS.some(name => typeof records[name] !== 'function')) {
    for (const name of REQUIRED_RECORD_METHODS) {
      if (!records || typeof records[name] !== 'function') missing.push('records.' + name);
    }
  }

  for (const [adapterName, methods] of Object.entries(contract.adapters || {})) {
    const adapter = adapters && typeof adapters === 'object' && !Array.isArray(adapters)
      ? adapters[adapterName] : null;
    for (const method of methods) {
      if (!adapter || typeof adapter[method] !== 'function') {
        missing.push('adapters.' + adapterName + '.' + method);
      }
    }
  }

  for (const resolver of contract.resolvers || []) {
    if (!adapters || typeof adapters[resolver] !== 'function') {
      missing.push('adapters.' + resolver);
    }
  }

  for (const authorizer of contract.authorizers || []) {
    const value = authorizer === 'authorizeOwner' ? authorizeOwner : authorizeStaff;
    if (typeof value !== 'function') missing.push(authorizer);
  }

  return Object.freeze({
    productKey,
    ready: missing.length === 0,
    missing: Object.freeze(missing)
  });
}

function inspectAllProductEngineDependencies(options = {}) {
  return Object.freeze(Object.keys(PRODUCT_ENGINE_DEPENDENCY_CONTRACTS).map(productKey =>
    inspectProductEngineDependencies({ ...options, productKey })
  ));
}

module.exports = {
  PRODUCT_ENGINE_DEPENDENCY_CONTRACTS,
  REQUIRED_RECORD_METHODS,
  inspectProductEngineDependencies,
  inspectAllProductEngineDependencies
};
