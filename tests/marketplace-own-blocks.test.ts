import { afterEach,beforeEach,describe,expect,it } from 'vitest';
import { createConversationFixture } from './marketplace-conversation-fixture.js';
import { applyPrivacy,privacyPlan } from '../server/privacy-retention.js';
import type { OwnBlocksPage } from '../server/marketplace-conversation-contract.js';

let f:Awaited<ReturnType<typeof createConversationFixture>>,blockId:string,oppositeBlockId:string;
beforeEach(async()=>{f=await createConversationFixture();});
afterEach(async()=>{await f?.close();});
const base='/api/marketplace/me/blocks';
const blockPath=(id:string)=>`${base}/${id}/unblock`;
async function seedBlock(both=false) {
  blockId=(await f.db.query<{id:string}>('INSERT INTO marketplace_blocks(org_id,blocker_id,blocked_id,active) VALUES($1,$2,$3,true) RETURNING id',[f.customer.orgId,f.customer.userId,f.mentor.userId])).rows[0].id;
  if(both) oppositeBlockId=(await f.db.query<{id:string}>('INSERT INTO marketplace_blocks(org_id,blocker_id,blocked_id,active) VALUES($1,$2,$3,true) RETURNING id',[f.customer.orgId,f.mentor.userId,f.customer.userId])).rows[0].id;
}
async function waitBlocked(pid:number) {
  await expect.poll(async()=> (await f.db.query<{waiting:boolean}>(
    'SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))) AS waiting',[pid])).rows[0].waiting,
  {timeout:3000,interval:10}).toBe(true);
}
describe('own marketplace blocks survive conversation retention',()=>{
  it('allows own unblock after the request expires and its entire negotiation is physically purged',async()=>{
    const expired=await f.negotiation(f.customer,f.mentor,366);await seedBlock(true);
    expect((await f.call(f.customer,`${expired.path}/unblock`,'POST',{expectedBlockRevision:1})).statusCode).toBe(403);
    const before=(await f.call(f.customer,base)).json<OwnBlocksPage>();expect(before.blocks).toHaveLength(1);
    const plan=await privacyPlan(f.db,f.storage,{});
    expect(plan.marketplace).toMatchObject({requests:1,proposals:1,blocks:0});
    await applyPrivacy(f.db,f.storage,{},plan.fingerprint);
    expect((await f.db.query('SELECT 1 FROM marketplace_proposals WHERE id=$1',[expired.proposalId])).rowCount).toBe(0);
    expect((await f.call(f.customer,`${expired.path}/unblock`,'POST',{expectedBlockRevision:1})).statusCode).toBe(404);
    const after=(await f.call(f.customer,base)).json<OwnBlocksPage>();expect(after).toEqual(before);
    const result=await f.call(f.customer,blockPath(blockId),'POST',{expectedRevision:1});
    expect(result.statusCode).toBe(200);expect(result.json()).toEqual({blockId,revision:2,active:false});
    expect(result.body).not.toContain(f.customer.userId);expect(result.body).not.toContain(f.mentor.userId);
    expect((await f.call(f.customer,base)).json().blocks).toEqual([]);
    expect((await f.call(f.mentor,base)).json().blocks).toHaveLength(1);
    expect((await f.db.query('SELECT active FROM marketplace_blocks WHERE blocker_id=$1',[f.mentor.userId])).rows[0].active).toBe(true);
    expect((await f.call(f.mentor,blockPath(oppositeBlockId),'POST',{expectedRevision:1})).statusCode).toBe(200);
    expect((await f.db.query('SELECT 1 FROM marketplace_blocks WHERE active')).rowCount).toBe(0);
  });
  it('returns own active rows only and never identifies a historically anonymous counterpart',async()=>{
    await seedBlock();const other=await f.participant(),partner=await f.actor('partner',['student']);
    const response=await f.call(f.customer,base),page=response.json<OwnBlocksPage>();
    expect(response.statusCode).toBe(200);expect(page.blocks[0]).toMatchObject({blockId,revision:1,peerLabel:'Pessoa bloqueada'});
    expect(blockId).not.toBe(f.customer.userId);expect(blockId).not.toBe(f.mentor.userId);
    for(const text of [f.customer.userId,f.mentor.userId,f.customer.email,f.mentor.email,'Pessoa profissional','proposal','requestId','blockedByPeer']) expect(response.body).not.toContain(text);
    expect((await f.call(f.mentor,base)).json().blocks).toEqual([]);
    expect((await f.call(other,base)).json().blocks).toEqual([]);
    expect((await f.call(partner,base)).statusCode).toBe(403);
    expect((await f.call(f.mentor,blockPath(blockId),'POST',{expectedRevision:1})).statusCode).toBe(404);
    expect((await f.call(other,blockPath(blockId),'POST',{expectedRevision:1})).statusCode).toBe(404);
    expect((await f.call(f.customer,blockPath(f.mentor.userId),'POST',{expectedRevision:1})).statusCode).toBe(404);
    expect((await f.db.query('SELECT active,revision FROM marketplace_blocks')).rows).toEqual([{active:true,revision:1}]);
  });
  it('still lets the actor remove a block of a suspended counterpart without recreating an absent row',async()=>{
    await seedBlock();await f.db.query("UPDATE users SET status='suspended' WHERE id=$1",[f.mentor.userId]);
    expect((await f.call(f.customer,base)).json().blocks).toHaveLength(1);
    expect((await f.call(f.customer,blockPath(blockId),'POST',{expectedRevision:1})).statusCode).toBe(200);
    const absent=await f.participant();
    expect((await f.call(f.customer,blockPath(absent.userId),'POST',{expectedRevision:1})).statusCode).toBe(404);
    expect((await f.db.query('SELECT count(*)::int AS n FROM marketplace_blocks')).rows[0].n).toBe(1);
  });
  it('keeps strict CAS and idempotence without spending extra quota',async()=>{
    await seedBlock();
    expect((await f.call(f.customer,blockPath(blockId),'POST',{expectedBlockRevision:1})).statusCode).toBe(400);
    expect((await f.call(f.customer,blockPath(blockId),'POST',{expectedRevision:2})).statusCode).toBe(409);
    const results=await Promise.all([1,2].map(()=>f.call(f.customer,blockPath(blockId),'POST',{expectedRevision:1})));
    expect(results.map(row=>row.statusCode)).toEqual([200,200]);
    for(const response of results) expect(response.json()).toEqual({blockId,revision:2,active:false});
    expect((await f.db.query("SELECT quantity FROM marketplace_action_limits WHERE action='block_change'")).rows).toEqual([{quantity:1}]);
  });
  it('keeps a distinct immutable handle through unblock and a later reblock',async()=>{
    const n=await f.negotiation();await seedBlock(true);
    expect(blockId).not.toBe(oppositeBlockId);
    expect((await f.call(f.customer,blockPath(oppositeBlockId),'POST',{expectedRevision:1})).statusCode).toBe(404);
    expect((await f.call(f.customer,blockPath(blockId),'POST',{expectedRevision:1})).statusCode).toBe(200);
    expect((await f.call(f.customer,`${n.path}/block`,'POST',{expectedBlockRevision:2})).statusCode).toBe(200);
    expect((await f.call(f.customer,base)).json().blocks[0]).toMatchObject({blockId,revision:3});
    await expect(f.db.query('UPDATE marketplace_blocks SET id=gen_random_uuid(),revision=revision+1 WHERE id=$1',[blockId])).rejects.toMatchObject({code:'23514'});
    expect((await f.db.query('SELECT id,active,revision FROM marketplace_blocks WHERE id=$1',[blockId])).rows).toEqual([{id:blockId,active:true,revision:3}]);
  });
  it('shares the existing change quota while leaving the block intact on rejection',async()=>{
    await seedBlock();
    await f.db.query(`INSERT INTO marketplace_action_limits(org_id,actor_id,action,scope_key,quantity,window_started_at,window_seconds)
      VALUES($1,$2,'block_change','account',10,clock_timestamp(),900)`,[f.customer.orgId,f.customer.userId]);
    expect((await f.call(f.customer,blockPath(blockId),'POST',{expectedRevision:1})).statusCode).toBe(429);
    expect((await f.db.query('SELECT active,revision FROM marketplace_blocks')).rows).toEqual([{active:true,revision:1}]);
  });
  it('filters a counterpart already entering erasure and refuses to mutate its relationship',async()=>{
    await seedBlock();await f.db.query('UPDATE users SET privacy_erasure_started_at=clock_timestamp() WHERE id=$1',[f.mentor.userId]);
    expect((await f.call(f.customer,base)).json().blocks).toEqual([]);
    expect((await f.call(f.customer,blockPath(blockId),'POST',{expectedRevision:1})).statusCode).toBe(404);
    expect((await f.db.query('SELECT active,revision FROM marketplace_blocks')).rows).toEqual([{active:true,revision:1}]);
  });
  it.each(['session','role','privacy'] as const)('revalidates queued own unblock after actor %s changes',async change=>{
    await seedBlock();const holder=await f.db.pool.connect();let pending:ReturnType<typeof f.call>|undefined;
    try {
      await holder.query('BEGIN');await holder.query('SELECT pg_advisory_xact_lock(hashtextextended($1,4))',[f.customer.orgId]);
      const pid=(await holder.query<{pid:number}>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      pending=f.call(f.customer,blockPath(blockId),'POST',{expectedRevision:1});pending.then(()=>undefined);await waitBlocked(pid);
      if(change==='session') await holder.query('UPDATE sessions SET revoked_at=clock_timestamp() WHERE user_id=$1',[f.customer.userId]);
      if(change==='role') await holder.query("UPDATE users SET roles=ARRAY['teacher'] WHERE id=$1",[f.customer.userId]);
      if(change==='privacy') await holder.query('UPDATE users SET privacy_erasure_started_at=clock_timestamp() WHERE id=$1',[f.customer.userId]);
      await holder.query('COMMIT');expect([401,403]).toContain((await pending).statusCode);
      expect((await f.db.query('SELECT active,revision FROM marketplace_blocks')).rows).toEqual([{active:true,revision:1}]);
    }finally{await holder.query('ROLLBACK');holder.release();await pending;}
  });
  it('does not resurrect a block purged while the command is waiting',async()=>{
    await seedBlock();const holder=await f.db.pool.connect();let pending:ReturnType<typeof f.call>|undefined;
    try {
      await holder.query('BEGIN');await holder.query('SELECT pg_advisory_xact_lock(hashtextextended($1,4))',[f.customer.orgId]);
      const pid=(await holder.query<{pid:number}>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      pending=f.call(f.customer,blockPath(blockId),'POST',{expectedRevision:1});pending.then(()=>undefined);await waitBlocked(pid);
      await holder.query('UPDATE users SET privacy_erasure_started_at=clock_timestamp() WHERE id=$1',[f.mentor.userId]);
      await holder.query('DELETE FROM marketplace_blocks WHERE blocked_id=$1',[f.mentor.userId]);
      await holder.query('COMMIT');expect((await pending).statusCode).toBe(404);
      expect((await f.db.query('SELECT count(*)::int AS n FROM marketplace_blocks')).rows[0].n).toBe(0);
      expect((await f.db.query('SELECT count(*)::int AS n FROM marketplace_action_limits')).rows[0].n).toBe(0);
    }finally{await holder.query('ROLLBACK');holder.release();await pending;}
  });
});
