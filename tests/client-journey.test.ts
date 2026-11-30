import { randomUUID } from 'node:crypto';
import { afterAll,beforeAll,describe,expect,it } from 'vitest';
import type { AuthIdentity } from '../server/auth.js';
import { resolveRecordingGoal } from '../server/practice-goals.js';
import { createClientJourneyFixture } from './client-journey-fixture.js';

describe('AV04 jornada do cliente direto',()=>{
  let f:Awaited<ReturnType<typeof createClientJourneyFixture>>;
  beforeAll(async()=>{f=await createClientJourneyFixture();});
  afterAll(async()=>{await f?.close();});

  it('leitura nova não cria dados, benefícios ou pré-requisito de curso',async()=>{
    const user=await f.actor();
    const response=await f.call(user,'/api/me/today');
    expect(response.statusCode,response.body).toBe(200);
    expect(response.json().today).toMatchObject({onboarding:{revision:0,stage:'not_started'},goal:null,
      wallet:{balance:0,reserved:0,available:0},courses:{enabled:true,state:'none',activeCount:0},lastEvaluation:null});
    for(const table of ['client_onboarding','practice_goals','wallets','live_evaluation_consents'])
      expect((await f.db.query(`SELECT 1 FROM ${table} WHERE org_id=$1`,[user.orgId])).rowCount).toBe(0);
  });

  it('salva rascunho, retoma, conclui e mantém o perfil escolar separado',async()=>{
    const user=await f.actor();
    await f.db.query('UPDATE users SET profile=$2 WHERE id=$1',[user.userId,{profession:'Histórico escolar',goals:['Objetivo anterior']}]);
    const first=await f.call(user,'/api/me/onboarding','PUT',{expectedRevision:0,intent:'prepare_speech'});
    expect(first.statusCode).toBe(200);
    expect(first.json().onboarding).toMatchObject({revision:1,stage:'in_progress',experience:null});
    const created=await f.goal(user,null);
    expect(created.onboarding).toMatchObject({revision:2,currentGoalId:created.goal.id});
    const saved=await f.call(user,`/api/me/goals/${created.goal.id}`,'PATCH',{expectedRevision:1,objective:'Explicar meu projeto.',
      situation:'Reunião',audience:'Equipe',message:'Ideia principal',desiredOutcome:'Próximo passo definido',targetDate:'2027-03-10'});
    expect(saved.statusCode).toBe(200);
    const final=await f.call(user,'/api/me/onboarding','PUT',{expectedRevision:2,availableMinutes:10,preferredMedia:'audio',complete:true});
    expect(final.statusCode,final.body).toBe(200);
    const loaded=await f.call(user,'/api/me/onboarding');
    expect(loaded.json()).toEqual(final.json());
    expect(loaded.json().onboarding).toMatchObject({revision:3,stage:'completed',experience:null,completedAt:expect.any(String)});
    expect(loaded.json().goal).toMatchObject({id:created.goal.id,revision:2,targetDate:'2027-03-10',objective:'Explicar meu projeto.'});
    expect((await f.db.query('SELECT profile FROM users WHERE id=$1',[user.userId])).rows[0].profile)
      .toEqual({profession:'Histórico escolar',goals:['Objetivo anterior']});
  });

  it('criação concorrente idempotente seleciona uma única meta e replay não muda escolha posterior',async()=>{
    const user=await f.actor(),body={clientKey:randomUUID(),objective:'Meta inicial'};
    const responses=await Promise.all([f.call(user,'/api/me/goals','POST',body),f.call(user,'/api/me/goals','POST',body)]);
    expect(responses.map(r=>r.statusCode)).toEqual([201,201]);
    const first=responses[0].json();expect(responses[1].json().goal.id).toBe(first.goal.id);
    expect((await f.db.query('SELECT id FROM practice_goals WHERE user_id=$1',[user.userId])).rowCount).toBe(1);
    expect((await f.call(user,'/api/me/goals','POST',{...body,objective:'Outra meta'})).statusCode).toBe(409);
    const second=await f.goal(user,'Meta seguinte');
    expect(second.onboarding.currentGoalId).toBe(first.goal.id);
    const selected=await f.call(user,'/api/me/onboarding','PUT',{expectedRevision:second.onboarding.revision,currentGoalId:second.goal.id});
    expect(selected.statusCode).toBe(200);
    const replay=await f.call(user,'/api/me/goals','POST',body);
    expect(replay.json().onboarding.currentGoalId).toBe(second.goal.id);
    const list=await f.call(user,'/api/me/goals?pageSize=1');
    expect(list.json()).toMatchObject({total:2,page:1,pageSize:1});
    expect(list.json().goals).toHaveLength(1);
    expect(JSON.stringify(list.json())).not.toContain('fingerprint');
  });

  it('revisões impedem sobrescrita entre abas para meta e preferências',async()=>{
    const user=await f.actor(),created=await f.goal(user);
    const results=await Promise.all(['A','B'].map(value=>f.call(user,`/api/me/goals/${created.goal.id}`,'PATCH',{expectedRevision:1,objective:value})));
    expect(results.map(r=>r.statusCode).sort()).toEqual([200,409]);
    const prefs=await Promise.all(['audio','video'].map(preferredMedia=>f.call(user,'/api/me/onboarding','PUT',{
      expectedRevision:created.onboarding.revision,preferredMedia})));
    expect(prefs.map(r=>r.statusCode).sort()).toEqual([200,409]);
  });

  it('primeira meta concorrente com precondição tem um vencedor e replay preserva escolhas posteriores',async()=>{
    const user=await f.actor(),bodies=['Primeira aba','Segunda aba'].map(objective=>({
      clientKey:randomUUID(),objective,expectedOnboardingRevision:0,
    }));
    const results=await Promise.all(bodies.map(body=>f.call(user,'/api/me/goals','POST',body)));
    expect(results.map(r=>r.statusCode).sort()).toEqual([201,409]);
    const winner=results.findIndex(r=>r.statusCode===201),first=results[winner].json();
    expect((await f.call(user,'/api/me/goals')).json().total).toBe(1);
    expect((await f.call(user,'/api/me/onboarding')).json().onboarding.currentGoalId).toBe(first.goal.id);
    const second=await f.goal(user,'Meta adicional sem precondição');
    const selected=await f.call(user,'/api/me/onboarding','PUT',{expectedRevision:second.onboarding.revision,currentGoalId:second.goal.id});
    expect(selected.statusCode).toBe(200);
    // The revision is a creation precondition, not part of the goal's fingerprint.
    const replay=await f.call(user,'/api/me/goals','POST',{...bodies[winner],expectedOnboardingRevision:999});
    expect(replay.statusCode).toBe(201);
    expect(replay.json()).toMatchObject({goal:{id:first.goal.id},onboarding:{currentGoalId:second.goal.id}});
    expect((await f.call(user,'/api/me/goals','POST',{clientKey:randomUUID(),objective:'Não inserir',
      expectedOnboardingRevision:selected.json().onboarding.revision})).statusCode).toBe(409);
    expect((await f.call(user,'/api/me/goals')).json().total).toBe(2);
  });

  it('precondição obsoleta sem meta selecionada conflita antes de inserir; revisão atual permite criar',async()=>{
    const user=await f.actor();
    await f.call(user,'/api/me/onboarding','PUT',{expectedRevision:0,intent:'prepare_speech'});
    const body={clientKey:randomUUID(),objective:'Meta preparada',expectedOnboardingRevision:0};
    expect((await f.call(user,'/api/me/goals','POST',body)).statusCode).toBe(409);
    expect((await f.call(user,'/api/me/goals')).json().total).toBe(0);
    for(const expectedOnboardingRevision of [-1,1.5])
      expect((await f.call(user,'/api/me/goals','POST',{...body,expectedOnboardingRevision})).statusCode).toBe(400);
    expect((await f.call(user,'/api/me/goals','POST',{...body,expectedOnboardingRevision:1})).statusCode).toBe(201);
  });

  it.each([
    ['partner',['student']],['backoffice',['operator']],['matraca',['mentor']],['matraca',['teacher']],
  ] as const)('não amplia capacidades de %s %s',async(kind,roles)=>{
    const user=await f.actor(kind,[...roles]);
    for(const path of ['/api/me/today','/api/me/onboarding','/api/me/goals']) expect((await f.call(user,path)).statusCode).toBe(403);
    expect((await f.call(user,'/api/me/goals','POST',{clientKey:randomUUID(),objective:'Indevido'})).statusCode).toBe(403);
  });

  it('conta dupla usa mesma identidade sem carteiras extras e terceiros não leem ou selecionam metas',async()=>{
    const user=await f.actor('matraca',['student','mentor']),created=await f.goal(user);
    const peer=await f.seedUser({org:user}),other={...peer,cookie:await f.seedSession(peer)};
    const foreign=await f.actor();
    for(const outsider of [other,foreign]) {
      expect((await f.call(outsider,`/api/me/goals/${created.goal.id}`)).statusCode).toBe(404);
      expect((await f.call(outsider,`/api/me/goals/${created.goal.id}`,'PATCH',{expectedRevision:1,objective:'Indevido'})).statusCode).toBe(404);
      expect((await f.call(outsider,'/api/me/onboarding','PUT',{expectedRevision:0,currentGoalId:created.goal.id})).statusCode).toBe(404);
    }
    expect((await f.db.query('SELECT user_id FROM wallets WHERE org_id=$1',[user.orgId])).rowCount).toBe(0);
    expect((await f.call(user,'/api/me/today')).statusCode).toBe(200);
  });

  it('valida campos fechados, origem, limites, data e completude sem forçar profissão',async()=>{
    const user=await f.actor();
    for(const extra of [{orgId:user.orgId},{roles:['mentor']},{profession:'Não solicitada'},{targetDate:'2027-02-30'},{objective:'x'.repeat(2001)}])
      expect((await f.call(user,'/api/me/goals','POST',{clientKey:randomUUID(),...extra})).statusCode).toBe(400);
    for(const extra of [{availableMinutes:4},{intent:'occasion'},{complete:true}])
      expect((await f.call(user,'/api/me/onboarding','PUT',{expectedRevision:0,...extra})).statusCode).toBe(400);
    expect((await f.app.inject({method:'PUT',url:'/api/me/onboarding',headers:{host:user.host,cookie:user.cookie},payload:{expectedRevision:0,intent:'prepare_speech'}})).statusCode).toBe(403);
  });

  it('resolvedor de gravação rejeita meta incompleta, alheia, versão antiga e atividade escolar',async()=>{
    const user=await f.actor(),created=await f.goal(user,null);
    const actor=(await f.call(user,'/api/auth/session')).json<AuthIdentity>();
    expect(await resolveRecordingGoal(f.db,actor,{purpose:'free'})).toBeNull();
    await expect(resolveRecordingGoal(f.db,actor,{purpose:'free',goalId:created.goal.id})).rejects.toMatchObject({statusCode:409});
    await f.call(user,`/api/me/goals/${created.goal.id}`,'PATCH',{expectedRevision:1,objective:'Meta pronta'});
    await expect(resolveRecordingGoal(f.db,actor,{purpose:'free',goalId:created.goal.id,goalRevision:1})).rejects.toMatchObject({statusCode:409});
    await expect(resolveRecordingGoal(f.db,actor,{purpose:'course',goalId:created.goal.id})).rejects.toMatchObject({statusCode:400});
    await expect(resolveRecordingGoal(f.db,actor,{purpose:'free',goalId:randomUUID()})).rejects.toMatchObject({statusCode:404});
    expect(await resolveRecordingGoal(f.db,actor,{purpose:'diagnostic',goalId:created.goal.id,goalRevision:2})).toMatchObject({objective:'Meta pronta',revision:2});
  });

  it('constraints mantêm dono composto e pares da gravação, sem converter organização',async()=>{
    const user=await f.actor(),created=await f.goal(user),other=await f.actor();
    const rec=await f.recording(user,created.goal);
    await expect(f.db.query('UPDATE recordings SET goal_revision=NULL WHERE id=$1',[rec.id])).rejects.toMatchObject({code:'23514'});
    await expect(f.db.query('UPDATE recordings SET student_id=$2,org_id=$3 WHERE id=$1',[rec.id,other.userId,other.orgId])).rejects.toMatchObject({code:'23503'});
    await expect(f.db.query("UPDATE orgs SET kind='partner' WHERE id=$1",[user.orgId])).rejects.toMatchObject({code:'23514'});
    await expect(f.db.query('INSERT INTO client_onboarding(org_id,user_id,current_goal_id) VALUES($1,$2,$3)',[other.orgId,other.userId,created.goal.id])).rejects.toMatchObject({code:'23503'});
  });

  it('Hoje diferencia saldo disponível, cursos desativados, fila e relatório removido sem ler texto privado',async()=>{
    const user=await f.actor(),created=await f.goal(user),rec=await f.recording(user,created.goal);
    await f.db.query('INSERT INTO wallets(org_id,user_id,balance,reserved) VALUES($1,$2,10,4)',[user.orgId,user.userId]);
    await f.db.query('UPDATE orgs SET settings=$2 WHERE id=$1',[user.orgId,{coursesEnabled:false}]);
    const requestId=await f.evaluation(user,rec.id,false);
    let response=await f.call(user,'/api/me/today');
    expect(response.json().today).toMatchObject({wallet:{balance:10,reserved:4,available:6},courses:{state:'disabled',activeCount:0},lastEvaluation:{id:requestId,status:'queued',reportState:'none'}});
    await f.db.query("UPDATE evaluation_requests SET status='cancelled',completed_at=clock_timestamp() WHERE id=$1",[requestId]);
    const completed=await f.evaluation(user,rec.id,true,'openai');
    response=await f.call(user,'/api/me/today');
    expect(response.json().today.lastEvaluation).toMatchObject({id:completed,status:'completed',provider:'openai',reportState:'available',goalId:created.goal.id});
    expect(response.body).not.toMatch(/PRIVATE_REPORT|PRIVATE_CONTEXT|overallLevel|observations|availableCredits/u);
    await f.db.query("UPDATE evaluation_results SET report='{}',report_removed_at=clock_timestamp() WHERE request_id=$1",[completed]);
    response=await f.call(user,'/api/me/today');
    expect(response.json().today.lastEvaluation).toMatchObject({status:'completed',reportState:'removed'});
  });

  it('curso concluído permanece disponível em Hoje; matrícula cancelada não equivale a curso ativo',async()=>{
    const user=await f.actor(),course=randomUUID(),version=randomUUID();
    await f.db.query("INSERT INTO courses(id,org_id,title,status,draft) VALUES($1,$2,'Curso sintético','published','{}')",[course,user.orgId]);
    await f.db.query("INSERT INTO course_versions(id,org_id,course_id,version,document) VALUES($1,$2,$3,1,'{}')",[version,user.orgId,course]);
    await f.db.query(`INSERT INTO course_enrollments(org_id,course_id,version_id,student_id,status,source,source_ref,completed_at)
      VALUES($1,$2,$3,$4,'completed','demo','synthetic',clock_timestamp())`,[user.orgId,course,version,user.userId]);
    expect((await f.call(user,'/api/me/today')).json().today.courses).toEqual({enabled:true,state:'available',activeCount:0});
    await f.db.query("UPDATE course_enrollments SET status='cancelled' WHERE course_id=$1",[course]);
    expect((await f.call(user,'/api/me/today')).json().today.courses).toEqual({enabled:true,state:'none',activeCount:0});
  });

  it.each(['logout','suspended','marker','role'] as const)('mutação enfileirada revalida após %s',async change=>{
    const user=await f.actor(),blocker=await f.db.pool.connect();let pending:ReturnType<typeof f.call>|undefined;
    try {
      await blocker.query('BEGIN');await blocker.query('SELECT pg_advisory_xact_lock(hashtextextended($1,4))',[user.orgId]);
      const pid=(await blocker.query<{pid:number}>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      pending=f.call(user,'/api/me/goals','POST',{clientKey:randomUUID(),objective:'Não persistir'});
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
      if(change==='marker') await blocker.query('UPDATE users SET privacy_erasure_started_at=clock_timestamp() WHERE id=$1',[user.userId]);
      if(change==='role') await blocker.query("UPDATE users SET roles=ARRAY['teacher'] WHERE id=$1",[user.userId]);
      await blocker.query('COMMIT');
      expect((await pending).statusCode).toBe(change==='role'?403:401);
      expect((await f.db.query('SELECT id FROM practice_goals WHERE user_id=$1',[user.userId])).rowCount).toBe(0);
    } finally {await blocker.query('ROLLBACK');blocker.release();await pending;}
  });
});
