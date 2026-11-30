import { randomUUID } from 'node:crypto';
import { afterAll,beforeAll,describe,expect,it } from 'vitest';
import { createMarketplaceMaterialFixture } from './marketplace-material-fixture.js';
import type { MaterialPreview } from '../server/marketplace-material-contract.js';

describe('explicit paid-order material consent',()=>{
 let f:Awaited<ReturnType<typeof createMarketplaceMaterialFixture>>;
 beforeAll(async()=>{f=await createMarketplaceMaterialFixture();});afterAll(async()=>{await f.close();});
 it('creates only removable references and preserves finance, credits and raw media',async()=>{
   const {customer,mentor,order,media,base}=await f.setup();
   const before=(await f.db.query('SELECT to_jsonb(o) AS data FROM marketplace_orders o WHERE id=$1',[order.id])).rows[0].data;
   const wallet=(await f.db.query('SELECT to_jsonb(w) AS data FROM wallets w WHERE org_id=$1 AND user_id=$2',[customer.orgId,customer.userId])).rows;
   expect((await f.call(customer,base)).json()).toMatchObject({materialsRevision:0,state:'missing',grants:[],canGrant:true});
   const {materials}=await f.grant(customer,base,{kind:'recording',recordingId:media.id});
   expect(materials).toMatchObject({materialsRevision:1,state:'ready',grants:[{kind:'recording',available:true,status:'active'}]});
   expect((await f.call(mentor,base)).json().grants[0].resource.mediaUrl).toContain(materials.grants[0].id);
   expect(JSON.stringify((await f.call(mentor,base)).json())).not.toContain(customer.userId);
   expect((await f.db.query('SELECT to_jsonb(o) AS data FROM marketplace_orders o WHERE id=$1',[order.id])).rows[0].data).toEqual(before);
   expect((await f.db.query('SELECT to_jsonb(w) AS data FROM wallets w WHERE org_id=$1 AND user_id=$2',[customer.orgId,customer.userId])).rows).toEqual(wallet);
   expect((await f.db.query('SELECT 1 FROM evaluation_requests WHERE recording_id=$1',[media.id])).rowCount).toBe(0);
   expect(await f.storage.info(media.key)).toBeTruthy();
 });
 it('requires separate report consent and cascades principal revocation while retaining the original report',async()=>{
   const {customer,mentor,media,base}=await f.setup(),evaluationId=await f.evaluation(customer,media.id,true);
   const raw=await f.grant(customer,base,{kind:'recording',recordingId:media.id}),parentId=raw.materials.grants[0].id;
   expect((await f.call(mentor,base)).json().grants).toHaveLength(1);
   const report=await f.grant(customer,base,{kind:'evaluation_report',evaluationId,parentGrantId:parentId},1);
   const reportGrant=report.materials.grants.find((g:{kind:string})=>g.kind==='evaluation_report');
   expect(reportGrant).toMatchObject({parentGrantId:parentId,available:true});
   expect(new Date(reportGrant.expiresAt).getTime()).toBeLessThanOrEqual(new Date(raw.materials.grants[0].expiresAt).getTime());
   const revoked=await f.call(customer,`${base}/${parentId}/revoke`,'POST',{expectedMaterialsRevision:2,clientKey:randomUUID()});
   expect(revoked.statusCode,revoked.body).toBe(200);expect(revoked.json().materials.grants.every((g:{status:string})=>g.status==='revoked')).toBe(true);
   expect((await f.db.query('SELECT report FROM evaluation_results WHERE request_id=$1',[evaluationId])).rows[0].report).not.toBeNull();
 });
 it('revokes only the optional report without disturbing the principal',async()=>{
   const {customer,media,base}=await f.setup(),evaluationId=await f.evaluation(customer,media.id,true);
   const raw=await f.grant(customer,base,{kind:'recording',recordingId:media.id}),parentId=raw.materials.grants[0].id;
   const report=await f.grant(customer,base,{kind:'evaluation_report',evaluationId,parentGrantId:parentId},1);
   const id=report.materials.grants.find((g:{kind:string})=>g.kind==='evaluation_report').id;
   const response=await f.call(customer,`${base}/${id}/revoke`,'POST',{expectedMaterialsRevision:2,clientKey:randomUUID()});
   expect(response.statusCode).toBe(200);expect(response.json().materials).toMatchObject({state:'ready',materialsRevision:3});
   expect(response.json().materials.grants.find((g:{id:string})=>g.id===parentId).available).toBe(true);
 });
 it('replays before CAS, never extends a deadline, and does not reactivate revoked consent',async()=>{
   const {customer,media,base}=await f.setup(),given=await f.grant(customer,base,{kind:'recording',recordingId:media.id});
   const id=given.materials.grants[0].id,expires=given.materials.grants[0].expiresAt;
   const payload={expectedMaterialsRevision:1,clientKey:randomUUID()};
   expect((await f.call(customer,`${base}/${id}/revoke`,'POST',payload)).statusCode).toBe(200);
   const retry=await f.call(customer,`${base}/grants`,'POST',given.input);
   expect(retry.statusCode).toBe(200);expect(retry.json()).toMatchObject({replay:true,materials:{materialsRevision:2,grants:[{id,expiresAt:expires,status:'revoked'}]}});
   expect((await f.call(customer,`${base}/${id}/revoke`,'POST',payload)).json().replay).toBe(true);
   expect((await f.db.query('SELECT 1 FROM marketplace_material_grants WHERE order_id=$1',[given.materials.grants[0].resource.mediaUrl.split('/')[4]])).rowCount).toBe(1);
 });
 it('serializes concurrent confirmation and rejects stale CAS or reused key with changed intent',async()=>{
   const {customer,media,base}=await f.setup(),resource={kind:'recording' as const,recordingId:media.id};
   const pre=await f.materialPreview(customer,base,resource),input={resource,expectedMaterialsRevision:0,previewFingerprint:pre.previewFingerprint,noticeVersion:pre.noticeVersion,clientKey:randomUUID(),consentConfirmed:true};
   const results=await Promise.all([f.call(customer,`${base}/grants`,'POST',input),f.call(customer,`${base}/grants`,'POST',input)]);
   expect(results.map(r=>r.statusCode).sort()).toEqual([200,201]);
   expect((await f.call(customer,`${base}/grants`,'POST',{...input,clientKey:randomUUID()})).statusCode).toBe(409);
   expect((await f.call(customer,`${base}/grants`,'POST',{...input,expectedMaterialsRevision:1})).statusCode).toBe(409);
 });
 it('refuses foreign resources, unrelated reports, school media and implicit report consent',async()=>{
   const {customer,mentor,stranger,media,base}=await f.setup(),foreign=await f.recording(stranger),other=await f.recording(customer);
   expect((await f.call(customer,`${base}/preview`,'POST',{resource:{kind:'recording',recordingId:foreign.id},expectedMaterialsRevision:0})).statusCode).toBe(404);
   expect((await f.call(mentor,`${base}/candidates?kind=recording`)).statusCode).toBe(403);
   expect((await f.call(stranger,base)).statusCode).toBe(404);
   const raw=await f.grant(customer,base,{kind:'recording',recordingId:media.id}),evaluationId=await f.evaluation(customer,other.id,true);
   const pre=await f.materialPreview(customer,base,{kind:'evaluation_report',evaluationId,parentGrantId:raw.materials.grants[0].id},1);
   expect(pre).toMatchObject({available:false,reason:'parent_unavailable'});
   expect((await f.call(customer,`${base}/grants`,'POST',{...raw.input,consentConfirmed:false})).statusCode).toBe(400);
   expect((await f.call(customer,`${base}/preview`,'POST',{resource:{kind:'evaluation_report',evaluationId},expectedMaterialsRevision:1})).statusCode).toBe(400);
 });
 it('recalculates the delivery+48h+48h horizon and rejects raw expiry before the cron',async()=>{
   const {customer,media,base}=await f.setup();
   await f.db.query("UPDATE recordings SET created_at=clock_timestamp()-interval '25 days' WHERE id=$1",[media.id]);
   const short=await f.materialPreview(customer,base,{kind:'recording',recordingId:media.id});
   expect(short).toMatchObject({available:false,reason:'insufficient_retention',previewFingerprint:null});
   await f.db.query("UPDATE recordings SET created_at=clock_timestamp()-interval '31 days' WHERE id=$1",[media.id]);
   expect((await f.materialPreview(customer,base,{kind:'recording',recordingId:media.id})).reason).toBe('expired');
 });
 it('preserves paid readiness state separately and supports revocation while mentor is suspended',async()=>{
   const {customer,mentor,operator,order,media,base}=await f.setup(),given=await f.grant(customer,base,{kind:'recording',recordingId:media.id});
   const op=await f.call(operator,`/api/backoffice/marketplace/orders/${order.id}/materials`);
   expect(op.statusCode,op.body).toBe(200);expect(op.json()).toMatchObject({viewer:'operator',state:'ready',grants:[],canGrant:false,canRevoke:false});
   await f.db.query("UPDATE mentor_applications SET status='suspended',revision=revision+1 WHERE org_id=$1 AND user_id=$2",[mentor.orgId,mentor.userId]);
   const view=(await f.call(customer,base)).json();expect(view.canGrant).toBe(false);expect(view.grants[0].canRevoke).toBe(true);
   expect((await f.call(customer,`${base}/${given.materials.grants[0].id}/revoke`,'POST',{expectedMaterialsRevision:1,clientKey:randomUUID()})).statusCode).toBe(200);
   expect((await f.db.query('SELECT status FROM marketplace_orders WHERE id=$1',[order.id])).rows[0].status).toBe('awaiting_inputs');
 });
 it('filters report candidates to the principal and paginates before projecting',async()=>{
   const {customer,media,base}=await f.setup(),other=await f.recording(customer);
   const wanted=await f.evaluation(customer,media.id,true),unrelated=await f.evaluation(customer,other.id,true);
   await f.grant(customer,base,{kind:'recording',recordingId:media.id});
   const list=await f.call(customer,`${base}/candidates?kind=evaluation_report&pageSize=1`);
   expect(list.statusCode,list.body).toBe(200);expect(list.json()).toMatchObject({hasMore:false,materialsRevision:1,candidates:[{resource:{evaluationId:wanted}}]});
   expect(list.body).not.toContain(unrelated);expect(list.body).not.toContain('PRIVATE_REPORT');
 });
 it('enforces immutable resource/parent/deadline and requires maintenance for removal',async()=>{
   const {customer,media,base}=await f.setup(),given=await f.grant(customer,base,{kind:'recording',recordingId:media.id}),id=given.materials.grants[0].id;
   await expect(f.db.query("UPDATE marketplace_material_grants SET expires_at=expires_at+interval '1 day' WHERE id=$1",[id])).rejects.toMatchObject({code:'23514'});
   await expect(f.db.query('DELETE FROM marketplace_material_grants WHERE id=$1',[id])).rejects.toMatchObject({code:'23514'});
   expect((await f.call(customer,`${base}/${id}/revoke`,'POST',{expectedMaterialsRevision:1,clientKey:randomUUID()})).statusCode).toBe(200);
   await expect(f.db.query('UPDATE marketplace_material_grants SET revoked_at=NULL,revocation_reason=NULL WHERE id=$1',[id])).rejects.toMatchObject({code:'23514'});
 });
 it('replaces principal and revokes the old parent/report atomically',async()=>{
   const {customer,media,base}=await f.setup(),first=await f.grant(customer,base,{kind:'recording',recordingId:media.id});
   const evaluationId=await f.evaluation(customer,media.id,true),parentId=first.materials.grants[0].id;
   await f.grant(customer,base,{kind:'evaluation_report',evaluationId,parentGrantId:parentId},1);
   const next=await f.recording(customer),replacement=await f.grant(customer,base,{kind:'recording',recordingId:next.id},2);
   expect(replacement.materials.materialsRevision).toBe(3);expect(replacement.materials.grants.filter((g:{available:boolean})=>g.available)).toHaveLength(1);
   expect(replacement.materials.grants.find((g:{id:string})=>g.id===parentId).status).toBe('revoked');
 });
 it('keeps a fresh preview hash stable while checking a moving SLA window again',async()=>{
   const {customer,media,base}=await f.setup(),resource={kind:'recording' as const,recordingId:media.id};
   const first=await f.materialPreview(customer,base,resource),second=await f.materialPreview(customer,base,resource);
   expect(first.previewFingerprint).toBe(second.previewFingerprint);
   expect((second as MaterialPreview).expiresAt).toBe(first.expiresAt);
 });
});
