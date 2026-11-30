import { randomUUID } from 'node:crypto';
import { afterAll,beforeAll,describe,expect,it } from 'vitest';
import type { AuthIdentity } from '../server/auth.js';
import { resolveRecordingPractice } from '../server/personal-practice.js';
import { createClientJourneyFixture } from './client-journey-fixture.js';

describe('AV05 rotina e tarefas pessoais',()=>{
  let f:Awaited<ReturnType<typeof createClientJourneyFixture>>;
  beforeAll(async()=>{f=await createClientJourneyFixture();});
  afterAll(async()=>{await f?.close();});

  it('catálogo de dez situações e leituras não fabricam rotina, tarefa, curso, saldo ou prática',async()=>{
    const user=await f.actor(),templates=await f.call(user,'/api/me/practice-templates');
    expect(templates.statusCode).toBe(200);
    expect(templates.json()).toMatchObject({catalogVersion:1});
    expect(templates.json().templates).toHaveLength(10);
    expect(new Set(templates.json().templates.map((item:{key:string})=>item.key)).size).toBe(10);
    expect((await f.call(user,'/api/me/routine')).json().routine).toMatchObject({revision:0,status:'not_started',sessionsPerWeek:null});
    expect((await f.call(user,'/api/me/practice-tasks')).json()).toMatchObject({tasks:[],total:0,page:1,pageSize:20});
    for(const table of ['practice_routines','practice_tasks','wallets','recordings','course_enrollments'])
      expect((await f.db.query(`SELECT 1 FROM ${table} WHERE org_id=$1`,[user.orgId])).rowCount).toBe(0);
  });

  it('rotina parcial pausa/retoma sem perder frequência; revisão obsoleta conflita',async()=>{
    const user=await f.actor();
    expect((await f.call(user,'/api/me/routine','PUT',{expectedRevision:0,status:'paused'})).statusCode).toBe(400);
    const saved=await f.call(user,'/api/me/routine','PUT',{expectedRevision:0,sessionsPerWeek:3,minutesPerSession:15});
    expect(saved.statusCode,saved.body).toBe(200);
    expect(saved.json().routine).toMatchObject({revision:1,status:'active',sessionsPerWeek:3,minutesPerSession:15});
    const race=await Promise.all(['paused','active'].map(status=>f.call(user,'/api/me/routine','PUT',{expectedRevision:1,status})));
    expect(race.map(item=>item.statusCode).sort()).toEqual([200,409]);
    const paused=await f.call(user,'/api/me/routine','PUT',{expectedRevision:2,status:'paused'});
    expect(paused.json().routine).toMatchObject({revision:3,status:'paused',sessionsPerWeek:3,minutesPerSession:15});
    const resumed=await f.call(user,'/api/me/routine','PUT',{expectedRevision:3,status:'active'});
    expect((await f.call(user,'/api/me/routine')).json()).toEqual(resumed.json());
    for(const table of ['practice_task_events','recordings','learning_events','wallet_entries'])
      expect((await f.db.query(`SELECT 1 FROM ${table} WHERE org_id=$1`,[user.orgId])).rowCount).toBe(0);
    await expect(f.db.query("UPDATE orgs SET kind='partner' WHERE id=$1",[user.orgId])).rejects.toMatchObject({code:'23514'});
  });

  it('criação simultânea idempotente salva uma tarefa; chave diferente de conteúdo conflita',async()=>{
    const user=await f.actor(),body={clientKey:randomUUID(),title:'Meu foco pessoal',instructions:'Explicar uma ideia.',selfReflection:'AUTORRELATO_PRIVADO',
      templateKey:'meeting',templateVersion:1,dueOn:'2027-01-05'};
    const responses=await Promise.all([f.call(user,'/api/me/practice-tasks','POST',body),f.call(user,'/api/me/practice-tasks','POST',body)]);
    expect(responses.map(item=>item.statusCode)).toEqual([201,201]);
    const task=responses[0].json().task;expect(responses[1].json().task.id).toBe(task.id);
    expect(task).toMatchObject({revision:1,goalId:null,status:'planned',completedAt:null,source:'self',templateKey:'meeting',templateVersion:1});
    expect((await f.call(user,'/api/me/practice-tasks','POST',{...body,title:'Outro foco'})).statusCode).toBe(409);
    expect((await f.call(user,`/api/me/practice-tasks/${task.id}`)).json().task).toEqual(task);
    expect((await f.db.query('SELECT id FROM practice_tasks WHERE user_id=$1',[user.userId])).rowCount).toBe(1);
    const history=await f.call(user,`/api/me/practice-tasks/${task.id}/events`);
    expect(history.json().events).toHaveLength(1);expect(history.body).not.toContain('AUTORRELATO_PRIVADO');
  });

  it('conclusão declarada, reabertura e replay não criam gravação, resultado, ponto ou crédito',async()=>{
    const user=await f.actor();
    const task=(await f.call(user,'/api/me/practice-tasks','POST',{clientKey:randomUUID(),title:'Ensaiar a abertura'})).json().task;
    const body={clientKey:randomUUID(),expectedRevision:1,status:'completed'};
    const responses=await Promise.all([f.call(user,`/api/me/practice-tasks/${task.id}`,'PATCH',body),f.call(user,`/api/me/practice-tasks/${task.id}`,'PATCH',body)]);
    expect(responses.map(item=>item.statusCode)).toEqual([200,200]);
    expect(responses[0].json().task).toMatchObject({revision:2,status:'completed',completedAt:expect.any(String)});
    const repeated=await f.call(user,`/api/me/practice-tasks/${task.id}`,'PATCH',{...body,clientKey:randomUUID(),expectedRevision:2});
    expect(repeated.json().task.revision).toBe(3);
    const events=(await f.call(user,`/api/me/practice-tasks/${task.id}/events`)).json().events;
    expect(events.filter((event:{changedFields:string[]})=>event.changedFields.includes('status'))).toHaveLength(1);
    expect(events[0].changedFields).toEqual(['unchanged']);
    expect((await f.call(user,`/api/me/practice-tasks/${task.id}`,'PATCH',{clientKey:randomUUID(),expectedRevision:3,status:'cancelled'})).statusCode).toBe(409);
    const reopened=await f.call(user,`/api/me/practice-tasks/${task.id}`,'PATCH',{clientKey:randomUUID(),expectedRevision:3,status:'planned'});
    expect(reopened.json().task).toMatchObject({revision:4,status:'planned',completedAt:null});
    expect((await f.call(user,`/api/me/practice-tasks/${task.id}`,'PATCH',{...body,expectedRevision:999})).json().task.revision).toBe(4);
    for(const table of ['recordings','evaluation_requests','learning_events','xp_events','wallet_entries'])
      expect((await f.db.query(`SELECT 1 FROM ${table} WHERE org_id=$1`,[user.orgId])).rowCount).toBe(0);
  });

  it('edição concorrente preserva revisão, remarcação não conclui prática e eventos não copiam texto',async()=>{
    const user=await f.actor(),created=await f.goal(user),title='PRIVATE_ORIGINAL_TASK';
    const task=(await f.call(user,'/api/me/practice-tasks','POST',{clientKey:randomUUID(),goalId:created.goal.id,title})).json().task;
    const race=await Promise.all(['PRIVATE_EDIT_A','PRIVATE_EDIT_B'].map(instructions=>f.call(user,`/api/me/practice-tasks/${task.id}`,'PATCH',{
      clientKey:randomUUID(),expectedRevision:1,instructions,dueOn:'2027-02-03'})));
    expect(race.map(item=>item.statusCode).sort()).toEqual([200,409]);
    const current=(await f.call(user,`/api/me/practice-tasks/${task.id}`)).json().task;
    expect(current).toMatchObject({revision:2,status:'planned',completedAt:null,dueOn:'2027-02-03'});
    const events=await f.call(user,`/api/me/practice-tasks/${task.id}/events`);
    expect(events.json().events).toHaveLength(2);expect(events.body).not.toMatch(/PRIVATE_|snapshot|instructions":"/u);
    expect(JSON.stringify((await f.db.query('SELECT metadata FROM audit_events WHERE org_id=$1',[user.orgId])).rows)).not.toContain('PRIVATE_');
    await expect(f.db.query("UPDATE practice_task_events SET status='completed' WHERE task_id=$1",[task.id])).rejects.toMatchObject({code:'23514'});
    await expect(f.db.query('DELETE FROM practice_task_events WHERE task_id=$1',[task.id])).rejects.toMatchObject({code:'23514'});
    await expect(f.db.query('UPDATE practice_tasks SET goal_id=NULL WHERE id=$1',[task.id])).rejects.toMatchObject({code:'23514'});
  });

  it('foco de relatório herda meta da gravação, guarda só texto próprio e replay tolera fonte expirada',async()=>{
    const user=await f.actor(),created=await f.goal(user),rec=await f.recording(user,created.goal),evaluation=await f.evaluation(user,rec.id,true);
    const body={clientKey:randomUUID(),title:'Foco que eu escolhi',selfReflection:'Percebi uma pausa longa.',sourceRecordingId:rec.id,sourceEvaluationId:evaluation};
    const response=await f.call(user,'/api/me/practice-tasks','POST',body);
    expect(response.statusCode,response.body).toBe(201);
    expect(response.json().task).toMatchObject({goalId:created.goal.id,sourceRecordingId:rec.id,sourceEvaluationId:evaluation,instructions:null});
    expect(response.body).not.toMatch(/PRIVATE_REPORT|PRIVATE_CONTEXT|overallLevel|criterion/u);
    const otherGoal=await f.goal(user,'Outra meta');
    expect((await f.call(user,'/api/me/practice-tasks','POST',{...body,clientKey:randomUUID(),goalId:otherGoal.goal.id})).statusCode).toBe(409);
    expect((await f.call(user,'/api/me/practice-tasks','POST',{...body,clientKey:randomUUID(),goalId:null})).statusCode).toBe(409);
    await f.db.query("UPDATE evaluation_results SET report='{}',report_removed_at=now() WHERE request_id=$1",[evaluation]);
    expect((await f.call(user,'/api/me/practice-tasks','POST',body)).json().task.id).toBe(response.json().task.id);
    expect((await f.call(user,'/api/me/practice-tasks','POST',{...body,clientKey:randomUUID()})).statusCode).toBe(404);
    expect((await f.call(user,'/api/me/practice-tasks','POST',{clientKey:randomUUID(),title:'Repetir sem relatório',sourceRecordingId:rec.id})).statusCode).toBe(201);
  });

  it('referências de fonte/objetivo e APIs de tarefa não atravessam donos ou tenants',async()=>{
    const user=await f.actor(),created=await f.goal(user),rec=await f.recording(user,created.goal),evaluation=await f.evaluation(user,rec.id,true);
    const task=(await f.call(user,'/api/me/practice-tasks','POST',{clientKey:randomUUID(),title:'Própria'})).json().task;
    const peer=await f.seedUser({org:user}),others=[{...peer,cookie:await f.seedSession(peer)},await f.actor()];
    for(const other of others) {
      for(const suffix of ['', '/events']) expect((await f.call(other,`/api/me/practice-tasks/${task.id}${suffix}`)).statusCode).toBe(404);
      expect((await f.call(other,`/api/me/practice-tasks/${task.id}`,'PATCH',{clientKey:randomUUID(),expectedRevision:1,title:'Indevido'})).statusCode).toBe(404);
      for(const source of [{goalId:created.goal.id},{sourceRecordingId:rec.id},{sourceRecordingId:rec.id,sourceEvaluationId:evaluation}])
        expect((await f.call(other,'/api/me/practice-tasks','POST',{clientKey:randomUUID(),title:'Indevida',...source})).statusCode).toBe(404);
    }
    const second=await f.recording(user);
    expect((await f.call(user,'/api/me/practice-tasks','POST',{clientKey:randomUUID(),title:'Fonte incompatível',sourceRecordingId:second.id,sourceEvaluationId:evaluation})).statusCode).toBe(404);
    await expect(f.db.query(`INSERT INTO practice_tasks(org_id,user_id,client_key,fingerprint,title,source_recording_id,source_evaluation_id)
      VALUES($1,$2,$3,$4,'Incompatível',$5,$6)`,[user.orgId,user.userId,randomUUID(),'a'.repeat(64),second.id,evaluation])).rejects.toMatchObject({code:'23503'});
  });

  it.each([['partner',['student']],['backoffice',['operator']],['matraca',['mentor']],['matraca',['teacher']]] as const)('mantém jornada pessoal indisponível para %s %s',async(kind,roles)=>{
    const user=await f.actor(kind,[...roles]);
    for(const path of ['/api/me/routine','/api/me/practice-tasks','/api/me/practice-templates']) expect((await f.call(user,path)).statusCode).toBe(403);
    expect((await f.call(user,'/api/me/practice-tasks','POST',{clientKey:randomUUID(),title:'Indevida'})).statusCode).toBe(403);
  });

  it('cliente+mentor conserva capacidade pessoal; campos fechados não aceitam nota, autor, status inicial ou fonte incompleta',async()=>{
    const user=await f.actor('matraca',['student','mentor']);
    expect((await f.call(user,'/api/me/practice-tasks','POST',{clientKey:randomUUID(),title:'Permitida'})).statusCode).toBe(201);
    for(const extra of [{status:'completed'},{source:'human'},{overallLevel:4},{focusCriterionId:'clarity'},{title:'x'.repeat(201)},
      {templateKey:'meeting'},{templateKey:'missing',templateVersion:1},{sourceEvaluationId:randomUUID()},{dueOn:'2027-02-30'}])
      expect((await f.call(user,'/api/me/practice-tasks','POST',{clientKey:randomUUID(),title:'Teste',...extra})).statusCode).toBe(400);
    for(const extra of [{sessionsPerWeek:8},{minutesPerSession:4},{timeZone:'UTC'},{expectedRevision:-1}])
      expect((await f.call(user,'/api/me/routine','PUT',{expectedRevision:0,sessionsPerWeek:2,minutesPerSession:10,...extra})).statusCode).toBe(400);
    expect((await f.app.inject({method:'POST',url:'/api/me/practice-tasks',headers:{host:user.host,cookie:user.cookie},
      payload:{clientKey:randomUUID(),title:'Sem intenção'}})).statusCode).toBe(403);
  });

  it('vínculo de nova tentativa independe de relatório/mídia, mas exige tarefa pendente, revisão e dono atuais',async()=>{
    const user=await f.actor(),goal=await f.goal(user),rec=await f.recording(user,goal.goal),foreign=await f.actor();
    const actor=(await f.call(user,'/api/auth/session')).json<AuthIdentity>();
    const task=(await f.call(user,'/api/me/practice-tasks','POST',{clientKey:randomUUID(),title:'Treinar novamente',sourceRecordingId:rec.id})).json().task;
    expect(await resolveRecordingPractice(f.db,actor,{purpose:'free',previousRecordingId:rec.id})).toMatchObject({previousRecordingId:rec.id,task:null,previous:{id:rec.id,goalId:goal.goal.id}});
    await f.db.query("UPDATE recordings SET objective='Conteúdo removido',media_retired_at=now(),media_removed_at=now() WHERE id=$1",[rec.id]);
    expect(await resolveRecordingPractice(f.db,actor,{purpose:'free',previousRecordingId:rec.id})).toMatchObject({previous:{objective:null}});
    expect(await resolveRecordingPractice(f.db,actor,{purpose:'free',goalId:goal.goal.id,practiceTaskId:task.id,practiceTaskRevision:1},true))
      .toMatchObject({previousRecordingId:rec.id,task:{id:task.id,revision:1}});
    expect(await resolveRecordingPractice(f.db,actor,{purpose:'free',practiceTaskId:task.id})).toMatchObject({task:{goalId:goal.goal.id}});
    await expect(resolveRecordingPractice(f.db,actor,{purpose:'free',goalId:randomUUID(),practiceTaskId:task.id})).rejects.toMatchObject({statusCode:409});
    await expect(resolveRecordingPractice(f.db,actor,{purpose:'free',goalId:goal.goal.id,practiceTaskId:task.id},true)).rejects.toMatchObject({statusCode:400});
    await expect(resolveRecordingPractice(f.db,actor,{purpose:'course',previousRecordingId:rec.id})).rejects.toMatchObject({statusCode:400});
    const foreignRecording=await f.recording(foreign);
    await expect(resolveRecordingPractice(f.db,actor,{purpose:'free',previousRecordingId:foreignRecording.id})).rejects.toMatchObject({statusCode:404});
    await f.call(user,`/api/me/practice-tasks/${task.id}`,'PATCH',{clientKey:randomUUID(),expectedRevision:1,status:'completed'});
    await expect(resolveRecordingPractice(f.db,actor,{purpose:'free',goalId:goal.goal.id,practiceTaskId:task.id,practiceTaskRevision:1},true)).rejects.toMatchObject({statusCode:409});
    await expect(resolveRecordingPractice(f.db,actor,{purpose:'free',goalId:goal.goal.id,practiceTaskId:task.id,practiceTaskRevision:2},true)).rejects.toMatchObject({statusCode:409});
  });

  it.each(['logout','suspended','marker','role'] as const)('mutação revalida %s depois de aguardar barreira',async change=>{
    const user=await f.actor(),blocker=await f.db.pool.connect();let pending:ReturnType<typeof f.call>|undefined;
    try {
      await blocker.query('BEGIN');await blocker.query('SELECT pg_advisory_xact_lock(hashtextextended($1,4))',[user.orgId]);
      const pid=(await blocker.query<{pid:number}>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      pending=f.call(user,'/api/me/practice-tasks','POST',{clientKey:randomUUID(),title:'Aguardando'});
      let queued=false;
      for(let count=0;count<200&&!queued;count++) {
        queued=(await f.db.query<{queued:boolean}>(`SELECT EXISTS(SELECT 1 FROM pg_locks held JOIN pg_locks waiting
          ON held.locktype=waiting.locktype AND held.database IS NOT DISTINCT FROM waiting.database
            AND held.classid=waiting.classid AND held.objid=waiting.objid AND held.objsubid=waiting.objsubid
          WHERE held.pid=$1 AND held.locktype='advisory' AND held.granted AND NOT waiting.granted) AS queued`,[pid])).rows[0].queued;
        if(!queued) await new Promise(resolve=>setTimeout(resolve,5));
      }
      expect(queued).toBe(true);
      if(change==='logout') expect((await f.call(user,'/api/auth/logout','POST')).statusCode).toBe(204);
      if(change==='suspended') await blocker.query("UPDATE users SET status='suspended' WHERE id=$1",[user.userId]);
      if(change==='marker') await blocker.query('UPDATE users SET privacy_erasure_started_at=now() WHERE id=$1',[user.userId]);
      if(change==='role') await blocker.query("UPDATE users SET roles=ARRAY['teacher'] WHERE id=$1",[user.userId]);
      await blocker.query('COMMIT');expect((await pending).statusCode).toBe(change==='role'?403:401);
      expect((await f.db.query('SELECT id FROM practice_tasks WHERE user_id=$1',[user.userId])).rowCount).toBe(0);
    } finally {await blocker.query('ROLLBACK');blocker.release();await pending;}
  });
});
