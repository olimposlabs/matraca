import { createHash,randomUUID } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import type { PoolClient } from 'pg';
import { requireIdentity } from './auth.js';
import { MARKETPLACE_SERVICES,type MarketplaceServiceAvailability } from './marketplace-access.js';
import type { MarketplaceParticipantsScope } from './marketplace-access-scope.js';
import { publishedOfferDocumentSchema } from './mentor-offer-schema.js';
import { marketplaceMoneySnapshot } from './marketplace-payment-policy.js';
import { hasMarketplaceReviewRecording, missingMarketplaceReviewRecording } from './marketplace-review-checkout.js';
import { cancelMarketplaceOrderTx } from './marketplace-order-transitions.js';
import { withMarketplaceCheckout,withMarketplaceOrder,readMarketplaceCheckoutSource,marketplaceOrderAdmission,orderMoney,orderMissing,orderConflict,
  type MarketplaceCheckoutSource,type MarketplaceOrderRow } from './marketplace-order-scope.js';
import { MarketplaceOrderError,type CheckoutSource,type CheckoutConfirm,type CheckoutPreview,type MarketplaceOrder,
  type MarketplaceOrderPage,type MarketplaceOrderList,type OrderStatus,type PaymentStatus } from './marketplace-order-contract.js';

const hash=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const intention=(input:CheckoutConfirm)=>hash({source:input.source,previewFingerprint:input.previewFingerprint,termsConfirmed:input.termsConfirmed});
function previewView(source:MarketplaceCheckoutSource):CheckoutPreview {
 const finance=marketplaceMoneySnapshot(source.document.priceCents);
 return {source:source.source,previewFingerprint:hash({source:source.source,document:source.document,finance}),mentorLabel:source.mentorLabel,
   document:source.document,finance,checkoutExpiresAt:source.checkoutExpiresAt?.toISOString()??null,serverNow:source.serverNow.toISOString(),simulated:true};
}
export async function previewMarketplaceOrder(request:FastifyRequest,input:{source:CheckoutSource},services:MarketplaceServiceAvailability=MARKETPLACE_SERVICES,
 requireReviewMedia=true) {
 return withMarketplaceCheckout(request,input.source,false,async(client,scope)=>{
   const source=await readMarketplaceCheckoutSource(client,scope,input.source,services);
   if(requireReviewMedia&&!await hasMarketplaceReviewRecording(client,request.server.storage,scope,source.document,source.contentExpiresAt)) {
     throw missingMarketplaceReviewRecording();
   }
   return previewView(source);
 });
}
export async function readMarketplaceOrderTx(client:PoolClient,scope:MarketplaceParticipantsScope,id:string,
 services:MarketplaceServiceAvailability=MARKETPLACE_SERVICES):Promise<MarketplaceOrder> {
 const row=(await client.query<MarketplaceOrderRow&{payment_status:PaymentStatus;document:unknown;content_removed_at:Date|null;server_now:Date}>(
   `SELECT o.*,p.status AS payment_status,d.document,d.content_removed_at,clock_timestamp() AS server_now FROM marketplace_orders o
     JOIN marketplace_payments p ON(p.org_id,p.order_id)=(o.org_id,o.id)
     LEFT JOIN marketplace_order_documents d ON(d.org_id,d.order_id)=(o.org_id,o.id) WHERE o.org_id=$1 AND o.id=$2`,[scope.orgId,id])).rows[0];
 if(!row||row.client_id!==scope.clientId||row.mentor_id!==scope.mentorId) throw orderMissing();
 const role=scope.actorSide==='client'?scope.clientActive:scope.actorSide==='mentor'?scope.mentorActive:false;
 const visible=role&&scope.partiesAvailable&&!row.content_removed_at&&!row.source_removed_at&&row.content_expires_at>row.server_now;
 const parsed=visible?publishedOfferDocumentSchema.safeParse(row.document):null,document=parsed?.success?parsed.data:null;
 const source:MarketplaceOrder['source']=document&&row.source_kind==='offer'&&row.offer_id&&row.offer_version
   ?{kind:'offer',available:true,offerId:row.offer_id,offerVersion:row.offer_version}
   :document&&row.source_kind==='selection'&&row.request_id&&row.proposal_id&&row.proposal_version&&row.selection_id
     ?{kind:'selection',available:true,requestId:row.request_id,proposalId:row.proposal_id,proposalVersion:row.proposal_version,selectionId:row.selection_id}
     :{kind:row.source_kind,available:false};
 const events=(await client.query<{kind:MarketplaceOrder['events'][number]['kind'];status:OrderStatus;created_at:Date}>(
   'SELECT kind,status,created_at FROM marketplace_order_events WHERE org_id=$1 AND order_id=$2 ORDER BY order_revision LIMIT 10',[scope.orgId,id])).rows;
 return {id:row.id,viewer:scope.actorSide,serviceType:row.service_type,status:row.status,paymentStatus:row.payment_status,revision:row.revision,
   source,document,documentState:document?'available':'removed',finance:orderMoney(row),cancellationReason:row.cancellation_reason,
   cancellationPending:!!row.human_review_cancellation_pending_at,
   checkoutExpiresAt:row.checkout_expires_at.toISOString(),serverNow:row.server_now.toISOString(),createdAt:row.created_at.toISOString(),
   contractedAt:row.contracted_at?.toISOString()??null,cancelledAt:row.cancelled_at?.toISOString()??null,
   canSimulate:scope.actorSide==='client'&&row.status==='awaiting_payment'&&row.payment_status==='pending'
     &&(await marketplaceOrderAdmission(client,scope,row,services))===null,
   canCancel:(role||scope.actorSide==='operator')&&row.status!=='cancelled'&&!row.source_removed_at&&!row.human_review_cancellation_pending_at,
   events:events.map(event=>({kind:event.kind,status:event.status,createdAt:event.created_at.toISOString()})),simulated:true};
}
async function replayOrder(client:PoolClient,scope:MarketplaceParticipantsScope,input:CheckoutConfirm,services:MarketplaceServiceAvailability) {
 const existing=(await client.query<MarketplaceOrderRow>('SELECT * FROM marketplace_orders WHERE org_id=$1 AND client_id=$2 AND client_key=$3',
   [scope.orgId,scope.clientId,input.clientKey])).rows[0];
 if(!existing) return null;
 if(existing.fingerprint!==intention(input)) throw orderConflict();
 return {order:await readMarketplaceOrderTx(client,scope,existing.id,services),replay:true};
}
export async function createMarketplaceOrder(request:FastifyRequest,input:CheckoutConfirm,services:MarketplaceServiceAvailability=MARKETPLACE_SERVICES,
 requireReviewMedia=true) {
 const actor=await requireIdentity(request);if(actor.org.kind!=='matraca') throw orderMissing();
 // Acknowledged retries remain receipts even when their source was archived or erased.
 const existing=(await request.server.db.query<{id:string}>('SELECT id FROM marketplace_orders WHERE org_id=$1 AND client_id=$2 AND client_key=$3',
   [actor.org.id,actor.user.id,input.clientKey])).rows[0];
 if(existing) return withMarketplaceOrder(request,existing.id,{write:false},async(client,scope)=>{
   const replay=await replayOrder(client,scope,input,services);if(!replay) throw orderMissing();return replay;
 });
 return withMarketplaceCheckout(request,input.source,true,async(client,scope)=>{
   const replay=await replayOrder(client,scope,input,services);if(replay) return replay;
   let source=await readMarketplaceCheckoutSource(client,scope,input.source,services);
   if(previewView(source).previewFingerprint!==input.previewFingerprint) throw orderConflict();
   if(input.source.kind==='selection') {
     const previous=(await client.query<MarketplaceOrderRow>(`SELECT * FROM marketplace_orders WHERE org_id=$1 AND request_id=$2
       AND status IN('awaiting_payment','awaiting_inputs') ORDER BY id FOR UPDATE`,[scope.orgId,input.source.requestId])).rows;
     for(const old of previous) {
       if(old.status!=='awaiting_payment'||old.selection_id===input.source.selectionId) throw orderConflict();
       await cancelMarketplaceOrderTx(client,old,randomUUID(),{orgId:scope.actor.org.id,userId:scope.actor.user.id},'selection_unavailable');
     }
     if((await client.query('SELECT 1 FROM marketplace_orders WHERE selection_id=$1',[input.source.selectionId])).rowCount) throw orderConflict();
   }
   // Prior-order financial locks may have waited. Recheck the exact source and its deadline now.
   source=await readMarketplaceCheckoutSource(client,scope,input.source,services);
   const preview=previewView(source);if(preview.previewFingerprint!==input.previewFingerprint) throw orderConflict();
   if(requireReviewMedia&&!await hasMarketplaceReviewRecording(client,request.server.storage,scope,source.document,source.contentExpiresAt)) {
     throw missingMarketplaceReviewRecording();
   }
   const money=preview.finance,s=input.source;
   const row=(await client.query<MarketplaceOrderRow>(`INSERT INTO marketplace_orders(org_id,client_id,mentor_id,service_type,source_kind,
     offer_id,offer_version,request_id,request_version,proposal_id,proposal_version,selection_id,currency,gross_cents,commission_bps,commission_cents,mentor_cents,
     policy_version,client_key,fingerprint,created_at,updated_at,checkout_expires_at,content_expires_at)
     SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,t.at,t.at,
       least(t.at+interval '15 minutes',$21::timestamptz),least(t.at+interval '365 days',$22::timestamptz)
     FROM(SELECT clock_timestamp() AS at)t WHERE $21::timestamptz IS NULL OR $21::timestamptz>t.at RETURNING *`,
   [scope.orgId,scope.clientId,scope.mentorId,source.document.serviceType,s.kind,s.kind==='offer'?s.offerId:null,s.kind==='offer'?s.offerVersion:null,
     s.kind==='selection'?s.requestId:null,source.requestVersion,s.kind==='selection'?s.proposalId:null,s.kind==='selection'?s.proposalVersion:null,
     s.kind==='selection'?s.selectionId:null,money.currency,money.grossCents,money.commissionBps,money.commissionCents,money.mentorCents,money.policyVersion,
     input.clientKey,intention(input),source.checkoutExpiresAt,s.kind==='selection'?source.contentExpiresAt:null])).rows[0];
   if(!row) throw orderConflict();
   await client.query('INSERT INTO marketplace_order_documents(org_id,order_id,document) VALUES($1,$2,$3)',[row.org_id,row.id,source.document]);
   await client.query('INSERT INTO marketplace_payments(org_id,order_id) VALUES($1,$2)',[row.org_id,row.id]);
   await client.query(`INSERT INTO marketplace_order_events(org_id,order_id,order_revision,kind,status,actor_org_id,actor_user_id)
     VALUES($1,$2,1,'created','awaiting_payment',$1,$3)`,[row.org_id,row.id,scope.actor.user.id]);
   return {order:await readMarketplaceOrderTx(client,scope,row.id,services),replay:false};
 });
}
export async function readMarketplaceOrder(request:FastifyRequest,id:string,services:MarketplaceServiceAvailability=MARKETPLACE_SERVICES,
 options:{allowOperator?:boolean}={}) {
 return withMarketplaceOrder(request,id,{write:false,...options},(client,scope)=>readMarketplaceOrderTx(client,scope,id,services));
}
export async function listMarketplaceOrders(request:FastifyRequest,input:MarketplaceOrderList,services:MarketplaceServiceAvailability=MARKETPLACE_SERVICES,
 options:{allowOperator?:boolean}={}):Promise<MarketplaceOrderPage> {
 const actor=await requireIdentity(request),operator=!!options.allowOperator&&actor.org.kind==='backoffice'&&actor.user.roles.includes('operator');
 if(!operator&&actor.org.kind!=='matraca') throw new MarketplaceOrderError(403,'Use a área autorizada do Matraca.');
 const side=input.side??(actor.user.roles.includes('mentor')&&!actor.user.roles.includes('student')?'mentor':'client');
 const rows=(await request.server.db.query<{id:string}>(`SELECT id FROM marketplace_orders
   WHERE($1::boolean OR(org_id=$2 AND ${side==='client'?'client_id':'mentor_id'}=$3)) ORDER BY created_at DESC,id LIMIT $4 OFFSET $5`,
 [operator,actor.org.id,actor.user.id,input.pageSize+1,(input.page-1)*input.pageSize])).rows;
 const orders:MarketplaceOrder[]=[];
 for(const row of rows.slice(0,input.pageSize)) orders.push(await readMarketplaceOrder(request,row.id,services,options));
 return {orders,page:input.page,pageSize:input.pageSize,hasMore:rows.length>input.pageSize};
}
