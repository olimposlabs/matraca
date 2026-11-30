import { randomUUID } from 'node:crypto';
import { createMentorProfileFixture,professional } from './mentor-profile-fixture.js';
import type { JourneyActor } from './client-journey-fixture.js';
import { newOfferDraft,type OfferDraft,type OfferService } from '../server/mentor-offer-schema.js';
import type { OwnOffer,OfferPreview } from '../server/mentor-offers.js';

export const allServices:OfferService[]=['private_lesson','human_review','development_mentoring'];
export const offerProfessional={...professional,languages:['Português','Inglês'],formats:['online','in_person'] as ('online'|'in_person')[],serviceCapabilities:allServices};
export const ownOffers='/api/marketplace/me/offers';
export function completeOffer(service:OfferService='human_review'):OfferDraft {
  return {...newOfferDraft(service),title:'Oferta sintética de comunicação',description:'Um serviço de demonstração com escopo claro para praticar uma fala.',
    objectives:['Explicar uma ideia'],included:['Entrega descrita no escopo'],requiredInputs:['Objetivo do encontro ou da gravação'],
    language:'Português',priceCents:10000,capacity:2};
}
export async function createMentorOfferFixture(options?: Parameters<typeof createMentorProfileFixture>[0]) {
  const f=await createMentorProfileFixture(options),operator=await f.actor('backoffice',['operator']);
  async function approved(roles=['mentor']) {
    const user=await f.mentor(roles);await f.save(user,0,offerProfessional);await f.submit(user);
    const response=await f.decide(operator,user,'approve');if(response.statusCode!==200) throw new Error('Synthetic approval failed');
    return user;
  }
  const create=(user:JourneyActor,draft=completeOffer(),clientKey=randomUUID())=>f.call(user,ownOffers,'POST',{clientKey,draft});
  const readOffer=async(user:JourneyActor,id:string)=>(await f.call(user,`${ownOffers}/${id}`)).json<{offer:OwnOffer}>().offer;
  const preview=async(user:JourneyActor,id:string)=>(await f.call(user,`${ownOffers}/${id}/preview`)).json<OfferPreview>();
  const saveOffer=(user:JourneyActor,offer:OwnOffer,draft:OfferDraft)=>f.call(user,`${ownOffers}/${offer.id}`,'PUT',{expectedRevision:offer.revision,draft});
  async function publish(user:JourneyActor,offer:OwnOffer) {
    const pre=await preview(user,offer.id);
    return f.call(user,`${ownOffers}/${offer.id}/publish`,'POST',{expectedRevision:offer.revision,policyVersion:pre.policyVersion});
  }
  const transition=(user:JourneyActor,offer:OwnOffer,action:'pause'|'resume'|'archive')=>f.call(user,`${ownOffers}/${offer.id}/${action}`,'POST',{
    expectedRevision:offer.revision,...(action==='resume'?{policyVersion:offer.published?.document.policyVersion??'marketplace-demo-v1'}:{})});
  return {...f,operator,approved,create,readOffer,preview,saveOffer,publish,transition};
}
