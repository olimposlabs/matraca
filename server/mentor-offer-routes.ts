import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { assertMutation } from './auth.js';
import { withMentorOwner } from './mentor-profiles.js';
import { offerDraftSchema } from './mentor-offer-schema.js';
import { createOwnOffer,listOwnOffers,listOwnOfferVersions,MentorOfferError,previewOwnOffer,publishOwnOffer,
  readOwnOffer,saveOwnOffer,transitionOwnOffer } from './mentor-offers.js';

const revision=z.number().int().min(1).max(2_147_483_647);
const versions=z.object({expectedRevision:revision}).strict();
const publish=versions.extend({policyVersion:z.string().trim().min(1).max(100)}).strict();
const create=z.object({clientKey:z.uuid(),draft:offerDraftSchema}).strict();
const save=versions.extend({draft:offerDraftSchema}).strict();
const path=z.object({id:z.uuid()}).strict();
const page=z.object({page:z.coerce.number().int().min(1).max(1000).default(1),pageSize:z.coerce.number().int().min(1).max(50).default(20)}).strict();
const list=page.extend({status:z.enum(['draft','published','paused','archived']).optional()}).strict();
const versionPage=page.extend({pageSize:z.coerce.number().int().min(1).max(20).default(10)}).strict();
function parse<T>(schema:z.ZodType<T>,value:unknown):T {
  const result=schema.safeParse(value);if(!result.success) throw new MentorOfferError(400,'Confira os dados da oferta.');return result.data;
}
export async function registerMentorOffers(app:FastifyInstance) {
  const base='/api/marketplace/me/offers',bounded={bodyLimit:32768};
  app.get(base,request=>withMentorOwner(request,false,(client,_actor,target)=>listOwnOffers(client,target,parse(list,request.query))));
  app.post(base,bounded,async(request,reply)=>{
    assertMutation(request);const input=parse(create,request.body);
    const result=await withMentorOwner(request,true,(client,actor,target)=>createOwnOffer(client,actor,target,input));
    return reply.code(result.created?201:200).send({offer:result.offer});
  });
  app.get(`${base}/:id`,request=>{
    const {id}=parse(path,request.params);
    return withMentorOwner(request,false,async(client,_actor,target)=>({offer:await readOwnOffer(client,target,id)}));
  });
  app.put(`${base}/:id`,bounded,request=>{
    assertMutation(request);const {id}=parse(path,request.params),input=parse(save,request.body);
    return withMentorOwner(request,true,async(client,actor,target)=>({offer:await saveOwnOffer(client,actor,target,id,input)}));
  });
  app.get(`${base}/:id/preview`,request=>{
    const {id}=parse(path,request.params);
    return withMentorOwner(request,false,(client,_actor,target)=>previewOwnOffer(client,target,id));
  });
  app.post(`${base}/:id/publish`,bounded,request=>{
    assertMutation(request);const {id}=parse(path,request.params),input=parse(publish,request.body);
    return withMentorOwner(request,true,async(client,actor,target)=>({offer:await publishOwnOffer(client,actor,target,id,input)}));
  });
  for(const action of ['pause','resume','archive'] as const) app.post(`${base}/:id/${action}`,bounded,request=>{
    assertMutation(request);const {id}=parse(path,request.params),input=parse(action==='resume'?publish:versions,request.body);
    return withMentorOwner(request,true,async(client,actor,target)=>({offer:await transitionOwnOffer(client,actor,target,id,action,input)}));
  });
  app.get(`${base}/:id/versions`,request=>{
    const {id}=parse(path,request.params),input=parse(versionPage,request.query);
    return withMentorOwner(request,false,(client,_actor,target)=>listOwnOfferVersions(client,target,id,input));
  });
}
