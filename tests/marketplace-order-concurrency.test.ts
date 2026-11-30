import { randomUUID } from 'node:crypto';
import { afterAll,beforeAll,describe,expect,it } from 'vitest';
import { createMarketplaceOrderFixture,ownOrders } from './marketplace-order-fixture.js';
import { offerProfessional } from './mentor-offer-fixture.js';
import type { CheckoutConfirm,CheckoutSource } from '../server/marketplace-order-contract.js';

describe('AV09 checkout locks and CAS',()=>{
 let f:Awaited<ReturnType<typeof createMarketplaceOrderFixture>>;
 beforeAll(async()=>{f=await createMarketplaceOrderFixture();});afterAll(async()=>{await f?.close();});
 async function waitBlocked(pid:number) {
   await expect.poll(async()=>(await f.db.query<{waiting:boolean}>(
     'SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))) AS waiting',[pid])).rows[0].waiting,
   {timeout:3000,interval:10}).toBe(true);
 }
 it.each(['session','role','privacy','organization'] as const)('revalidates %s after waiting for the shared organization boundary',async change=>{
   const {customer,mentor}=await f.setup(),offer=await f.offer(mentor),source={kind:'offer' as const,offerId:offer.id,offerVersion:1};
   const pre=await f.preview(customer,source),payload:CheckoutConfirm={source,previewFingerprint:pre.previewFingerprint,clientKey:randomUUID(),termsConfirmed:true};
   const holder=await f.db.pool.connect();let pending:ReturnType<typeof f.call>|undefined;
   try {
     await holder.query('BEGIN');await holder.query('SELECT pg_advisory_xact_lock(hashtextextended($1,4))',[customer.orgId]);
     const pid=(await holder.query<{pid:number}>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
     pending=f.call(customer,ownOrders,'POST',payload);pending.then(()=>undefined);await waitBlocked(pid);
     if(change==='session') await holder.query('UPDATE sessions SET revoked_at=clock_timestamp() WHERE user_id=$1',[customer.userId]);
     if(change==='role') await holder.query("UPDATE users SET roles=ARRAY['teacher'] WHERE id=$1",[customer.userId]);
     if(change==='privacy') await holder.query('UPDATE users SET privacy_erasure_started_at=clock_timestamp() WHERE id=$1',[customer.userId]);
     if(change==='organization') await holder.query("UPDATE orgs SET status='suspended' WHERE id=$1",[customer.orgId]);
     await holder.query('COMMIT');expect([401,403]).toContain((await pending).statusCode);
     expect((await f.db.query('SELECT 1 FROM marketplace_orders WHERE org_id=$1',[customer.orgId])).rowCount).toBe(0);
   }finally{await holder.query('ROLLBACK');holder.release();await pending;}
 });
 it('serializes the same client key across two distinct mentor pairs',async()=>{
   const {customer,mentor,operator,person}=await f.setup(),other=await person(['mentor']);
   await f.db.query('INSERT INTO mentor_applications(org_id,user_id) VALUES($1,$2)',[other.orgId,other.userId]);
   await f.save(other,0,offerProfessional);await f.submit(other);expect((await f.decide(operator,other,'approve')).statusCode).toBe(200);
   const a=await f.offer(mentor),b=await f.offer(other),clientKey=randomUUID();
   const payloads=await Promise.all([a,b].map(async offer=>{
     const source={kind:'offer' as const,offerId:offer.id,offerVersion:1},pre=await f.preview(customer,source);
     return {source,previewFingerprint:pre.previewFingerprint,clientKey,termsConfirmed:true};
   }));
   const results=await Promise.all(payloads.map(payload=>f.call(customer,ownOrders,'POST',payload)));
   expect(results.map(r=>r.statusCode).sort(),results.map(r=>r.body).join('\n')).toEqual([201,409]);
   expect((await f.db.query('SELECT 1 FROM marketplace_orders WHERE org_id=$1',[customer.orgId])).rowCount).toBe(1);
 });
 it('allows only one order for a reserved selection under simultaneous different keys',async()=>{
   const {customer,mentor}=await f.setup(),{source}=await f.selection(customer,mentor),pre=await f.preview(customer,source);
   const results=await Promise.all([1,2].map(()=>f.call(customer,ownOrders,'POST',{source,previewFingerprint:pre.previewFingerprint,clientKey:randomUUID(),termsConfirmed:true})));
   expect(results.map(r=>r.statusCode).sort(),results.map(r=>r.body).join('\n')).toEqual([201,409]);
   expect((await f.db.query('SELECT 1 FROM marketplace_orders WHERE selection_id=$1',[source.selectionId])).rowCount).toBe(1);
 });
 it('rejects a selection that expires while checkout waits for the request row',async()=>{
   const {customer,mentor}=await f.setup(),n=await f.selection(customer,mentor);
   expect((await f.call(customer,`/api/marketplace/me/requests/${n.request.id}/release-selection`,'POST',{
     selectionId:n.source.selectionId,expectedRequestRevision:n.source.requestRevision})).statusCode).toBe(200);
   const id=randomUUID();
   await f.db.query(`INSERT INTO marketplace_selections(id,org_id,request_id,client_id,mentor_id,proposal_id,proposal_version,request_version,client_key,fingerprint,expires_at)
     VALUES($1,$2,$3,$4,$5,$6,1,1,$7,$8,clock_timestamp()+interval '1 second')`,
   [id,customer.orgId,n.request.id,customer.userId,mentor.userId,n.proposal.id,randomUUID(),'a'.repeat(64)]);
   const revision=(await f.db.query<{revision:number}>("UPDATE marketplace_requests SET status='selection_reserved',revision=revision+1 WHERE id=$1 RETURNING revision",[n.request.id])).rows[0].revision;
   const source:CheckoutSource={...n.source,selectionId:id,requestRevision:revision},pre=await f.preview(customer,source);
   const holder=await f.db.pool.connect();let pending:ReturnType<typeof f.call>|undefined;
   try {
     await holder.query('BEGIN');await holder.query('SELECT id FROM marketplace_requests WHERE id=$1 FOR UPDATE',[n.request.id]);
     const pid=(await holder.query<{pid:number}>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
     pending=f.call(customer,ownOrders,'POST',{source,previewFingerprint:pre.previewFingerprint,clientKey:randomUUID(),termsConfirmed:true});pending.then(()=>undefined);await waitBlocked(pid);
     await expect.poll(async()=>(await f.db.query<{expired:boolean}>('SELECT expires_at<=clock_timestamp() AS expired FROM marketplace_selections WHERE id=$1',[id])).rows[0].expired,
       {timeout:3000,interval:20}).toBe(true);
     await holder.query('COMMIT');expect((await pending).statusCode).toBe(409);
     expect((await f.db.query('SELECT 1 FROM marketplace_orders WHERE org_id=$1',[customer.orgId])).rowCount).toBe(0);
   }finally{await holder.query('ROLLBACK');holder.release();await pending;}
 });
 it('cancels an old pending order when a new selection replaces it without releasing the new reservation',async()=>{
   const {customer,mentor}=await f.setup(),n=await f.selection(customer,mentor),first=await f.create(customer,n.source);
   const released=await f.call(customer,`/api/marketplace/me/requests/${n.request.id}/release-selection`,'POST',{
     selectionId:n.source.selectionId,expectedRequestRevision:n.source.requestRevision});
   expect(released.statusCode,released.body).toBe(200);
   const selected=await f.call(customer,`/api/marketplace/me/requests/${n.request.id}/select`,'POST',{
     clientKey:randomUUID(),expectedRequestRevision:released.json().requestRevision,proposalId:n.proposal.id,
     expectedProposalRevision:n.proposal.revision,proposalVersion:n.proposal.version});
   expect(selected.statusCode,selected.body).toBe(200);
   const source:CheckoutSource={...n.source,selectionId:selected.json().selection.id,requestRevision:selected.json().requestRevision};
   const second=await f.create(customer,source);expect(second.order.id).not.toBe(first.order.id);
   expect((await f.db.query('SELECT status FROM marketplace_orders WHERE id=$1',[first.order.id])).rows[0].status).toBe('cancelled');
   expect((await f.db.query('SELECT status FROM marketplace_payments WHERE order_id=$1',[first.order.id])).rows[0].status).toBe('cancelled');
   expect((await f.db.query('SELECT status FROM marketplace_selections WHERE id=$1',[source.selectionId])).rows[0].status).toBe('reserved');
   expect((await f.db.query('SELECT status FROM marketplace_requests WHERE id=$1',[source.requestId])).rows[0].status).toBe('selection_reserved');
 });
});
