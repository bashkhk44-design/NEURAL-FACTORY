'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {createServicesWorkflow}=require('../product-engine-workflows/services');
const context={tenant:{clientId:'9',telegramUserId:'7001'},project:{id:'41'}};
function fixture(services={},clock=()=>Date.now()) {
 const rows=new Map();let next=1;
 const records={
  async findByIdempotencyKey(x){const r=[...rows.values()].find(v=>v.idempotency_key===x.idempotencyKey);if(r&&JSON.stringify(r.payload)!==JSON.stringify(x.payload))throw Error('Idempotency key was already used for a different request.');return r||null;},
  async create(x){const old=[...rows.values()].find(v=>v.idempotency_key===x.idempotencyKey);if(old)return{created:false,record:old};const record={id:String(next++),record_type:x.recordType,status:x.status,idempotency_key:x.idempotencyKey,payload:x.payload,result:x.result};rows.set(record.id,record);return{created:true,record};},
  async get({recordId}){return rows.get(String(recordId))||null;},
  async transition(x){const r=rows.get(String(x.recordId));if(!r||!x.fromStatuses.includes(r.status))throw Error('Invalid state transition.');r.status=x.toStatus;r.result=x.result;return r;}
 };
 return{workflow:createServicesWorkflow({records,services,clock}),rows};
}
async function submit(workflow){return workflow.handle({action:'submit_request',context,payload:{serviceId:'design',description:'Create a landing page',customerData:{pages:3},idempotencyKey:'service-request-01'}});}
const quote=()=>({amountMinor:15000,currency:'TRY',summary:'Three-page landing page',expiresAt:new Date(Date.now()+120000).toISOString()});
test('services fails closed when no approved adapter is configured',async()=>{const{workflow}=fixture();await assert.rejects(workflow.handle({action:'request_quote',context,payload:{requestId:'1'}}),/approved service provider/);});
test('request intake is idempotent and scoped to project records',async()=>{const{workflow,rows}=fixture();const a=await submit(workflow),b=await submit(workflow);assert.equal(a.created,true);assert.equal(b.created,false);assert.equal(rows.size,1);});
test('reusing idempotency key with different service details is rejected',async()=>{const{workflow}=fixture();await submit(workflow);await assert.rejects(workflow.handle({action:'submit_request',context,payload:{serviceId:'design',description:'Different work',customerData:{},idempotencyKey:'service-request-01'}}),/different request/);});
test('quote is validated and explicit confirmation is required',async()=>{const{workflow}=fixture({quoteService:async()=>quote(),submitService:async()=>({status:'accepted',providerReference:'job-1'})});const{request}=await submit(workflow);const quoted=await workflow.handle({action:'request_quote',context,payload:{requestId:request.id}});assert.equal(quoted.status,'quoted');await assert.rejects(workflow.handle({action:'confirm_quote',context,payload:{requestId:request.id,confirmed:false}}),/Explicit customer confirmation/);const accepted=await workflow.handle({action:'confirm_quote',context,payload:{requestId:request.id,confirmed:true}});assert.equal(accepted.status,'accepted');});
test('invalid quote is rejected and marked for reconciliation',async()=>{const{workflow,rows}=fixture({quoteService:async()=>({...quote(),amountMinor:-1})});const{request}=await submit(workflow);await assert.rejects(workflow.handle({action:'request_quote',context,payload:{requestId:request.id}}),/invalid or expired quote/);assert.equal(rows.get(request.id).status,'quote_reconciliation_required');});
test('ambiguous execution is reconciled without repeating submission',async()=>{let submits=0,lookups=0;const{workflow}=fixture({quoteService:async()=>quote(),submitService:async()=>{submits++;throw Error('timeout');},getServiceStatus:async()=>{lookups++;return{status:'delivered',delivery:'https://example.invalid/result'};}});const{request}=await submit(workflow);await workflow.handle({action:'request_quote',context,payload:{requestId:request.id}});await assert.rejects(workflow.handle({action:'confirm_quote',context,payload:{requestId:request.id,confirmed:true}}),/timeout/);const final=await workflow.handle({action:'track_request',context,payload:{requestId:request.id}});assert.equal(final.status,'delivered');assert.equal(submits,1);assert.equal(lookups,1);});
test('delivery completion requires explicit customer acceptance',async()=>{const{workflow}=fixture({quoteService:async()=>quote(),submitService:async()=>({status:'accepted'}),getServiceStatus:async()=>({status:'delivered',delivery:'work complete'})});const{request}=await submit(workflow);await workflow.handle({action:'request_quote',context,payload:{requestId:request.id}});await workflow.handle({action:'confirm_quote',context,payload:{requestId:request.id,confirmed:true}});await workflow.handle({action:'track_request',context,payload:{requestId:request.id}});await assert.rejects(workflow.handle({action:'accept_delivery',context,payload:{requestId:request.id,accepted:false}}),/Explicit customer acceptance/);const done=await workflow.handle({action:'accept_delivery',context,payload:{requestId:request.id,accepted:true}});assert.equal(done.status,'completed');});

test('service quote expiry uses the injected workflow clock for validation and confirmation',async()=>{
 let now=Date.parse('2026-11-24T10:00:00.000Z');
 const futureQuote={...quote(),expiresAt:new Date(now+60000).toISOString()};
 const{workflow}=fixture({quoteService:async()=>futureQuote,submitService:async()=>({status:'accepted'})},()=>now);
 const{request}=await submit(workflow);
 const quoted=await workflow.handle({action:'request_quote',context,payload:{requestId:request.id}});
 assert.equal(quoted.status,'quoted');
 now+=60001;
 await assert.rejects(workflow.handle({action:'confirm_quote',context,payload:{requestId:request.id,confirmed:true}}),/quote is missing, expired/);
});
