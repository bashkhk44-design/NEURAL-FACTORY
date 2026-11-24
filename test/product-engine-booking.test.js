'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {createBookingWorkflow}=require('../product-engine-workflows/booking');
const context={tenant:{clientId:'9',telegramUserId:'7001'},project:{id:'41'}};
const slot={slotId:'slot-2027-01',startsAt:'2027-01-01T10:00:00Z',endsAt:'2027-01-01T10:30:00Z',currency:'TRY',amountMinor:25000};
function fixture(booking={},clock=()=>Date.now()) {
 const rows=new Map();let id=1;
 const records={
  async findByIdempotencyKey(x){const r=[...rows.values()].find(v=>v.idempotency_key===x.idempotencyKey);if(r&&JSON.stringify(r.payload)!==JSON.stringify(x.payload))throw Error('Idempotency key was already used for a different request.');return r||null;},
  async create(x){const old=[...rows.values()].find(v=>v.idempotency_key===x.idempotencyKey);if(old)return{created:false,record:old};const record={id:String(id++),record_type:x.recordType,status:x.status,idempotency_key:x.idempotencyKey,payload:x.payload,result:x.result};rows.set(record.id,record);return{created:true,record};},
  async get({recordId}){return rows.get(String(recordId))||null;},
  async transition(x){const r=rows.get(String(x.recordId));if(!r||!x.fromStatuses.includes(r.status))throw Error('Invalid state transition.');r.status=x.toStatus;r.result=x.result;return r;}
 };
 return{workflow:createBookingWorkflow({records,booking,clock}),rows};
}
async function request(workflow,key='booking-order-01'){return workflow.handle({action:'request_reservation',context,payload:{serviceId:'consultation',slotId:slot.slotId,customerNote:'',idempotencyKey:key}});}
test('booking fails closed without approved provider',async()=>{const{workflow}=fixture();await assert.rejects(workflow.handle({action:'search_availability',context,payload:{serviceId:'x',from:'2027-01-01T00:00:00Z',to:'2027-01-02T00:00:00Z'}}),/approved booking/);});
test('availability validates slots and bounds search range',async()=>{const{workflow}=fixture({searchAvailability:async()=>[slot]});const out=await workflow.handle({action:'search_availability',context,payload:{serviceId:'consultation',from:'2027-01-01T00:00:00Z',to:'2027-01-02T00:00:00Z'}});assert.deepEqual(out,[{...slot,startsAt:new Date(slot.startsAt).toISOString(),endsAt:new Date(slot.endsAt).toISOString()}]);await assert.rejects(workflow.handle({action:'search_availability',context,payload:{serviceId:'x',from:'2027-01-01',to:'2028-01-01'}}),/no longer than 93 days/);});
test('slot reservation is idempotent and reserves before provider call',async()=>{let calls=0;const{workflow,rows}=fixture({reserveSlot:async()=>{calls++;return{status:'held',holdReference:'hold-1',expiresAt:new Date(Date.now()+60000).toISOString()};}});const a=await request(workflow),b=await request(workflow);assert.equal(a.reservation.status,'held');assert.equal(b.created,false);assert.equal(calls,1);assert.equal(rows.size,1);});
test('concurrent duplicate request calls provider once in reservation repository contract',async()=>{let calls=0;const{workflow,rows}=fixture({reserveSlot:async()=>{calls++;await new Promise(r=>setImmediate(r));return{status:'held',holdReference:'hold-2',expiresAt:new Date(Date.now()+60000).toISOString()};}});const payload={serviceId:'consultation',slotId:slot.slotId,customerNote:'',idempotencyKey:'booking-concurrent-1'};const out=await Promise.all([1,2].map(()=>workflow.handle({action:'request_reservation',context,payload})));assert.equal(calls,1);assert.equal(rows.size,1);assert.equal(out.filter(x=>x.created).length,1);});
test('provider slot conflict is stored as unavailable',async()=>{const{workflow}=fixture({reserveSlot:async()=>({status:'unavailable'})});const out=await request(workflow);assert.equal(out.reservation.status,'slot_unavailable');});
test('confirmation requires explicit consent and reconciles timeout without blind repeat',async()=>{let confirms=0,lookups=0;const{workflow}=fixture({reserveSlot:async()=>({status:'held',holdReference:'hold-3',expiresAt:new Date(Date.now()+60000).toISOString()}),confirmHold:async()=>{confirms++;throw Error('timeout');},getReservationStatus:async()=>{lookups++;return{status:'confirmed'};}});const{reservation}=await request(workflow);await assert.rejects(workflow.handle({action:'confirm_reservation',context,payload:{reservationId:reservation.id,confirmed:false}}),/Explicit customer confirmation/);await assert.rejects(workflow.handle({action:'confirm_reservation',context,payload:{reservationId:reservation.id,confirmed:true}}),/timeout/);const final=await workflow.handle({action:'reconcile_reservation',context,payload:{reservationId:reservation.id}});assert.equal(final.status,'confirmed');assert.equal(confirms,1);assert.equal(lookups,1);});
test('cancellation requires confirmation and uses stable key',async()=>{let key;const{workflow}=fixture({reserveSlot:async()=>({status:'held',holdReference:'hold-4',expiresAt:new Date(Date.now()+60000).toISOString()}),cancelReservation:async(x)=>{key=x.idempotencyKey;return{status:'cancelled'};}});const{reservation}=await request(workflow);await assert.rejects(workflow.handle({action:'cancel_reservation',context,payload:{reservationId:reservation.id,confirmed:false}}),/Explicit customer confirmation/);const out=await workflow.handle({action:'cancel_reservation',context,payload:{reservationId:reservation.id,confirmed:true}});assert.equal(out.status,'cancelled');assert.equal(key,'cancel_1');});

test('booking hold expiry uses the injected workflow clock', async () => {
  let now = Date.parse('2026-11-24T10:00:00.000Z');
  const hold = {
    status: 'held',
    holdReference: 'hold-fixed',
    expiresAt: new Date(now + 60_000).toISOString()
  };
  const { workflow } = fixture({
    searchAvailability: async () => [slot],
    reserveSlot: async () => hold,
    confirmHold: async () => ({ status: 'confirmed', bookingReference: 'booking-fixed' }),
    getReservationStatus: async () => ({ status: 'held' }),
    cancelReservation: async () => ({ status: 'cancelled' })
  }, () => now);
  const requested = await workflow.handle({
    action: 'request_reservation', context,
    payload: { serviceId: 'consultation', slotId: 'slot-1', idempotencyKey: 'booking-clock-0001' }
  });
  assert.equal(requested.reservation.status, 'held');
  now += 60_001;
  await assert.rejects(workflow.handle({
    action: 'confirm_reservation', context,
    payload: { reservationId: requested.reservation.id, confirmed: true }
  }), /hold has expired/);
});
