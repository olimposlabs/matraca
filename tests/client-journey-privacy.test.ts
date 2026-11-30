import { randomUUID } from 'node:crypto';
import { afterEach,beforeEach,describe,expect,it } from 'vitest';
import { applyPrivacy,privacyPlan } from '../server/privacy-retention.js';
import { createClientJourneyFixture } from './client-journey-fixture.js';

describe('privacidade de metas e onboarding avulsos',()=>{
  let f:Awaited<ReturnType<typeof createClientJourneyFixture>>;
  beforeEach(async()=>{f=await createClientJourneyFixture();});
  afterEach(async()=>{await f?.close();});

  it('expurgo explícito desvincula gravação, remove texto/fingerprint/perfil e preserva terceiros',async()=>{
    const user=await f.actor(),other=await f.actor();
    const own=await f.goal(user,'PRIVATE_GOAL_SENTINEL'),kept=await f.goal(other,'Outro objetivo');
    const rec=await f.recording(user,own.goal),otherRec=await f.recording(other,kept.goal);
    const scope={orgId:user.orgId,userId:user.userId};
    const plan=await privacyPlan(f.db,f.storage,scope);
    expect(plan).toMatchObject({practiceGoals:1,clientOnboarding:1,linkedGoalRecordings:1});
    expect(JSON.stringify(plan)).not.toContain('PRIVATE_GOAL_SENTINEL');
    await applyPrivacy(f.db,f.storage,scope,plan.fingerprint);
    expect((await f.db.query('SELECT id FROM practice_goals WHERE user_id=$1',[user.userId])).rowCount).toBe(0);
    expect((await f.db.query('SELECT user_id FROM client_onboarding WHERE user_id=$1',[user.userId])).rowCount).toBe(0);
    expect((await f.db.query('SELECT goal_id,goal_revision,objective,media_removed_at FROM recordings WHERE id=$1',[rec.id])).rows[0])
      .toMatchObject({goal_id:null,goal_revision:null,objective:'Conteúdo removido',media_removed_at:expect.any(Date)});
    await expect(f.storage.info(rec.key)).rejects.toMatchObject({code:'ENOENT'});
    expect((await f.call(other,`/api/me/goals/${kept.goal.id}`)).statusCode).toBe(200);
    await expect(f.storage.info(otherRec.key)).resolves.toBeDefined();
    expect((await f.call(user,'/api/me/goals','POST',{clientKey:randomUUID(),objective:'Ressurgir'})).statusCode).toBe(401);
    await expect(f.db.query(`INSERT INTO practice_goals(org_id,user_id,client_key,fingerprint,objective)
      VALUES($1,$2,$3,$4,'Ressurgir')`,[user.orgId,user.userId,randomUUID(),'a'.repeat(64)])).rejects.toMatchObject({code:'23514'});
    const again=await privacyPlan(f.db,f.storage,scope);
    expect(again).toMatchObject({practiceGoals:0,clientOnboarding:0,linkedGoalRecordings:0});
    await applyPrivacy(f.db,f.storage,scope,again.fingerprint);
    const audit=await f.db.query('SELECT metadata FROM audit_events WHERE org_id=$1',[user.orgId]);
    expect(JSON.stringify(audit.rows)).not.toContain('PRIVATE_GOAL_SENTINEL');
  });

  it('rotina de retenção preserva objetivos ativos e preferências; cópia da mídia segue prazo vigente',async()=>{
    const user=await f.actor(),created=await f.goal(user),rec=await f.recording(user,created.goal);
    await f.db.query("UPDATE practice_goals SET created_at=now()-interval '400 days',updated_at=now()-interval '400 days' WHERE id=$1",[created.goal.id]);
    await f.db.query("UPDATE recordings SET created_at=now()-interval '400 days' WHERE id=$1",[rec.id]);
    const plan=await privacyPlan(f.db,f.storage,{});
    expect(plan).toMatchObject({practiceGoals:0,clientOnboarding:0,linkedGoalRecordings:0,recordings:1});
    await applyPrivacy(f.db,f.storage,{},plan.fingerprint);
    expect((await f.call(user,`/api/me/goals/${created.goal.id}`)).json().goal.objective).toBe(created.goal.objective);
    expect((await f.db.query('SELECT goal_id,objective,media_removed_at FROM recordings WHERE id=$1',[rec.id])).rows[0])
      .toMatchObject({goal_id:created.goal.id,objective:'Conteúdo removido',media_removed_at:expect.any(Date)});
  });

  it.each(['goal','onboarding','link'] as const)('manifesto fica obsoleto após mudança de %s',async kind=>{
    const user=await f.actor(),created=await f.goal(user),scope={orgId:user.orgId,studentId:user.userId};
    const before=await privacyPlan(f.db,f.storage,scope);
    if(kind==='goal') await f.call(user,`/api/me/goals/${created.goal.id}`,'PATCH',{expectedRevision:1,objective:'Atualizado'});
    if(kind==='onboarding') await f.call(user,'/api/me/onboarding','PUT',{expectedRevision:1,intent:'build_habit'});
    if(kind==='link') await f.recording(user,created.goal);
    await expect(applyPrivacy(f.db,f.storage,scope,before.fingerprint)).rejects.toThrow('A seleção mudou');
    expect((await f.db.query('SELECT status,privacy_erasure_started_at FROM users WHERE id=$1',[user.userId])).rows[0])
      .toEqual({status:'active',privacy_erasure_started_at:null});
  });

  it('freeze real vence comando enfileirado sem permitir recriar metas ou preferências',async()=>{
    const user=await f.actor();await f.goal(user);
    const scope={orgId:user.orgId,userId:user.userId},plan=await privacyPlan(f.db,f.storage,scope);
    const blocker=await f.db.pool.connect();
    let erasing:ReturnType<typeof applyPrivacy>|undefined,pending:ReturnType<typeof f.call>|undefined;
    try {
      await blocker.query('BEGIN');await blocker.query('SELECT pg_advisory_xact_lock(hashtextextended($1,4))',[user.orgId]);
      const pid=(await blocker.query<{pid:number}>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      const waiting=async(minimum:number)=>{
        for(let count=0;count<200;count++) {
          const number=(await f.db.query<{count:number}>(`SELECT count(*)::int AS count FROM pg_locks held JOIN pg_locks waiting
            ON held.locktype=waiting.locktype AND held.database IS NOT DISTINCT FROM waiting.database
              AND held.classid=waiting.classid AND held.objid=waiting.objid AND held.objsubid=waiting.objsubid
            WHERE held.pid=$1 AND held.locktype='advisory' AND held.granted AND NOT waiting.granted`,[pid])).rows[0].count;
          if(number>=minimum) return;
          await new Promise(resolve=>setTimeout(resolve,5));
        }
        throw new Error('Synthetic request did not wait on the privacy barrier.');
      };
      erasing=applyPrivacy(f.db,f.storage,scope,plan.fingerprint);await waiting(1);
      pending=f.call(user,'/api/me/goals','POST',{clientKey:randomUUID(),objective:'Não deve ressurgir'});await waiting(2);
      await blocker.query('COMMIT');await erasing;
      expect((await pending).statusCode).toBe(401);
      expect((await f.db.query('SELECT id FROM practice_goals WHERE user_id=$1',[user.userId])).rowCount).toBe(0);
      expect((await f.db.query('SELECT user_id FROM client_onboarding WHERE user_id=$1',[user.userId])).rowCount).toBe(0);
    } finally {await blocker.query('ROLLBACK');blocker.release();await Promise.allSettled([erasing,pending]);}
  });
});
