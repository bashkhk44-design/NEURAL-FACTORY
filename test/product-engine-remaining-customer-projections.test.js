'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { projectCustomerOutput } = require('../product-engine-customer-projections');

function record(record_type, extra = {}) {
  return {
    id: '123',
    record_type,
    status: 'pending',
    created_at: '2026-11-29T10:00:00.000Z',
    updated_at: '2026-11-29T10:01:00.000Z',
    payload: {},
    result: {},
    client_id: 'private-client',
    project_id: 'private-project',
    bot_id: 'private-bot',
    idempotency_key: 'private-idempotency',
    ...extra
  };
}

const actions = [
  ['media','search_catalog'], ['media','view_details'],
  ['media','request_provider_options'], ['media','approve_provider_option'],
  ['topups','browse_offers'], ['topups','request_quote'], ['topups','confirm_order'],
  ['topups','track_order'], ['topups','request_refund'],
  ['store','browse_products'], ['store','add_to_cart'], ['store','remove_from_cart'],
  ['store','request_checkout_quote'], ['store','confirm_checkout'], ['store','cancel_order'],
  ['store','track_order'],
  ['restaurant','browse_menu'], ['restaurant','request_order_quote'],
  ['restaurant','confirm_order'], ['restaurant','track_order'], ['restaurant','cancel_order'],
  ['booking','request_reservation'], ['booking','confirm_reservation'],
  ['booking','reconcile_reservation'], ['booking','cancel_reservation'],
  ['services','submit_request'], ['services','request_quote'], ['services','confirm_quote'],
  ['services','track_request'], ['services','accept_delivery'],
  ['support','escalate'], ['support','close_ticket'],
  ['payments','reconcile_payment'],
  ['custom','submit_requirements'], ['custom','update_requirements'],
  ['custom','submit_specification']
];

function sample(product, action) {
  const key = product + '.' + action;
  if (key === 'media.search_catalog' || key === 'topups.browse_offers' ||
      key === 'store.browse_products' || key === 'restaurant.browse_menu') {
    if (key === 'media.search_catalog') return [{ itemId:'m1', title:'Title', kind:'movie', summary:'Summary', sourceId:'s1', accessType:'free', sourceName:'Source', secret:'x' }];
    if (key === 'topups.browse_offers') return [{ offerId:'o1', title:'Offer', amountMinor:100, currency:'USD', secret:'x' }];
    if (key === 'store.browse_products') return [{ productId:'p1', title:'Product', description:'Desc', priceMinor:100, currency:'USD', inStock:true, secret:'x' }];
    return [{ itemId:'r1', title:'Meal', description:'Desc', priceMinor:100, currency:'USD', available:true, secret:'x' }];
  }
  if (key === 'media.view_details') return { itemId:'m1', title:'Title', kind:'movie', summary:'Summary', sourceId:'s1', accessType:'free', sourceName:'Source', privateToken:'x' };
  if (key === 'store.add_to_cart' || key === 'store.remove_from_cart') {
    return { items:[{ productId:'p1', quantity:2, tenantId:'secret' }], revision:1, updatedAt:'2026-11-29T10:00:00.000Z', internal:'x' };
  }
  if (key === 'media.approve_provider_option') return {
    approved:true, providerBindingCreated:false,
    request:record('media_provider_request'), providerSecret:'x'
  };
  if (key === 'media.request_provider_options') return {
    created:true, request:record('media_provider_request'), rawProviderPayload:{secret:'x'}
  };
  const types = {
    topups:'topup_order', store:'store_order', restaurant:'restaurant_order',
    booking:'booking_reservation', services:'service_request',
    support:'support_ticket', payments:'payment', custom:'custom_project_request'
  };
  const type = types[product];
  const row = record(type, product === 'payments' ? {
    payload:{amountMinor:500,currency:'USD',providerReference:'secret'}
  } : {});
  if (key === 'topups.request_quote' || key === 'store.request_checkout_quote' ||
      key === 'restaurant.request_order_quote') return { created:true, order:row, pending:false, secret:'x' };
  if (key === 'booking.request_reservation') return { created:true, reservation:row, pending:false, secret:'x' };
  if (key === 'services.submit_request' || key === 'custom.submit_requirements') return { created:true, request:row, secret:'x' };
  return row;
}

test('all 36 remaining customer actions have explicit fail-closed output projections', () => {
  assert.equal(actions.length, 36);
  for (const [product, action] of actions) {
    const result = projectCustomerOutput(product, action, sample(product, action));
    assert.notEqual(result, null, product + '.' + action + ' must be projected');
    const serialized = JSON.stringify(result);
    for (const forbidden of ['private-client','private-project','private-bot','private-idempotency','providerReference','tenantId','providerSecret','rawProviderPayload']) {
      assert.equal(serialized.includes(forbidden), false, product + '.' + action + ' leaked ' + forbidden);
    }
  }
});

test('persisted record projections reject mismatched record types and malformed identities', () => {
  assert.throws(() => projectCustomerOutput('topups','track_order', record('store_order')), /invalid/);
  assert.throws(() => projectCustomerOutput('services','track_request', record('service_request',{ id:'bad id' })), /invalid/);
});

test('catalog projections reject malformed money, currency and availability fields', () => {
  assert.throws(() => projectCustomerOutput('topups','browse_offers', [{ offerId:'o1', title:'Offer', amountMinor:-1, currency:'USD' }]), /amount/);
  assert.throws(() => projectCustomerOutput('store','browse_products', [{ productId:'p1', title:'Product', priceMinor:10, currency:'US', inStock:true }]), /currency/);
  assert.throws(() => projectCustomerOutput('restaurant','browse_menu', [{ itemId:'r1', title:'Meal', available:'yes' }]), /availability/);
});
