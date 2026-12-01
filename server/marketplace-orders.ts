import { createHash,randomUUID } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import type { PoolClient } from 'pg';
import { requireIdentity } from './auth.js';
import type { MarketplaceService, MarketplaceServiceAvailability } from './marketplace-access.js';
import { withMarketplaceActor, type MarketplaceParticipantsScope } from './marketplace-access-scope.js';
import type { MarketplaceCalendarClock } from './marketplace-calendar-clock.js';
import type { MarketplaceBooking } from './marketplace-calendar-contract.js';
import {
  insertMarketplaceBookingHoldTx, readMarketplaceOrderBookingTx,
} from './marketplace-bookings.js';
import { listMarketplaceSlotsTx, lockMarketplaceCalendarTx, quoteMarketplaceSlotTx, type MarketplaceCalendarTarget } from './marketplace-calendars.js';
import { hasMarketplacePrivateLessonOccurredTx, readMarketplacePrivateLessonCaseTx } from './marketplace-private-lessons.js';
import { readMarketplaceProgramFinanceStateTx } from './marketplace-programs.js';
import { readMarketplaceProgramWindowTx } from './marketplace-program-window.js';
import { readMarketplaceOrderQueueTx } from './marketplace-order-attention.js';
import type { MarketplaceUpcomingService } from './marketplace-order-attention-contract.js';
import { publishedOfferDocumentSchema } from './mentor-offer-schema.js';
import { marketplaceMoneySnapshot, marketplacePrivateLessonRefundHours, marketplaceProgramRefundHours } from './marketplace-payment-policy.js';
import { hasMarketplaceReviewRecording, missingMarketplaceReviewRecording } from './marketplace-review-checkout.js';
import { cancelMarketplaceOrderTx } from './marketplace-order-transitions.js';
import { withMarketplaceCheckout,withMarketplaceOrder,readMarketplaceCheckoutSource,marketplaceOrderAdmission,orderMoney,orderMissing,orderConflict,
  type MarketplaceCheckoutSource,type MarketplaceOrderRow } from './marketplace-order-scope.js';
import { MarketplaceOrderError,type CheckoutConfirm,type CheckoutPreview,type CheckoutPreviewInput,type CheckoutSlotSearch,type MarketplaceOrder,
  type MarketplaceOrderPage,type MarketplaceOrderList,type MarketplaceCancellationMode,type OrderStatus,type PaymentStatus } from './marketplace-order-contract.js';

export interface MarketplaceOrderRuntime {
  services: MarketplaceServiceAvailability;
  clock: MarketplaceCalendarClock;
  requireReviewMedia: boolean;
  requireLessonBooking: boolean;
  requireProgramBooking: boolean;
}

export function requiresMarketplaceOrderBooking(service: MarketplaceService, runtime: MarketplaceOrderRuntime): boolean {
  return service === 'private_lesson' ? runtime.requireLessonBooking
    : service === 'development_mentoring' && runtime.requireProgramBooking;
}

function checkoutQueueRules(runtime: MarketplaceOrderRuntime) {
 const services=Object.keys(runtime.services) as MarketplaceService[];
 return {enabledServices:services.filter(service=>runtime.services[service]),
   scheduledServices:services.filter(service=>requiresMarketplaceOrderBooking(service,runtime))};
}

const hash=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const intention=(input:CheckoutConfirm)=>hash({source:input.source,previewFingerprint:input.previewFingerprint,termsConfirmed:input.termsConfirmed,
  ...(input.startsAt ? { startsAt: input.startsAt } : {})});
type SlotQuote = NonNullable<Awaited<ReturnType<typeof quoteMarketplaceSlotTx>>>;

function checkoutCalendar(scope: MarketplaceParticipantsScope, source: MarketplaceCheckoutSource): MarketplaceCalendarTarget {
  const { document } = source;
  if (document.serviceType === 'human_review') {
    throw new MarketplaceOrderError(400, 'A avaliação humana é assíncrona e dispensa a escolha de horário.');
  }
  const target = { orgId: scope.orgId, mentorId: scope.mentorId, availableFrom: document.availableFrom,
    latestEndsAt: source.contentExpiresAt };
  return document.serviceType === 'private_lesson'
    ? { ...target, durationMinutes: document.details.durationMinutes }
    : { ...target, durationMinutes: document.details.meetingMinutes, programWindow: document.details };
}

async function checkoutSlotQuote(client: PoolClient, scope: MarketplaceParticipantsScope,
  source: MarketplaceCheckoutSource, startsAt: string, now: Date) {
  const quote = await quoteMarketplaceSlotTx(client, checkoutCalendar(scope, source), startsAt, now);
  if (!quote) throw new MarketplaceOrderError(409, 'O horário não está disponível. Consulte a agenda e escolha outro horário.');
  return quote;
}

async function previewView(client: PoolClient, source: MarketplaceCheckoutSource, quote?: SlotQuote,
  now = source.serverNow): Promise<CheckoutPreview> {
  const finance = marketplaceMoneySnapshot(source.document.priceCents, source.document.serviceType);
  const programWindow = quote && source.document.serviceType === 'development_mentoring'
    ? await readMarketplaceProgramWindowTx(client, quote.slot, source.document.details) : null;
  if (programWindow && Date.parse(programWindow.responseClosesAt) >= source.contentExpiresAt.getTime()) {
    throw new MarketplaceOrderError(409, 'O período da mentoria precisa terminar antes do prazo do pedido. Escolha um horário anterior.');
  }
  const previewFingerprint = hash({ source: source.source, document: source.document, finance,
    ...(quote ? { booking: quote } : {}), ...(programWindow ? { programWindow } : {}) });
  return { source: source.source, previewFingerprint, mentorLabel: source.mentorLabel, document: source.document, finance,
    checkoutExpiresAt: source.checkoutExpiresAt?.toISOString() ?? null,
    bookingSlot: quote?.slot ?? null, programWindow, serverNow: now.toISOString(), simulated: true };
}

export async function searchMarketplaceOrderSlots(request: FastifyRequest, input: CheckoutSlotSearch, runtime: MarketplaceOrderRuntime) {
  return withMarketplaceCheckout(request, input.source, false, async (client, scope) => {
    const source = await readMarketplaceCheckoutSource(client, scope, input.source, runtime.services);
    return listMarketplaceSlotsTx(client, checkoutCalendar(scope, source), { from: input.from, days: input.days }, await runtime.clock(client));
  });
}
export async function previewMarketplaceOrder(request:FastifyRequest,input:CheckoutPreviewInput,runtime:MarketplaceOrderRuntime) {
 return withMarketplaceCheckout(request,input.source,false,async(client,scope)=>{
   const source=await readMarketplaceCheckoutSource(client,scope,input.source,runtime.services);
   if(runtime.requireReviewMedia&&!await hasMarketplaceReviewRecording(client,request.server.storage,scope,source.document,source.contentExpiresAt)) {
     throw missingMarketplaceReviewRecording();
   }
   if (!input.startsAt) return previewView(client, source);
   const now = await runtime.clock(client);
   return previewView(client, source, await checkoutSlotQuote(client, scope, source, input.startsAt, now), now);
 });
}
type ProgramFinanceState = Awaited<ReturnType<typeof readMarketplaceProgramFinanceStateTx>>;

async function cancellationMode(client: PoolClient, scope: MarketplaceParticipantsScope, row: MarketplaceOrderRow,
  booking: MarketplaceBooking | null, lessonCase: boolean, program: ProgramFinanceState | null, now: Date,
  runtime: MarketplaceOrderRuntime): Promise<MarketplaceCancellationMode | null> {
  if (row.status === 'cancelled' || row.source_removed_at || row.human_review_cancellation_pending_at || lessonCase || program?.case) return null;
  if (row.status === 'awaiting_payment') return 'void';
  if (row.human_review_work_started_at && scope.actorSide !== 'mentor') return 'operational';
  if (!booking && !requiresMarketplaceOrderBooking(row.service_type, runtime)) return 'full_refund';
  if (row.service_type === 'private_lesson' && await hasMarketplacePrivateLessonOccurredTx(client, row.org_id, row.id)) return null;
  if (program?.accepted) return null;
  if (program && (!program.initialized || program.activityStarted || program.finalDelivered)) return 'operational';
  const refundHours = row.service_type === 'private_lesson' ? marketplacePrivateLessonRefundHours(row.policy_version)
    : marketplaceProgramRefundHours(row.policy_version);
  if (booking?.status !== 'confirmed' || refundHours === null) return 'operational';
  const refundDeadline = Date.parse(booking.startsAt) - refundHours * 3_600_000;
  return scope.actorSide !== 'mentor' && now.getTime() > refundDeadline ? 'operational' : 'full_refund';
}

export async function readMarketplaceOrderTx(client:PoolClient,scope:MarketplaceParticipantsScope,id:string,
 runtime:MarketplaceOrderRuntime):Promise<MarketplaceOrder> {
 const row=(await client.query<MarketplaceOrderRow&{
   payment_status:PaymentStatus;document:unknown;content_removed_at:Date|null;server_now:Date;
   refunded_gross_cents:number;service_case_open:boolean;
 }>(
   `SELECT o.*,p.status AS payment_status,d.document,d.content_removed_at,clock_timestamp() AS server_now,
       COALESCE((SELECT -sum(e.gross_delta_cents) FROM marketplace_money_entries e
         WHERE (e.org_id,e.order_id)=(o.org_id,o.id) AND e.gross_delta_cents<0),0)::int AS refunded_gross_cents,
       EXISTS(SELECT 1 FROM marketplace_service_cases c
         WHERE (c.org_id,c.order_id)=(o.org_id,o.id) AND c.status='open') AS service_case_open
     FROM marketplace_orders o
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
 const isLesson=row.service_type==='private_lesson';
 const isScheduled=row.service_type!=='human_review';
 const orderAccess=role||scope.actorSide==='operator';
 const now=isScheduled?await runtime.clock(client):row.server_now;
 const storedBooking=isScheduled&&!row.source_removed_at?await readMarketplaceOrderBookingTx(client,row.org_id,row.id,now):null;
 const booking=orderAccess&&scope.partiesAvailable&&row.content_expires_at>now?storedBooking:null;
 const lessonCase=isLesson?await readMarketplacePrivateLessonCaseTx(client,row.org_id,row.id):null;
 const program=row.service_type==='development_mentoring'?await readMarketplaceProgramFinanceStateTx(client,row):null;
 const programCase=program?.case??null;
 const cancel=orderAccess&&!row.service_case_open?await cancellationMode(client,scope,row,storedBooking,!!lessonCase,program,now,runtime):null;
 return {id:row.id,viewer:scope.actorSide,serviceType:row.service_type,status:row.status,paymentStatus:row.payment_status,revision:row.revision,
   source,document,documentState:document?'available':'removed',finance:orderMoney(row),cancellationReason:row.cancellation_reason,
   refundedGrossCents:row.refunded_gross_cents,serviceCaseOpen:orderAccess&&row.service_case_open,
   cancellationPending:row.status!=='cancelled'&&(!!row.human_review_cancellation_pending_at
     ||lessonCase?.reason==='late_cancellation'||lessonCase?.reason==='privacy_removed'
     ||programCase?.reason==='cancellation_requested'||programCase?.reason==='privacy_removed'),
   cancellationMode:cancel,booking,lessonCase:orderAccess?lessonCase:null,programCase:orderAccess?programCase:null,
   checkoutExpiresAt:row.checkout_expires_at.toISOString(),serverNow:now.toISOString(),createdAt:row.created_at.toISOString(),
   contractedAt:row.contracted_at?.toISOString()??null,cancelledAt:row.cancelled_at?.toISOString()??null,
   canSimulate:scope.actorSide==='client'&&row.status==='awaiting_payment'&&row.payment_status==='pending'
     &&((!requiresMarketplaceOrderBooking(row.service_type,runtime)&&!storedBooking)||booking?.status==='held')
     &&(await marketplaceOrderAdmission(client,scope,row,runtime.services))===null,
   canCancel:cancel!==null,
   events:events.map(event=>({kind:event.kind,status:event.status,createdAt:event.created_at.toISOString()})),simulated:true};
}
async function replayOrder(client:PoolClient,scope:MarketplaceParticipantsScope,input:CheckoutConfirm,runtime:MarketplaceOrderRuntime) {
 const existing=(await client.query<MarketplaceOrderRow>('SELECT * FROM marketplace_orders WHERE org_id=$1 AND client_id=$2 AND client_key=$3',
   [scope.orgId,scope.clientId,input.clientKey])).rows[0];
 if(!existing) return null;
 if(existing.fingerprint!==intention(input)) throw orderConflict();
 return {order:await readMarketplaceOrderTx(client,scope,existing.id,runtime),replay:true};
}
export async function createMarketplaceOrder(request:FastifyRequest,input:CheckoutConfirm,runtime:MarketplaceOrderRuntime) {
 const actor=await requireIdentity(request);if(actor.org.kind!=='matraca') throw orderMissing();
 // Acknowledged retries remain receipts even when their source was archived or erased.
 const existing=(await request.server.db.query<{id:string}>('SELECT id FROM marketplace_orders WHERE org_id=$1 AND client_id=$2 AND client_key=$3',
   [actor.org.id,actor.user.id,input.clientKey])).rows[0];
 if(existing) return withMarketplaceOrder(request,existing.id,{write:false},async(client,scope)=>{
   const replay=await replayOrder(client,scope,input,runtime);if(!replay) throw orderMissing();return replay;
 });
 return withMarketplaceCheckout(request,input.source,true,async(client,scope)=>{
   const replay=await replayOrder(client,scope,input,runtime);if(replay) return replay;
   let source=await readMarketplaceCheckoutSource(client,scope,input.source,runtime.services);
   if(requiresMarketplaceOrderBooking(source.document.serviceType,runtime)&&!input.startsAt) {
     throw new MarketplaceOrderError(409,'Escolha um horário antes de confirmar a contratação.');
   }
   if(!input.startsAt&&(await previewView(client,source)).previewFingerprint!==input.previewFingerprint) throw orderConflict();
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
   source=await readMarketplaceCheckoutSource(client,scope,input.source,runtime.services);
   let quoted:SlotQuote|undefined, now=source.serverNow;
   if(input.startsAt) {
     const target=checkoutCalendar(scope,source);
     await lockMarketplaceCalendarTx(client,target.orgId,target.mentorId);
     now=await runtime.clock(client);
     quoted=await checkoutSlotQuote(client,scope,source,input.startsAt,now);
   }
   const preview=await previewView(client,source,quoted,now);if(preview.previewFingerprint!==input.previewFingerprint) throw orderConflict();
   if(runtime.requireReviewMedia&&!await hasMarketplaceReviewRecording(client,request.server.storage,scope,source.document,source.contentExpiresAt)) {
     throw missingMarketplaceReviewRecording();
   }
   const money=preview.finance,s=input.source;
   const row=(await client.query<MarketplaceOrderRow>(`INSERT INTO marketplace_orders(org_id,client_id,mentor_id,service_type,source_kind,
     offer_id,offer_version,request_id,request_version,proposal_id,proposal_version,selection_id,currency,gross_cents,commission_bps,commission_cents,mentor_cents,
     policy_version,client_key,fingerprint,created_at,updated_at,checkout_expires_at,content_expires_at)
     SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,t.at,t.at,
       least(t.at+interval '15 minutes',$21::timestamptz,$23::timestamptz),least(t.at+interval '365 days',$22::timestamptz)
     FROM(SELECT clock_timestamp() AS at)t
     WHERE ($21::timestamptz IS NULL OR $21::timestamptz>t.at) AND ($23::timestamptz IS NULL OR $23::timestamptz>t.at) RETURNING *`,
   [scope.orgId,scope.clientId,scope.mentorId,source.document.serviceType,s.kind,s.kind==='offer'?s.offerId:null,s.kind==='offer'?s.offerVersion:null,
     s.kind==='selection'?s.requestId:null,source.requestVersion,s.kind==='selection'?s.proposalId:null,s.kind==='selection'?s.proposalVersion:null,
     s.kind==='selection'?s.selectionId:null,money.currency,money.grossCents,money.commissionBps,money.commissionCents,money.mentorCents,money.policyVersion,
     input.clientKey,intention(input),source.checkoutExpiresAt,s.kind==='selection'?source.contentExpiresAt:null,quoted?.slot.startsAt??null])).rows[0];
   if(!row) throw orderConflict();
   await client.query('INSERT INTO marketplace_order_documents(org_id,order_id,document) VALUES($1,$2,$3)',[row.org_id,row.id,source.document]);
   await client.query('INSERT INTO marketplace_payments(org_id,order_id) VALUES($1,$2)',[row.org_id,row.id]);
   await client.query(`INSERT INTO marketplace_order_events(org_id,order_id,order_revision,kind,status,actor_org_id,actor_user_id)
     VALUES($1,$2,1,'created','awaiting_payment',$1,$3)`,[row.org_id,row.id,scope.actor.user.id]);
   if(quoted) await insertMarketplaceBookingHoldTx(client,row,quoted,row.created_at);
   return {order:await readMarketplaceOrderTx(client,scope,row.id,runtime),replay:false};
 });
}
export async function readMarketplaceOrder(request:FastifyRequest,id:string,runtime:MarketplaceOrderRuntime,
 options:{allowOperator?:boolean}={}) {
 return withMarketplaceOrder(request,id,{write:false,...options},(client,scope)=>readMarketplaceOrderTx(client,scope,id,runtime));
}
export async function listMarketplaceOrders(request:FastifyRequest,input:MarketplaceOrderList,runtime:MarketplaceOrderRuntime,
 options:{allowOperator?:boolean}={}):Promise<MarketplaceOrderPage> {
 const actor=await requireIdentity(request),operator=!!options.allowOperator&&actor.org.kind==='backoffice'&&actor.user.roles.includes('operator');
 if(!operator&&actor.org.kind!=='matraca') throw new MarketplaceOrderError(403,'Use a área autorizada do Matraca.');
 const side=input.side??(actor.user.roles.includes('mentor')&&!actor.user.roles.includes('student')?'mentor':'client');
 const limit=input.pageSize+1,offset=(input.page-1)*input.pageSize;
 const rows=operator
   ? (await request.server.db.query<{id:string}>(`SELECT id FROM marketplace_orders ORDER BY created_at DESC,id LIMIT $1 OFFSET $2`,
     [limit,offset])).rows.map(row=>({orderId:row.id,attention:null}))
   : await request.server.db.transaction(async(client)=>{
     const fresh=await requireIdentity(request,undefined,client);
     return readMarketplaceOrderQueueTx(client,{orgId:fresh.org.id,userId:fresh.user.id,side,
       focus:input.focus,deadline:input.deadline,limit,offset,now:await runtime.clock(client),...checkoutQueueRules(runtime)});
   });
 const orders:MarketplaceOrderPage['orders']=[];
 for(const row of rows.slice(0,input.pageSize)) {
   const order=await readMarketplaceOrder(request,row.orderId,runtime,options);
   const caseVisible=!!order.lessonCase||!!order.programCase||order.cancellationPending||order.serviceCaseOpen;
   orders.push({...order,attention:order.document||caseVisible?row.attention:null});
 }
 return {orders,page:input.page,pageSize:input.pageSize,hasMore:rows.length>input.pageSize};
}

export async function readMarketplaceUpcomingService(request: FastifyRequest, runtime: MarketplaceOrderRuntime):
 Promise<{ service: MarketplaceUpcomingService | null }> {
 return withMarketplaceActor(request,'student',async(client,actor)=>{
   const [row]=await readMarketplaceOrderQueueTx(client,{orgId:actor.org.id,userId:actor.user.id,side:'client',
     focus:'action',deadline:'all',limit:1,offset:0,now:await runtime.clock(client),includeIssues:true,...checkoutQueueRules(runtime)});
   return {service:row?.attention?{...row,attention:row.attention}:null};
 });
}
