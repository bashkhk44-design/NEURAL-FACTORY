'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { listProductEngines } = require('../product-engine-registry');

const WORKFLOW_ACTIONS = Object.freeze({
  media: {
    customer: ['search_catalog', 'view_details', 'request_access', 'request_provider_options', 'approve_provider_option'],
    privileged: [],
    internal: []
  },
  topups: {
    customer: ['browse_offers', 'request_quote', 'confirm_order', 'track_order', 'request_refund'],
    privileged: [],
    internal: []
  },
  store: {
    customer: ['browse_products', 'view_cart', 'add_to_cart', 'remove_from_cart', 'request_checkout_quote', 'confirm_checkout', 'create_payment', 'cancel_order', 'track_order'],
    privileged: [],
    internal: []
  },
  restaurant: {
    customer: ['browse_menu', 'request_order_quote', 'confirm_order', 'track_order', 'cancel_order'],
    privileged: [],
    internal: []
  },
  booking: {
    customer: ['search_availability', 'request_reservation', 'confirm_reservation', 'reconcile_reservation', 'cancel_reservation'],
    privileged: [],
    internal: []
  },
  services: {
    customer: ['submit_request', 'request_quote', 'confirm_quote', 'track_request', 'accept_delivery'],
    privileged: [],
    internal: []
  },
  support: {
    customer: ['open_ticket', 'list_tickets', 'get_ticket', 'reply', 'escalate', 'close_ticket'],
    privileged: ['staff_reply'],
    internal: ['recover_initial_message']
  },
  payments: {
    customer: ['create_payment', 'reconcile_payment'],
    privileged: [],
    internal: ['process_webhook']
  },
  custom: {
    customer: ['submit_requirements', 'update_requirements', 'submit_specification'],
    privileged: ['approve_specification'],
    internal: []
  }
});

function sorted(values) {
  return [...values].sort();
}

test('all nine engine contracts classify every implemented workflow action exactly once', () => {
  const engines = listProductEngines();
  assert.equal(engines.length, 9);
  assert.deepEqual(sorted(engines.map(engine => engine.productKey)), sorted(Object.keys(WORKFLOW_ACTIONS)));

  for (const engine of engines) {
    const expected = WORKFLOW_ACTIONS[engine.productKey];
    assert.ok(Array.isArray(engine.customerActions) && engine.customerActions.length > 0,
      engine.productKey + ' must declare customer actions');
    assert.deepEqual(sorted(engine.customerActions), sorted(expected.customer),
      engine.productKey + ' customer action contract drifted');
    assert.deepEqual(sorted(engine.privilegedActions), sorted(expected.privileged),
      engine.productKey + ' privileged action contract drifted');
    assert.deepEqual(sorted(engine.internalActions), sorted(expected.internal),
      engine.productKey + ' internal action contract drifted');

    const workflowPath = path.join(__dirname, '..', 'product-engine-workflows', engine.productKey + '.js');
    const source = fs.readFileSync(workflowPath, 'utf8');
    const implemented = [...source.matchAll(/action\s*===\s*['"]([^'"]+)['"]/g)]
      .map(match => match[1]);
    const classified = [
      ...engine.customerActions,
      ...engine.privilegedActions,
      ...engine.internalActions
    ];
    assert.equal(new Set(classified).size, classified.length,
      engine.productKey + ' action classes must be disjoint');
    assert.deepEqual(sorted(classified), sorted(implemented),
      engine.productKey + ' workflow actions must be fully classified');
  }
});

test('customer action contracts exclude owner, staff, and internal-only operations', () => {
  const engines = listProductEngines();
  for (const engine of engines) {
    for (const action of [...engine.privilegedActions, ...engine.internalActions]) {
      assert.equal(engine.customerActions.includes(action), false,
        engine.productKey + ':' + action + ' must not be callable by customer dispatch');
    }
  }
});
