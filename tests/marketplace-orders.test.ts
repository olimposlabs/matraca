import { randomUUID } from 'node:crypto';
import { afterAll,beforeAll,describe,expect,it } from 'vitest';
import { createMarketplaceOrderFixture,ownOrders,orders } from './marketplace-order-fixture.js';
import { allServices,completeOffer } from './mentor-offer-fixture.js';
import type { MarketplaceOrder,CheckoutConfirm } from '../server/marketplace-order-contract.js';

describe('AV09 order source and immutable checkout',()=>{
 let f:Awaited<ReturnType<typeof createMarketplaceOrderFixture>>;
 beforeAll(async()=>{f=await createMarketplaceOrderFixture();});afterAll(async()=>{await f?.close();});
 it.each(allServices)('previews and freezes %s without financial or media access',async service=>{
   const {customer,mentor}=await f.setup(),offer=await f.offer(mentor,service),source={kind:'offer' as const,offerId:offer.id,offerVersion:1};
   const pre=await f.preview(customer,source);
   expect(pre).toMatchObject({source,checkoutExpiresAt:null,simulated:true,finance:{grossCents:10000,commissionBps:1000,commissionCents:1000,mentorCents:9000}});
   expect((await f.db.query('SELECT 1 FROM marketplace_orders WHERE org_id=$1',[customer.orgId])).rowCount).toBe(0);
   const {order}=await f.create(customer,source);
   expect(order).toMatchObject({status:'awaiting_payment',paymentStatus:'pending',revision:1,serviceType:service,document:pre.document,canSimulate:true});
   expect(Date.parse(order.checkoutExpiresAt)-Date.parse(order.createdAt)).toBe(900000);
   expect((await f.db.query('SELECT content_expires_at-created_at AS duration FROM marketplace_orders WHERE id=$1',[order.id])).rows[0].duration.days).toBe(365);
   expect((await f.db.query('SELECT 1 FROM marketplace_money_entries WHERE org_id=$1',[customer.orgId])).rowCount).toBe(0);
   expect((await f.db.query('SELECT 1 FROM commerce_orders WHERE org_id=$1',[customer.orgId])).rowCount).toBe(0);
   expect((await f.db.query('SELECT 1 FROM recordings WHERE org_id=$1',[customer.orgId])).rowCount).toBe(0);
 });
 it('acknowledged retries return the same order, and a reused key with another source conflicts',async()=>{
   const {customer,mentor}=await f.setup(),offer=await f.offer(mentor),source={kind:'offer' as const,offerId:offer.id,offerVersion:1};
   const pre=await f.preview(customer,source),payload:CheckoutConfirm={source,previewFingerprint:pre.previewFingerprint,clientKey:randomUUID(),termsConfirmed:true};
   const responses=await Promise.all([f.call(customer,ownOrders,'POST',payload),f.call(customer,ownOrders,'POST',payload)]);
   expect(responses.map(r=>r.statusCode).sort(),responses.map(r=>r.body).join('\n')).toEqual([200,201]);
   expect(responses[0].json().order.id).toBe(responses[1].json().order.id);
   const second=await f.offer(mentor),changed={kind:'offer' as const,offerId:second.id,offerVersion:1},newPre=await f.preview(customer,changed);
   expect((await f.call(customer,ownOrders,'POST',{...payload,source:changed,previewFingerprint:newPre.previewFingerprint})).statusCode).toBe(409);
   expect((await f.db.query('SELECT 1 FROM marketplace_orders WHERE org_id=$1',[customer.orgId])).rowCount).toBe(1);
 });
 it('retains the agreed snapshot and retry after the source is archived',async()=>{
   const {customer,mentor}=await f.setup(),offer=await f.offer(mentor),{order,payload}=await f.create(customer,{kind:'offer',offerId:offer.id,offerVersion:1});
   expect((await f.call(mentor,`/api/marketplace/me/offers/${offer.id}/archive`,'POST',{expectedRevision:offer.revision})).statusCode).toBe(200);
   expect((await f.call(customer,`${ownOrders}/preview`,'POST',{source:payload.source})).statusCode).toBe(409);
   const replay=await f.call(customer,ownOrders,'POST',payload);expect(replay.statusCode).toBe(200);expect(replay.json().order.document).toEqual(order.document);
   const read=await f.call(customer,`${orders}/${order.id}`);expect(read.json().order).toMatchObject({document:order.document,canSimulate:true});
 });
 it('requires a fresh preview after published conditions change and rejects client prices',async()=>{
   const {customer,mentor}=await f.setup(),offer=await f.offer(mentor),source={kind:'offer' as const,offerId:offer.id,offerVersion:1},pre=await f.preview(customer,source);
   let response=await f.call(mentor,`/api/marketplace/me/offers/${offer.id}`,'PUT',{expectedRevision:offer.revision,draft:{...completeOffer(),priceCents:12000}});
   expect(response.statusCode,response.body).toBe(200);const edited=response.json().offer;
   response=await f.call(mentor,`/api/marketplace/me/offers/${offer.id}/publish`,'POST',{expectedRevision:edited.revision,policyVersion:offer.published!.document.policyVersion});
   expect(response.statusCode,response.body).toBe(200);
   const payload={source,previewFingerprint:pre.previewFingerprint,clientKey:randomUUID(),termsConfirmed:true};
   expect((await f.call(customer,ownOrders,'POST',payload)).statusCode).toBe(409);
   expect((await f.call(customer,ownOrders,'POST',{...payload,priceCents:1})).statusCode).toBe(400);
   expect((await f.call(customer,ownOrders,'POST',{...payload,termsConfirmed:false})).statusCode).toBe(400);
 });
 it('keeps orders private and exposes only own financial receipt after role loss',async()=>{
   const {customer,mentor,stranger,operator}=await f.setup(),offer=await f.offer(mentor),{order}=await f.create(customer,{kind:'offer',offerId:offer.id,offerVersion:1});
   expect((await f.call(stranger,`${orders}/${order.id}`)).statusCode).toBe(404);
   expect((await f.call(stranger,ownOrders)).json().orders).toEqual([]);
   const otherRealm=await f.actor('partner',['student']);expect((await f.call(otherRealm,`${orders}/${order.id}`)).statusCode).toBe(404);
   expect((await f.call(operator,`/api/backoffice/marketplace/orders/${order.id}`)).json().order).toMatchObject({viewer:'operator',document:null,finance:order.finance});
   await f.db.query("UPDATE users SET roles=ARRAY['teacher'] WHERE id=$1",[customer.userId]);
   const read=(await f.call(customer,`${orders}/${order.id}`)).json<{order:MarketplaceOrder}>().order;
   expect(read).toMatchObject({finance:order.finance,document:null,documentState:'removed',source:{kind:'offer',available:false},canSimulate:false,canCancel:false});
   expect((await f.call(customer,ownOrders)).json().orders).toHaveLength(1);
 });
 it('selection checkout binds exact revisions, preserves deadline and does not contract before payment',async()=>{
   const {customer,mentor}=await f.setup(),{source,held,request}=await f.selection(customer,mentor);
   expect((await f.call(customer,`${ownOrders}/preview`,'POST',{source:{...source,requestRevision:source.requestRevision-1}})).statusCode).toBe(409);
   const {order,payload}=await f.create(customer,source);
   expect(order.checkoutExpiresAt).toBe(held.selection.expiresAt);expect(JSON.stringify(order)).not.toContain('SEGREDO_PRIVADO_DO_CLIENTE');
   const stored=(await f.db.query('SELECT content_expires_at FROM marketplace_orders WHERE id=$1',[order.id])).rows[0];
   const limit=(await f.db.query("SELECT created_at+interval '365 days' AS maximum FROM marketplace_requests WHERE id=$1",[request.id])).rows[0].maximum;
   expect(stored.content_expires_at).toEqual(limit);
   expect((await f.db.query('SELECT status FROM marketplace_requests WHERE id=$1',[request.id])).rows[0].status).toBe('selection_reserved');
   expect((await f.db.query('SELECT status FROM marketplace_selections WHERE id=$1',[source.selectionId])).rows[0].status).toBe('reserved');
   expect((await f.call(customer,ownOrders,'POST',{...payload,clientKey:randomUUID()})).statusCode).toBe(409);
 });
 it('invalidates a direct pending checkout after block and unblock',async()=>{
   const {customer,mentor}=await f.setup(),offer=await f.offer(mentor),{order}=await f.create(customer,{kind:'offer',offerId:offer.id,offerVersion:1});
   await f.db.query('INSERT INTO marketplace_blocks(org_id,blocker_id,blocked_id,active) VALUES($1,$2,$3,true)',[customer.orgId,mentor.userId,customer.userId]);
   await f.db.query('UPDATE marketplace_blocks SET active=false,revision=revision+1,updated_at=clock_timestamp() WHERE org_id=$1',[customer.orgId]);
   expect((await f.call(customer,`${orders}/${order.id}`)).json().order.canSimulate).toBe(false);
 });
 it('never revives a pending checkout after professional suspension and reapproval',async()=>{
   const {customer,mentor,operator}=await f.setup(),offer=await f.offer(mentor),{order}=await f.create(customer,{kind:'offer',offerId:offer.id,offerVersion:1});
   expect((await f.decide(operator,mentor,'suspend')).statusCode).toBe(200);
   expect((await f.decide(operator,mentor,'reopen')).statusCode).toBe(200);expect((await f.submit(mentor)).statusCode).toBe(200);
   expect((await f.decide(operator,mentor,'approve')).statusCode).toBe(200);
   expect((await f.call(customer,`${orders}/${order.id}`)).json().order.canSimulate).toBe(false);
 });
 it('protects frozen commercial and monetary facts from ordinary updates and deletion',async()=>{
   const {customer,mentor}=await f.setup(),offer=await f.offer(mentor),{order}=await f.create(customer,{kind:'offer',offerId:offer.id,offerVersion:1});
   for(const statement of ["UPDATE marketplace_orders SET gross_cents=gross_cents+1,mentor_cents=mentor_cents+1,revision=revision+1 WHERE id=$1",
     'UPDATE marketplace_orders SET offer_id=NULL,offer_version=NULL,source_removed_at=clock_timestamp() WHERE id=$1',
     'DELETE FROM marketplace_orders WHERE id=$1']) await expect(f.db.query(statement,[order.id])).rejects.toMatchObject({code:'23514'});
   await expect(f.db.query("UPDATE marketplace_order_documents SET document='{}' WHERE order_id=$1",[order.id])).rejects.toMatchObject({code:'23514'});
   const source=(await f.db.query('SELECT * FROM marketplace_orders WHERE id=$1',[order.id])).rows[0];
   expect(source.offer_id).toBe(offer.id);expect(source.gross_cents).toBe(10000);
 });
});
it('normal app construction requires media for reviews and a reserved slot for live services',async()=>{
 const f=await createMarketplaceOrderFixture(false);
 try {
   const {customer,mentor}=await f.setup(),offer=await f.offer(mentor,'human_review');
   const preview=(offerId:string)=>f.call(customer,`${ownOrders}/preview`,'POST',{source:{kind:'offer',offerId,offerVersion:1}});
   expect((await preview(offer.id)).statusCode).toBe(409);
   await f.recording(customer);
   expect((await preview(offer.id)).statusCode).toBe(200);
   const availability=await f.call(mentor,'/api/marketplace/me/calendar','PUT',{
     expectedRevision:0,timeZone:'UTC',exceptions:[],minNoticeMinutes:60,bufferBeforeMinutes:0,bufferAfterMinutes:0,
     weekly:Array.from({length:7},(_,index)=>({weekday:index+1,startMinute:540,endMinute:1020})),
   });
   expect(availability.statusCode,availability.body).toBe(200);
   for(const service of ['private_lesson','development_mentoring'] as const) {
     const published=await f.offer(mentor,service);
     const source={kind:'offer' as const,offerId:published.id,offerVersion:1};
     const unbooked=await f.preview(customer,source);
     const withoutSlot=await f.call(customer,ownOrders,'POST',{
       source,previewFingerprint:unbooked.previewFingerprint,clientKey:randomUUID(),termsConfirmed:true,
     });
     expect(withoutSlot.statusCode).toBe(409);
     const response=await f.call(customer,`${ownOrders}/slots`,'POST',{source,days:7});
     expect(response.statusCode,response.body).toBe(200);
     const [slot]=response.json<{slots:{startsAt:string}[]}>().slots;
     expect(slot).toBeDefined();
     const {order,preview:booked}=await f.create(customer,source,slot.startsAt);
     if(service==='development_mentoring') expect(booked.programWindow?.startsAt).toBe(slot.startsAt);
     const paid=await f.call(customer,`${orders}/${order.id}/simulate-payment`,'POST',{eventId:randomUUID()});
     expect(paid.statusCode,paid.body).toBe(200);
     expect(paid.json().order).toMatchObject({paymentStatus:'approved',booking:{status:'confirmed',startsAt:slot.startsAt}});
   }
 }finally{await f.close();}
});
