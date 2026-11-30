import { afterAll,beforeAll,describe,expect,it } from 'vitest';
import { createMentorProfileFixture,professional } from './mentor-profile-fixture.js';

describe('AV06 decisões, revogação e arquivos concorrentes',()=>{
  let f:Awaited<ReturnType<typeof createMentorProfileFixture>>;
  beforeAll(async()=>{f=await createMentorProfileFixture();});
  afterAll(async()=>{await f?.close();});
  async function waitBlocked(pid:number) {
    for(let attempt=0;attempt<100;attempt++) {
      if((await f.db.query<{waiting:boolean}>('SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))) AS waiting',[pid])).rows[0].waiting) return;
      await new Promise(resolve=>setTimeout(resolve,10));
    }
    throw new Error('Synthetic command did not wait on the expected lock');
  }

  it('duas edições concorrentes não misturam rascunhos e não alteram candidatura',async()=>{
    const user=await f.mentor();await f.save(user);
    const responses=await Promise.all(['Texto A','Texto B'].map(displayName=>f.save(user,1,{...professional,displayName})));
    expect(responses.map(item=>item.statusCode).sort()).toEqual([200,409]);
    const current=await f.read(user);expect(current.profile.revision).toBe(2);expect(current.application.revision).toBe(1);
    expect(current.profile.draft.displayName).toBe(responses.find(item=>item.statusCode===200)!.json().profile.draft.displayName);
  });

  it('retirar e reenviar a mesma revisão invalida a decisão anterior',async()=>{
    const user=await f.mentor(),operator=await f.actor('backoffice',['operator']);await f.save(user);await f.submit(user);
    const prior=await f.read(user),body={expectedRevision:1,expectedApplicationRevision:prior.application.revision};
    expect((await f.call(user,'/api/marketplace/me/mentor-profile/withdraw','POST',body)).statusCode).toBe(200);
    await f.submit(user);
    expect((await f.call(operator,`/api/backoffice/marketplace/mentor-profiles/${user.userId}/decisions`,'POST',{...body,action:'approve',reason:'Decisão antiga.'})).statusCode).toBe(409);
    expect((await f.publicRead(user)).statusCode).toBe(404);
    expect((await f.decide(operator,user,'approve')).statusCode).toBe(200);
  });

  it.each(['role','session','privacy'] as const)('edição aguardando lock revalida %s',async change=>{
    const user=await f.mentor();await f.save(user);const holder=await f.db.pool.connect();let pending:ReturnType<typeof f.save>|undefined;
    try {
      await holder.query('BEGIN');await holder.query('SELECT pg_advisory_xact_lock(hashtextextended($1,4))',[user.orgId]);
      const pid=(await holder.query<{pid:number}>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      pending=f.save(user,1,{...professional,displayName:'Nunca salvar'});pending.then(()=>undefined);await waitBlocked(pid);
      if(change==='role') await holder.query("UPDATE users SET roles=ARRAY['student'] WHERE id=$1",[user.userId]);
      if(change==='session') await holder.query('UPDATE sessions SET revoked_at=clock_timestamp() WHERE user_id=$1',[user.userId]);
      if(change==='privacy') await holder.query('UPDATE users SET privacy_erasure_started_at=clock_timestamp() WHERE id=$1',[user.userId]);
      await holder.query('COMMIT');expect((await pending).statusCode).toBe(change==='role'?403:401);
      expect((await f.db.query('SELECT revision,draft FROM mentor_profiles WHERE user_id=$1',[user.userId])).rows[0]).toMatchObject({revision:1,draft:professional});
    } finally {await holder.query('ROLLBACK');holder.release();await pending;}
  });

  it.each(['detail','list'] as const)('leitura pública %s enfileirada não publica após suspensão confirmada',async kind=>{
    const user=await f.mentor(),operator=await f.actor('backoffice',['operator']);await f.save(user);await f.submit(user);await f.decide(operator,user,'approve');
    const holder=await f.db.pool.connect();let pending:ReturnType<typeof f.publicRead>|undefined;
    try {
      await holder.query('BEGIN');await holder.query('SELECT pg_advisory_xact_lock(hashtextextended($1,4))',[user.orgId]);
      const pid=(await holder.query<{pid:number}>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      pending=f.app.inject({method:'GET',url:kind==='detail'?`/api/marketplace/mentors/${user.userId}`:'/api/marketplace/mentors',headers:{host:user.host}});
      pending.then(()=>undefined);await waitBlocked(pid);
      await holder.query("UPDATE mentor_applications SET status='suspended',revision=revision+1 WHERE user_id=$1",[user.userId]);
      await holder.query('COMMIT');const response=await pending;
      if(kind==='detail') expect(response.statusCode).toBe(404);else expect(response.json().mentors).toEqual([]);
    } finally {await holder.query('ROLLBACK');holder.release();await pending;}
  });

  it('aprovação após lock de arquivo rejeita prova retirada durante a espera',async()=>{
    const user=await f.mentor(),operator=await f.actor('backoffice',['operator']),proof=await f.asset(user,'proof');
    await f.save(user,0,professional,null,[proof]);await f.submit(user);
    const holder=await f.db.pool.connect();let pending:ReturnType<typeof f.decide>|undefined;
    try {
      await holder.query('BEGIN');await holder.query('SELECT id FROM mentor_assets WHERE id=$1 FOR UPDATE',[proof]);
      const pid=(await holder.query<{pid:number}>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      pending=f.decide(operator,user,'approve');pending.then(()=>undefined);await waitBlocked(pid);
      await holder.query('UPDATE mentor_assets SET retired_at=clock_timestamp() WHERE id=$1',[proof]);await holder.query('COMMIT');
      expect((await pending).statusCode).toBe(409);expect((await f.publicRead(user)).statusCode).toBe(404);
      expect((await f.db.query("SELECT 1 FROM mentor_profile_events WHERE user_id=$1 AND action='approve'",[user.userId])).rowCount).toBe(0);
    } finally {await holder.query('ROLLBACK');holder.release();await pending;}
  });

  it('operador revogado enquanto aguarda não decide nem grava evento',async()=>{
    const user=await f.mentor(),operator=await f.actor('backoffice',['operator']);await f.save(user);await f.submit(user);
    const holder=await f.db.pool.connect();let pending:ReturnType<typeof f.decide>|undefined;
    try {
      await holder.query('BEGIN');await holder.query('SELECT pg_advisory_xact_lock(hashtextextended($1,4))',[user.orgId]);
      const pid=(await holder.query<{pid:number}>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      pending=f.decide(operator,user,'approve');pending.then(()=>undefined);await waitBlocked(pid);
      await holder.query('UPDATE sessions SET revoked_at=clock_timestamp() WHERE user_id=$1',[operator.userId]);await holder.query('COMMIT');
      expect((await pending).statusCode).toBe(401);
      expect((await f.db.query("SELECT 1 FROM mentor_profile_events WHERE user_id=$1 AND action='approve'",[user.userId])).rowCount).toBe(0);
    } finally {await holder.query('ROLLBACK');holder.release();await pending;}
  });

  it('constraints impedem trocar dono/tipo/validade de asset e reescrever decisão',async()=>{
    const user=await f.mentor(),other=await f.mentor(),proof=await f.asset(user,'proof');await f.save(user);await f.submit(user);
    for(const [column,value] of [['user_id',other.userId],['kind','avatar'],['expires_at','2099-01-01']] as const)
      await expect(f.db.query(`UPDATE mentor_assets SET ${column}=$2 WHERE id=$1`,[proof,value])).rejects.toMatchObject({code:'23514'});
    await expect(f.db.query("UPDATE mentor_profile_events SET reason='Outra versão' WHERE user_id=$1",[user.userId])).rejects.toMatchObject({code:'23514'});
    await expect(f.db.query('DELETE FROM mentor_profile_events WHERE user_id=$1',[user.userId])).rejects.toMatchObject({code:'23514'});
    await f.save(other);
    await expect(f.db.query('UPDATE mentor_profiles SET avatar_asset_id=$2 WHERE user_id=$1',[other.userId,proof])).rejects.toMatchObject({code:'23503'});
  });
});
