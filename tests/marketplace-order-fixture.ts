import { randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import { createMentorProfileFixture } from './mentor-profile-fixture.js';
import { offerProfessional,completeOffer,allServices } from './mentor-offer-fixture.js';
import { newRequestDraft } from '../server/marketplace-request-schema.js';
import type { JourneyActor } from './client-journey-fixture.js';
import type { OwnOffer,OfferPreview } from '../server/mentor-offers.js';
import type { OwnRequest } from '../server/marketplace-requests.js';
import type { MarketplaceProposal,ProposalPreview } from '../server/marketplace-proposals.js';
import type { CheckoutSource,CheckoutPreview,CheckoutConfirm,MarketplaceOrder,MarketplaceCheckoutFixture } from '../server/marketplace-order-contract.js';
import type { MarketplaceService } from '../server/marketplace-access.js';
import type { MarketplaceClockFixture } from '../server/marketplace-calendar-clock.js';

export const ownOrders='/api/marketplace/me/orders',orders='/api/marketplace/orders';
export async function createMarketplaceOrderFixture(fixture:MarketplaceCheckoutFixture|false={services:allServices}, marketplaceClockFixture?:MarketplaceClockFixture) {
 const f=await createMentorProfileFixture({...(fixture?{marketplaceCheckoutFixture:fixture}:{}),marketplaceClockFixture});
 async function setup() {
   const org=await f.tenant(),operator=await f.actor('backoffice',['operator']);
   async function person(roles:string[]) {
     const user=await f.seedUser({org,roles});return {...user,cookie:await f.seedSession(user)};
   }
   const customer=await person(['student']),mentor=await person(['mentor']),stranger=await person(['student']);
   await f.db.query('INSERT INTO mentor_applications(org_id,user_id) VALUES($1,$2)',[org.orgId,mentor.userId]);
   expect((await f.save(mentor,0,offerProfessional)).statusCode).toBe(200);
   expect((await f.submit(mentor)).statusCode).toBe(200);expect((await f.decide(operator,mentor,'approve')).statusCode).toBe(200);
   return {customer,mentor,stranger,operator,person};
 }
 async function offer(mentor:JourneyActor,service:MarketplaceService='human_review') {
   const created=await f.call(mentor,'/api/marketplace/me/offers','POST',{clientKey:randomUUID(),draft:completeOffer(service)});
   expect(created.statusCode,created.body).toBe(201);const draft=created.json<{offer:OwnOffer}>().offer;
   const preview=(await f.call(mentor,`/api/marketplace/me/offers/${draft.id}/preview`)).json<OfferPreview>();
   const response=await f.call(mentor,`/api/marketplace/me/offers/${draft.id}/publish`,'POST',{expectedRevision:draft.revision,policyVersion:preview.policyVersion});
   expect(response.statusCode,response.body).toBe(200);return response.json<{offer:OwnOffer}>().offer;
 }
 async function selection(customer:JourneyActor,mentor:JourneyActor,service:MarketplaceService='human_review') {
   const draft={...newRequestDraft(service),title:'Pedido sintético de atendimento',objective:'Quero melhorar a clareza da minha fala.',language:'Português',
     availability:service==='human_review'?[]:[{weekday:1,period:'morning' as const}],privateNotes:'SEGREDO_PRIVADO_DO_CLIENTE'};
   let response=await f.call(customer,'/api/marketplace/me/requests','POST',{clientKey:randomUUID(),draft});
   expect(response.statusCode,response.body).toBe(201);let request=response.json<OwnRequest>();
   response=await f.call(customer,`/api/marketplace/me/requests/${request.id}/publish`,'POST',{expectedRevision:request.revision,previewConfirmed:true});
   expect(response.statusCode,response.body).toBe(200);request=response.json<OwnRequest>();
   const proposalInput={expectedRequestVersion:request.published!.version,draft:completeOffer(service),validForHours:12};
   const pre=(await f.call(mentor,`/api/marketplace/requests/${request.id}/proposals/preview`,'POST',proposalInput)).json<ProposalPreview>();
   response=await f.call(mentor,`/api/marketplace/requests/${request.id}/proposals`,'POST',{...proposalInput,clientKey:randomUUID(),policyVersion:pre.policyVersion});
   expect(response.statusCode,response.body).toBe(201);const proposal=response.json<{proposal:MarketplaceProposal}>().proposal;
   response=await f.call(customer,`/api/marketplace/me/requests/${request.id}/select`,'POST',{clientKey:randomUUID(),expectedRequestRevision:request.revision,
     proposalId:proposal.id,expectedProposalRevision:proposal.revision,proposalVersion:proposal.version});
   expect(response.statusCode,response.body).toBe(200);
   const held=response.json<{selection:{id:string;expiresAt:string};requestRevision:number}>();
   const source:CheckoutSource={kind:'selection',requestId:request.id,selectionId:held.selection.id,proposalId:proposal.id,proposalVersion:proposal.version,requestRevision:held.requestRevision};
   return {source,request,proposal,held};
 }
 async function preview(customer:JourneyActor,source:CheckoutSource,startsAt?:string) {
   const response=await f.call(customer,`${ownOrders}/preview`,'POST',{source,startsAt});
   expect(response.statusCode,response.body).toBe(200);return response.json<CheckoutPreview>();
 }
 async function create(customer:JourneyActor,source:CheckoutSource,startsAt?:string) {
   const pre=await preview(customer,source,startsAt),payload:CheckoutConfirm={source,startsAt,previewFingerprint:pre.previewFingerprint,clientKey:randomUUID(),termsConfirmed:true};
   const response=await f.call(customer,ownOrders,'POST',payload);expect(response.statusCode,response.body).toBe(201);
   return {order:response.json<{order:MarketplaceOrder}>().order,payload,preview:pre};
 }
 return {...f,setup,offer,selection,preview,create};
}
