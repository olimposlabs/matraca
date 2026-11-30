import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { assertMutation } from './auth.js';
import { decideMentorProfile,listMentorQueue,listPublicMentors,MentorProfileError,professionalProfileSchema,
  readMentorProfile,readMentorProfileHistory,saveMentorProfile,submitMentorProfile,withdrawMentorProfile,
  withMentorOperator,withMentorOwner,withPublicMentor } from './mentor-profiles.js';

const revision=z.number().int().min(0).max(2_147_483_647);
const revisions=z.object({expectedRevision:revision,expectedApplicationRevision:revision.min(1)}).strict();
const save=z.object({expectedRevision:revision,draft:professionalProfileSchema,
  avatarAssetId:z.uuid().nullable(),proofAssetIds:z.array(z.uuid()).max(3)}).strict();
const decision=revisions.extend({action:z.enum(['approve','reject','suspend','reopen']),reason:z.string().trim().min(1).max(1000)}).strict();
const page=z.object({page:z.coerce.number().int().min(1).max(1000).default(1),pageSize:z.coerce.number().int().min(1).max(50).default(20)}).strict();
const queue=page.extend({status:z.enum(['draft','pending','approved','rejected','suspended']).optional()}).strict();
const path=z.object({userId:z.uuid()}).strict(),publicPath=z.object({id:z.uuid()}).strict();
function parse<T>(schema:z.ZodType<T>,input:unknown):T {
  const result=schema.safeParse(input);
  if(!result.success) throw new MentorProfileError(400,'Confira os dados do perfil profissional.');
  return result.data;
}
export async function registerMentorProfiles(app:FastifyInstance) {
  const own='/api/marketplace/me/mentor-profile',operator='/api/backoffice/marketplace/mentor-profiles';
  const bounded={bodyLimit:32768};
  app.get(own,request=>withMentorOwner(request,false,(client,_actor,target)=>readMentorProfile(client,target)));
  app.put(own,bounded,request=>{
    assertMutation(request);const input=parse(save,request.body);
    return withMentorOwner(request,true,(client,_actor,target)=>saveMentorProfile(client,target,input));
  });
  app.post(`${own}/submit`,bounded,request=>{
    assertMutation(request);const input=parse(revisions,request.body);
    return withMentorOwner(request,true,(client,actor,target)=>submitMentorProfile(client,target,actor,input));
  });
  app.post(`${own}/withdraw`,bounded,request=>{
    assertMutation(request);const input=parse(revisions,request.body);
    return withMentorOwner(request,true,(client,actor,target)=>withdrawMentorProfile(client,target,actor,input));
  });
  app.get(`${own}/history`,request=>withMentorOwner(request,false,(client,_actor,target)=>readMentorProfileHistory(client,target)));
  app.get('/api/marketplace/mentors',request=>listPublicMentors(request,parse(page,request.query)));
  app.get('/api/marketplace/mentors/:id',request=>{
    const {id}=parse(publicPath,request.params);
    return withPublicMentor(request,id,async(_client,_target,_row,mentor)=>({mentor}));
  });
  app.get(operator,request=>listMentorQueue(request,parse(queue,request.query)));
  app.get(`${operator}/:userId`,request=>{
    const {userId}=parse(path,request.params);
    return withMentorOperator(request,userId,false,async(client,_actor,target)=>({mentorId:target.userId,orgId:target.orgId,...await readMentorProfile(client,target)}));
  });
  app.get(`${operator}/:userId/history`,request=>{
    const {userId}=parse(path,request.params);
    return withMentorOperator(request,userId,false,(client,_actor,target)=>readMentorProfileHistory(client,target));
  });
  app.post(`${operator}/:userId/decisions`,bounded,request=>{
    assertMutation(request);const {userId}=parse(path,request.params),input=parse(decision,request.body);
    return withMentorOperator(request,userId,true,(client,actor,target)=>decideMentorProfile(client,target,actor,input));
  });
}
