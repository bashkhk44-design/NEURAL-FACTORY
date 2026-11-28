'use strict';

const { createMediaWorkflow } = require('./product-engine-workflows/media');
const { createTopupsWorkflow } = require('./product-engine-workflows/topups');
const { createStoreWorkflow } = require('./product-engine-workflows/store');
const { createRestaurantWorkflow } = require('./product-engine-workflows/restaurant');
const { createBookingWorkflow } = require('./product-engine-workflows/booking');
const { createServicesWorkflow } = require('./product-engine-workflows/services');
const { createSupportWorkflow } = require('./product-engine-workflows/support');
const { createPaymentsWorkflow } = require('./product-engine-workflows/payments');
const { createCustomWorkflow } = require('./product-engine-workflows/custom');

const PRODUCT_KEYS = Object.freeze([
  'media', 'topups', 'store', 'restaurant', 'booking',
  'services', 'support', 'payments', 'custom'
]);

function createProductEngineWorkflowHandlers({
  pool,
  records,
  adapters = {},
  authorizeOwner = null,
  authorizeStaff = null,
  clock = () => Date.now()
} = {}) {
  if (!records || typeof records !== 'object') {
    throw new TypeError('The shared product-engine records repository is required.');
  }
  if (!adapters || typeof adapters !== 'object' || Array.isArray(adapters)) {
    throw new TypeError('Product-engine adapters must be an object.');
  }

  const paymentsWorkflow = createPaymentsWorkflow({
    records,
    provider: adapters.payments || null,
    resolveWebhookContext: adapters.resolvePaymentWebhookContext || null
  });
  const workflows = {
    media: createMediaWorkflow({ records, media: adapters.media || null, providerDirectory: adapters.mediaProviders || null, clock }),
    topups: createTopupsWorkflow({ records, provider: adapters.topups || null, clock }),
    store: createStoreWorkflow({
      records, catalog: adapters.store || null, payments: paymentsWorkflow, clock
    }),
    restaurant: createRestaurantWorkflow({ records, restaurant: adapters.restaurant || null, clock }),
    booking: createBookingWorkflow({ records, booking: adapters.booking || null, clock }),
    services: createServicesWorkflow({ records, services: adapters.services || null, clock }),
    support: createSupportWorkflow({ records, authorizeStaff }),
    payments: paymentsWorkflow,
    custom: createCustomWorkflow({ pool, records, authorizeOwner, clock })
  };

  const handlers = {};
  for (const productKey of PRODUCT_KEYS) {
    handlers[productKey] = (input) => workflows[productKey].handle(input);
  }

  return Object.freeze(handlers);
}

module.exports = { PRODUCT_KEYS, createProductEngineWorkflowHandlers };
