import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { assertMutation } from './auth.js';
import { withMarketplaceActor } from './marketplace-access-scope.js';
import { MarketplaceRequestError,requestDraftSchema } from './marketplace-request-schema.js';
import { createOwnRequest,listBoardRequests,listOwnRequests,listOwnRequestVersions,previewOwnRequest,publishOwnRequest,
  readOwnRequest,saveOwnRequest,transitionOwnRequest } from './marketplace-requests.js';
const path=z.object({id:z.uuid()}).strict();
const revision=z.object({expectedRevision:z.number().int().min(1).max(2147483647)}).strict();
const page=z.object({page:z.coerce.number().int().min(1).max(1000).default(1),pageSize:z.coerce.number().int().min(1).max(50).default(20)}).strict();
const search=(max:number)=>z.string().max(max).refine(value=>!value.includes('\u0000'));
const filters=page.extend({serviceType:z.enum(['private_lesson','human_review','development_mentoring']).optional(),language:search(40).optional(),
  format:z.enum(['online','in_person']).optional(),q:search(100).optional()}).strict();
const create=z.object({clientKey:z.uuid(),draft:requestDraftSchema}).strict(),save=revision.extend({draft:requestDraftSchema}).strict();
function parse<T>(schema:z.ZodType<T>,value:unknown):T {const result=schema.safeParse(value);if(!result.success) throw new MarketplaceRequestError(400,'Confira os dados do pedido.');return result.data;}
export async function registerMarketplaceRequests(app:FastifyInstance) {
  const base='/api/marketplace/me/requests',bounded={bodyLimit:16384};
  app.get(base,request=>withMarketplaceActor(request,'student',(client,actor)=>listOwnRequests(client,actor,parse(page,request.query))));
  app.post(base,bounded,async(request,reply)=>{assertMutation(request);const input=parse(create,request.body);
    const result=await withMarketplaceActor(request,'student',(client,actor)=>createOwnRequest(client,actor,input));
    return reply.code(result.created?201:200).send(result.request);});
  app.get(`${base}/:id`,request=>withMarketplaceActor(request,'student',(client,actor)=>readOwnRequest(client,actor,parse(path,request.params).id)));
  app.put(`${base}/:id`,bounded,request=>{assertMutation(request);const {id}=parse(path,request.params),input=parse(save,request.body);
    return withMarketplaceActor(request,'student',(client,actor)=>saveOwnRequest(client,actor,id,input));});
  app.get(`${base}/:id/preview`,request=>withMarketplaceActor(request,'student',(client,actor)=>previewOwnRequest(client,actor,parse(path,request.params).id)));
  app.post(`${base}/:id/publish`,bounded,request=>{assertMutation(request);const {id}=parse(path,request.params),input=parse(revision.extend({previewConfirmed:z.literal(true)}).strict(),request.body);
    return withMarketplaceActor(request,'student',(client,actor)=>publishOwnRequest(client,actor,id,input));});
  for(const action of ['pause','resume','cancel'] as const) app.post(`${base}/:id/${action}`,bounded,request=>{
    assertMutation(request);const {id}=parse(path,request.params),input=parse(revision,request.body);
    return withMarketplaceActor(request,'student',(client,actor)=>transitionOwnRequest(client,actor,id,action,input.expectedRevision));});
  app.get(`${base}/:id/versions`,request=>withMarketplaceActor(request,'student',(client,actor)=>listOwnRequestVersions(client,actor,parse(path,request.params).id,parse(page,request.query))));
  app.get('/api/marketplace/requests',request=>withMarketplaceActor(request,'mentor',(client,actor)=>listBoardRequests(client,actor,parse(filters,request.query))));
  app.get('/api/marketplace/requests/:id',request=>withMarketplaceActor(request,'mentor',async(client,actor)=>({request:
    (await listBoardRequests(client,actor,{page:1,pageSize:1},parse(path,request.params).id)).requests[0]})));
}
