import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { assertMutation } from './auth.js';
import { PracticeGoalError,withClientJourney } from './practice-goals.js';
import { createPracticeTask,listPracticeTasks,readPracticeRoutine,readPracticeTask,readPracticeTaskEvents,
  savePracticeRoutine,updatePracticeTask } from './personal-practice.js';
import { practiceTemplates } from './practice-templates.js';

const uuid=z.uuid();
const status=z.enum(['planned','in_progress','completed','cancelled']);
const optionalText=z.string().trim().min(1).max(2000).nullable().optional();
const taskFields={title:z.string().trim().min(1).max(200),instructions:optionalText,selfReflection:optionalText,
  dueOn:z.iso.date().nullable().optional()};
const create=z.object({clientKey:uuid,goalId:uuid.nullable().optional(),...taskFields,
  templateKey:z.string().regex(/^[a-z][a-z0-9_]{0,79}$/u).optional(),templateVersion:z.number().int().positive().optional(),
  sourceRecordingId:uuid.optional(),sourceEvaluationId:uuid.optional()}).strict();
const patch=z.object({clientKey:uuid,expectedRevision:z.number().int().positive(),...taskFields,title:taskFields.title.optional(),status:status.optional()})
  .strict().refine(value=>Object.keys(value).length>2);
const routine=z.object({expectedRevision:z.number().int().nonnegative(),sessionsPerWeek:z.number().int().min(1).max(7).optional(),
  minutesPerSession:z.number().int().min(5).max(120).optional(),status:z.enum(['active','paused']).optional()})
  .strict().refine(value=>Object.keys(value).length>1);
const list=z.object({page:z.coerce.number().int().min(1).max(100000).default(1),pageSize:z.coerce.number().int().min(1).max(100).default(20),
  status:status.optional(),goalId:uuid.optional()}).strict();
const path=z.object({id:uuid}).strict();
function parse<T>(schema:z.ZodType<T>,value:unknown):T {
  const result=schema.safeParse(value);
  if(!result.success) throw new PracticeGoalError(400,'Confira os dados da sua prática.');
  return result.data;
}
export async function registerClientPractice(app:FastifyInstance) {
  const bounded={bodyLimit:32768};
  app.get('/api/me/practice-templates',request=>withClientJourney(request,false,async()=>({catalogVersion:1,templates:practiceTemplates})));
  app.get('/api/me/routine',request=>withClientJourney(request,false,async(client,actor)=>({routine:await readPracticeRoutine(client,actor)})));
  app.put('/api/me/routine',bounded,request=>{
    assertMutation(request);const input=parse(routine,request.body);
    return withClientJourney(request,true,(client,actor)=>savePracticeRoutine(client,actor,input));
  });
  app.get('/api/me/practice-tasks',request=>{
    const input=parse(list,request.query);
    return withClientJourney(request,false,(client,actor)=>listPracticeTasks(client,actor,input));
  });
  app.post('/api/me/practice-tasks',bounded,async(request,reply)=>{
    assertMutation(request);const input=parse(create,request.body);
    const result=await withClientJourney(request,true,(client,actor)=>createPracticeTask(client,actor,input));
    return reply.code(201).send(result);
  });
  app.get('/api/me/practice-tasks/:id',request=>{
    const {id}=parse(path,request.params);
    return withClientJourney(request,false,async(client,actor)=>({task:await readPracticeTask(client,actor,id)}));
  });
  app.patch('/api/me/practice-tasks/:id',bounded,request=>{
    assertMutation(request);const {id}=parse(path,request.params),input=parse(patch,request.body);
    return withClientJourney(request,true,(client,actor)=>updatePracticeTask(client,actor,id,input));
  });
  app.get('/api/me/practice-tasks/:id/events',request=>{
    const {id}=parse(path,request.params);
    return withClientJourney(request,false,(client,actor)=>readPracticeTaskEvents(client,actor,id));
  });
}
