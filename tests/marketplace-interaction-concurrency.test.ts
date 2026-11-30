import { randomUUID } from 'node:crypto';
import { afterEach,beforeEach,describe,expect,it } from 'vitest';
import { createConversationFixture } from './marketplace-conversation-fixture.js';

let f:Awaited<ReturnType<typeof createConversationFixture>>;
beforeEach(async()=>{f=await createConversationFixture();});
afterEach(async()=>{await f?.close();});
async function waitBlocked(pid:number) {
  await expect.poll(async()=> (await f.db.query<{waiting:boolean}>(
    'SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))) AS waiting',[pid])).rows[0].waiting,
  {timeout:3000,interval:10}).toBe(true);
}
describe('marketplace interaction locks and durable quotas',()=>{
  it.each(['session','role','privacy'] as const)('revalidates queued send after %s change without inserting message or quota',async change=>{
    const n=await f.negotiation(),holder=await f.db.pool.connect();let pending:ReturnType<typeof f.send>|undefined;
    try {
      await holder.query('BEGIN');await holder.query('SELECT pg_advisory_xact_lock(hashtextextended($1,4))',[f.customer.orgId]);
      const pid=(await holder.query<{pid:number}>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      pending=f.send(f.customer,n.path);pending.then(()=>undefined);await waitBlocked(pid);
      if(change==='session') await holder.query('UPDATE sessions SET revoked_at=clock_timestamp() WHERE user_id=$1',[f.customer.userId]);
      if(change==='role') await holder.query("UPDATE users SET roles=ARRAY['teacher'] WHERE id=$1",[f.customer.userId]);
      if(change==='privacy') await holder.query('UPDATE users SET privacy_erasure_started_at=clock_timestamp() WHERE id=$1',[f.customer.userId]);
      await holder.query('COMMIT');expect([401,403]).toContain((await pending).statusCode);
      expect((await f.db.query('SELECT count(*)::int AS n FROM marketplace_messages')).rows[0].n).toBe(0);
      expect((await f.db.query('SELECT count(*)::int AS n FROM marketplace_action_limits')).rows[0].n).toBe(0);
    }finally{await holder.query('ROLLBACK');holder.release();await pending;}
  });
  it('withholds queued operational context after the operator session is revoked',async()=>{
    const n=await f.negotiation(),target=(await f.send(f.mentor,n.path,'Mensagem privada')).json().message.id;
    const report=(await f.report(f.customer,n.path,target)).json().report,holder=await f.db.pool.connect();let pending:ReturnType<typeof f.call>|undefined;
    try {
      await holder.query('BEGIN');await holder.query('SELECT pg_advisory_xact_lock(hashtextextended($1,4))',[f.customer.orgId]);
      const pid=(await holder.query<{pid:number}>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      pending=f.call(f.operator,`/api/backoffice/marketplace/reports/${report.id}`);pending.then(()=>undefined);await waitBlocked(pid);
      await holder.query('UPDATE sessions SET revoked_at=clock_timestamp() WHERE user_id=$1',[f.operator.userId]);
      await holder.query('COMMIT');expect((await pending).statusCode).toBe(401);expect((await pending).body).not.toContain('Mensagem privada');
      expect((await f.db.query('SELECT count(*)::int AS n FROM marketplace_moderation_access_events')).rows[0].n).toBe(0);
    }finally{await holder.query('ROLLBACK');holder.release();await pending;}
  });
  it('a block waiting to release a selection serializes the subsequent send',async()=>{
    const n=await f.negotiation();await f.reserve(n);
    const holder=await f.db.pool.connect();let block:ReturnType<typeof f.call>|undefined,send:ReturnType<typeof f.send>|undefined;
    try {
      await holder.query('BEGIN');await holder.query('SELECT id FROM marketplace_requests WHERE id=$1 FOR UPDATE',[n.requestId]);
      const pid=(await holder.query<{pid:number}>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      block=f.call(f.customer,`${n.path}/block`,'POST',{expectedBlockRevision:0});block.then(()=>undefined);await waitBlocked(pid);
      send=f.send(f.mentor,n.path);send.then(()=>undefined);
      await holder.query('COMMIT');expect((await block).statusCode).toBe(200);expect((await send).statusCode).toBe(403);
      expect((await f.db.query('SELECT status FROM marketplace_selections')).rows).toEqual([{status:'released'}]);
      expect((await f.db.query('SELECT count(*)::int AS n FROM marketplace_messages')).rows[0].n).toBe(0);
    }finally{await holder.query('ROLLBACK');holder.release();await block;await send;}
  });
  it('quota admission is atomic for concurrent sends on different proposals',async()=>{
    const first=await f.negotiation(),second=await f.negotiation();
    await f.db.query(`INSERT INTO marketplace_action_limits(org_id,actor_id,action,scope_key,quantity,window_started_at,window_seconds)
      VALUES($1,$2,'message_send','account',29,clock_timestamp(),900)`,[f.customer.orgId,f.customer.userId]);
    const responses=await Promise.all([f.send(f.customer,first.path),f.send(f.customer,second.path)]);
    expect(responses.map(row=>row.statusCode).sort()).toEqual([201,429]);
    expect((await f.db.query('SELECT count(*)::int AS n FROM marketplace_messages')).rows[0].n).toBe(1);
    expect((await f.db.query("SELECT quantity FROM marketplace_action_limits WHERE scope_key='account'")).rows[0].quantity).toBe(30);
  });
  it('the opposite directional block remains effective after the actor unblocks',async()=>{
    const n=await f.negotiation();
    expect((await f.call(f.customer,`${n.path}/block`,'POST',{expectedBlockRevision:0})).statusCode).toBe(200);
    expect((await f.call(f.mentor,`${n.path}/block`,'POST',{expectedBlockRevision:0})).statusCode).toBe(200);
    const unblocked=await f.call(f.customer,`${n.path}/unblock`,'POST',{expectedBlockRevision:1});
    expect(unblocked.statusCode).toBe(200);expect(unblocked.json().access).toMatchObject({ownBlockActive:false,canSend:false});
    expect((await f.send(f.customer,n.path)).statusCode).toBe(403);
  });
  it('caps effective block changes and does not spend quota on noops',async()=>{
    const n=await f.negotiation();
    for(let index=0;index<10;index++) expect((await f.call(f.customer,`${n.path}/${index%2?'unblock':'block'}`,'POST',{expectedBlockRevision:index})).statusCode).toBe(200);
    expect((await f.call(f.customer,`${n.path}/unblock`,'POST',{expectedBlockRevision:0})).statusCode).toBe(200);
    expect((await f.call(f.customer,`${n.path}/block`,'POST',{expectedBlockRevision:10})).statusCode).toBe(429);
    expect((await f.db.query('SELECT active,revision FROM marketplace_blocks')).rows[0]).toEqual({active:false,revision:10});
  });
  it('rejects a 201st message regardless of available request quota',async()=>{
    const n=await f.negotiation();
    await f.db.query(`INSERT INTO marketplace_messages(org_id,request_id,proposal_id,client_id,mentor_id,sender_id,proposal_version,body,client_key,fingerprint)
      SELECT $1,$2,$3,$4,$5,$4,1,'Histórico sintético',gen_random_uuid(),$6 FROM generate_series(1,200)`,
    [f.customer.orgId,n.requestId,n.proposalId,f.customer.userId,f.mentor.userId,'d'.repeat(64)]);
    expect((await f.send(f.customer,n.path)).statusCode).toBe(429);
    expect((await f.db.query('SELECT count(*)::int AS n FROM marketplace_action_limits')).rows[0].n).toBe(0);
  });

  it('rechecks commercial expiration after waiting on the durable message quota',async()=>{
    const n=await f.negotiation(f.customer,f.mentor,0,1),holder=await f.db.pool.connect();let pending:ReturnType<typeof f.send>|undefined;
    await f.db.query(`INSERT INTO marketplace_action_limits(org_id,actor_id,action,scope_key,quantity,window_started_at,window_seconds)
      VALUES($1,$2,'message_send','account',1,clock_timestamp(),900)`,[f.customer.orgId,f.customer.userId]);
    try {
      await holder.query('BEGIN');await holder.query("SELECT 1 FROM marketplace_action_limits WHERE actor_id=$1 AND action='message_send' FOR UPDATE",[f.customer.userId]);
      const pid=(await holder.query<{pid:number}>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      pending=f.send(f.customer,n.path);pending.then(()=>undefined);await waitBlocked(pid);
      await expect.poll(async()=> (await holder.query<{expired:boolean}>(
        'SELECT valid_until<=clock_timestamp() AS expired FROM marketplace_proposal_versions WHERE proposal_id=$1',[n.proposalId])).rows[0].expired,
      {timeout:3000,interval:25}).toBe(true);
      await holder.query('COMMIT');expect((await pending).statusCode).toBe(403);
      expect((await f.db.query('SELECT count(*)::int AS n FROM marketplace_messages')).rows[0].n).toBe(0);
      expect((await f.db.query('SELECT scope_key,quantity FROM marketplace_action_limits')).rows).toEqual([{scope_key:'account',quantity:1}]);
    }finally{await holder.query('ROLLBACK');holder.release();await pending;}
  });
  it('does not create a report if aggregate retention expires while waiting on its quota',async()=>{
    const n=await f.negotiation(f.customer,f.mentor,365-1/86400),holder=await f.db.pool.connect();let pending:ReturnType<typeof f.report>|undefined;
    await f.db.query(`INSERT INTO marketplace_action_limits(org_id,actor_id,action,scope_key,quantity,window_started_at,window_seconds)
      VALUES($1,$2,'report_submit','account',1,clock_timestamp(),86400)`,[f.customer.orgId,f.customer.userId]);
    try {
      await holder.query('BEGIN');await holder.query("SELECT 1 FROM marketplace_action_limits WHERE actor_id=$1 AND action='report_submit' FOR UPDATE",[f.customer.userId]);
      const pid=(await holder.query<{pid:number}>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      pending=f.report(f.customer,n.path,null);pending.then(()=>undefined);await waitBlocked(pid);
      await expect.poll(async()=> (await holder.query<{expired:boolean}>(
        "SELECT created_at<=clock_timestamp()-interval '365 days' AS expired FROM marketplace_requests WHERE id=$1",[n.requestId])).rows[0].expired,
      {timeout:3000,interval:25}).toBe(true);
      await holder.query('COMMIT');expect((await pending).statusCode).toBe(403);
      expect((await f.db.query('SELECT count(*)::int AS n FROM marketplace_reports')).rows[0].n).toBe(0);
      expect((await f.db.query('SELECT quantity FROM marketplace_action_limits')).rows).toEqual([{quantity:1}]);
    }finally{await holder.query('ROLLBACK');holder.release();await pending;}
  });
  it('does not allow message rewriting or unhide through runtime-style SQL',async()=>{
    const n=await f.negotiation(),id=(await f.send(f.mentor,n.path)).json().message.id;
    await expect(f.db.query('UPDATE marketplace_messages SET body=$2 WHERE id=$1',[id,'Reescrita'])).rejects.toMatchObject({code:'23514'});
    await f.db.query('UPDATE marketplace_messages SET hidden_at=clock_timestamp() WHERE id=$1',[id]);
    await expect(f.db.query('UPDATE marketplace_messages SET hidden_at=NULL WHERE id=$1',[id])).rejects.toMatchObject({code:'23514'});
    expect((await f.send(f.customer,n.path,'Mensagem seguinte',randomUUID())).statusCode).toBe(201);
  });
});
