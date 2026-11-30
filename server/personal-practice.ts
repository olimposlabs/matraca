import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { AuthIdentity } from './auth.js';
import type { EducationQuery } from './permissions.js';
import { PracticeGoalError,readPracticeGoal } from './practice-goals.js';
import { findPracticeTemplate } from './practice-templates.js';

export type PracticeTaskStatus='planned'|'in_progress'|'completed'|'cancelled';
export interface PracticeRoutine {
  revision:number;status:'not_started'|'active'|'paused';sessionsPerWeek:number|null;minutesPerSession:number|null;
  createdAt:Date|null;updatedAt:Date|null;
}
export interface PracticeTask {
  id:string;revision:number;goalId:string|null;title:string;instructions:string|null;selfReflection:string|null;
  dueOn:string|null;status:PracticeTaskStatus;completedAt:Date|null;source:'self';templateKey:string|null;
  templateVersion:number|null;sourceRecordingId:string|null;sourceEvaluationId:string|null;createdAt:Date;updatedAt:Date;
}
export interface PracticeTaskEvent {
  revision:number;changedFields:string[];previousStatus:PracticeTaskStatus|null;status:PracticeTaskStatus;occurredAt:Date;
}
export interface CreatePracticeTask {
  clientKey:string;goalId?:string|null;title:string;instructions?:string|null;selfReflection?:string|null;dueOn?:string|null;
  templateKey?:string;templateVersion?:number;sourceRecordingId?:string;sourceEvaluationId?:string;
}
export interface UpdatePracticeTask {
  clientKey:string;expectedRevision:number;title?:string;instructions?:string|null;selfReflection?:string|null;
  dueOn?:string|null;status?:PracticeTaskStatus;
}
const taskColumns=`id,revision,goal_id AS "goalId",title,instructions,self_reflection AS "selfReflection",due_on::text AS "dueOn",
  status,completed_at AS "completedAt",'self' AS source,template_key AS "templateKey",template_version AS "templateVersion",
  source_recording_id AS "sourceRecordingId",source_evaluation_id AS "sourceEvaluationId",created_at AS "createdAt",updated_at AS "updatedAt"`;
const routineColumns=`revision,status,sessions_per_week AS "sessionsPerWeek",minutes_per_session AS "minutesPerSession",
  created_at AS "createdAt",updated_at AS "updatedAt"`;
const conflict=()=>new PracticeGoalError(409,'Este item foi atualizado. Recarregue antes de salvar novamente.');
const missingTask=()=>new PracticeGoalError(404,'Tarefa não encontrada.');
const fingerprint=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');

export async function readPracticeRoutine(query:EducationQuery,actor:AuthIdentity):Promise<PracticeRoutine> {
  return (await query.query<PracticeRoutine>(`SELECT ${routineColumns} FROM practice_routines WHERE org_id=$1 AND user_id=$2`,
    [actor.org.id,actor.user.id])).rows[0]??{revision:0,status:'not_started',sessionsPerWeek:null,minutesPerSession:null,createdAt:null,updatedAt:null};
}
export async function savePracticeRoutine(client:PoolClient,actor:AuthIdentity,input:{
  expectedRevision:number;sessionsPerWeek?:number;minutesPerSession?:number;status?:'active'|'paused';
}) {
  const current=await readPracticeRoutine(client,actor);
  if(current.revision!==input.expectedRevision) throw conflict();
  const sessions=input.sessionsPerWeek??current.sessionsPerWeek,minutes=input.minutesPerSession??current.minutesPerSession;
  if(sessions===null||minutes===null) throw new PracticeGoalError(400,'Informe a frequência e o tempo da sua rotina.');
  const status=input.status??(current.status==='not_started'?'active':current.status);
  const routine=(await client.query<PracticeRoutine>(`INSERT INTO practice_routines(org_id,user_id,sessions_per_week,minutes_per_session,status)
    VALUES($1,$2,$3,$4,$5) ON CONFLICT(org_id,user_id) DO UPDATE SET sessions_per_week=EXCLUDED.sessions_per_week,
    minutes_per_session=EXCLUDED.minutes_per_session,status=EXCLUDED.status,revision=practice_routines.revision+1,updated_at=clock_timestamp()
    WHERE practice_routines.revision=$6 RETURNING ${routineColumns}`,
  [actor.org.id,actor.user.id,sessions,minutes,status,input.expectedRevision])).rows[0];
  if(!routine) throw conflict();
  await audit(client,actor,'practice_routine_saved');return {routine};
}
async function audit(client:PoolClient,actor:AuthIdentity,event:string) {
  await client.query('INSERT INTO audit_events(org_id,actor_user_id,event_type,metadata) VALUES($1,$2,$3,$4)',
    [actor.org.id,actor.user.id,event,{}]);
}
export async function readPracticeTask(query:EducationQuery,actor:AuthIdentity,id:string,lock=false) {
  const row=(await query.query<PracticeTask>(`SELECT ${taskColumns} FROM practice_tasks WHERE id=$1 AND org_id=$2 AND user_id=$3 ${lock?'FOR UPDATE':''}`,
    [id,actor.org.id,actor.user.id])).rows[0];
  if(!row) throw missingTask();return row;
}
export async function readNextPracticeTask(query:EducationQuery,actor:AuthIdentity):Promise<PracticeTask|null> {
  return (await query.query<PracticeTask>(`SELECT ${taskColumns} FROM practice_tasks WHERE org_id=$1 AND user_id=$2
    AND status IN ('planned','in_progress') ORDER BY due_on NULLS LAST,created_at,id LIMIT 1`,[actor.org.id,actor.user.id])).rows[0]??null;
}
export async function listPracticeTasks(query:EducationQuery,actor:AuthIdentity,input:{page:number;pageSize:number;status?:PracticeTaskStatus;goalId?:string}) {
  const args=[actor.org.id,actor.user.id,input.status??null,input.goalId??null];
  const filter='org_id=$1 AND user_id=$2 AND ($3::text IS NULL OR status=$3) AND ($4::uuid IS NULL OR goal_id=$4)';
  const total=(await query.query<{total:number}>(`SELECT count(*)::int AS total FROM practice_tasks WHERE ${filter}`,args)).rows[0].total;
  const tasks=(await query.query<PracticeTask>(`SELECT ${taskColumns} FROM practice_tasks WHERE ${filter}
    ORDER BY due_on NULLS LAST,created_at,id LIMIT $5 OFFSET $6`,[...args,input.pageSize,(input.page-1)*input.pageSize])).rows;
  return {tasks,total,page:input.page,pageSize:input.pageSize};
}
export async function readPracticeTaskEvents(query:EducationQuery,actor:AuthIdentity,id:string) {
  await readPracticeTask(query,actor,id);
  const events=(await query.query<PracticeTaskEvent>(`SELECT revision,changed_fields AS "changedFields",previous_status AS "previousStatus",
    status,occurred_at AS "occurredAt" FROM practice_task_events WHERE task_id=$1 AND org_id=$2 AND user_id=$3 ORDER BY revision DESC LIMIT 100`,
  [id,actor.org.id,actor.user.id])).rows;
  return {events};
}

async function validateTaskOrigin(query:EducationQuery,actor:AuthIdentity,input:CreatePracticeTask) {
  if((input.templateKey===undefined)!==(input.templateVersion===undefined)) throw new PracticeGoalError(400,'Informe o modelo e sua versão.');
  if(input.templateKey&&!findPracticeTemplate(input.templateKey,input.templateVersion!)) throw new PracticeGoalError(400,'Modelo de prática indisponível.');
  let goalId=input.goalId??null;
  if(input.sourceEvaluationId&&!input.sourceRecordingId) throw new PracticeGoalError(400,'Informe a gravação da avaliação de origem.');
  if(input.sourceEvaluationId) {
    const evaluation=(await query.query(`SELECT e.id FROM evaluation_requests e JOIN evaluation_results r ON r.request_id=e.id
      WHERE e.id=$1 AND e.org_id=$2 AND e.student_id=$3 AND e.recording_id=$4 AND e.status='completed'
        AND r.report_removed_at IS NULL FOR SHARE OF e,r`,
    [input.sourceEvaluationId,actor.org.id,actor.user.id,input.sourceRecordingId])).rows[0];
    if(!evaluation) throw new PracticeGoalError(404,'Avaliação de origem disponível não encontrada.');
  }
  if(input.sourceRecordingId) {
    const recording=(await query.query<{goal_id:string|null}>(`SELECT goal_id FROM recordings
      WHERE id=$1 AND org_id=$2 AND student_id=$3 AND purpose IN ('free','diagnostic') FOR SHARE`,
    [input.sourceRecordingId,actor.org.id,actor.user.id])).rows[0];
    if(!recording) throw new PracticeGoalError(404,'Gravação de origem não encontrada.');
    if(input.goalId!==undefined&&input.goalId!==recording.goal_id) throw new PracticeGoalError(409,'Mantenha o objetivo da gravação de origem nesta tarefa.');
    goalId=recording.goal_id;
  }
  if(goalId) await readPracticeGoal(query,actor,goalId);
  return goalId;
}
export async function createPracticeTask(client:PoolClient,actor:AuthIdentity,input:CreatePracticeTask) {
  const data={goalId:input.goalId??null,title:input.title,instructions:input.instructions??null,selfReflection:input.selfReflection??null,
    dueOn:input.dueOn??null,templateKey:input.templateKey??null,templateVersion:input.templateVersion??null,
    sourceRecordingId:input.sourceRecordingId??null,sourceEvaluationId:input.sourceEvaluationId??null};
  const hash=fingerprint({...data,goalProvided:input.goalId!==undefined});
  const prior=(await client.query<{id:string;fingerprint:string}>(`SELECT id,fingerprint FROM practice_tasks
    WHERE org_id=$1 AND user_id=$2 AND client_key=$3`,[actor.org.id,actor.user.id,input.clientKey])).rows[0];
  if(prior) {
    if(prior.fingerprint!==hash) throw new PracticeGoalError(409,'Esta chave já foi usada para outra tarefa.');
    return {task:await readPracticeTask(client,actor,prior.id)};
  }
  const reused=await client.query('SELECT 1 FROM practice_task_events WHERE org_id=$1 AND user_id=$2 AND client_key=$3',[actor.org.id,actor.user.id,input.clientKey]);
  if(reused.rowCount) throw new PracticeGoalError(409,'Esta chave já foi usada em outra alteração.');
  data.goalId=await validateTaskOrigin(client,actor,input);
  const task=(await client.query<PracticeTask>(`INSERT INTO practice_tasks(org_id,user_id,client_key,fingerprint,goal_id,title,instructions,
    self_reflection,due_on,template_key,template_version,source_recording_id,source_evaluation_id)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING ${taskColumns}`,
  [actor.org.id,actor.user.id,input.clientKey,hash,data.goalId,data.title,data.instructions,data.selfReflection,data.dueOn,
    data.templateKey,data.templateVersion,data.sourceRecordingId,data.sourceEvaluationId])).rows[0];
  await client.query(`INSERT INTO practice_task_events(task_id,org_id,user_id,revision,client_key,fingerprint,changed_fields,status)
    VALUES($1,$2,$3,1,$4,$5,ARRAY['created'],'planned')`,[task.id,actor.org.id,actor.user.id,input.clientKey,hash]);
  await audit(client,actor,'practice_task_created');return {task};
}
const transitions:Record<PracticeTaskStatus,readonly PracticeTaskStatus[]>={
  planned:['in_progress','completed','cancelled'],in_progress:['planned','completed','cancelled'],completed:['planned'],cancelled:['planned'],
};
export async function updatePracticeTask(client:PoolClient,actor:AuthIdentity,id:string,input:UpdatePracticeTask) {
  const updates={...(input.title!==undefined?{title:input.title}:{}),...(input.instructions!==undefined?{instructions:input.instructions}:{}),
    ...(input.selfReflection!==undefined?{selfReflection:input.selfReflection}:{}),...(input.dueOn!==undefined?{dueOn:input.dueOn}:{}),
    ...(input.status!==undefined?{status:input.status}:{})};
  const hash=fingerprint({id,...updates});
  const prior=(await client.query<{task_id:string;fingerprint:string}>(`SELECT task_id,fingerprint FROM practice_task_events
    WHERE org_id=$1 AND user_id=$2 AND client_key=$3`,[actor.org.id,actor.user.id,input.clientKey])).rows[0];
  if(prior) {
    if(prior.task_id!==id||prior.fingerprint!==hash) throw new PracticeGoalError(409,'Esta chave já foi usada em outra alteração.');
    return {task:await readPracticeTask(client,actor,id)};
  }
  const current=await readPracticeTask(client,actor,id,true);
  if(current.revision!==input.expectedRevision) throw conflict();
  const status=input.status??current.status;
  if(status!==current.status&&!transitions[current.status].includes(status)) throw new PracticeGoalError(409,'Reabra a tarefa antes de mudar para este estado.');
  const task=(await client.query<PracticeTask>(`UPDATE practice_tasks SET title=$4,instructions=$5,self_reflection=$6,due_on=$7,status=$8,
    completed_at=CASE WHEN $8='completed' THEN COALESCE(completed_at,clock_timestamp()) ELSE NULL END,
    revision=revision+1,updated_at=clock_timestamp() WHERE id=$1 AND org_id=$2 AND user_id=$3 RETURNING ${taskColumns}`,
  [id,actor.org.id,actor.user.id,input.title??current.title,input.instructions!==undefined?input.instructions:current.instructions,
    input.selfReflection!==undefined?input.selfReflection:current.selfReflection,input.dueOn!==undefined?input.dueOn:current.dueOn,status])).rows[0];
  const changed=Object.keys(updates).filter(key=>updates[key as keyof typeof updates]!==current[key as keyof PracticeTask]);
  // A repeated value is still a saved revision, but never a second completion event.
  await client.query(`INSERT INTO practice_task_events(task_id,org_id,user_id,revision,client_key,fingerprint,changed_fields,previous_status,status)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,[id,actor.org.id,actor.user.id,task.revision,input.clientKey,hash,
    changed.length?changed:['unchanged'],current.status,status]);
  await audit(client,actor,'practice_task_updated');return {task};
}

/** The uploader revalidates the session, then calls this again under its existing organization barrier. */
export async function resolveRecordingPractice(query:EducationQuery,actor:AuthIdentity,input:{
  purpose:'free'|'diagnostic'|'course';goalId?:string;previousRecordingId?:string;practiceTaskId?:string;practiceTaskRevision?:number;
},lock=false):Promise<{previousRecordingId:string|null;previous:{id:string;goalId:string|null;goalRevision:number|null;
  objective:string|null;scenario:'one_on_one'|'executive'|'audience'}|null;task:{id:string;revision:number;goalId:string|null;title:string}|null}> {
  if(!input.practiceTaskId&&input.practiceTaskRevision!==undefined) throw new PracticeGoalError(400,'Informe a tarefa da gravação.');
  if(!input.previousRecordingId&&!input.practiceTaskId) return {previousRecordingId:null,previous:null,task:null};
  if(input.purpose==='course') throw new PracticeGoalError(400,'Atividades de curso mantêm seu próprio contexto.');
  if(actor.org.kind!=='matraca'||!actor.user.roles.includes('student')) throw new PracticeGoalError(403,'Esta prática está disponível para clientes no espaço Matraca.');
  const active=(await query.query(`SELECT u.id FROM users u JOIN orgs o ON o.id=u.org_id
    WHERE u.id=$1 AND u.org_id=$2 AND u.status='active' AND u.archived_at IS NULL AND u.privacy_erasure_started_at IS NULL
      AND 'student'=ANY(u.roles) AND o.kind='matraca' AND o.status='active' AND o.privacy_erasure_started_at IS NULL`,
  [actor.user.id,actor.org.id])).rowCount;
  if(!active) throw new PracticeGoalError(403,'Esta identidade não está disponível para praticar.');
  let task:PracticeTask|null=null,previous=input.previousRecordingId??null;
  if(input.practiceTaskId) {
    task=await readPracticeTask(query,actor,input.practiceTaskId,lock);
    if(lock&&input.practiceTaskRevision===undefined) throw new PracticeGoalError(400,'Informe a revisão da tarefa.');
    if(input.practiceTaskRevision!==undefined&&task.revision!==input.practiceTaskRevision) throw conflict();
    if(!['planned','in_progress'].includes(task.status)) throw new PracticeGoalError(409,'Reabra a tarefa para praticar com ela.');
    if(task.goalId&&input.goalId!==undefined&&input.goalId!==task.goalId) throw new PracticeGoalError(409,'Mantenha o objetivo da tarefa nesta gravação.');
    if(task.sourceRecordingId) {
      if(previous&&previous!==task.sourceRecordingId) throw new PracticeGoalError(409,'A tarefa está ligada a outra tentativa de origem.');
      previous=task.sourceRecordingId;
    }
  }
  const previousRecording=previous?(await query.query<{id:string;goalId:string|null;goalRevision:number|null;objective:string|null;
    scenario:'one_on_one'|'executive'|'audience'}>(`SELECT id,goal_id AS "goalId",goal_revision AS "goalRevision",
      CASE WHEN objective='Conteúdo removido' THEN NULL ELSE objective END AS objective,scenario FROM recordings
      WHERE id=$1 AND org_id=$2 AND student_id=$3 AND purpose IN ('free','diagnostic') ${lock?'FOR SHARE':''}`,
  [previous,actor.org.id,actor.user.id])).rows[0]??null:null;
  if(previous&&!previousRecording) throw new PracticeGoalError(404,'Tentativa anterior não encontrada.');
  return {previousRecordingId:previous,previous:previousRecording,task:task?{id:task.id,revision:task.revision,goalId:task.goalId,title:task.title}:null};
}
