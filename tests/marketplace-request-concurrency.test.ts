import { randomUUID } from 'node:crypto';
import { afterAll,beforeAll,describe,expect,it } from 'vitest';
import { createMarketplaceRequestFixture,completeRequest,ownRequests } from './marketplace-request-fixture.js';
import type { OwnRequest } from '../server/marketplace-requests.js';

describe('AV08 CAS e revogação de pedidos',()=>{
 let f:Awaited<ReturnType<typeof createMarketplaceRequestFixture>>;
 beforeAll(async()=>{f=await createMarketplaceRequestFixture();});afterAll(async()=>{await f?.close();});
 async function blocked(pid:number) {
   for(let i=0;i<150;i++) {if((await f.db.query<{waiting:boolean}>('SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))) AS waiting',[pid])).rows[0].waiting)return;
     await new Promise(resolve=>setTimeout(resolve,10));}throw new Error('Command did not reach the expected lock');
 }
 it('duas criações da mesma chave geram um único pedido',async()=>{
   const user=await f.client(),key=randomUUID(),responses=await Promise.all([f.createRequest(user,completeRequest(),key),f.createRequest(user,completeRequest(),key)]);
   expect(responses.map(r=>r.statusCode).sort()).toEqual([200,201]);expect(responses[0].json().id).toBe(responses[1].json().id);
 });
 it('publicações concorrentes vencem CAS uma única vez',async()=>{
   const user=await f.client(),own=(await f.createRequest(user)).json<OwnRequest>();
   const responses=await Promise.all([f.publishRequest(user,own),f.publishRequest(user,own)]);expect(responses.map(r=>r.statusCode).sort()).toEqual([200,409]);
   expect((await f.db.query('SELECT 1 FROM marketplace_request_versions WHERE request_id=$1',[own.id])).rowCount).toBe(1);
 });
 it.each(['role','session','user','org','privacy'] as const)('espera de identidade revalida %s antes de publicar',async change=>{
   const user=await f.client(),own=(await f.createRequest(user)).json<OwnRequest>(),holder=await f.db.pool.connect();let pending:ReturnType<typeof f.publishRequest>|undefined;
   try {
     await holder.query('BEGIN');await holder.query('SELECT pg_advisory_xact_lock(hashtextextended($1,4))',[user.orgId]);
     const pid=(await holder.query<{pid:number}>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
     pending=f.publishRequest(user,own);pending.then(()=>undefined);await blocked(pid);
     if(change==='role') await holder.query("UPDATE users SET roles=ARRAY['teacher'] WHERE id=$1",[user.userId]);
     if(change==='session') await holder.query('UPDATE sessions SET revoked_at=clock_timestamp() WHERE user_id=$1',[user.userId]);
     if(change==='user') await holder.query("UPDATE users SET status='suspended' WHERE id=$1",[user.userId]);
     if(change==='org') await holder.query("UPDATE orgs SET status='suspended' WHERE id=$1",[user.orgId]);
     if(change==='privacy') await holder.query('UPDATE users SET privacy_erasure_started_at=clock_timestamp() WHERE id=$1',[user.userId]);
     await holder.query('COMMIT');expect((await pending).statusCode).toBe(change==='role'?403:401);
     expect((await f.db.query('SELECT 1 FROM marketplace_request_versions WHERE request_id=$1',[own.id])).rowCount).toBe(0);
   }finally {await holder.query('ROLLBACK');holder.release();await pending;}
 });
 it('publicação enfileirada no pedido não incorpora edição desconhecida',async()=>{
   const user=await f.client(),own=(await f.createRequest(user)).json<OwnRequest>(),holder=await f.db.pool.connect();let pending:ReturnType<typeof f.publishRequest>|undefined;
   try {
     await holder.query('BEGIN');await holder.query('SELECT id FROM marketplace_requests WHERE id=$1 FOR UPDATE',[own.id]);
     const pid=(await holder.query<{pid:number}>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
     pending=f.publishRequest(user,own);pending.then(()=>undefined);await blocked(pid);
     await holder.query('UPDATE marketplace_requests SET draft=$2,revision=revision+1,draft_revision=draft_revision+1 WHERE id=$1',[own.id,{...own.draft,title:'Título de outra aba'}]);
     await holder.query('COMMIT');expect((await pending).statusCode).toBe(409);
     expect((await f.db.query('SELECT 1 FROM marketplace_request_versions WHERE request_id=$1',[own.id])).rowCount).toBe(0);
   }finally {await holder.query('ROLLBACK');holder.release();await pending;}
 });
 it('revogação de mentor aguardando candidatura fecha o mural após o lock',async()=>{
   const mentor=await f.approved(),user=await f.client(mentor),own=(await f.publishRequest(user,(await f.createRequest(user)).json())).json<OwnRequest>();
   const holder=await f.db.pool.connect();let pending:ReturnType<typeof f.call>|undefined;
   try {
     await holder.query('BEGIN');await holder.query('SELECT user_id FROM mentor_applications WHERE user_id=$1 FOR UPDATE',[mentor.userId]);
     const pid=(await holder.query<{pid:number}>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
     pending=f.call(mentor,`/api/marketplace/requests/${own.id}`);pending.then(()=>undefined);await blocked(pid);
     await holder.query("UPDATE mentor_applications SET status='suspended',revision=revision+1 WHERE user_id=$1",[mentor.userId]);
     await holder.query('COMMIT');expect((await pending).statusCode).toBe(403);
   }finally {await holder.query('ROLLBACK');holder.release();await pending;}
 });
 it('horizonte365d não é renovado por publicação e oculta conteúdo antes do job',async()=>{
   const user=await f.client(),id=randomUUID(),oldId=randomUUID();
   for(const [target,days] of [[id,364],[oldId,366]] as const) await f.db.query(`INSERT INTO marketplace_requests(id,org_id,client_id,service_type,draft,client_key,fingerprint,created_at)
     VALUES($1,$2,$3,'human_review',$4,$5,repeat('a',64),clock_timestamp()-$6*interval '1 day')`,[target,user.orgId,user.userId,completeRequest(),randomUUID(),days]);
   const own=await f.readRequest(user,id),published=(await f.publishRequest(user,own)).json<OwnRequest>();
   expect(published.expiresAt).toBe(published.contentExpiresAt);
   expect((await f.call(user,`${ownRequests}/${oldId}`)).statusCode).toBe(404);
   expect((await f.call(user,`${ownRequests}/${oldId}/publish`,'POST',{expectedRevision:1,previewConfirmed:true})).statusCode).toBe(404);
   expect((await f.call(user,ownRequests)).json().requests.map((r:{id:string})=>r.id)).not.toContain(oldId);
 });
 it('identidade/versionamento são imutáveis e DELETE exige owner+manutenção',async()=>{
   const user=await f.client(),own=(await f.publishRequest(user,(await f.createRequest(user)).json())).json<OwnRequest>();
   for(const sql of ['UPDATE marketplace_request_versions SET publication_days=1 WHERE request_id=$1','DELETE FROM marketplace_request_versions WHERE request_id=$1',
     'DELETE FROM marketplace_requests WHERE id=$1',"UPDATE marketplace_requests SET service_type='private_lesson',revision=revision+1 WHERE id=$1"])
     await expect(f.db.query(sql,[own.id])).rejects.toMatchObject({code:'23514'});
   await f.db.query('UPDATE users SET privacy_erasure_started_at=clock_timestamp() WHERE id=$1',[user.userId]);
   await f.db.transaction(async client=>{await client.query("SELECT set_config('matraca.privacy_maintenance','on',true)");
     await client.query('DELETE FROM marketplace_request_versions WHERE request_id=$1',[own.id]);await client.query('DELETE FROM marketplace_requests WHERE id=$1',[own.id]);});
   expect((await f.db.query('SELECT 1 FROM marketplace_requests WHERE id=$1',[own.id])).rowCount).toBe(0);
 });
});
