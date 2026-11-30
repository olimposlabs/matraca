import { randomUUID } from 'node:crypto';
import { afterAll,beforeAll,describe,expect,it } from 'vitest';
import { createMarketplaceMaterialFixture } from './marketplace-material-fixture.js';

describe('material commands revalidate after locks',()=>{
 let f:Awaited<ReturnType<typeof createMarketplaceMaterialFixture>>;
 beforeAll(async()=>{f=await createMarketplaceMaterialFixture();});afterAll(async()=>{await f.close();});
 async function waitBlocked(pid:number) {
   await expect.poll(async()=>(await f.db.query<{waiting:boolean}>(
     'SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))) AS waiting',[pid])).rows[0].waiting,
   {timeout:3000,interval:10}).toBe(true);
 }
 it.each(['session','role','privacy','organization'] as const)('denies new consent after concurrent %s revocation',async change=>{
   const {customer,order,media,base}=await f.setup(),resource={kind:'recording' as const,recordingId:media.id};
   const pre=await f.materialPreview(customer,base,resource),payload={resource,expectedMaterialsRevision:0,previewFingerprint:pre.previewFingerprint,noticeVersion:pre.noticeVersion,clientKey:randomUUID(),consentConfirmed:true};
   const holder=await f.db.pool.connect();let pending:ReturnType<typeof f.call>|undefined;
   try {
     await holder.query('BEGIN');await holder.query('SELECT pg_advisory_xact_lock(hashtextextended($1,4))',[customer.orgId]);
     const pid=(await holder.query<{pid:number}>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
     pending=f.call(customer,`${base}/grants`,'POST',payload);pending.then(()=>undefined);await waitBlocked(pid);
     if(change==='session') await holder.query('UPDATE sessions SET revoked_at=clock_timestamp() WHERE user_id=$1',[customer.userId]);
     if(change==='role') await holder.query("UPDATE users SET roles=ARRAY['teacher'] WHERE id=$1",[customer.userId]);
     if(change==='privacy') await holder.query('UPDATE users SET privacy_erasure_started_at=clock_timestamp() WHERE id=$1',[customer.userId]);
     if(change==='organization') await holder.query("UPDATE orgs SET status='suspended' WHERE id=$1",[customer.orgId]);
     await holder.query('COMMIT');expect([401,403]).toContain((await pending).statusCode);
     expect((await f.db.query('SELECT 1 FROM marketplace_material_grants WHERE order_id=$1',[order.id])).rowCount).toBe(0);
     expect((await f.db.query('SELECT 1 FROM marketplace_order_materials WHERE order_id=$1',[order.id])).rowCount).toBe(0);
   }finally{await holder.query('ROLLBACK');holder.release();await pending;}
 });
 it('rejects insufficient SLA coverage reached while waiting for the recording',async()=>{
   const {customer,order,media,base}=await f.setup(),resource={kind:'recording' as const,recordingId:media.id};
   await f.db.query("UPDATE recordings SET created_at=clock_timestamp()-interval '23 days'+interval '2 seconds' WHERE id=$1",[media.id]);
   const pre=await f.materialPreview(customer,base,resource);expect(pre.available).toBe(true);
   const holder=await f.db.pool.connect();let pending:ReturnType<typeof f.call>|undefined;
   try {
     await holder.query('BEGIN');await holder.query('SELECT id FROM recordings WHERE id=$1 FOR UPDATE',[media.id]);
     const pid=(await holder.query<{pid:number}>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
     pending=f.call(customer,`${base}/grants`,'POST',{resource,expectedMaterialsRevision:0,previewFingerprint:pre.previewFingerprint,noticeVersion:pre.noticeVersion,clientKey:randomUUID(),consentConfirmed:true});
     pending.then(()=>undefined);await waitBlocked(pid);
     await expect.poll(async()=>(await f.db.query<{expired:boolean}>("SELECT created_at+interval '30 days'<clock_timestamp()+interval '168 hours' AS expired FROM recordings WHERE id=$1",[media.id])).rows[0].expired,
       {timeout:3500,interval:20}).toBe(true);
     await holder.query('COMMIT');expect((await pending).statusCode).toBe(409);
     expect((await f.db.query('SELECT 1 FROM marketplace_material_grants WHERE order_id=$1',[order.id])).rowCount).toBe(0);
   }finally{await holder.query('ROLLBACK');holder.release();await pending;}
 });
 it('serializes child consent against revoking its principal',async()=>{
   const {customer,media,base}=await f.setup(),raw=await f.grant(customer,base,{kind:'recording',recordingId:media.id});
   const parentId=raw.materials.grants[0].id,evaluationId=await f.evaluation(customer,media.id,true),resource={kind:'evaluation_report' as const,evaluationId,parentGrantId:parentId};
   const pre=await f.materialPreview(customer,base,resource,1);
   const responses=await Promise.all([
     f.call(customer,`${base}/${parentId}/revoke`,'POST',{expectedMaterialsRevision:1,clientKey:randomUUID()}),
     f.call(customer,`${base}/grants`,'POST',{resource,expectedMaterialsRevision:1,previewFingerprint:pre.previewFingerprint,noticeVersion:pre.noticeVersion,clientKey:randomUUID(),consentConfirmed:true}),
   ]);
   expect(responses.filter(r=>r.statusCode===409)).toHaveLength(1);
   const read=(await f.call(customer,base)).json();
   if(read.grants.find((g:{id:string})=>g.id===parentId).status==='revoked') expect(read.grants.some((g:{kind:string;available:boolean})=>g.kind==='evaluation_report'&&g.available)).toBe(false);
 });
 it('SQL lease expiry cannot be renewed and parent FK cannot bind a different recording',async()=>{
   const {customer,order,media,base}=await f.setup(),raw=await f.grant(customer,base,{kind:'recording',recordingId:media.id}),parentId=raw.materials.grants[0].id;
   const lease=randomUUID();
   await f.db.query(`INSERT INTO marketplace_material_read_leases(id,org_id,order_id,grant_id,recording_id,actor_org_id,actor_user_id,started_at,hard_expires_at,lease_until,renewed_at)
     VALUES($1,$2,$3,$4,$5,$2,$6,clock_timestamp()-interval '20 seconds',clock_timestamp()+interval '1 minute',clock_timestamp()-interval '10 seconds',clock_timestamp()-interval '15 seconds')`,
     [lease,customer.orgId,order.id,parentId,media.id,customer.userId]);
   await expect(f.db.query("UPDATE marketplace_material_read_leases SET lease_until=clock_timestamp()+interval '5 seconds',renewed_at=clock_timestamp() WHERE id=$1",[lease])).rejects.toMatchObject({code:'23514'});
   const other=await f.recording(customer),evaluationId=await f.evaluation(customer,other.id,true);
   await expect(f.db.query(`INSERT INTO marketplace_material_grants(org_id,order_id,client_id,mentor_id,resource_type,recording_id,evaluation_id,parent_grant_id,purpose,notice_version,materials_revision,resource_expires_at,expires_at)
     SELECT org_id,order_id,client_id,mentor_id,'evaluation_report',$2,$3,id,purpose,notice_version,2,resource_expires_at,expires_at FROM marketplace_material_grants WHERE id=$1`,
     [parentId,other.id,evaluationId])).rejects.toMatchObject({code:'23503'});
 });
});
