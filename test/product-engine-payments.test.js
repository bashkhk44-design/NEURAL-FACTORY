'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {createPaymentsWorkflow}=require('../product-engine-workflows/payments');
const context={tenant:{clientId:'9',telegramUserId:'7001'},project:{id:'41'}};
function fixture({provider={},resolver,failTransitionMany=false}={}) {
 const rows=new Map();let next=1;const batchCalls=[];
 const records={
  async findByIdempotencyKey(x){const r=[...rows.values()].find(v=>v.product_key===x.productKey&&v.record_type===x.recordType&&v.project_id===x.context.project.id&&v.client_id===x.context.tenant.clientId&&v.idempotency_key===x.idempotencyKey);if(r&&JSON.stringify(r.payload)!==JSON.stringify(x.payload))throw Error('Idempotency key was already used for a different request.');return r||null;},
  async create(x){const old=[...rows.values()].find(v=>v.product_key===x.productKey&&v.record_type===x.recordType&&v.project_id===x.context.project.id&&v.client_id===x.context.tenant.clientId&&v.idempotency_key===x.idempotencyKey);if(old)return{created:false,record:old};const record={id:String(next++),product_key:x.productKey,project_id:x.context.project.id,client_id:x.context.tenant.clientId,record_type:x.recordType,status:x.status,idempotency_key:x.idempotencyKey,payload:x.payload,result:x.result};rows.set(record.id,record);return{created:true,record};},
  async get({recordId,productKey,context:c}){const r=rows.get(String(recordId));return r&&r.product_key===productKey&&r.project_id===c.project.id&&r.client_id===c.tenant.clientId?r:null;},
  async list({context:c,productKey,recordType,limit}){return[...rows.values()].filter(r=>r.product_key===productKey&&r.record_type===recordType&&r.project_id===c.project.id&&r.client_id===c.tenant.clientId).slice(0,limit);},
  async transition(x){const r=rows.get(String(x.recordId));if(!r||r.project_id!==x.context.project.id||r.client_id!==x.context.tenant.clientId||!x.fromStatuses.includes(r.status))throw Error('Invalid state transition.');r.status=x.toStatus;r.result=x.result;return r;},async transitionMany(x){
   batchCalls.push(x);
   if(failTransitionMany)throw Error('atomic settlement transaction failed');
   const selected=x.transitions.map(t=>({transition:t,record:rows.get(String(t.recordId))}));
   if(selected.some(({transition:t,record:r})=>!r||r.project_id!==x.context.project.id||r.client_id!==x.context.tenant.clientId||r.product_key!==t.productKey||!t.fromStatuses.includes(r.status)))throw Error('Invalid atomic state transition.');
   for(const {transition:t,record:r} of selected){r.status=t.toStatus;r.result=t.result;}
   return selected.map(({record})=>record);
  }
 };
 return{workflow:createPaymentsWorkflow({records,provider,resolveWebhookContext:resolver}),rows,batchCalls,records};
}
const createPayload={amountMinor:12500,currency:'TRY',description:'Order #42',idempotencyKey:'payment-create-0001'};
test('payment description and customer reference reject credential-like text before record creation',async()=>{
 const{workflow,rows}=fixture({provider:{createPayment:async()=>({status:'pending',providerReference:'safe-ref'}),getPaymentStatus:async()=>({status:'pending'})}});
 await assert.rejects(workflow.handle({action:'create_payment',context,payload:{...createPayload,description:'Bearer abc.def.ghi'}}),/must not contain credentials or secrets/);
 await assert.rejects(workflow.handle({action:'create_payment',context,payload:{...createPayload,reference:'api_key=sk_live_12345678901234567890'}}),/must not contain credentials or secrets/);
 assert.equal(rows.size,0);
});
test('provider credential-like references are rejected before being persisted',async()=>{
 const{workflow,rows}=fixture({provider:{createPayment:async()=>({status:'pending',providerReference:'Bearer abc.def.ghi'}),getPaymentStatus:async()=>({status:'pending'})}});
 await assert.rejects(workflow.handle({action:'create_payment',context,payload:createPayload}),/must not contain credentials or secrets/);
 const record=[...rows.values()][0];
 assert.equal(record.status,'creation_reconciliation_required');
 assert.equal(JSON.stringify(record.result).includes('abc.def.ghi'),false);
});
test('payment creation fails closed without provider',async()=>{const{workflow}=fixture();await assert.rejects(workflow.handle({action:'create_payment',context,payload:createPayload}),/approved payment provider/);});
test('payment intent uses idempotency and provider reference',async()=>{let calls=0;const{workflow,rows}=fixture({provider:{createPayment:async()=>{calls++;return{status:'pending',providerReference:'provider-42',checkoutUrl:'https://pay.example/42'};},getPaymentStatus:async()=>({status:'pending'})}});const a=await workflow.handle({action:'create_payment',context,payload:createPayload});const b=await workflow.handle({action:'create_payment',context,payload:createPayload});assert.equal(a.payment.status,'pending');assert.equal(b.created,false);assert.equal(calls,1);assert.equal(rows.size,1);});
test('rejects invalid money and non-HTTPS checkout URLs',async()=>{const{workflow}=fixture({provider:{createPayment:async()=>({status:'pending',providerReference:'ref',checkoutUrl:'http://bad.example'}),getPaymentStatus:async()=>({status:'pending'})}});await assert.rejects(workflow.handle({action:'create_payment',context,payload:{...createPayload,amountMinor:0}}),/amount or currency is invalid/);await assert.rejects(workflow.handle({action:'create_payment',context,payload:createPayload}),/must use HTTPS/);});
test('ambiguous creation is reconciled without blind second create',async()=>{let creates=0;const{workflow,rows}=fixture({provider:{createPayment:async()=>{creates++;throw Error('timeout');},getPaymentStatus:async()=>({status:'pending',providerReference:'provider-42'})}});await assert.rejects(workflow.handle({action:'create_payment',context,payload:createPayload}),/timeout/);const record=[...rows.values()][0];assert.equal(record.status,'creation_reconciliation_required');const recovered=await workflow.handle({action:'reconcile_payment',context,payload:{paymentId:record.id}});assert.equal(recovered.status,'pending');assert.equal(recovered.result.providerReference,'provider-42');assert.equal(creates,1);});
test('webhook requires provider signature verification and trusted tenant resolver',async()=>{const{workflow}=fixture({provider:{verifyWebhook:async()=>({verified:false})},resolver:async()=>{throw Error('resolver must not run for an invalid signature');}});await assert.rejects(workflow.handle({action:'process_webhook',payload:{rawBody:'{}',headers:{}}}),/signature or event type is invalid/);});
test('verified webhook atomically settles payment and applies event before deduplicating replay',async()=>{let verify=0;const event={verified:true,eventId:'evt_00000042',type:'payment.succeeded',providerReference:'provider-42',amountMinor:12500,currency:'TRY'};const{workflow,rows,batchCalls}=fixture({provider:{createPayment:async()=>({status:'pending',providerReference:'provider-42'}),getPaymentStatus:async()=>({status:'pending'}),verifyWebhook:async()=>{verify++;return event;}},resolver:async()=>({context,paymentId:'1'})});const made=await workflow.handle({action:'create_payment',context,payload:createPayload});const webhook={action:'process_webhook',payload:{rawBody:'signed',headers:{'provider-signature':'ok'}}};const first=await workflow.handle(webhook);const second=await workflow.handle(webhook);assert.equal(first.payment.status,'succeeded');assert.equal(second.duplicate,true);assert.equal(verify,2);assert.equal([...rows.values()].filter(r=>r.record_type==='payment_event').length,1);assert.equal(made.payment.result.providerReference,'provider-42');assert.equal(batchCalls.length,1);assert.deepEqual(batchCalls[0].transitions.map(t=>[t.productKey,t.recordId,t.toStatus]),[['payments','1','succeeded'],['payments','2','applied']]);});
test('rejects mismatched settlement amount and currency',async()=>{const event={verified:true,eventId:'evt_00000043',type:'payment.succeeded',providerReference:'provider-42',amountMinor:999,currency:'TRY'};const{workflow}=fixture({provider:{createPayment:async()=>({status:'pending',providerReference:'provider-42'}),getPaymentStatus:async()=>({status:'pending'}),verifyWebhook:async()=>event},resolver:async()=>({context,paymentId:'1'})});await workflow.handle({action:'create_payment',context,payload:createPayload});await assert.rejects(workflow.handle({action:'process_webhook',payload:{rawBody:'signed',headers:{}}}),/does not match/);});

test('payment webhook leaves payment pending when atomic settlement fails',async()=>{const event={verified:true,eventId:'evt_00000044',type:'payment.succeeded',providerReference:'provider-42',amountMinor:12500,currency:'TRY'};const{workflow,rows,batchCalls}=fixture({failTransitionMany:true,provider:{createPayment:async()=>({status:'pending',providerReference:'provider-42'}),getPaymentStatus:async()=>({status:'pending'}),verifyWebhook:async()=>event},resolver:async()=>({context,paymentId:'1'})});await workflow.handle({action:'create_payment',context,payload:createPayload});await assert.rejects(workflow.handle({action:'process_webhook',payload:{rawBody:'signed',headers:{}}}),/atomic settlement transaction failed/);assert.equal(rows.get('1').status,'pending');assert.equal([...rows.values()].find(r=>r.record_type==='payment_event').status,'received');assert.equal(batchCalls.length,1);});

async function createAwaitingStoreOrder(records, overrides = {}) {
 const result = await records.create({
  context, productKey: 'store', recordType: 'store_order', status: 'awaiting_payment',
  idempotencyKey: 'store-order-0001',
  payload: { items: [{ productId: 'sku-1', quantity: 1 }] },
  result: { quote: { amountMinor: 12500, currency: 'TRY' }, reservationReference: 'stock-res-1' },
  ...overrides
 });
 return result.record;
}

test('linked payment derives authority from exact tenant-owned store quote and locks one payment attempt',async()=>{
 let providerCalls=0;
 let providerRequest;
 const{workflow,records,rows,batchCalls}=fixture({provider:{
  createPayment:async input=>{providerCalls++;providerRequest=input;return{status:'pending',providerReference:'store-provider-1'};},
  getPaymentStatus:async()=>({status:'pending'})
 }});
 const order=await createAwaitingStoreOrder(records);
 const payload={...createPayload,storeOrderId:String(order.id)};
 const first=await workflow.handle({action:'create_payment',context,payload});
 const replay=await workflow.handle({action:'create_payment',context,payload});
 assert.equal(first.payment.status,'pending');
 assert.equal(first.payment.payload.storeOrderId,String(order.id));
 assert.equal(replay.created,false);
 assert.equal(providerCalls,1);
 assert.equal(rows.get(String(order.id)).status,'payment_pending');
 assert.equal(rows.get(String(order.id)).result.paymentId,String(first.payment.id));
 assert.equal(batchCalls.length,1);
 assert.equal(providerRequest.metadata.paymentId,String(first.payment.id));
});

test('linked payment rejects mismatched amount or currency before contacting provider',async()=>{
 let providerCalls=0;
 const{workflow,records,rows}=fixture({provider:{
  createPayment:async()=>{providerCalls++;return{status:'pending',providerReference:'should-not-run'};},
  getPaymentStatus:async()=>({status:'pending'})
 }});
 const order=await createAwaitingStoreOrder(records);
 await assert.rejects(workflow.handle({action:'create_payment',context,payload:{
  ...createPayload,amountMinor:12000,storeOrderId:String(order.id)
 }}),/does not match the payment request/);
 assert.equal(providerCalls,0);
 assert.equal(rows.get(String(order.id)).status,'awaiting_payment');
 assert.equal(rows.size,1);
});

test('verified store payment webhook atomically marks payment, order and event settled',async()=>{
 const event={verified:true,eventId:'evt_store_paid_01',type:'payment.succeeded',providerReference:'store-provider-1',amountMinor:12500,currency:'TRY'};
 const{workflow,records,rows,batchCalls}=fixture({provider:{
  createPayment:async()=>({status:'pending',providerReference:'store-provider-1'}),
  getPaymentStatus:async()=>({status:'pending'}),
  verifyWebhook:async()=>event
 },resolver:async()=>({context,paymentId:'2'})});
 const order=await createAwaitingStoreOrder(records);
 const made=await workflow.handle({action:'create_payment',context,payload:{...createPayload,storeOrderId:String(order.id)}});
 const result=await workflow.handle({action:'process_webhook',payload:{rawBody:'signed',headers:{}}});
 assert.equal(result.payment.status,'succeeded');
 assert.equal(rows.get(String(order.id)).status,'paid');
 assert.equal(rows.get(String(order.id)).result.paymentId,String(made.payment.id));
 assert.equal([...rows.values()].find(r=>r.record_type==='payment_event').status,'applied');
 assert.equal(batchCalls.length,2);
 assert.deepEqual(batchCalls[1].transitions.map(t=>[t.productKey,t.toStatus]).sort(),[
  ['payments','applied'],['payments','succeeded'],['store','paid']
 ]);
});

test('verified failed payment leaves order unpaid and cancellable',async()=>{
 const event={verified:true,eventId:'evt_store_failed_01',type:'payment.failed',providerReference:'store-provider-1',amountMinor:12500,currency:'TRY'};
 const{workflow,records,rows}=fixture({provider:{
  createPayment:async()=>({status:'pending',providerReference:'store-provider-1'}),
  getPaymentStatus:async()=>({status:'pending'}),
  verifyWebhook:async()=>event
 },resolver:async()=>({context,paymentId:'2'})});
 const order=await createAwaitingStoreOrder(records);
 await workflow.handle({action:'create_payment',context,payload:{...createPayload,storeOrderId:String(order.id)}});
 const result=await workflow.handle({action:'process_webhook',payload:{rawBody:'signed',headers:{}}});
 assert.equal(result.payment.status,'failed');
 assert.equal(rows.get(String(order.id)).status,'payment_failed');
});

test('payment reconciliation settles the linked store order in the same transaction',async()=>{
 const{workflow,records,rows,batchCalls}=fixture({provider:{
  createPayment:async()=>({status:'pending',providerReference:'store-provider-1'}),
  getPaymentStatus:async()=>({status:'succeeded',providerReference:'store-provider-1'})
 }});
 const order=await createAwaitingStoreOrder(records);
 const made=await workflow.handle({action:'create_payment',context,payload:{...createPayload,storeOrderId:String(order.id)}});
 const reconciled=await workflow.handle({action:'reconcile_payment',context,payload:{paymentId:made.payment.id}});
 assert.equal(reconciled.status,'succeeded');
 assert.equal(rows.get(String(order.id)).status,'paid');
 assert.equal(batchCalls.length,2);
 assert.deepEqual(batchCalls[1].transitions.map(t=>[t.productKey,t.toStatus]).sort(),[
  ['payments','succeeded'],['store','paid']
 ]);
});

test('linked payment cannot use a store order from another project or tenant',async()=>{
 const{workflow}=fixture({provider:{
  createPayment:async()=>({status:'pending',providerReference:'never'}),
  getPaymentStatus:async()=>({status:'pending'})
 }});
 const foreignContext={tenant:{clientId:'10',telegramUserId:'8001'},project:{id:'42'}};
 await assert.rejects(workflow.handle({action:'create_payment',context:foreignContext,payload:{
  ...createPayload,storeOrderId:'999'
 }}),/Linked store order was not found/);
});

test('accepts a verified webhook that arrives before provider createPayment returns',async()=>{
 const event={verified:true,eventId:'evt_early_store_paid_01',type:'payment.succeeded',paymentId:'2',providerReference:'store-provider-early',amountMinor:12500,currency:'TRY'};
 let workflow;
 const fixtureResult=fixture({provider:{
  createPayment:async()=> {
   await workflow.handle({action:'process_webhook',payload:{rawBody:'signed-early',headers:{}}});
   return {status:'pending',providerReference:'store-provider-early'};
  },
  getPaymentStatus:async()=>({status:'pending',providerReference:'store-provider-early'}),
  verifyWebhook:async()=>event
 },resolver:async input=>{assert.equal(input.paymentId,'2');return{context,paymentId:'2'};}});
 workflow=fixtureResult.workflow;
 const order=await createAwaitingStoreOrder(fixtureResult.records);
 const created=await workflow.handle({action:'create_payment',context,payload:{
  ...createPayload,storeOrderId:String(order.id)
 }});
 assert.equal(created.payment.status,'succeeded');
 assert.equal(fixtureResult.rows.get(String(order.id)).status,'paid');
 assert.equal([...fixtureResult.rows.values()].find(r=>r.record_type==='payment_event').status,'applied');
});
