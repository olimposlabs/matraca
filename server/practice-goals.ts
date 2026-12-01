import { createHash } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import type { PoolClient } from 'pg';
import { requireIdentity, type AuthIdentity } from './auth.js';
import type { EducationQuery } from './permissions.js';

export class PracticeGoalError extends Error {
  constructor(readonly statusCode:400|401|403|404|409,message:string) { super(message);this.name='PracticeGoalError'; }
}
export interface PracticeGoal {
  id:string; revision:number; objective:string|null; situation:string|null; audience:string|null;
  message:string|null; desiredOutcome:string|null; targetDate:string|null; createdAt:Date; updatedAt:Date;
}
export type GoalFields=Pick<PracticeGoal,'objective'|'situation'|'audience'|'message'|'desiredOutcome'|'targetDate'>;
export interface ClientOnboarding {
  revision:number; intent:'prepare_speech'|'build_habit'|'find_mentor'|null;
  experience:'beginner'|'intermediate'|'advanced'|null; availableMinutes:number|null; preferredMedia:'audio'|'video'|null;
  marketplaceSuggestions:boolean;
  currentGoalId:string|null; completedAt:Date|null; stage:'not_started'|'in_progress'|'completed';
}
type OnboardingRow=Omit<ClientOnboarding,'stage'>;
const goalColumns=`id,revision,objective,situation,audience,message,desired_outcome AS "desiredOutcome",
  target_date::text AS "targetDate",created_at AS "createdAt",updated_at AS "updatedAt"`;
const onboardingColumns=`revision,intent,experience,available_minutes AS "availableMinutes",
  preferred_media AS "preferredMedia",marketplace_suggestions AS "marketplaceSuggestions",
  current_goal_id AS "currentGoalId",completed_at AS "completedAt"`;
const emptyOnboarding:OnboardingRow={revision:0,intent:null,experience:null,availableMinutes:null,preferredMedia:null,
  marketplaceSuggestions:true,currentGoalId:null,completedAt:null};
const missingGoal=()=>new PracticeGoalError(404,'Objetivo não encontrado.');
const conflict=()=>new PracticeGoalError(409,'Este rascunho foi atualizado. Recarregue antes de salvar novamente.');

function assertClient(actor:AuthIdentity) {
  if(actor.org.kind!=='matraca'||!actor.user.roles.includes('student')) throw new PracticeGoalError(403,'Esta jornada está disponível para clientes no espaço Matraca.');
}

/** Optional linkage for native free/diagnostic recordings; the caller revalidates its session before committing. */
export async function resolveRecordingGoal(query:EducationQuery,actor:AuthIdentity,input:{
  purpose:'free'|'diagnostic'|'course';goalId?:string;goalRevision?:number;
},lock=false):Promise<{id:string;revision:number;objective:string}|null> {
  if(!input.goalId) {
    if(input.goalRevision!==undefined) throw new PracticeGoalError(400,'Informe o objetivo da gravação.');
    return null;
  }
  if(input.purpose==='course') throw new PracticeGoalError(400,'Atividades de curso mantêm seu próprio objetivo.');
  assertClient(actor);
  const row=(await query.query<{id:string;revision:number;objective:string|null}>(`SELECT g.id,g.revision,g.objective
    FROM practice_goals g JOIN users u ON u.id=g.user_id AND u.org_id=g.org_id JOIN orgs o ON o.id=g.org_id
    WHERE g.id=$1 AND g.org_id=$2 AND g.user_id=$3 AND u.status='active' AND u.archived_at IS NULL
      AND 'student'=ANY(u.roles) AND u.privacy_erasure_started_at IS NULL AND o.kind='matraca'
      AND o.status='active' AND o.privacy_erasure_started_at IS NULL ${lock?'FOR SHARE OF g':''}`,
  [input.goalId,actor.org.id,actor.user.id])).rows[0];
  if(!row) throw missingGoal();
  if(input.goalRevision!==undefined&&input.goalRevision!==row.revision) throw conflict();
  if(!row.objective) throw new PracticeGoalError(409,'Complete o objetivo antes de vinculá-lo à gravação.');
  return {...row,objective:row.objective};
}

export async function withClientJourney<T>(request:FastifyRequest,write:boolean,task:(client:PoolClient,actor:AuthIdentity)=>Promise<T>):Promise<T> {
  const initial=await requireIdentity(request,['student']);assertClient(initial);
  return request.server.db.transaction(async client=>{
    await client.query('SELECT pg_advisory_xact_lock_shared(hashtextextended($1,4))',[initial.org.id]);
    await client.query(write?'SELECT pg_advisory_xact_lock(hashtextextended($1,8))':'SELECT pg_advisory_xact_lock_shared(hashtextextended($1,8))',[initial.user.id]);
    const actor=await requireIdentity(request,['student'],client);assertClient(actor);
    if(actor.org.id!==initial.org.id||actor.user.id!==initial.user.id) throw new PracticeGoalError(403,'Sua sessão mudou. Entre novamente.');
    return task(client,actor);
  });
}

export async function readPracticeGoal(client:EducationQuery,actor:AuthIdentity,id:string,lock=false) {
  const row=(await client.query<PracticeGoal>(`SELECT ${goalColumns} FROM practice_goals
    WHERE org_id=$1 AND user_id=$2 AND id=$3 ${lock?'FOR UPDATE':''}`,[actor.org.id,actor.user.id,id])).rows[0];
  if(!row) throw missingGoal();return row;
}
export async function readClientJourney(client:EducationQuery,actor:AuthIdentity) {
  const row=(await client.query<OnboardingRow>(`SELECT ${onboardingColumns} FROM client_onboarding
    WHERE org_id=$1 AND user_id=$2`,[actor.org.id,actor.user.id])).rows[0]??{...emptyOnboarding};
  const goal=row.currentGoalId?await readPracticeGoal(client,actor,row.currentGoalId):null;
  const stage:ClientOnboarding['stage']=row.revision===0?'not_started':row.completedAt&&row.intent&&goal?.objective?'completed':'in_progress';
  return {onboarding:{...row,stage},goal};
}
async function audit(client:PoolClient,actor:AuthIdentity,event:string) {
  await client.query('INSERT INTO audit_events(org_id,actor_user_id,event_type,metadata) VALUES($1,$2,$3,$4)',[actor.org.id,actor.user.id,event,{}]);
}
function fields(input:Partial<GoalFields>):GoalFields {
  return {objective:input.objective??null,situation:input.situation??null,audience:input.audience??null,
    message:input.message??null,desiredOutcome:input.desiredOutcome??null,targetDate:input.targetDate??null};
}
export async function createPracticeGoal(client:PoolClient,actor:AuthIdentity,input:Partial<GoalFields>&{clientKey:string;expectedOnboardingRevision?:number}) {
  const data=fields(input),fingerprint=createHash('sha256').update(JSON.stringify(data)).digest('hex');
  const prior=(await client.query<{id:string;fingerprint:string}>(`SELECT id,fingerprint FROM practice_goals
    WHERE org_id=$1 AND user_id=$2 AND client_key=$3`,[actor.org.id,actor.user.id,input.clientKey])).rows[0];
  if(prior) {
    if(prior.fingerprint!==fingerprint) throw new PracticeGoalError(409,'Esta chave já foi usada para outro objetivo.');
    return {goal:await readPracticeGoal(client,actor,prior.id),onboarding:(await readClientJourney(client,actor)).onboarding};
  }
  if(input.expectedOnboardingRevision!==undefined) {
    const current=(await readClientJourney(client,actor)).onboarding;
    if(current.revision!==input.expectedOnboardingRevision||current.currentGoalId!==null) throw conflict();
  }
  const goal=(await client.query<PracticeGoal>(`INSERT INTO practice_goals(org_id,user_id,client_key,fingerprint,
    objective,situation,audience,message,desired_outcome,target_date) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING ${goalColumns}`,
  [actor.org.id,actor.user.id,input.clientKey,fingerprint,data.objective,data.situation,data.audience,data.message,data.desiredOutcome,data.targetDate])).rows[0];
  await client.query(`INSERT INTO client_onboarding(org_id,user_id,current_goal_id) VALUES($1,$2,$3)
    ON CONFLICT(org_id,user_id) DO UPDATE SET current_goal_id=EXCLUDED.current_goal_id,
      revision=client_onboarding.revision+1,updated_at=clock_timestamp() WHERE client_onboarding.current_goal_id IS NULL`,[actor.org.id,actor.user.id,goal.id]);
  await audit(client,actor,'practice_goal_created');
  return {goal,onboarding:(await readClientJourney(client,actor)).onboarding};
}
export async function updatePracticeGoal(client:PoolClient,actor:AuthIdentity,id:string,input:Partial<GoalFields>&{expectedRevision:number}) {
  const prior=await readPracticeGoal(client,actor,id,true);
  if(prior.revision!==input.expectedRevision) throw conflict();
  const next=fields({...prior,...input});
  const goal=(await client.query<PracticeGoal>(`UPDATE practice_goals SET objective=$4,situation=$5,audience=$6,message=$7,
    desired_outcome=$8,target_date=$9,revision=revision+1,updated_at=clock_timestamp()
    WHERE org_id=$1 AND user_id=$2 AND id=$3 RETURNING ${goalColumns}`,
  [actor.org.id,actor.user.id,id,next.objective,next.situation,next.audience,next.message,next.desiredOutcome,next.targetDate])).rows[0];
  await audit(client,actor,'practice_goal_updated');
  return {goal,onboarding:(await readClientJourney(client,actor)).onboarding};
}
export async function listPracticeGoals(client:PoolClient,actor:AuthIdentity,page:number,pageSize:number) {
  const total=(await client.query<{total:number}>('SELECT count(*)::int AS total FROM practice_goals WHERE org_id=$1 AND user_id=$2',[actor.org.id,actor.user.id])).rows[0].total;
  const goals=(await client.query<PracticeGoal>(`SELECT ${goalColumns} FROM practice_goals WHERE org_id=$1 AND user_id=$2
    ORDER BY created_at DESC,id DESC LIMIT $3 OFFSET $4`,[actor.org.id,actor.user.id,pageSize,(page-1)*pageSize])).rows;
  return {goals,total,page,pageSize};
}
export async function saveClientOnboarding(client:PoolClient,actor:AuthIdentity,input:Partial<Pick<ClientOnboarding,
  'intent'|'experience'|'availableMinutes'|'preferredMedia'|'marketplaceSuggestions'|'currentGoalId'>>&{expectedRevision:number;complete?:true}) {
  const prior=(await readClientJourney(client,actor)).onboarding;
  if(prior.revision!==input.expectedRevision) throw conflict();
  const next={...prior,...input};
  const goal=next.currentGoalId?await readPracticeGoal(client,actor,next.currentGoalId):null;
  if(input.complete&&(!next.intent||!goal?.objective)) throw new PracticeGoalError(400,'Escolha como quer começar e descreva seu objetivo.');
  const saved=await client.query(`INSERT INTO client_onboarding(org_id,user_id,intent,experience,available_minutes,
    preferred_media,current_goal_id,completed_at,marketplace_suggestions)
    VALUES($1,$2,$3,$4,$5,$6,$7,CASE WHEN $8::boolean THEN clock_timestamp() ELSE NULL END,$9)
    ON CONFLICT(org_id,user_id) DO UPDATE SET intent=EXCLUDED.intent,experience=EXCLUDED.experience,
      available_minutes=EXCLUDED.available_minutes,preferred_media=EXCLUDED.preferred_media,current_goal_id=EXCLUDED.current_goal_id,
      marketplace_suggestions=EXCLUDED.marketplace_suggestions,
      completed_at=COALESCE(client_onboarding.completed_at,EXCLUDED.completed_at),revision=client_onboarding.revision+1,updated_at=clock_timestamp()
      WHERE client_onboarding.revision=$10`,
  [actor.org.id,actor.user.id,next.intent,next.experience,next.availableMinutes,next.preferredMedia,next.currentGoalId,
    input.complete===true,next.marketplaceSuggestions,input.expectedRevision]);
  if(!saved.rowCount) throw conflict();
  await audit(client,actor,'client_onboarding_saved');
  return readClientJourney(client,actor);
}
