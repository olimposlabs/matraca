import type { FastifyRequest } from 'fastify';
import type { PoolClient } from 'pg';
import { requireIdentity } from './auth.js';
import { withMarketplaceParticipants,type MarketplaceParticipantsScope } from './marketplace-access-scope.js';
import type { MarketplaceService,MarketplaceServiceAvailability } from './marketplace-access.js';
import { offerProfileCompatibilityIssues,readPublishedOfferDocument,publishedOfferDocumentSchema,
  type OfferVersionContentRow,type PublishedOfferDocument } from './mentor-offer-schema.js';
import { readRequestSelection } from './marketplace-selection-state.js';
import { marketplaceOrderCurationAllowsSql, readMarketplaceCurationState } from './marketplace-curation-state.js';
import { MarketplaceOrderError,type CheckoutSource,type MoneySnapshot,type OrderStatus,type OrderCancellationReason } from './marketplace-order-contract.js';

export interface MarketplaceOrderRow {
 id:string;org_id:string;client_id:string;mentor_id:string;service_type:MarketplaceService;source_kind:'offer'|'selection';
 offer_id:string|null;offer_version:number|null;request_id:string|null;request_version:number|null;
 proposal_id:string|null;proposal_version:number|null;selection_id:string|null;source_removed_at:Date|null;
 status:OrderStatus;revision:number;currency:'BRL';gross_cents:number;commission_bps:number;commission_cents:number;mentor_cents:number;policy_version:string;
 client_key:string;fingerprint:string;checkout_expires_at:Date;content_expires_at:Date;created_at:Date;updated_at:Date;
 contracted_at:Date|null;cancelled_at:Date|null;cancellation_reason:OrderCancellationReason|null;
 human_review_work_started_at:Date|null;human_review_cancellation_pending_at:Date|null;
}
export interface MarketplaceCheckoutSource {
 source:CheckoutSource;document:PublishedOfferDocument;mentorLabel:string;requestVersion:number|null;
 checkoutExpiresAt:Date|null;contentExpiresAt:Date;serverNow:Date;curationRevisions:[number,number];
}
export const orderMissing=()=>new MarketplaceOrderError(404,'Pedido de serviço não encontrado.');
export const orderConflict=()=>new MarketplaceOrderError(409,'As condições mudaram. Confira a versão atual antes de continuar.');
const forbidden=()=>new MarketplaceOrderError(403,'Este serviço ainda não está disponível para contratação.');
export function orderMoney(row:MarketplaceOrderRow):MoneySnapshot {
 return {currency:row.currency,grossCents:row.gross_cents,commissionBps:row.commission_bps,commissionCents:row.commission_cents,
   mentorCents:row.mentor_cents,policyVersion:row.policy_version};
}
export async function lockMarketplaceOrderSource(client:PoolClient,orgId:string,
 source:{offer_id:string|null;request_id:string|null;proposal_id:string|null;selection_id:string|null},write:boolean) {
 const lock=write?'FOR UPDATE':'FOR SHARE';
 if(source.offer_id) await client.query(`SELECT id FROM mentor_offers WHERE org_id=$1 AND id=$2 ${lock}`,[orgId,source.offer_id]);
 if(source.request_id) await client.query(`SELECT id FROM marketplace_requests WHERE org_id=$1 AND id=$2 ${lock}`,[orgId,source.request_id]);
 if(source.proposal_id) await client.query(`SELECT id FROM marketplace_proposals WHERE org_id=$1 AND id=$2 ${lock}`,[orgId,source.proposal_id]);
 if(source.selection_id) await client.query(`SELECT id FROM marketplace_selections WHERE org_id=$1 AND id=$2 ${lock}`,[orgId,source.selection_id]);
}
export async function withMarketplaceOrder<T>(request:FastifyRequest,id:string,options:{write:boolean;allowOperator?:boolean},
 run:(client:PoolClient,scope:MarketplaceParticipantsScope,row:MarketplaceOrderRow)=>Promise<T>):Promise<T> {
 const actor=await requireIdentity(request),operator=!!options.allowOperator&&actor.org.kind==='backoffice'&&actor.user.roles.includes('operator');
 if(!operator&&actor.org.kind!=='matraca') throw orderMissing();
 const initial=(await request.server.db.query<MarketplaceOrderRow>(`SELECT * FROM marketplace_orders WHERE id=$1
   AND ($2::boolean OR(org_id=$3 AND $4 IN(client_id,mentor_id)))`,[id,operator,actor.org.id,actor.user.id])).rows[0];
 if(!initial) throw orderMissing();
 return withMarketplaceParticipants(request,{orgId:initial.org_id,clientId:initial.client_id,mentorId:initial.mentor_id},options,async(client,scope)=>{
   await lockMarketplaceOrderSource(client,scope.orgId,initial,options.write);
   const row=(await client.query<MarketplaceOrderRow>(`SELECT * FROM marketplace_orders WHERE org_id=$1 AND id=$2 ${options.write?'FOR UPDATE':'FOR SHARE'}`,
     [scope.orgId,id])).rows[0];
   if(!row||row.client_id!==scope.clientId||row.mentor_id!==scope.mentorId) throw orderMissing();
   return run(client,scope,row);
 });
}
export async function withMarketplaceCheckout<T>(request:FastifyRequest,source:CheckoutSource,write:boolean,
 run:(client:PoolClient,scope:MarketplaceParticipantsScope)=>Promise<T>):Promise<T> {
 const actor=await requireIdentity(request,['student']);if(actor.org.kind!=='matraca') throw forbidden();
 const row=source.kind==='offer'
   ?(await request.server.db.query<{mentor_id:string}>('SELECT mentor_id FROM mentor_offers WHERE org_id=$1 AND id=$2',[actor.org.id,source.offerId])).rows[0]
   :(await request.server.db.query<{mentor_id:string}>(`SELECT mentor_id FROM marketplace_selections
     WHERE org_id=$1 AND id=$2 AND request_id=$3 AND proposal_id=$4 AND proposal_version=$5 AND client_id=$6`,
     [actor.org.id,source.selectionId,source.requestId,source.proposalId,source.proposalVersion,actor.user.id])).rows[0];
 if(!row||row.mentor_id===actor.user.id) throw orderMissing();
 return withMarketplaceParticipants(request,{orgId:actor.org.id,clientId:actor.user.id,mentorId:row.mentor_id},{},async(client,scope)=>{
   // Same-account idempotency across different sources precedes source rows.
   if(write) await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,53))',[`${scope.orgId}:${scope.clientId}`]);
   await lockMarketplaceOrderSource(client,scope.orgId,source.kind==='offer'
     ?{offer_id:source.offerId,request_id:null,proposal_id:null,selection_id:null}
     :{offer_id:null,request_id:source.requestId,proposal_id:source.proposalId,selection_id:source.selectionId},write);
   return run(client,scope);
 });
}
export async function readMarketplaceCheckoutSource(client:PoolClient,scope:MarketplaceParticipantsScope,source:CheckoutSource,
 services:MarketplaceServiceAvailability):Promise<MarketplaceCheckoutSource> {
 if(scope.actorSide!=='client'||!scope.clientActive||!scope.partiesAvailable||!scope.mentorApproved||!scope.mentorProfile||scope.blocked) throw forbidden();
 const profileCuration=await readMarketplaceCurationState(client,scope.orgId,'profile',scope.mentorId);
 const sourceCuration=source.kind==='offer'
   ?await readMarketplaceCurationState(client,scope.orgId,'offer',source.offerId)
   :await readMarketplaceCurationState(client,scope.orgId,'request',source.requestId);
 if(profileCuration.hidden||sourceCuration.hidden) throw orderConflict();
 let document:PublishedOfferDocument|null;let checkoutExpiresAt:Date|null=null,requestVersion:number|null=null;
 let time=(await client.query<{server_now:Date;content_expires_at:Date}>(`SELECT clock_timestamp() AS server_now,clock_timestamp()+interval '365 days' AS content_expires_at`)).rows[0];
 if(source.kind==='offer') {
   const row=(await client.query<OfferVersionContentRow&{published_version:number;status:string}>(`SELECT o.service_type,o.published_version,o.status,
     v.title,v.description,v.currency,v.price_cents,v.language,v.format,v.capacity,v.available_from::text AS available_from,v.data
     FROM mentor_offers o JOIN mentor_offer_versions v ON(v.org_id,v.offer_id,v.mentor_id)=(o.org_id,o.id,o.mentor_id)
     WHERE o.org_id=$1 AND o.mentor_id=$2 AND o.id=$3 AND v.version=$4`,[scope.orgId,scope.mentorId,source.offerId,source.offerVersion])).rows[0];
   if(!row||row.status!=='published'||row.published_version!==source.offerVersion) throw orderConflict();
   document=readPublishedOfferDocument(row);
 } else {
   const row=(await client.query<{revision:number;request_version:number;document:unknown;expires_at:Date;server_now:Date;content_expires_at:Date}>(
     `SELECT r.revision,s.request_version,v.document,s.expires_at,clock_timestamp() AS server_now,r.created_at+interval '365 days' AS content_expires_at
       FROM marketplace_selections s JOIN marketplace_requests r ON(r.org_id,r.id,r.client_id)=(s.org_id,s.request_id,s.client_id)
       JOIN marketplace_proposal_versions v ON(v.org_id,v.proposal_id,v.version,v.request_version)=(s.org_id,s.proposal_id,s.proposal_version,s.request_version)
       WHERE s.org_id=$1 AND s.id=$2 AND s.request_id=$3 AND s.proposal_id=$4 AND s.proposal_version=$5 AND s.client_id=$6 AND s.mentor_id=$7`,
     [scope.orgId,source.selectionId,source.requestId,source.proposalId,source.proposalVersion,scope.clientId,scope.mentorId])).rows[0];
   if(!row||row.revision!==source.requestRevision) throw orderConflict();
   const selection=await readRequestSelection(client,scope.orgId,source.requestId,source.selectionId);
   if(!selection||selection.status!=='reserved') throw orderConflict();
   document=publishedOfferDocumentSchema.safeParse(row.document).data??null;
   checkoutExpiresAt=row.expires_at;requestVersion=row.request_version;time=row;
 }
 if(!document||offerProfileCompatibilityIssues(document,scope.mentorProfile).length) throw orderConflict();
 if(!services[document.serviceType]) throw forbidden();
 return {source,document,mentorLabel:scope.mentorProfile.displayName,requestVersion,checkoutExpiresAt,
   contentExpiresAt:time.content_expires_at,serverNow:time.server_now,curationRevisions:[profileCuration.revision,sourceCuration.revision]};
}
/** No new locks: caller already holds participants, source and order, then financial locks. */
export async function marketplaceOrderAdmission(client:PoolClient,scope:MarketplaceParticipantsScope,row:MarketplaceOrderRow,
 services:MarketplaceServiceAvailability):Promise<OrderCancellationReason|null> {
 const data=(await client.query<{server_now:Date;document:unknown;content_removed_at:Date|null;suspended:boolean;blocked_history:boolean;curation_allowed:boolean}>(`SELECT clock_timestamp() AS server_now,
   d.document,d.content_removed_at,EXISTS(SELECT 1 FROM mentor_profile_events e WHERE e.org_id=$1 AND e.user_id=$3
     AND e.action='suspend' AND e.created_at>=$4) AS suspended,
   EXISTS(SELECT 1 FROM marketplace_blocks b WHERE b.org_id=$1 AND(b.active OR b.updated_at>=$4)
     AND((b.blocker_id,b.blocked_id)=($2,$3) OR(b.blocker_id,b.blocked_id)=($3,$2))) AS blocked_history,
   (${marketplaceOrderCurationAllowsSql}) AS curation_allowed
   FROM marketplace_order_documents d JOIN marketplace_orders o ON (o.org_id,o.id)=(d.org_id,d.order_id)
   WHERE d.org_id=$1 AND d.order_id=$5`,[row.org_id,row.client_id,row.mentor_id,row.created_at,row.id])).rows[0];
 if(!scope.partiesAvailable||!data||data.content_removed_at||row.source_removed_at||row.content_expires_at<=data.server_now) return 'privacy_removed';
 if(row.checkout_expires_at<=data.server_now) return 'checkout_expired';
 if(!services[row.service_type]) return 'service_unavailable';
 if(scope.blocked||data.blocked_history) return 'pair_blocked';
 if(!data.curation_allowed) return row.source_kind==='selection'?'selection_unavailable':'service_unavailable';
 const document=publishedOfferDocumentSchema.safeParse(data.document);
 if(!scope.clientActive||!scope.mentorApproved||!scope.mentorProfile||data.suspended||!document.success
   ||offerProfileCompatibilityIssues(document.data,scope.mentorProfile).length) return 'mentor_ineligible';
 if(row.source_kind==='selection') {
   if(!row.request_id||!row.selection_id) return 'selection_unavailable';
   const selection=await readRequestSelection(client,row.org_id,row.request_id,row.selection_id);
   if(!selection||selection.status!=='reserved'||selection.proposalId!==row.proposal_id||selection.proposalVersion!==row.proposal_version
     ||selection.requestVersion!==row.request_version) return 'selection_unavailable';
 }
 return null;
}
