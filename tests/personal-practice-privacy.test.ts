import { randomUUID } from 'node:crypto';
import { afterEach,beforeEach,describe,expect,it } from 'vitest';
import { applyPrivacy,privacyPlan } from '../server/privacy-retention.js';
import { createClientJourneyFixture } from './client-journey-fixture.js';

describe('privacidade da rotina e tarefas próprias',()=>{
  let f:Awaited<ReturnType<typeof createClientJourneyFixture>>;
  beforeEach(async()=>{f=await createClientJourneyFixture();});
  afterEach(async()=>{await f?.close();});

  it('expurgo explícito remove textos/eventos e desfaz links antes das tarefas/metas sem atingir outra pessoa',async()=>{
    const user=await f.actor(),other=await f.actor(),goal=await f.goal(user),first=await f.recording(user,goal.goal);
    const evaluation=await f.evaluation(user,first.id,true);
    await f.call(user,'/api/me/routine','PUT',{expectedRevision:0,sessionsPerWeek:3,minutesPerSession:10});
    const task=(await f.call(user,'/api/me/practice-tasks','POST',{clientKey:randomUUID(),title:'PRIVATE_TASK_SENTINEL',
      selfReflection:'PRIVATE_SELF_SENTINEL',sourceRecordingId:first.id,sourceEvaluationId:evaluation})).json().task;
    const second=await f.recording(user,goal.goal);
    await f.db.query('UPDATE recordings SET previous_recording_id=$2,practice_task_id=$3,practice_task_revision=1 WHERE id=$1',[second.id,first.id,task.id]);
    const kept=(await f.call(other,'/api/me/practice-tasks','POST',{clientKey:randomUUID(),title:'Outro foco'})).json().task;
    const scope={orgId:user.orgId,userId:user.userId},plan=await privacyPlan(f.db,f.storage,scope);
    expect(plan).toMatchObject({practiceRoutines:1,practiceTasks:1,practiceTaskEvents:1,linkedPracticeRecordings:1});
    expect(JSON.stringify(plan)).not.toContain('PRIVATE_');
    await applyPrivacy(f.db,f.storage,scope,plan.fingerprint);
    for(const table of ['practice_routines','practice_tasks','practice_task_events','practice_goals','client_onboarding'])
      expect((await f.db.query(`SELECT 1 FROM ${table} WHERE org_id=$1`,[user.orgId])).rowCount).toBe(0);
    expect((await f.db.query('SELECT previous_recording_id,practice_task_id,practice_task_revision,goal_id,goal_revision FROM recordings WHERE id=$1',[second.id])).rows[0])
      .toEqual({previous_recording_id:null,practice_task_id:null,practice_task_revision:null,goal_id:null,goal_revision:null});
    expect((await f.call(other,`/api/me/practice-tasks/${kept.id}`)).json().task.title).toBe('Outro foco');
    expect((await f.call(user,'/api/me/practice-tasks','POST',{clientKey:randomUUID(),title:'Ressurgir'})).statusCode).toBe(401);
    await expect(f.db.query(`INSERT INTO practice_tasks(org_id,user_id,client_key,fingerprint,title) VALUES($1,$2,$3,$4,'Ressurgir')`,
      [user.orgId,user.userId,randomUUID(),'a'.repeat(64)])).rejects.toMatchObject({code:'23514'});
    const again=await privacyPlan(f.db,f.storage,scope);expect(again).toMatchObject({practiceRoutines:0,practiceTasks:0,practiceTaskEvents:0,linkedPracticeRecordings:0});
    await applyPrivacy(f.db,f.storage,scope,again.fingerprint);
  });

  it('retenção periódica remove relatório e mídia sem copiar seu conteúdo para foco/autorrelato próprios',async()=>{
    const user=await f.actor(),rec=await f.recording(user),evaluation=await f.evaluation(user,rec.id,true);
    await f.call(user,'/api/me/routine','PUT',{expectedRevision:0,sessionsPerWeek:2,minutesPerSession:5});
    const task=(await f.call(user,'/api/me/practice-tasks','POST',{clientKey:randomUUID(),title:'Escolhi trabalhar a abertura',
      selfReflection:'Minha percepção pessoal',sourceRecordingId:rec.id,sourceEvaluationId:evaluation})).json().task;
    await f.db.query("UPDATE recordings SET created_at=now()-interval '400 days' WHERE id=$1",[rec.id]);
    await f.db.query("UPDATE evaluation_results SET created_at=now()-interval '400 days' WHERE request_id=$1",[evaluation]);
    await f.db.query("UPDATE evaluation_requests SET created_at=now()-interval '400 days' WHERE id=$1",[evaluation]);
    const plan=await privacyPlan(f.db,f.storage,{});
    expect(plan).toMatchObject({practiceRoutines:0,practiceTasks:0,practiceTaskEvents:0,reports:1});
    await applyPrivacy(f.db,f.storage,{},plan.fingerprint);
    const current=await f.call(user,`/api/me/practice-tasks/${task.id}`);
    expect(current.json().task).toMatchObject({title:task.title,selfReflection:task.selfReflection,sourceEvaluationId:evaluation,sourceRecordingId:rec.id});
    expect(current.body).not.toMatch(/PRIVATE_REPORT|PRIVATE_CONTEXT|criterion|overallLevel/u);
    expect((await f.db.query('SELECT report,report_removed_at FROM evaluation_results WHERE request_id=$1',[evaluation])).rows[0])
      .toEqual({report:{},report_removed_at:expect.any(Date)});
    expect((await f.db.query('SELECT context FROM evaluation_requests WHERE id=$1',[evaluation])).rows[0].context).toEqual({});
  });

  it.each(['routine','task','event','link'] as const)('manifesto invalida quando %s muda antes da confirmação',async kind=>{
    const user=await f.actor(),rec=await f.recording(user);
    await f.call(user,'/api/me/routine','PUT',{expectedRevision:0,sessionsPerWeek:2,minutesPerSession:10});
    const task=(await f.call(user,'/api/me/practice-tasks','POST',{clientKey:randomUUID(),title:'Primeiro foco'})).json().task;
    const scope={orgId:user.orgId,userId:user.userId},plan=await privacyPlan(f.db,f.storage,scope);
    if(kind==='routine') await f.call(user,'/api/me/routine','PUT',{expectedRevision:1,status:'paused'});
    if(kind==='task') await f.call(user,`/api/me/practice-tasks/${task.id}`,'PATCH',{clientKey:randomUUID(),expectedRevision:1,selfReflection:'Nova reflexão'});
    if(kind==='event') await f.db.query(`INSERT INTO practice_task_events(task_id,org_id,user_id,revision,client_key,fingerprint,changed_fields,previous_status,status)
      VALUES($1,$2,$3,99,$4,$5,ARRAY['status'],'planned','completed')`,[task.id,user.orgId,user.userId,randomUUID(),'a'.repeat(64)]);
    if(kind==='link') await f.db.query('UPDATE recordings SET practice_task_id=$2,practice_task_revision=1 WHERE id=$1',[rec.id,task.id]);
    await expect(applyPrivacy(f.db,f.storage,scope,plan.fingerprint)).rejects.toThrow('A seleção mudou');
    expect((await f.db.query('SELECT privacy_erasure_started_at FROM users WHERE id=$1',[user.userId])).rows[0].privacy_erasure_started_at).toBeNull();
  });

  it('remoção vence mutação enfileirada e não permite recriar rotina ou tarefas após o freeze',async()=>{
    const user=await f.actor();await f.call(user,'/api/me/practice-tasks','POST',{clientKey:randomUUID(),title:'Antes do freeze'});
    const scope={orgId:user.orgId,userId:user.userId},plan=await privacyPlan(f.db,f.storage,scope),blocker=await f.db.pool.connect();
    let erasing:ReturnType<typeof applyPrivacy>|undefined,pending:ReturnType<typeof f.call>|undefined;
    try {
      await blocker.query('BEGIN');await blocker.query('SELECT pg_advisory_xact_lock(hashtextextended($1,4))',[user.orgId]);
      const pid=(await blocker.query<{pid:number}>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      const wait=async(minimum:number)=>{
        for(let count=0;count<200;count++) {
          const number=(await f.db.query<{count:number}>(`SELECT count(*)::int AS count FROM pg_locks held JOIN pg_locks waiting
            ON held.locktype=waiting.locktype AND held.database IS NOT DISTINCT FROM waiting.database
              AND held.classid=waiting.classid AND held.objid=waiting.objid AND held.objsubid=waiting.objsubid
            WHERE held.pid=$1 AND held.locktype='advisory' AND held.granted AND NOT waiting.granted`,[pid])).rows[0].count;
          if(number>=minimum) return;await new Promise(resolve=>setTimeout(resolve,5));
        }
        throw new Error('Synthetic request did not reach the privacy barrier.');
      };
      erasing=applyPrivacy(f.db,f.storage,scope,plan.fingerprint);await wait(1);
      pending=f.call(user,'/api/me/routine','PUT',{expectedRevision:0,sessionsPerWeek:2,minutesPerSession:10});await wait(2);
      await blocker.query('COMMIT');await erasing;expect((await pending).statusCode).toBe(401);
      expect((await f.db.query('SELECT 1 FROM practice_routines WHERE user_id=$1',[user.userId])).rowCount).toBe(0);
      expect((await f.db.query('SELECT 1 FROM practice_tasks WHERE user_id=$1',[user.userId])).rowCount).toBe(0);
    } finally {await blocker.query('ROLLBACK');blocker.release();await Promise.allSettled([erasing,pending]);}
  });
});
