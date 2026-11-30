import { randomUUID } from 'node:crypto';
import { createMentorOfferFixture } from './mentor-offer-fixture.js';
import type { JourneyActor } from './client-journey-fixture.js';
import { newRequestDraft,type RequestDraft } from '../server/marketplace-request-schema.js';
import type { OwnRequest } from '../server/marketplace-requests.js';
import type { MarketplaceService } from '../server/marketplace-access.js';
export const ownRequests='/api/marketplace/me/requests';
export function completeRequest(service:MarketplaceService='human_review'):RequestDraft {
  return {...newRequestDraft(service),title:'Preparar uma apresentação',objective:'Quero explicar uma ideia com clareza em uma apresentação.',
    desiredOutcome:'Organizar começo, desenvolvimento e conclusão.',language:'Português',availability:[{weekday:2,period:'evening'}],privateNotes:'PRIVATE_REQUEST_SENTINEL'};
}
export async function createMarketplaceRequestFixture() {
  const f=await createMentorOfferFixture();
  async function client(mentor?:JourneyActor) {
    if(!mentor) return f.actor('matraca',['student']);
    const user=await f.seedUser({org:mentor,roles:['student']});return {...user,cookie:await f.seedSession(user)};
  }
  const createRequest=(user:JourneyActor,draft=completeRequest(),clientKey=randomUUID())=>f.call(user,ownRequests,'POST',{clientKey,draft});
  const readRequest=async(user:JourneyActor,id:string)=>(await f.call(user,`${ownRequests}/${id}`)).json<OwnRequest>();
  const publishRequest=(user:JourneyActor,own:OwnRequest)=>f.call(user,`${ownRequests}/${own.id}/publish`,'POST',{expectedRevision:own.revision,previewConfirmed:true});
  const saveRequest=(user:JourneyActor,own:OwnRequest,draft:RequestDraft)=>f.call(user,`${ownRequests}/${own.id}`,'PUT',{expectedRevision:own.revision,draft});
  return {...f,client,createRequest,readRequest,publishRequest,saveRequest};
}
