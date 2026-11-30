import { randomUUID } from 'node:crypto';
import { afterAll,beforeAll,describe,expect,it } from 'vitest';
import { completeOffer,createMentorOfferFixture,ownOffers } from './mentor-offer-fixture.js';
import type { OwnOffer } from '../server/mentor-offers.js';

describe('AV07 concorrência e revogação em ofertas',()=>{
  let f:Awaited<ReturnType<typeof createMentorOfferFixture>>;
  beforeAll(async()=>{f=await createMentorOfferFixture();});
  afterAll(async()=>{await f?.close();});
  const offer=(response:{json:<T>()=>T})=>response.json<{offer:OwnOffer}>().offer;
  async function waitBlocked(pid:number) {
    for(let attempt=0;attempt<100;attempt++) {
      if((await f.db.query<{waiting:boolean}>('SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))) AS waiting',[pid])).rows[0].waiting) return;
      await new Promise(resolve=>setTimeout(resolve,10));
    }
    throw new Error('Synthetic command did not wait on expected lock');
  }

  it('duas criações com mesma chave criam uma oferta; payload diferente conflita',async()=>{
    const user=await f.approved(),key=randomUUID();
    const responses=await Promise.all([f.create(user,completeOffer(),key),f.create(user,completeOffer(),key)]);
    expect(responses.map(response=>response.statusCode).sort()).toEqual([200,201]);
    expect(offer(responses[0]).id).toBe(offer(responses[1]).id);
    const second=randomUUID(),mixed=await Promise.all([f.create(user,completeOffer(),second),f.create(user,{...completeOffer(),priceCents:1},second)]);
    expect(mixed.map(response=>response.statusCode).sort()).toEqual([201,409]);
    expect((await f.db.query('SELECT 1 FROM mentor_offers WHERE mentor_id=$1',[user.userId])).rowCount).toBe(2);
  });

  it('duas publicações da mesma revisão produzem uma versão e um evento',async()=>{
    const user=await f.approved(),draft=offer(await f.create(user)),body={expectedRevision:1,policyVersion:'marketplace-demo-v1'};
    const responses=await Promise.all([1,2].map(()=>f.call(user,`${ownOffers}/${draft.id}/publish`,'POST',body)));
    expect(responses.map(response=>response.statusCode).sort()).toEqual([200,409]);
    expect((await f.db.query('SELECT 1 FROM mentor_offer_versions WHERE offer_id=$1',[draft.id])).rowCount).toBe(1);
    expect((await f.db.query("SELECT 1 FROM audit_events WHERE actor_user_id=$1 AND event_type='mentor_offer_published'",[user.userId])).rowCount).toBe(1);
  });

  it('publicação disputando edição não mistura preço e escopo de revisões',async()=>{
    const user=await f.approved(),draft=offer(await f.create(user));
    const [edit,publish]=await Promise.all([f.saveOffer(user,draft,{...draft.draft,title:'Título concorrente',priceCents:90000}),
      f.call(user,`${ownOffers}/${draft.id}/publish`,'POST',{expectedRevision:1,policyVersion:'marketplace-demo-v1'})]);
    expect([edit.statusCode,publish.statusCode].sort()).toEqual([200,409]);
    const current=await f.readOffer(user,draft.id);
    if(publish.statusCode===200) expect(current.published?.document).toMatchObject({title:draft.draft.title,priceCents:10000});
    else expect(current).toMatchObject({status:'draft',published:null,draft:{title:'Título concorrente',priceCents:90000}});
  });

  it.each(['role','session','user','org','privacy'] as const)('publicação aguardando lock revalida %s',async change=>{
    const user=await f.approved(),draft=offer(await f.create(user)),holder=await f.db.pool.connect();
    let pending:ReturnType<typeof f.call>|undefined;
    try {
      await holder.query('BEGIN');await holder.query('SELECT pg_advisory_xact_lock(hashtextextended($1,4))',[user.orgId]);
      const pid=(await holder.query<{pid:number}>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      pending=f.call(user,`${ownOffers}/${draft.id}/publish`,'POST',{expectedRevision:1,policyVersion:'marketplace-demo-v1'});
      pending.then(()=>undefined);await waitBlocked(pid);
      if(change==='role') await holder.query("UPDATE users SET roles=ARRAY['student'] WHERE id=$1",[user.userId]);
      if(change==='session') await holder.query('UPDATE sessions SET revoked_at=clock_timestamp() WHERE user_id=$1',[user.userId]);
      if(change==='user') await holder.query("UPDATE users SET status='suspended' WHERE id=$1",[user.userId]);
      if(change==='org') await holder.query("UPDATE orgs SET status='suspended' WHERE id=$1",[user.orgId]);
      if(change==='privacy') await holder.query('UPDATE users SET privacy_erasure_started_at=clock_timestamp() WHERE id=$1',[user.userId]);
      await holder.query('COMMIT');expect((await pending).statusCode).toBe(change==='role'?403:401);
      expect((await f.db.query('SELECT 1 FROM mentor_offer_versions WHERE offer_id=$1',[draft.id])).rowCount).toBe(0);
      expect((await f.db.query('SELECT status,revision FROM mentor_offers WHERE id=$1',[draft.id])).rows[0]).toEqual({status:'draft',revision:1});
    } finally {await holder.query('ROLLBACK');holder.release();await pending;}
  });

  it('suspensão confirmada no lock da candidatura impede publicação enfileirada',async()=>{
    const user=await f.approved(),draft=offer(await f.create(user)),holder=await f.db.pool.connect();let pending:ReturnType<typeof f.call>|undefined;
    try {
      await holder.query('BEGIN');await holder.query('SELECT user_id FROM mentor_applications WHERE user_id=$1 FOR UPDATE',[user.userId]);
      const pid=(await holder.query<{pid:number}>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      pending=f.call(user,`${ownOffers}/${draft.id}/publish`,'POST',{expectedRevision:1,policyVersion:'marketplace-demo-v1'});
      pending.then(()=>undefined);await waitBlocked(pid);
      await holder.query("UPDATE mentor_applications SET status='suspended',revision=revision+1 WHERE user_id=$1",[user.userId]);
      await holder.query('COMMIT');expect((await pending).statusCode).toBe(403);
      expect((await f.db.query('SELECT 1 FROM mentor_offer_versions WHERE offer_id=$1',[draft.id])).rowCount).toBe(0);
    } finally {await holder.query('ROLLBACK');holder.release();await pending;}
  });

  it('CAS é reavaliado depois de aguardar a oferta bloqueada',async()=>{
    const user=await f.approved(),draft=offer(await f.create(user)),holder=await f.db.pool.connect();let pending:ReturnType<typeof f.call>|undefined;
    try {
      await holder.query('BEGIN');await holder.query('SELECT id FROM mentor_offers WHERE id=$1 FOR UPDATE',[draft.id]);
      const pid=(await holder.query<{pid:number}>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      pending=f.call(user,`${ownOffers}/${draft.id}/publish`,'POST',{expectedRevision:1,policyVersion:'marketplace-demo-v1'});
      pending.then(()=>undefined);await waitBlocked(pid);
      await holder.query(`UPDATE mentor_offers SET draft=$2,revision=revision+1,draft_revision=draft_revision+1,updated_at=clock_timestamp()
        WHERE id=$1`,[draft.id,{...draft.draft,priceCents:50000}]);
      await holder.query('COMMIT');expect((await pending).statusCode).toBe(409);
      expect((await f.db.query('SELECT 1 FROM mentor_offer_versions WHERE offer_id=$1',[draft.id])).rowCount).toBe(0);
    } finally {await holder.query('ROLLBACK');holder.release();await pending;}
  });

  it('FK do ponteiro rejeita versão de outra oferta e exclusão física exige manutenção',async()=>{
    const user=await f.approved(),first=offer(await f.publish(user,offer(await f.create(user)))),second=offer(await f.create(user));
    await expect(f.db.transaction(async client=>{
      await client.query("UPDATE mentor_offers SET status='published',published_version=1,revision=revision+1 WHERE id=$1",[second.id]);
    })).rejects.toMatchObject({code:'23503'});
    await f.db.query('UPDATE users SET privacy_erasure_started_at=clock_timestamp() WHERE id=$1',[user.userId]);
    await f.db.transaction(async client=>{
      await client.query("SELECT set_config('matraca.privacy_maintenance','on',true)");
      // The deferred pointer lets explicit erasure delete a frozen account without updating an active-identity row.
      await client.query('DELETE FROM mentor_offer_versions WHERE mentor_id=$1',[user.userId]);
      await client.query('DELETE FROM mentor_offers WHERE mentor_id=$1',[user.userId]);
    });
    expect((await f.db.query('SELECT 1 FROM mentor_offers WHERE id=ANY($1::uuid[])',[[first.id,second.id]])).rowCount).toBe(0);
  });
});
