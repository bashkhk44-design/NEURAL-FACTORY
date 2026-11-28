'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  PRODUCT_ENGINE_DEPENDENCY_CONTRACTS,
  REQUIRED_RECORD_METHODS,
  inspectProductEngineDependencies,
  inspectAllProductEngineDependencies
} = require('../product-engine-adapter-contracts');

const records = Object.fromEntries([...REQUIRED_RECORD_METHODS, 'transitionMany'].map(name => [name, async () => ({})]));
const adapters = {
  media: { searchCatalog() {}, getCatalogItem() {}, resolveAuthorizedAsset() {} },
  topups: {
    listOffers() {}, quote() {}, submit() {}, getQuoteStatus() {},
    getRefundStatus() {}, getStatus() {}, refund() {}
  },
  store: {
    listProducts() {}, getCart() {}, setCartItem() {}, removeCartItem() {},
    quoteCart() {}, reserveStock() {}, releaseStock() {},
    getQuoteStatus() {}, getReservationStatus() {}, getReleaseStatus() {}
  },
  restaurant: { listMenu() {}, quoteOrder() {}, getQuoteStatus() {}, submitOrder() {}, getOrderStatus() {}, cancelOrder() {} },
  booking: { searchAvailability() {}, reserveSlot() {}, confirmHold() {}, getReservationStatus() {}, cancelReservation() {} },
  services: { quoteService() {}, submitService() {}, getServiceStatus() {} },
  payments: { createPayment() {}, getPaymentStatus() {}, verifyWebhook() {} },
  resolvePaymentWebhookContext() {}
};

test('canonical adapter manifest covers exactly the nine active product engines', () => {
  assert.deepEqual(Object.keys(PRODUCT_ENGINE_DEPENDENCY_CONTRACTS), [
    'media', 'topups', 'store', 'restaurant', 'booking',
    'services', 'support', 'payments', 'custom'
  ]);
});

test('complete adapter, record, resolver and authorization dependencies are required', () => {
  const readiness = inspectAllProductEngineDependencies({
    adapters, records, authorizeOwner: async () => true, authorizeStaff: async () => true
  });
  assert.equal(readiness.length, 9);
  assert.ok(readiness.every(item => item.ready), JSON.stringify(readiness));
});

test('a missing adapter or one missing method makes only that engine not ready', () => {
  const broken = {
    ...adapters,
    store: { ...adapters.store, quoteCart: undefined }
  };
  const store = inspectProductEngineDependencies({ productKey: 'store', adapters: broken, records });
  assert.equal(store.ready, false);
  assert.deepEqual(store.missing, ['adapters.store.quoteCart']);
  assert.equal(inspectProductEngineDependencies({ productKey: 'media', adapters: broken, records }).ready, true);
});

test('payments require a trusted webhook tenant resolver in addition to provider methods', () => {
  const missingResolver = { ...adapters };
  delete missingResolver.resolvePaymentWebhookContext;
  const result = inspectProductEngineDependencies({ productKey: 'payments', adapters: missingResolver, records });
  assert.equal(result.ready, false);
  assert.deepEqual(result.missing, ['adapters.resolvePaymentWebhookContext']);
});

test('support and custom privileged actions require their explicit authorization functions', () => {
  const restaurant = inspectProductEngineDependencies({ productKey: 'restaurant', adapters, records, authorizeOwner: async () => true });
  const support = inspectProductEngineDependencies({ productKey: 'support', adapters, records });
  const custom = inspectProductEngineDependencies({ productKey: 'custom', adapters, records });
  assert.equal(restaurant.ready, true);
  assert.deepEqual(inspectProductEngineDependencies({ productKey: 'restaurant', adapters, records }).missing, ['authorizeOwner']);
  assert.deepEqual(support.missing, ['authorizeStaff']);
  assert.deepEqual(custom.missing, ['authorizeOwner']);
});

test('missing shared record methods and unknown engine contracts fail closed', () => {
  const incompleteRecords = { ...records, transition: undefined };
  const result = inspectProductEngineDependencies({ productKey: 'media', adapters, records: incompleteRecords });
  assert.equal(result.ready, false);
  assert.deepEqual(result.missing, ['records.transition']);
  assert.deepEqual(
    inspectProductEngineDependencies({ productKey: 'unknown', adapters, records }).missing,
    ['known_product_engine_contract']
  );
});

test('adapter manifest stays in parity with every workflow adapter call site', () => {
  for (const [productKey, contract] of Object.entries(PRODUCT_ENGINE_DEPENDENCY_CONTRACTS)) {
    const source = fs.readFileSync(
      path.join(__dirname, '..', 'product-engine-workflows', productKey + '.js'),
      'utf8'
    );
    const called = [...new Set(
      [...source.matchAll(/\b(?:adapter|provider|catalog|restaurant|booking|services|media)\.([A-Za-z_$][\w$]*)\s*\(/g)]
        .map(match => match[1])
    )].sort();
    const declared = Object.values(contract.adapters || {}).flat().sort();
    assert.deepEqual(declared, called, productKey + ' adapter method manifest drifted from workflow calls');
    if (contract.resolvers?.includes('resolvePaymentWebhookContext')) {
      assert.match(source, /resolveWebhookContext/);
    }
    if (contract.authorizers?.includes('authorizeStaff')) assert.match(source, /authorizeStaff/);
    if (contract.authorizers?.includes('authorizeOwner')) {
      const authorizationSource = productKey === 'restaurant'
        ? fs.readFileSync(path.join(__dirname, '..', 'restaurant-catalog.js'), 'utf8')
        : source;
      assert.match(authorizationSource, /authorizeOwner/);
    }
  }
});

test('Store and Payments require atomic record transitions while unrelated engines do not', () => {
  const nonAtomicRecords = { ...records, transitionMany: undefined };
  const store = inspectProductEngineDependencies({ productKey: 'store', adapters, records: nonAtomicRecords });
  const payments = inspectProductEngineDependencies({ productKey: 'payments', adapters, records: nonAtomicRecords });
  const media = inspectProductEngineDependencies({ productKey: 'media', adapters, records: nonAtomicRecords });
  assert.deepEqual(store.missing, ['records.transitionMany']);
  assert.deepEqual(payments.missing, ['records.transitionMany']);
  assert.equal(media.ready, true);
});
