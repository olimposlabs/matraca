import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { assertMutation } from './auth.js';
import { readPracticeNextAction, type PracticeNextAction } from './client-practice-insights.js';
import type { MarketplaceService } from './marketplace-access.js';
import { orderMissing, withMarketplaceOrder } from './marketplace-order-scope.js';
import { createPracticeGoal, listPracticeGoals, PracticeGoalError, readClientJourney, readPracticeGoal,
  saveClientOnboarding, updatePracticeGoal, withClientJourney } from './practice-goals.js';

const uuid=z.uuid();
const text=(maximum:number)=>z.string().trim().min(1).max(maximum).nullable().optional();
const goalFields={objective:text(2000),situation:text(120),audience:text(300),message:text(1000),
  desiredOutcome:text(1000),targetDate:z.iso.date().nullable().optional()};
const createGoal=z.object({clientKey:uuid,expectedOnboardingRevision:z.number().int().nonnegative().optional(),...goalFields}).strict();
const patchGoal=z.object({expectedRevision:z.number().int().positive(),...goalFields}).strict()
  .refine(value=>Object.keys(value).length>1);
const goalId=z.object({id:uuid}).strict();
const list=z.object({page:z.coerce.number().int().min(1).max(100000).default(1),pageSize:z.coerce.number().int().min(1).max(100).default(20)}).strict();
const onboarding=z.object({
  expectedRevision:z.number().int().nonnegative(),
  intent:z.enum(['prepare_speech','build_habit','find_mentor']).nullable().optional(),
  experience:z.enum(['beginner','intermediate','advanced']).nullable().optional(),
  availableMinutes:z.number().int().min(5).max(120).nullable().optional(),
  preferredMedia:z.enum(['audio','video']).nullable().optional(),
  marketplaceSuggestions:z.boolean().optional(),
  currentGoalId:uuid.nullable().optional(),complete:z.literal(true).optional(),
}).strict().refine(value=>Object.keys(value).length>1);
function parse<T>(schema:z.ZodType<T>,value:unknown):T {
  const result=schema.safeParse(value);
  if(!result.success) throw new PracticeGoalError(400,'Confira os dados da sua jornada.');
  return result.data;
}

export interface ServicePracticeSuggestion { serviceType: MarketplaceService; nextAction: PracticeNextAction }

export async function registerClientJourney(app:FastifyInstance, marketplaceSuggestionsEnabled=true) {
  const bounded={bodyLimit:32768};
  app.get('/api/me/onboarding',request=>withClientJourney(request,false,readClientJourney));
  app.put('/api/me/onboarding',bounded,request=>{
    assertMutation(request);const input=parse(onboarding,request.body);
    return withClientJourney(request,true,(client,actor)=>saveClientOnboarding(client,actor,input));
  });
  app.get('/api/me/goals',request=>{
    const query=parse(list,request.query);
    return withClientJourney(request,false,(client,actor)=>listPracticeGoals(client,actor,query.page,query.pageSize));
  });
  app.get('/api/me/goals/:id',request=>{
    const {id}=parse(goalId,request.params);
    return withClientJourney(request,false,async(client,actor)=>({goal:await readPracticeGoal(client,actor,id)}));
  });
  app.post('/api/me/goals',bounded,async(request,reply)=>{
    assertMutation(request);const input=parse(createGoal,request.body);
    const result=await withClientJourney(request,true,(client,actor)=>createPracticeGoal(client,actor,input));
    return reply.code(201).send(result);
  });
  app.patch('/api/me/goals/:id',bounded,request=>{
    assertMutation(request);const {id}=parse(goalId,request.params),input=parse(patchGoal,request.body);
    return withClientJourney(request,true,(client,actor)=>updatePracticeGoal(client,actor,id,input));
  });
  app.get('/api/me/today',request=>withClientJourney(request,false,async(client,actor)=>{
    const journey=await readClientJourney(client,actor);
    const wallet=(await client.query<{balance:number;reserved:number}>(
      'SELECT balance,reserved FROM wallets WHERE org_id=$1 AND user_id=$2',[actor.org.id,actor.user.id])).rows[0]??{balance:0,reserved:0};
    const enabled=actor.org.settings.coursesEnabled!==false;
    const courses=enabled?(await client.query<{available:number;active:number}>(`SELECT count(*)::int AS available,
      count(*) FILTER(WHERE status='active')::int AS active FROM course_enrollments
      WHERE org_id=$1 AND student_id=$2 AND status IN ('active','completed')`,[actor.org.id,actor.user.id])).rows[0]:{available:0,active:0};
    // A removed report remains distinguishable from a completed report. No report or context body is read.
    const lastEvaluation=(await client.query<{id:string;recordingId:string;goalId:string|null;status:string;
      provider:'mock'|'openai';reportState:'none'|'available'|'removed';createdAt:Date}>(
      `SELECT r.id,r.recording_id AS "recordingId",m.goal_id AS "goalId",r.status,r.provider,r.created_at AS "createdAt",
        CASE WHEN e.report_removed_at IS NOT NULL THEN 'removed' WHEN e.request_id IS NOT NULL THEN 'available' ELSE 'none' END AS "reportState"
       FROM evaluation_requests r JOIN recordings m ON m.id=r.recording_id AND m.org_id=r.org_id AND m.student_id=r.student_id
       LEFT JOIN evaluation_results e ON e.request_id=r.id
       WHERE r.org_id=$1 AND r.student_id=$2 AND m.purpose IN ('free','diagnostic')
       ORDER BY r.created_at DESC,r.id DESC LIMIT 1`,[actor.org.id,actor.user.id])).rows[0]??null;
    const nextAction=await readPracticeNextAction(client,actor,{goal:journey.goal});
    return {today:{...journey,nextAction,marketplaceSuggestionsEnabled,wallet:{...wallet,available:wallet.balance-wallet.reserved},
      courses:{enabled,state:!enabled?'disabled':courses.available?'available':'none',activeCount:courses.active},lastEvaluation}};
  }));
  app.get('/api/me/practice/after-service/:id', request => {
    const { id } = parse(goalId, request.params);
    return withMarketplaceOrder(request, id, { write: false }, async (client, scope, order):
      Promise<{ suggestion: ServicePracticeSuggestion | null }> => {
      if (scope.actorSide !== 'client' || !scope.clientActive) throw orderMissing();
      if (!marketplaceSuggestionsEnabled || !scope.partiesAvailable || order.source_removed_at
        || order.content_expires_at <= await app.marketplaceCalendarClock(client)) return { suggestion: null };
      const accepted = await client.query(`SELECT 1 FROM marketplace_payout_authorizations
        WHERE (org_id,order_id,source_id)=($1,$2,$2) AND kind='acceptance'`, [order.org_id, order.id]);
      if (!accepted.rowCount) return { suggestion: null };
      const journey = await readClientJourney(client, scope.actor);
      if (!journey.onboarding.marketplaceSuggestions) return { suggestion: null };
      const nextAction = await readPracticeNextAction(client, scope.actor, { goal: journey.goal });
      return { suggestion: { serviceType: order.service_type, nextAction } };
    });
  });
}
