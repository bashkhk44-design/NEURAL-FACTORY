'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {createMediaWorkflow}=require('../product-engine-workflows/media');
const context={tenant:{clientId:'9',telegramUserId:'7001'},actor:{telegramUserId:'7001'},project:{id:'41'}};
const source={sourceId:'licensed-1',name:'Authorized Catalog',status:'approved',rightsBasis:'licensed',
 rightsReference:'license-contract-2026',allowedTerritories:['TR'],validFrom:'2026-01-01T00:00:00Z',validUntil:'2027-01-01T00:00:00Z'};
function fixture({rows=[],resolved,detail,providerDirectory=null}={}) {
 const store=new Map();let id=1;
 const records={
  async findByIdempotencyKey(x){return [...store.values()].find(r=>r.idempotency_key===x.idempotencyKey)||null;},
  async create(x){const record={id:String(id++),record_type:x.recordType,product_key:x.productKey,project_id:context.project.id,client_id:context.tenant.clientId,status:x.status,idempotency_key:x.idempotencyKey,payload:x.payload,result:x.result};store.set(record.id,record);return{created:true,record};},
  async get(x){return store.get(String(x.recordId))||null;},
  async transition(x){const r=store.get(String(x.recordId));if(!r||!x.fromStatuses.includes(r.status))throw Error('Invalid state transition');r.status=x.toStatus;r.result=x.result;return r;}
 };
 return {workflow:createMediaWorkflow({records,media:{searchCatalog:async()=>rows,getCatalogItem:async({itemId})=>detail||rows.find(row=>row.itemId===itemId)||null,resolveAuthorizedAsset:async()=>resolved},providerDirectory,clock:()=>Date.parse('2026-06-01T00:00:00Z')}),store};
}
const item={itemId:'movie-1',title:'Example Film',kind:'movie',sourceId:'licensed-1',source,accessType:'free',accessUrl:'https://catalog.example/watch/movie-1'};
test('search only returns items with approved, current territorial rights',async()=>{const{workflow}=fixture({rows:[item,{...item,itemId:'bad',source:{...source,status:'pending'}},{...item,itemId:'wrong-territory',source:{...source,allowedTerritories:['US']}}]});const rows=await workflow.handle({action:'search_catalog',context,payload:{query:'film',territory:'TR'}});assert.deepEqual(rows.map(x=>x.itemId),['movie-1']);assert.equal('accessUrl' in rows[0],false);});
test('bounds query and requires valid territory',async()=>{const{workflow}=fixture();await assert.rejects(workflow.handle({action:'search_catalog',context,payload:{query:'x'.repeat(121),territory:'TR'}}),/search query is invalid/);await assert.rejects(workflow.handle({action:'search_catalog',context,payload:{query:'film',territory:'TUR'}}),/Territory is invalid/);});
test('requires explicit confirmation and rejects unsafe access URL',async()=>{const{workflow}=fixture({resolved:{itemId:'movie-1',source,accessUrl:'http://unsafe.example',expiresAt:'2026-06-02T00:00:00Z'}});const payload={itemId:'movie-1',sourceId:'licensed-1',territory:'TR',idempotencyKey:'media-access-0001'};await assert.rejects(workflow.handle({action:'request_access',context,payload}),/Explicit customer confirmation/);await assert.rejects(workflow.handle({action:'request_access',context,payload:{...payload,confirmed:true}}),/HTTPS/);});
test('creates scoped access record only after rights and identity checks',async()=>{const{workflow,store}=fixture({resolved:{itemId:'movie-1',source,accessUrl:'https://catalog.example/watch/movie-1',expiresAt:'2026-06-02T00:00:00Z'}});const result=await workflow.handle({action:'request_access',context,payload:{itemId:'movie-1',sourceId:'licensed-1',territory:'TR',idempotencyKey:'media-access-0001',confirmed:true}});assert.equal(result.access.status,'authorized');assert.equal(result.access.result.sourceRightsReference,'license-contract-2026');assert.equal(store.size,1);});
test('rejects unrestricted empty territory lists and missing or expired access expiry',async()=>{const{workflow}=fixture({rows:[{...item,itemId:'unscoped',source:{...source,allowedTerritories:[]}}],resolved:{itemId:'movie-1',source,accessUrl:'https://catalog.example/watch/movie-1'}});const rows=await workflow.handle({action:'search_catalog',context,payload:{query:'film',territory:'TR'}});assert.equal(rows.length,0);const payload={itemId:'movie-1',sourceId:'licensed-1',territory:'TR',idempotencyKey:'media-access-0001',confirmed:true};await assert.rejects(workflow.handle({action:'request_access',context,payload}),/expiry must be a valid future timestamp/);});
test('rejects an already-expired access URL during authorization',async()=>{const{workflow}=fixture({resolved:{itemId:'movie-1',source,accessUrl:'https://catalog.example/watch/movie-1',expiresAt:'2026-05-31T23:59:59Z'}});await assert.rejects(workflow.handle({action:'request_access',context,payload:{itemId:'movie-1',sourceId:'licensed-1',territory:'TR',idempotencyKey:'media-access-0001',confirmed:true}}),/expiry must be a valid future timestamp/);});
test('fails closed when source rights are missing or item identity differs',async()=>{const{workflow}=fixture({resolved:{itemId:'other-item',source:{...source,rightsReference:''},accessUrl:'https://catalog.example/watch/movie-1',expiresAt:'2026-06-02T00:00:00Z'}});await assert.rejects(workflow.handle({action:'request_access',context,payload:{itemId:'movie-1',sourceId:'licensed-1',territory:'TR',idempotencyKey:'media-access-0001',confirmed:true}}),/rights or item identity/);});

test('view_details returns only the selected tenant-authorized catalog details',async()=>{
 const detail={itemId:'movie-1',title:'Example Film',kind:'movie',summary:'A licensed film',sourceId:'licensed-1',sourceName:'Authorized Catalog',accessType:'free',source:{...source,name:'Authorized Catalog'}};
 const{workflow}=fixture({detail});
 const result=await workflow.handle({action:'view_details',context,payload:{itemId:'movie-1',territory:'TR'}});
 const expected={...detail};
 delete expected.source;
 assert.deepEqual(result,expected);
 assert.equal('accessUrl' in result,false);
 const denied=fixture({detail:{...detail,source:{...detail.source,status:'pending'}}});
 await assert.rejects(denied.workflow.handle({action:'view_details',context,payload:{itemId:'movie-1',territory:'TR'}}),/unavailable under current approved territorial rights/);
});

test('paid media access is blocked until verified payment is implemented',async()=>{
 const{workflow,store}=fixture({resolved:{itemId:'movie-1',source,accessUrl:'https://catalog.example/watch/movie-1',expiresAt:'2026-06-02T00:00:00Z',accessType:'paid'}});
 await assert.rejects(workflow.handle({action:'request_access',context,payload:{itemId:'movie-1',sourceId:'licensed-1',territory:'TR',idempotencyKey:'media-access-0002',confirmed:true}}),/requires verified payment/);
 assert.equal(store.size,1);
 assert.equal([...store.values()][0].status,'authorization_failed');
});

test('media access notification sends only a valid, unexpired HTTPS URL to the customer',()=>{
 const {formatProductEngineResultNotification}=require('../product-engine-result-notification-format');
 const record={id:'91'};
 const event={productKey:'media',action:'request_access',correlationId:'tg:1:2'};
 const valid=formatProductEngineResultNotification({
  result:{created:true,access:{id:'91',status:'authorized',result:{accessType:'free',accessUrl:'https://cdn.example.test/temporary-token',expiresAt:'2099-01-01T00:00:00.000Z',sourceRightsReference:'private-rights'}}},
  record,event
 });
 assert.equal(valid.payload.status,'succeeded');
 assert.match(valid.payload.message,/https:\/\/cdn\.example\.test\/temporary-token/);
 const invalid=formatProductEngineResultNotification({
  result:{created:true,access:{id:'91',status:'authorized',result:{accessType:'paid',accessUrl:'https://cdn.example.test/paid',expiresAt:'2099-01-01T00:00:00.000Z',sourceRightsReference:'private-rights'}}},
  record,event
 });
 assert.equal(invalid.payload.status,'failed');
 assert.doesNotMatch(invalid.payload.message,/https:\/\//);
});

test('provider discovery presents validated cost options and requires explicit customer approval before binding',async()=>{
 const providerDirectory={discoverOptions:async()=>[
  {optionId:'option-a',providerId:'provider-a',providerName:'Provider A',capability:'transcoding',amountMinor:1250,currency:'USD',priceUnit:'per-job',expiresAt:'2026-06-02T00:00:00Z',limitations:['No batch jobs']}
 ]};
 const {workflow,store}=fixture({providerDirectory});
 const payload={capability:'transcoding',territory:'TR',requirements:'1080p output',idempotencyKey:'media-provider-0001'};
 const found=await workflow.handle({action:'request_provider_options',context,payload});
 assert.equal(found.created,true);
 assert.equal(found.request.status,'options_presented');
 assert.equal(found.request.result.options[0].amountMinor,1250);
 assert.equal(found.request.result.options[0].currency,'USD');
 assert.equal(found.request.result.options[0].priceUnit,'per-job');
 await assert.rejects(workflow.handle({action:'approve_provider_option',context,payload:{requestId:found.request.id,optionId:'option-a'}}),/Explicit customer approval/);
 const approved=await workflow.handle({action:'approve_provider_option',context,payload:{requestId:found.request.id,optionId:'option-a',confirmed:true}});
 assert.equal(approved.approved,true);
 assert.equal(approved.providerBindingCreated,false);
 assert.equal(approved.request.status,'customer_approved');
 assert.equal(store.size,1);
});
test('provider discovery fails closed when no optional provider directory is configured',async()=>{
 const {workflow}=fixture();
 await assert.rejects(workflow.handle({action:'request_provider_options',context,payload:{capability:'transcoding',territory:'TR',idempotencyKey:'media-provider-0002'}}),/no external provider has been selected or connected/);
});

test('provider discovery can be retried after a recorded provider failure using the same idempotency key',async()=>{
 let calls=0;
 const providerDirectory={discoverOptions:async()=> {
  calls++;
  if(calls===1) throw new Error('directory temporarily unavailable');
  return [{optionId:'option-b',providerId:'provider-b',providerName:'Provider B',capability:'subtitles',amountMinor:0,currency:'USD',priceUnit:'per-title',expiresAt:'2026-06-02T00:00:00Z'}];
 }};
 const {workflow,store}=fixture({providerDirectory});
 const payload={capability:'subtitles',territory:'TR',idempotencyKey:'media-provider-retry-01'};
 await assert.rejects(workflow.handle({action:'request_provider_options',context,payload}),/directory temporarily unavailable/);
 const failed=[...store.values()][0];
 assert.equal(failed.status,'discovery_failed');
 const retried=await workflow.handle({action:'request_provider_options',context,payload});
 assert.equal(retried.created,true);
 assert.equal(retried.request.status,'options_presented');
 assert.equal(calls,2);
});

test('provider discovery rejects expired or malformed cost options before presenting them',async()=>{
 const providerDirectory={discoverOptions:async()=>[
  {optionId:'expired',providerId:'provider-a',providerName:'Provider A',capability:'transcoding',amountMinor:100,currency:'USD',priceUnit:'per-job',expiresAt:'2026-05-31T23:59:59Z'}
 ]};
 const {workflow,store}=fixture({providerDirectory});
 await assert.rejects(workflow.handle({action:'request_provider_options',context,payload:{capability:'transcoding',territory:'TR',idempotencyKey:'media-provider-expired-01'}}),/invalid or expired provider quote/);
 assert.equal([...store.values()][0].status,'discovery_failed');
});

test('provider options can only be approved by the requesting Telegram customer',async()=>{
 const providerDirectory={discoverOptions:async()=>[
  {optionId:'owner-only',providerId:'provider-a',providerName:'Provider A',capability:'transcoding',amountMinor:100,currency:'USD',priceUnit:'per-job',expiresAt:'2026-06-02T00:00:00Z'}
 ]};
 const {workflow}=fixture({providerDirectory});
 const found=await workflow.handle({action:'request_provider_options',context,payload:{capability:'transcoding',territory:'TR',idempotencyKey:'media-provider-owner-01'}});
 const otherActorContext={...context,actor:{telegramUserId:'7002'}};
 await assert.rejects(workflow.handle({action:'approve_provider_option',context:otherActorContext,payload:{requestId:found.request.id,optionId:'owner-only',confirmed:true}}),/Only the customer who requested/);
 const approved=await workflow.handle({action:'approve_provider_option',context,payload:{requestId:found.request.id,optionId:'owner-only',confirmed:true}});
 assert.equal(approved.request.status,'customer_approved');
});
