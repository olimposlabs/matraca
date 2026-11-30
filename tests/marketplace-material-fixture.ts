import { randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import { createMarketplaceOrderFixture,orders } from './marketplace-order-fixture.js';
import type { JourneyActor } from './client-journey-fixture.js';
import type { MaterialResource,MaterialPreview,MaterialGrantInput } from '../server/marketplace-material-contract.js';

export async function createMarketplaceMaterialFixture() {
 const f=await createMarketplaceOrderFixture();
 async function setup() {
   const people=await f.setup(),offer=await f.offer(people.mentor),{order}=await f.create(people.customer,{kind:'offer',offerId:offer.id,offerVersion:1});
   const payment=await f.call(people.customer,`${orders}/${order.id}/simulate-payment`,'POST',{eventId:randomUUID()});
   expect(payment.statusCode,payment.body).toBe(200);
   const media=await f.recording(people.customer),base=`${orders}/${order.id}/materials`;
   return {...people,offer,order,media,base};
 }
 async function preview(user:JourneyActor,base:string,resource:MaterialResource,revision=0) {
   const response=await f.call(user,`${base}/preview`,'POST',{resource,expectedMaterialsRevision:revision});
   expect(response.statusCode,response.body).toBe(200);return response.json<MaterialPreview>();
 }
 async function grant(user:JourneyActor,base:string,resource:MaterialResource,revision=0) {
   const pre=await preview(user,base,resource,revision);expect(pre.available,JSON.stringify(pre)).toBe(true);
   const input:MaterialGrantInput={resource,expectedMaterialsRevision:revision,previewFingerprint:pre.previewFingerprint!,noticeVersion:pre.noticeVersion,clientKey:randomUUID(),consentConfirmed:true};
   const response=await f.call(user,`${base}/grants`,'POST',input);expect(response.statusCode,response.body).toBe(201);
   return {input,response,materials:response.json().materials};
 }
 return {...f,setup,materialPreview:preview,grant};
}
