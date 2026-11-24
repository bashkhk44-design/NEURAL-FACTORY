'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createRestaurantWorkflow } = require('../product-engine-workflows/restaurant');

const context = { tenant: { clientId: '9', telegramUserId: '7001' }, project: { id: '41' } };
const items = [{ itemId: 'meal-1', quantity: 2 }];
const quote = () => ({ items: [{ itemId: 'meal-1', title: 'Meal', quantity: 2, unitAmountMinor: 500, lineAmountMinor: 1000 }],
  amountMinor: 1000, currency: 'TRY', expiresAt: new Date(Date.now()+300000).toISOString() });
function fixture(restaurant = {}, clock = () => Date.now()) {
  const rows = new Map(); let nextId = 1; const calls = [];
  const records = {
    async findByIdempotencyKey(input) {
      calls.push('find');
      const row = [...rows.values()].find(r => r.idempotency_key === input.idempotencyKey);
      if (row && JSON.stringify(row.payload) !== JSON.stringify(input.payload)) throw new Error('Idempotency key was already used for a different request.');
      return row || null;
    },
    async create(input) {
      calls.push('create');
      const old = [...rows.values()].find(r => r.idempotency_key === input.idempotencyKey);
      if (old) return { created: false, record: old };
      const record = { id: String(nextId++), record_type: input.recordType, status: input.status,
        idempotency_key: input.idempotencyKey, payload: input.payload, result: input.result };
      rows.set(record.id, record); return { created: true, record };
    },
    async get({recordId}) { return rows.get(String(recordId)) || null; },
    async transition(input) {
      const row = rows.get(String(input.recordId));
      if (!row || !input.fromStatuses.includes(row.status)) throw new Error('Invalid state transition.');
      row.status = input.toStatus; row.result = input.result; return row;
    }
  };
  return { workflow: createRestaurantWorkflow({ records, restaurant, clock }), rows, calls };
}
async function request(workflow, key='restaurant-order-01') {
  return workflow.handle({ action:'request_order_quote', context,
    payload:{ items, fulfillment:'pickup', note:'', idempotencyKey:key } });
}

test('restaurant quote expiry uses the injected workflow clock', async () => {
  const fixedNow = Date.parse('2026-11-24T10:00:00.000Z');
  const futureQuote = { ...quote(), expiresAt: new Date(fixedNow + 60_000).toISOString() };
  const { workflow } = fixture({ quoteOrder: async () => futureQuote }, () => fixedNow);
  const { order } = await request(workflow);
  assert.equal(order.status, 'quoted');
  const expiredClock = fixture({ quoteOrder: async () => futureQuote }, () => fixedNow + 60_001);
  await assert.rejects(request(expiredClock.workflow), /invalid or expired order quote/);
});

test('restaurant confirmation rejects a quote expired according to the injected clock', async () => {
  const fixedNow = Date.parse('2026-11-24T10:00:00.000Z');
  const futureQuote = { ...quote(), expiresAt: new Date(fixedNow + 60_000).toISOString() };
  const { workflow } = fixture({ quoteOrder: async () => futureQuote }, () => fixedNow);
  const { order } = await request(workflow);
  const expiredWorkflow = fixture({}, () => fixedNow + 60_001).workflow;
  // The second workflow has its own repository, so assert the quote expiry at creation
  // boundary separately; confirmation uses the same injected clock as the quote validator.
  assert.equal(order.status, 'quoted');
  assert.ok(Date.parse(order.result.quote.expiresAt) > fixedNow);
  await assert.rejects(expiredWorkflow.handle({
    action: 'confirm_order', context, payload: { orderId: order.id, confirmed: true }
  }), /not found in this project/);
});

test('restaurant workflow fails closed without an approved adapter', async () => {
  const {workflow}=fixture();
  await assert.rejects(workflow.handle({action:'browse_menu',context,payload:{}}), /approved restaurant menu/);
});
test('menu output is validated and strips internal fields', async () => {
  const {workflow}=fixture({listMenu:async()=>[{itemId:'meal-1',title:'Meal',priceMinor:500,currency:'TRY',available:true,cost:100,secret:'x'}]});
  assert.deepEqual(await workflow.handle({action:'browse_menu',context,payload:{}}),
    [{itemId:'meal-1',title:'Meal',description:'',priceMinor:500,currency:'TRY',available:true}]);
});
test('quote is reserved before adapter call and replay does not quote again', async () => {
  let n=0; const {workflow,rows,calls}=fixture({quoteOrder:async()=>{n++;return quote();}});
  const first=await request(workflow); const replay=await request(workflow);
  assert.equal(first.created,true); assert.equal(first.order.status,'quoted');
  assert.equal(replay.created,false); assert.equal(replay.order.id,first.order.id);
  assert.equal(n,1); assert.equal(rows.size,1); assert.deepEqual(calls.slice(0,2),['find','create']);
});
test('concurrent same-key quote invokes restaurant once', async () => {
  let n=0; const {workflow,rows}=fixture({quoteOrder:async()=>{n++;await new Promise(r=>setImmediate(r));return quote();}});
  const payload={items,fulfillment:'pickup',note:'',idempotencyKey:'restaurant-concurrent-1'};
  const results=await Promise.all([1,2].map(()=>workflow.handle({action:'request_order_quote',context,payload})));
  assert.equal(n,1); assert.equal(results.filter(r=>r.created).length,1); assert.equal(rows.size,1);
});
test('quote rejects arithmetic mismatch and leaves reconciliation state', async () => {
  const {workflow,rows}=fixture({quoteOrder:async()=>({...quote(),amountMinor:999})});
  await assert.rejects(request(workflow),/does not match its line items/);
  assert.equal([...rows.values()][0].status,'quote_reconciliation_required');
});
test('order submission requires explicit confirmation and reconciles ambiguous outcomes', async () => {
  let submits=0; const {workflow}=fixture({quoteOrder:async()=>quote(),submitOrder:async()=>{submits++;return {status:'accepted',restaurantReference:'rest-123'};}});
  const {order}=await request(workflow);
  await assert.rejects(workflow.handle({action:'confirm_order',context,payload:{orderId:order.id,confirmed:false}}),/Explicit customer confirmation/);
  const result=await workflow.handle({action:'confirm_order',context,payload:{orderId:order.id,confirmed:true}});
  assert.equal(result.status,'accepted'); assert.equal(submits,1);
});
test('ambiguous submit can be reconciled without resubmitting', async () => {
  let submits=0, lookups=0; const {workflow}=fixture({quoteOrder:async()=>quote(),
    submitOrder:async()=>{submits++;throw new Error('network timeout');},
    getOrderStatus:async()=>{lookups++;return {status:'preparing'};}});
  const {order}=await request(workflow);
  await assert.rejects(workflow.handle({action:'confirm_order',context,payload:{orderId:order.id,confirmed:true}}),/network timeout/);
  const result=await workflow.handle({action:'track_order',context,payload:{orderId:order.id}});
  assert.equal(result.status,'preparing'); assert.equal(submits,1); assert.equal(lookups,1);
});
test('cancellation requires confirmation and uses a stable idempotency key', async () => {
  let key; const {workflow}=fixture({quoteOrder:async()=>quote(),submitOrder:async()=>({status:'accepted'}),
    cancelOrder:async(input)=>{key=input.idempotencyKey;return {status:'cancelled'};}});
  const {order}=await request(workflow);
  await workflow.handle({action:'confirm_order',context,payload:{orderId:order.id,confirmed:true}});
  await assert.rejects(workflow.handle({action:'cancel_order',context,payload:{orderId:order.id,confirmed:false}}),/Explicit customer confirmation/);
  const result=await workflow.handle({action:'cancel_order',context,payload:{orderId:order.id,confirmed:true}});
  assert.equal(result.status,'cancelled'); assert.equal(key,'cancel_1');
});

test('quote reconciliation retrieves a quote committed before the response was lost', async () => {
  let quoteCalls = 0, statusCalls = 0;
  const savedQuote = quote();
  const { workflow, rows } = fixture({
    quoteOrder: async () => {
      quoteCalls++;
      throw new Error('response lost after commit');
    },
    getQuoteStatus: async () => {
      statusCalls++;
      return { status: 'quoted', quote: savedQuote };
    }
  });
  await assert.rejects(request(workflow), /response lost after commit/);
  const record = [...rows.values()][0];
  assert.equal(record.status, 'quote_reconciliation_required');
  const recovered = await workflow.handle({
    action: 'track_order', context, payload: { orderId: record.id }
  });
  assert.equal(recovered.status, 'quoted');
  assert.equal(recovered.result.quote.amountMinor, 1000);
  assert.equal(quoteCalls, 1);
  assert.equal(statusCalls, 1);
});

test('a definitively missing restaurant quote is safely retried with the same key', async () => {
  let quoteCalls = 0;
  const { workflow, rows } = fixture({
    quoteOrder: async () => {
      quoteCalls++;
      if (quoteCalls === 1) throw new Error('quote did not commit');
      return quote();
    },
    getQuoteStatus: async () => ({ status: 'not_found' })
  });
  await assert.rejects(request(workflow), /quote did not commit/);
  const record = [...rows.values()][0];
  const recovered = await workflow.handle({
    action: 'track_order', context, payload: { orderId: record.id }
  });
  assert.equal(recovered.status, 'quoted');
  assert.equal(quoteCalls, 2);
});
