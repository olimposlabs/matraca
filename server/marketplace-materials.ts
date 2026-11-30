import { createHash,randomUUID } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import type { PoolClient } from 'pg';
import { MARKETPLACE_SERVICES,type MarketplaceServiceAvailability } from './marketplace-access.js';
import type { MarketplaceParticipantsScope } from './marketplace-access-scope.js';
import type { MarketplaceCalendarClock } from './marketplace-calendar-clock.js';
import { withMarketplaceOrder,type MarketplaceOrderRow } from './marketplace-order-scope.js';
import { requestMarketplaceReviewCancellation } from './marketplace-order-transitions.js';
import { materialOrderEligibility,loadMarketplaceMaterialResource,recordMarketplaceMaterialAccess } from './marketplace-material-access.js';
import { materialCoverageUntil,materialResourceCompatibility } from './marketplace-material-policy.js';
import { MARKETPLACE_MATERIAL_NOTICE_VERSION,MarketplaceMaterialError,type MaterialResource,type MaterialReason,
 type MaterialPreviewInput,type MaterialGrantInput,type MaterialRevokeInput,type MaterialCandidatesInput,
 type MaterialPreview,type MaterialCandidatesPage,type MaterialCandidate,type MaterialGrantView,
 type MarketplaceMaterialsView,type MaterialCommandResult } from './marketplace-material-contract.js';

interface GrantRow {
 id:string;org_id:string;order_id:string;client_id:string;mentor_id:string;resource_type:'recording'|'evaluation_report';
 recording_id:string;evaluation_id:string|null;parent_grant_id:string|null;purpose:string;notice_version:string;materials_revision:number;
 granted_at:Date;resource_expires_at:Date;expires_at:Date;revoked_at:Date|null;revocation_reason:string|null;
}
type CommandResult=MaterialCommandResult&{invalidatedGrantIds?:string[]};
const conflict=()=>new MarketplaceMaterialError(409,'Os materiais ou as condições mudaram. Confira novamente antes de confirmar.');
const forbidden=()=>new MarketplaceMaterialError(403,'Você não pode compartilhar materiais deste pedido.');
const missing=()=>new MarketplaceMaterialError(404,'Material não encontrado.');
const digest=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const purposeLabels={human_review:'Avaliação humana da gravação',private_lesson:'Preparação da aula particular',development_mentoring:'Acompanhamento da mentoria'};
const noticeText='Você autoriza somente o mentor deste pedido a consultar este recurso para o serviço indicado, até o prazo informado. Pode revogar futuros acessos. A revogação não recupera o que já foi visto ou copiado. O relatório de IA exige autorização própria e depende da gravação principal.';
async function materialRevision(db:PoolClient,order:MarketplaceOrderRow,write=false) {
 return (await db.query<{revision:number}>(`SELECT revision FROM marketplace_order_materials WHERE org_id=$1 AND order_id=$2 ${write?'FOR UPDATE':'FOR SHARE'}`,
   [order.org_id,order.id])).rows[0]?.revision??0;
}
async function lockGrants(db:PoolClient,order:MarketplaceOrderRow,write=false) {
 return (await db.query<GrantRow>(`SELECT * FROM marketplace_material_grants WHERE org_id=$1 AND order_id=$2
   AND(revoked_at IS NULL OR id IN(SELECT id FROM marketplace_material_grants WHERE org_id=$1 AND order_id=$2 ORDER BY granted_at DESC,id DESC LIMIT 20))
   ORDER BY id ${write?'FOR UPDATE':'FOR SHARE'}`,[order.org_id,order.id])).rows;
}
function clientCanChange(scope:MarketplaceParticipantsScope) {return scope.actorSide==='client'&&scope.clientActive;}
// A replacement protects the whole open review. A revocation escalates only work using that grant.
async function usesRecordingGrant(db:PoolClient,order:MarketplaceOrderRow,revokedGrantId:string|null=null) {
 if(!order.human_review_work_started_at||order.status!=='awaiting_inputs') return false;
 const result=await db.query(`SELECT 1 FROM marketplace_human_reviews
   WHERE org_id=$1 AND order_id=$2 AND ($3::uuid IS NULL OR recording_grant_id=$3) AND(
     status IN('in_progress','in_revision')
     OR ($3::uuid IS NULL AND status='delivered' AND clarification IS NULL AND clarification_until>clock_timestamp())
   )`,[order.org_id,order.id,revokedGrantId]);
 return !!result.rowCount;
}
function resourceOf(grant:GrantRow):MaterialResource {
 return grant.resource_type==='recording'?{kind:'recording',recordingId:grant.recording_id}:
   {kind:'evaluation_report',evaluationId:grant.evaluation_id!,parentGrantId:grant.parent_grant_id!};
}
async function currentView(db:PoolClient,scope:MarketplaceParticipantsScope,order:MarketplaceOrderRow,
 services:MarketplaceServiceAvailability,clock:MarketplaceCalendarClock):Promise<MarketplaceMaterialsView> {
 const revision=await materialRevision(db,order),grants=await lockGrants(db,order),eligibility=await materialOrderEligibility(db,scope,order,services,undefined,clock);
 const actorRole=scope.actorSide==='client'?scope.clientActive:scope.actorSide==='mentor'?scope.mentorActive:false;
 const canRevoke=clientCanChange(scope)&&grants.some(g=>!g.revoked_at);
 if(!actorRole&&scope.actorSide!=='operator') return {viewer:scope.actorSide,materialsRevision:revision,state:'blocked',reason:eligibility.reason??'order_unavailable',
   grants:[],canGrant:false,canRevoke:false,serverNow:eligibility.serverNow.toISOString()};
 const views:MaterialGrantView[]=[];
 for(const grant of grants.sort((a,b)=>b.granted_at.getTime()-a.granted_at.getTime()||a.id.localeCompare(b.id))) {
   let reason:MaterialReason|null=grant.revoked_at?'revoked':grant.expires_at<=eligibility.serverNow?'expired':eligibility.reason;
   let resource:MaterialGrantView['resource']=null;
   if(!reason) {
     const parent=grant.parent_grant_id?grants.find(p=>p.id===grant.parent_grant_id):null;
     const history=await materialOrderEligibility(db,scope,order,services,parent?.granted_at??grant.granted_at,clock);reason=history.reason;
     if(!reason&&grant.parent_grant_id&&(!parent||parent.revoked_at||parent.expires_at<=history.serverNow)) reason='parent_unavailable';
     if(!reason) {
       const loaded=await loadMarketplaceMaterialResource(db,scope,order,resourceOf(grant));reason=loaded.reason;
       if(!reason&&history.document) reason=materialResourceCompatibility(history.document,loaded.recording);
       if(!reason&&actorRole) resource=grant.resource_type==='recording'?{kind:'recording',mediaKind:loaded.recording.has_video?'video':'audio',
         durationSeconds:Number(loaded.recording.duration_us)/1_000_000,mediaUrl:`/api/marketplace/orders/${order.id}/materials/${grant.id}/media`}:
         {kind:'evaluation_report',reportUrl:`/api/marketplace/orders/${order.id}/materials/${grant.id}/report`,exportUrl:`/api/marketplace/orders/${order.id}/materials/${grant.id}/export`};
       if(!reason&&actorRole) await recordMarketplaceMaterialAccess(db,scope.actor,{orderId:order.id,grantId:grant.id},'metadata','allowed');
     }
   }
   views.push({id:grant.id,kind:grant.resource_type,parentGrantId:grant.parent_grant_id,status:grant.revoked_at?'revoked':reason==='expired'?'expired':reason?'unavailable':'active',
     grantedAt:grant.granted_at.toISOString(),expiresAt:grant.expires_at.toISOString(),revokedAt:grant.revoked_at?.toISOString()??null,
     available:!reason,reason,resource,canRevoke:clientCanChange(scope)&&!grant.revoked_at});
 }
 const principal=views.find(g=>g.kind==='recording'&&!g.revokedAt),state=principal?.available?'ready':principal||eligibility.reason?'blocked':'missing';
 return {viewer:scope.actorSide,materialsRevision:revision,state,reason:principal?.reason??eligibility.reason,
   grants:scope.actorSide==='operator'?[]:views,canGrant:clientCanChange(scope)&&eligibility.canIssueGrant,canRevoke,serverNow:eligibility.serverNow.toISOString()};
}
export async function listMarketplaceMaterials(request:FastifyRequest,id:string,services:MarketplaceServiceAvailability=MARKETPLACE_SERVICES,options:{allowOperator?:boolean}={}) {
 return withMarketplaceOrder(request,id,{write:false,...options},
   (db,scope,order)=>currentView(db,scope,order,services,request.server.marketplaceCalendarClock));
}
async function previewTx(db:PoolClient,scope:MarketplaceParticipantsScope,order:MarketplaceOrderRow,input:MaterialPreviewInput,
 services:MarketplaceServiceAvailability,clock:MarketplaceCalendarClock,lockResource=true):Promise<MaterialPreview> {
 if(!clientCanChange(scope)) throw forbidden();
 const revision=await materialRevision(db,order);if(revision!==input.expectedMaterialsRevision) throw conflict();
 const grants=await lockGrants(db,order),eligibility=await materialOrderEligibility(db,scope,order,services,undefined,clock);
 let reason=eligibility.canIssueGrant?null:eligibility.reason??'order_unavailable',expiresAt:Date|null=null,coverageUntil:Date|null=null;
 let parent:GrantRow|undefined;
 if(input.resource.kind==='recording'&&!reason&&await usesRecordingGrant(db,order)) reason='order_unavailable';
 if(input.resource.kind==='evaluation_report') {
   const parentId=input.resource.parentGrantId;
   parent=grants.find(g=>g.id===parentId&&g.resource_type==='recording'&&!g.revoked_at);
   if(!parent||parent.expires_at<=eligibility.serverNow) reason??='parent_unavailable';
   if(parent&&!reason) reason=(await materialOrderEligibility(db,scope,order,services,parent.granted_at,clock)).reason;
 }
 if(!reason) {
   const loaded=await loadMarketplaceMaterialResource(db,scope,order,input.resource,{lock:lockResource});
   reason=loaded.reason;
   if(parent&&loaded.recordingId!==parent.recording_id) reason='parent_unavailable';
   if(!reason&&eligibility.document) reason=materialResourceCompatibility(eligibility.document,loaded.recording);
   expiresAt=new Date(Math.min(loaded.resourceExpiresAt.getTime(),eligibility.grantDeadline.getTime(),parent?.expires_at.getTime()??Infinity));
   const now=order.service_type==='development_mentoring'?await clock(db):(await db.query<{now:Date}>('SELECT clock_timestamp() AS now')).rows[0].now;
   if(eligibility.document) coverageUntil=materialCoverageUntil(eligibility.document,now);
   if(!reason&&expiresAt<=now) reason='expired';
   if(!reason&&coverageUntil&&expiresAt<coverageUntil) reason='insufficient_retention';
 }
 const fingerprint=reason?null:digest({resource:input.resource,revision,notice:MARKETPLACE_MATERIAL_NOTICE_VERSION,expiresAt:expiresAt?.toISOString(),document:eligibility.document});
 return {resource:input.resource,recipientLabel:scope.mentorProfile?.displayName??'Mentor deste pedido',purposeLabel:purposeLabels[order.service_type],
   noticeVersion:MARKETPLACE_MATERIAL_NOTICE_VERSION,noticeText,materialsRevision:revision,expiresAt:expiresAt?.toISOString()??null,
   coverageUntil:coverageUntil?.toISOString()??null,serverNow:eligibility.serverNow.toISOString(),available:!reason,reason,previewFingerprint:fingerprint};
}
export async function previewMarketplaceMaterial(request:FastifyRequest,id:string,input:MaterialPreviewInput,services:MarketplaceServiceAvailability=MARKETPLACE_SERVICES) {
 return withMarketplaceOrder(request,id,{write:false},
   (db,scope,order)=>previewTx(db,scope,order,input,services,request.server.marketplaceCalendarClock));
}
async function advanceRevision(db:PoolClient,order:MarketplaceOrderRow,revision:number) {
 if(revision) await db.query('UPDATE marketplace_order_materials SET revision=revision+1,updated_at=clock_timestamp() WHERE org_id=$1 AND order_id=$2',[order.org_id,order.id]);
 else await db.query('INSERT INTO marketplace_order_materials(org_id,order_id,client_id,mentor_id,revision) VALUES($1,$2,$3,$4,1)',[order.org_id,order.id,order.client_id,order.mentor_id]);
}
async function replay(db:PoolClient,scope:MarketplaceParticipantsScope,order:MarketplaceOrderRow,key:string,fingerprint:string,
 services:MarketplaceServiceAvailability,clock:MarketplaceCalendarClock) {
 const previous=(await db.query<{fingerprint:string}>('SELECT fingerprint FROM marketplace_material_commands WHERE org_id=$1 AND order_id=$2 AND actor_id=$3 AND client_key=$4',
   [order.org_id,order.id,scope.actor.user.id,key])).rows[0];
 if(!previous) return null;if(previous.fingerprint!==fingerprint) throw conflict();
 return {materials:await currentView(db,scope,order,services,clock),replay:true};
}
async function revokeRows(db:PoolClient,grants:GrantRow[],roots:string[],reason:'replaced'|'client_revoked') {
 const ids=grants.filter(g=>!g.revoked_at&&(roots.includes(g.id)||(g.parent_grant_id&&roots.includes(g.parent_grant_id)))).map(g=>g.id);
 if(ids.length) {
   await db.query(`UPDATE marketplace_material_grants SET revoked_at=clock_timestamp(),revocation_reason=CASE WHEN id=ANY($2::uuid[]) THEN $3 ELSE 'parent_revoked' END WHERE id=ANY($1::uuid[]) AND revoked_at IS NULL`,[ids,roots,reason]);
   await db.query('UPDATE marketplace_material_read_leases SET cancelled_at=COALESCE(cancelled_at,clock_timestamp()) WHERE grant_id=ANY($1::uuid[]) AND closed_at IS NULL',[ids]);
 }return ids;
}
export async function grantMarketplaceMaterial(request:FastifyRequest,id:string,input:MaterialGrantInput,services:MarketplaceServiceAvailability=MARKETPLACE_SERVICES):Promise<CommandResult> {
 const clock=request.server.marketplaceCalendarClock;
 return withMarketplaceOrder(request,id,{write:true},async(db,scope,order)=>{
   if(!clientCanChange(scope)) throw forbidden();
   const fingerprint=digest({action:'grant',resource:input.resource,expectedMaterialsRevision:input.expectedMaterialsRevision,previewFingerprint:input.previewFingerprint,noticeVersion:input.noticeVersion,consentConfirmed:input.consentConfirmed});
   const prior=await replay(db,scope,order,input.clientKey,fingerprint,services,clock);if(prior) return prior;
   const revision=await materialRevision(db,order,true);if(revision!==input.expectedMaterialsRevision) throw conflict();
   const grants=await lockGrants(db,order,true),preview=await previewTx(db,scope,order,input,services,clock);
   if(!preview.available||!preview.previewFingerprint||preview.previewFingerprint!==input.previewFingerprint||!preview.expiresAt) throw conflict();
   const loaded=await loadMarketplaceMaterialResource(db,scope,order,input.resource);
   if(loaded.reason) throw conflict();
   const replaced=grants.filter(g=>g.resource_type===input.resource.kind&&!g.revoked_at).map(g=>g.id);
   const invalidatedGrantIds=await revokeRows(db,grants,replaced,'replaced');
   // Cancelling a reader may have waited. Recheck the moving SLA horizon before writing consent.
   const finalPreview=await previewTx(db,scope,order,input,services,clock);
   if(!finalPreview.available||finalPreview.previewFingerprint!==input.previewFingerprint) throw conflict();
   await advanceRevision(db,order,revision);
   const grantId=randomUUID();
   await db.query(`INSERT INTO marketplace_material_grants(id,org_id,order_id,client_id,mentor_id,resource_type,recording_id,evaluation_id,parent_grant_id,purpose,notice_version,materials_revision,resource_expires_at,expires_at)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,[grantId,order.org_id,order.id,order.client_id,order.mentor_id,input.resource.kind,
     loaded.recordingId,loaded.evaluationId,input.resource.kind==='evaluation_report'?input.resource.parentGrantId:null,order.service_type,input.noticeVersion,revision+1,loaded.resourceExpiresAt,preview.expiresAt]);
   await db.query(`INSERT INTO marketplace_material_commands(org_id,order_id,actor_id,client_key,fingerprint,kind,materials_revision,grant_id) VALUES($1,$2,$3,$4,$5,'grant',$6,$7)`,
     [order.org_id,order.id,scope.actor.user.id,input.clientKey,fingerprint,revision+1,grantId]);
   return {materials:await currentView(db,scope,order,services,clock),replay:false,invalidatedGrantIds};
 });
}
export async function revokeMarketplaceMaterial(request:FastifyRequest,id:string,grantId:string,input:MaterialRevokeInput,services:MarketplaceServiceAvailability=MARKETPLACE_SERVICES):Promise<CommandResult> {
 const clock=request.server.marketplaceCalendarClock;
 return withMarketplaceOrder(request,id,{write:true},async(db,scope,order)=>{
   if(!clientCanChange(scope)) throw forbidden();
   const fingerprint=digest({action:'revoke',grantId,expectedMaterialsRevision:input.expectedMaterialsRevision});
   const prior=await replay(db,scope,order,input.clientKey,fingerprint,services,clock);if(prior) return prior;
   const revision=await materialRevision(db,order,true);if(revision!==input.expectedMaterialsRevision) throw conflict();
   const grants=await lockGrants(db,order,true),target=grants.find(g=>g.id===grantId);if(!target) throw missing();
   const invalidatedGrantIds=await revokeRows(db,grants,[grantId],'client_revoked');
   if(invalidatedGrantIds.includes(grantId)&&!order.human_review_cancellation_pending_at&&await usesRecordingGrant(db,order,grantId)) {
     await requestMarketplaceReviewCancellation(db,order,{orgId:scope.actor.org.id,userId:scope.actor.user.id},'material_unavailable');
     order=(await db.query<MarketplaceOrderRow>('SELECT * FROM marketplace_orders WHERE org_id=$1 AND id=$2',[order.org_id,order.id])).rows[0];
   }
   await advanceRevision(db,order,revision);
   await db.query(`INSERT INTO marketplace_material_commands(org_id,order_id,actor_id,client_key,fingerprint,kind,materials_revision,grant_id) VALUES($1,$2,$3,$4,$5,'revoke',$6,$7)`,
     [order.org_id,order.id,scope.actor.user.id,input.clientKey,fingerprint,revision+1,grantId]);
   return {materials:await currentView(db,scope,order,services,clock),replay:false,invalidatedGrantIds};
 });
}
export async function listMarketplaceMaterialCandidates(request:FastifyRequest,id:string,input:MaterialCandidatesInput,services:MarketplaceServiceAvailability=MARKETPLACE_SERVICES):Promise<MaterialCandidatesPage> {
 return withMarketplaceOrder(request,id,{write:false},async(db,scope,order)=>{
   if(!clientCanChange(scope)) throw forbidden();
   const revision=await materialRevision(db,order),grants=await lockGrants(db,order),parent=grants.find(g=>g.resource_type==='recording'&&!g.revoked_at);
   if(input.kind==='evaluation_report'&&!parent) return {candidates:[],page:input.page,pageSize:input.pageSize,hasMore:false,materialsRevision:revision};
   const rows=input.kind==='recording'?(await db.query<{id:string;created_at:Date;label:string}>(`SELECT id,created_at,filename AS label FROM recordings WHERE org_id=$1 AND student_id=$2 AND purpose IN('free','diagnostic') ORDER BY created_at DESC,id DESC LIMIT $3 OFFSET $4`,
     [order.org_id,order.client_id,input.pageSize+1,(input.page-1)*input.pageSize])).rows:
     (await db.query<{id:string;created_at:Date;label:string}>(`SELECT id,created_at,'Relatório de IA' AS label FROM evaluation_requests WHERE org_id=$1 AND student_id=$2 AND recording_id=$3 AND status='completed' ORDER BY created_at DESC,id DESC LIMIT $4 OFFSET $5`,
       [order.org_id,order.client_id,parent!.recording_id,input.pageSize+1,(input.page-1)*input.pageSize])).rows;
   const candidates:MaterialCandidate[]=[];
   for(const row of rows.slice(0,input.pageSize)) {
     const resource:MaterialResource=input.kind==='recording'?{kind:'recording',recordingId:row.id}:{kind:'evaluation_report',evaluationId:row.id,parentGrantId:parent!.id};
     // Candidate pages are advisory metadata. Do not accumulate row locks in display-date order:
     // retention processes recordings by UUID. Exact preview/confirmation lock and revalidate later.
     const preview=await previewTx(db,scope,order,{resource,expectedMaterialsRevision:revision},services,request.server.marketplaceCalendarClock,false);
     const loaded=await loadMarketplaceMaterialResource(db,scope,order,resource,{lock:false});
     candidates.push({resource,label:row.label,mediaKind:loaded.recording.has_video?'video':'audio',
       durationSeconds:Number(loaded.recording.duration_us)/1_000_000,createdAt:row.created_at.toISOString(),expiresAt:loaded.resourceExpiresAt.toISOString(),available:preview.available,reason:preview.reason});
   }
   return {candidates,page:input.page,pageSize:input.pageSize,hasMore:rows.length>input.pageSize,materialsRevision:revision};
 });
}
