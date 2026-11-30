import { createHash } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import type { PoolClient } from 'pg';
import type { LocalStorage } from './storage.js';
import { MARKETPLACE_SERVICES,type MarketplaceServiceAvailability } from './marketplace-access.js';
import type { MarketplaceParticipantsScope } from './marketplace-access-scope.js';
import { withMarketplaceOrder,type MarketplaceOrderRow } from './marketplace-order-scope.js';
import { readHumanReviewMaterialAccess,humanReviewContentAccess } from './marketplace-human-review-access.js';
import { recordMarketplaceMaterialAccess } from './marketplace-material-access.js';
import { MARKETPLACE_CLARIFICATION_HOURS,MARKETPLACE_RESPONSE_HOURS } from './marketplace-material-contract.js';
import { HumanReviewError,humanReviewDocumentSchema,newHumanReviewDraft,type HumanReviewContext,type HumanReviewDocument,type HumanReviewView,type HumanReviewDelivery,
 type HumanReviewStartInput,type HumanReviewDraftInput,type HumanReviewCommandInput,type HumanReviewClarificationInput,type HumanReviewCommandResult } from './marketplace-human-review-contract.js';

interface ReviewRow {org_id:string;order_id:string;client_id:string;mentor_id:string;recording_id:string;recording_grant_id:string;revision:number;
 status:'in_progress'|'delivered'|'in_revision'|'completed';context:HumanReviewContext;draft:HumanReviewDocument;inputs_accepted_at:Date;work_started_at:Date;delivery_due_at:Date;
 published_version:number|null;delivered_at:Date|null;clarification_until:Date|null;clarification:string|null;clarification_requested_at:Date|null;clarification_due_at:Date|null;completed_at:Date|null}
const conflict=()=>new HumanReviewError(409,'A avaliação ou suas condições mudaram. Atualize antes de continuar.');
const denied=()=>new HumanReviewError(403,'Você não pode realizar esta ação na avaliação.');
const missing=()=>new HumanReviewError(404,'Avaliação humana não encontrada.');
const hash=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const hours=(date:Date,n:number)=>new Date(date.getTime()+n*3_600_000);
const firstDeliveryCoverageHours=MARKETPLACE_CLARIFICATION_HOURS+MARKETPLACE_RESPONSE_HOURS;
const insufficientStartWindow=()=>new HumanReviewError(409,'O prazo de acesso restante não cobre o esclarecimento e a resposta. Peça ao cliente outra gravação antes de iniciar.');
const descriptors=['Evidência insuficiente ou inconsistente.','Habilidade observável em desenvolvimento.','Habilidade clara e consistente.','Habilidade ajustada à intenção e ao público.'];
async function rowFor(db:PoolClient,order:MarketplaceOrderRow,write=false) {
 return (await db.query<ReviewRow>(`SELECT * FROM marketplace_human_reviews WHERE org_id=$1 AND order_id=$2 ${write?'FOR UPDATE':'FOR SHARE'}`,[order.org_id,order.id])).rows[0];
}
function validDocument(document:HumanReviewDocument,context:HumanReviewContext) {
 const invalid=(message:string)=>new HumanReviewError(400,message);
 if(!document.summary||!document.practicePlan.length||document.practicePlan.some(x=>!x)||document.strengths.some(x=>!x)||document.observations.length!==context.criteria.length) throw invalid('Confira o resumo, as observações e as próximas práticas antes de enviar.');
 const ids=new Set<string>();
 for(const item of document.observations) {
   const criterion=context.criteria.find(c=>c.id===item.criterionId);
   if(!criterion||ids.has(item.criterionId)||!item.rationale||!item.recommendation) throw invalid('Preencha uma observação e uma recomendação para cada critério.');
   if(!criterion.observable&&(item.level!==null||item.evidence.length>0)) throw invalid('Critérios não observáveis nesta modalidade devem ficar sem nota e sem trechos.');
   ids.add(item.criterionId);
   if(item.evidence.some(e=>!e.label||e.endUs<=e.startUs||e.endUs>Math.round(context.durationSeconds*1_000_000))) throw invalid('Confira os limites dos trechos: início e fim devem respeitar a duração da gravação.');
 }
}
async function delivery(db:PoolClient,order:MarketplaceOrderRow,version:number):Promise<HumanReviewDelivery> {
 const row=(await db.query<{version:number;document:HumanReviewDocument&{authorLabel:string};created_at:Date}>(`SELECT version,document,created_at FROM marketplace_human_review_deliveries WHERE org_id=$1 AND order_id=$2 AND version=$3`,[order.org_id,order.id,version])).rows[0];
 if(!row) throw missing();const {authorLabel,...document}=row.document;return {version:row.version,document,deliveredAt:row.created_at.toISOString(),authorLabel};
}
async function auditedDelivery(db:PoolClient,scope:MarketplaceParticipantsScope,order:MarketplaceOrderRow,row:ReviewRow,version:number) {
 const result=await delivery(db,order,version);
 await recordMarketplaceMaterialAccess(db,scope.actor,{orderId:order.id,grantId:row.recording_grant_id},'report','allowed');
 if(!(await humanReviewContentAccess(db,scope,order)).allowed)throw missing();return result;
}
async function view(db:PoolClient,scope:MarketplaceParticipantsScope,order:MarketplaceOrderRow,services:MarketplaceServiceAvailability,storage:LocalStorage):Promise<HumanReviewView> {
 const row=await rowFor(db,order);let content=await humanReviewContentAccess(db,scope,order);
 const principal=(await db.query<{id:string}>(`SELECT id FROM marketplace_material_grants WHERE org_id=$1 AND order_id=$2 AND resource_type='recording' AND revoked_at IS NULL ORDER BY granted_at DESC,id LIMIT 1`,[order.org_id,order.id])).rows[0]?.id??null;
 let access:Awaited<ReturnType<typeof readHumanReviewMaterialAccess>>|null=null,attentionReason:string|null=null;
 if(content.allowed&&(row?.recording_grant_id??principal)) {
   try{access=await readHumanReviewMaterialAccess(db,scope,order,row?.recording_grant_id??principal!,services,storage);}
   catch(error){if((error as {statusCode?:number}).statusCode) attentionReason='material_unavailable';else throw error;}
 }
 // A filesystem check may wait past the independent pedagogical deadline.
 content=await humanReviewContentAccess(db,scope,order);
 if(!content.allowed){attentionReason='content_unavailable';access=null;}
 const deliveryCovered=!!access&&access.expiresAt>=hours(content.serverNow,row?.clarification?0:firstDeliveryCoverageHours);
 const clarificationCovered=!!access&&access.expiresAt>=hours(content.serverNow,MARKETPLACE_RESPONSE_HOURS);
 if(!attentionReason&&access&&(!row||['in_progress','in_revision'].includes(row.status))&&!deliveryCovered) attentionReason='insufficient_material_window';
 if(!attentionReason&&row?.status==='in_progress'&&row.delivery_due_at<=content.serverNow) attentionReason='delivery_overdue';
 if(!attentionReason&&row?.status==='in_revision'&&row.clarification_due_at&&row.clarification_due_at<=content.serverNow) attentionReason='clarification_overdue';
 const work=order.human_review_work_started_at;
 const pending=order.human_review_cancellation_pending_at;
 const isMentor=scope.actorSide==='mentor',isClient=scope.actorSide==='client',editable=!!row&&['in_progress','in_revision'].includes(row.status)&&!!access;
 const base:HumanReviewView={viewer:scope.actorSide,state:row?.status??(work?'removed':'awaiting_inputs'),revision:row?.revision??0,
   availableGrantId:access?principal:null,sourceGrantId:content.allowed?row?.recording_grant_id??null:null,context:content.allowed?row?.context??null:null,
   draft:content.allowed&&isMentor?row?.draft??null:null,latest:null,versions:[],clarification:content.allowed?row?.clarification??null:null,
   workStartedAt:row?.work_started_at.toISOString()??work?.toISOString()??null,deliveryDueAt:row?.delivery_due_at.toISOString()??null,
   clarificationUntil:row?.clarification_until?.toISOString()??null,clarificationDueAt:row?.clarification_due_at?.toISOString()??null,completedAt:row?.completed_at?.toISOString()??null,
   canStart:!row&&!work&&isMentor&&deliveryCovered,canDraft:isMentor&&editable,canDeliver:isMentor&&editable&&deliveryCovered,
   canClarify:isClient&&row?.status==='delivered'&&!row.clarification&&!!row.clarification_until&&row.clarification_until>content.serverNow&&clarificationCovered,
   canAccept:isClient&&row?.status==='delivered'&&content.allowed&&services.human_review&&order.status==='awaiting_inputs'&&!pending,attentionReason,serverNow:content.serverNow.toISOString(),nextPracticePath:null};
 if(row&&content.allowed) {
   base.versions=(await db.query<{version:number;created_at:Date}>('SELECT version,created_at FROM marketplace_human_review_deliveries WHERE org_id=$1 AND order_id=$2 ORDER BY version',[order.org_id,order.id])).rows.map(r=>({version:r.version,deliveredAt:r.created_at.toISOString()}));
   if(row.published_version) base.latest=await auditedDelivery(db,scope,order,row,row.published_version);
   if(isClient&&row.published_version) base.nextPracticePath=`/app/recordings?previousRecordingId=${row.recording_id}`;
 }
 const finalAccess=await humanReviewContentAccess(db,scope,order);
 if(content.allowed&&!finalAccess.allowed)throw missing();
 base.serverNow=finalAccess.serverNow.toISOString();
 if(access){
   const live=access.expiresAt>finalAccess.serverNow;
   const firstDeliveryCovered=access.expiresAt>=hours(finalAccess.serverNow,firstDeliveryCoverageHours);
   if(!row&&!firstDeliveryCovered) base.attentionReason='insufficient_material_window';
   base.canStart&&=live&&firstDeliveryCovered;base.canDraft&&=live;
   base.canDeliver&&=live&&(!!row?.clarification||firstDeliveryCovered);
   base.canClarify&&=!!row?.clarification_until&&row.clarification_until>finalAccess.serverNow
     &&access.expiresAt>=hours(finalAccess.serverNow,MARKETPLACE_RESPONSE_HOURS);
 }
 return base;
}
export async function getHumanReview(request:FastifyRequest,id:string,services:MarketplaceServiceAvailability=MARKETPLACE_SERVICES,options:{allowOperator?:boolean}={}) {
 return withMarketplaceOrder(request,id,{write:false,...options},(db,scope,order)=>{if(order.service_type!=='human_review')throw missing();return view(db,scope,order,services,request.server.storage);});
}
async function command(request:FastifyRequest,id:string,input:HumanReviewCommandInput,kind:string,services:MarketplaceServiceAvailability,
 run:(db:PoolClient,scope:MarketplaceParticipantsScope,order:MarketplaceOrderRow,row:ReviewRow|undefined)=>Promise<void>):Promise<HumanReviewCommandResult> {
 return withMarketplaceOrder(request,id,{write:true},async(db,scope,order)=>{
   if(order.service_type!=='human_review')throw missing();
   const expectedSide=['clarification','accept'].includes(kind)?'client':'mentor';if(scope.actorSide!==expectedSide)throw denied();
   const row=await rowFor(db,order,true),fingerprint=hash({kind,...input});
   const previous=(await db.query<{fingerprint:string}>('SELECT fingerprint FROM marketplace_human_review_commands WHERE org_id=$1 AND order_id=$2 AND actor_id=$3 AND client_key=$4',[order.org_id,order.id,scope.actor.user.id,input.clientKey])).rows[0];
   if(previous){if(previous.fingerprint!==fingerprint)throw conflict();return {review:await view(db,scope,order,services,request.server.storage),replay:true};}
   if((row?.revision??0)!==input.expectedRevision)throw conflict();
   await run(db,scope,order,row);
   await db.query(`INSERT INTO marketplace_human_review_commands(org_id,order_id,actor_id,client_key,fingerprint,kind,revision) VALUES($1,$2,$3,$4,$5,$6,$7)`,[order.org_id,order.id,scope.actor.user.id,input.clientKey,fingerprint,kind,(row?.revision??0)+1]);
   const fresh=(await db.query<MarketplaceOrderRow>('SELECT * FROM marketplace_orders WHERE id=$1',[order.id])).rows[0];
   return {review:await view(db,scope,fresh,services,request.server.storage),replay:false};
 });
}
export async function startHumanReview(request:FastifyRequest,id:string,input:HumanReviewStartInput,services:MarketplaceServiceAvailability=MARKETPLACE_SERVICES) {
 return command(request,id,input,'start',services,async(db,scope,order,row)=>{
   if(row||order.human_review_work_started_at)throw conflict();
   const access=await readHumanReviewMaterialAccess(db,scope,order,input.grantId,services,request.server.storage),r=access.recording;
   if(access.expiresAt<hours(access.serverNow,firstDeliveryCoverageHours))throw insufficientStartWindow();
   const criteria:HumanReviewContext['criteria']=[{id:'clarity',title:'Clareza da mensagem',modality:'both',weight:3},{id:'structure',title:'Estrutura',modality:'both',weight:2},
     {id:'voice',title:'Voz e ritmo',modality:'audio',weight:2},{id:'presence',title:'Presença visual',modality:'visual',weight:2}].map(c=>({...c,modality:c.modality as 'audio'|'visual'|'both',descriptors,observable:c.modality==='audio'?r.has_audio:c.modality==='visual'?r.has_video:true}));
   const context:HumanReviewContext={objective:r.objective,rubricVersion:'matraca-human-v1',criteria,modality:r.has_audio?(r.has_video?'audio_video':'audio_only'):'video_only',durationSeconds:Number(r.duration_us)/1_000_000};
   const stamped=(await db.query<{revision:number;human_review_work_started_at:Date}>(`
     WITH stamp AS (SELECT clock_timestamp() AS now)
     UPDATE marketplace_orders SET human_review_work_started_at=stamp.now,revision=revision+1,updated_at=stamp.now
     FROM stamp WHERE org_id=$1 AND id=$2 AND $3::timestamptz>=stamp.now+make_interval(hours=>$4)
     RETURNING revision,human_review_work_started_at`,[order.org_id,order.id,access.expiresAt,firstDeliveryCoverageHours])).rows[0];
   if(!stamped)throw insufficientStartWindow();
   await db.query(`INSERT INTO marketplace_order_events(org_id,order_id,order_revision,kind,previous_status,status,actor_org_id,actor_user_id) VALUES($1,$2,$3,'work_started','awaiting_inputs','awaiting_inputs',$1,$4)`,[order.org_id,order.id,stamped.revision,scope.actor.user.id]);
   if(access.document.serviceType!=='human_review')throw conflict();
   await db.query(`INSERT INTO marketplace_human_reviews(org_id,order_id,client_id,mentor_id,recording_id,recording_grant_id,status,context,draft,inputs_accepted_at,work_started_at,delivery_due_at)
     VALUES($1,$2,$3,$4,$5,$6,'in_progress',$7,$8,$9,$10,$11)`,[order.org_id,order.id,order.client_id,order.mentor_id,r.id,input.grantId,context,newHumanReviewDraft(context),access.grant.granted_at,stamped.human_review_work_started_at,hours(access.grant.granted_at,access.document.details.deliveryHours)]);
 });
}
export async function saveHumanReviewDraft(request:FastifyRequest,id:string,input:HumanReviewDraftInput,services:MarketplaceServiceAvailability=MARKETPLACE_SERVICES) {
 return command(request,id,input,'draft',services,async(db,scope,order,row)=>{
   if(!row||!['in_progress','in_revision'].includes(row.status))throw conflict();
   await readHumanReviewMaterialAccess(db,scope,order,row.recording_grant_id,services,request.server.storage);
   await db.query('UPDATE marketplace_human_reviews SET draft=$3,revision=revision+1,updated_at=clock_timestamp() WHERE org_id=$1 AND order_id=$2',[order.org_id,order.id,input.document]);
 });
}
async function outbox(db:PoolClient,order:MarketplaceOrderRow,recipient:string,kind:string,version:number) {
 await db.query(`INSERT INTO marketplace_human_review_outbox(org_id,order_id,recipient_id,event_key,kind,version) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`,[order.org_id,order.id,recipient,`${order.id}:${kind}:${version}`,kind,version]);
}
export async function submitHumanReview(request:FastifyRequest,id:string,input:HumanReviewCommandInput,services:MarketplaceServiceAvailability=MARKETPLACE_SERVICES) {
 return command(request,id,input,'submit',services,async(db,scope,order,row)=>{
   if(!row||!['in_progress','in_revision'].includes(row.status))throw conflict();
   const parsedDraft=humanReviewDocumentSchema.safeParse(row.draft);
   if(!parsedDraft.success)throw new HumanReviewError(400,'Confira o rascunho antes de entregar.');
   validDocument(parsedDraft.data,row.context);
   const access=await readHumanReviewMaterialAccess(db,scope,order,row.recording_grant_id,services,request.server.storage),version=(row.published_version??0)+1;
   if(version>2||access.expiresAt<hours(access.serverNow,row.clarification?0:firstDeliveryCoverageHours))throw conflict();
   await db.query('INSERT INTO marketplace_human_review_deliveries(org_id,order_id,version,author_id,document) VALUES($1,$2,$3,$4,$5)',[order.org_id,order.id,version,scope.actor.user.id,{...parsedDraft.data,authorLabel:scope.mentorProfile!.displayName}]);
   await db.query(`UPDATE marketplace_human_reviews SET status='delivered',published_version=$3,delivered_at=clock_timestamp(),clarification_until=$4,revision=revision+1,updated_at=clock_timestamp() WHERE org_id=$1 AND order_id=$2`,[order.org_id,order.id,version,row.clarification?null:hours(access.serverNow,MARKETPLACE_CLARIFICATION_HOURS)]);
   await outbox(db,order,order.client_id,'delivered',version);
 });
}
export async function requestHumanReviewClarification(request:FastifyRequest,id:string,input:HumanReviewClarificationInput,services:MarketplaceServiceAvailability=MARKETPLACE_SERVICES) {
 return command(request,id,input,'clarification',services,async(db,scope,order,row)=>{
   if(!row||row.status!=='delivered'||row.clarification||!row.clarification_until)throw conflict();
   const access=await readHumanReviewMaterialAccess(db,scope,order,row.recording_grant_id,services,request.server.storage);
   if(row.clarification_until<=access.serverNow||access.expiresAt<hours(access.serverNow,MARKETPLACE_RESPONSE_HOURS))throw conflict();
   await db.query(`UPDATE marketplace_human_reviews SET status='in_revision',clarification=$3,clarification_requested_at=clock_timestamp(),clarification_due_at=$4,revision=revision+1,updated_at=clock_timestamp() WHERE org_id=$1 AND order_id=$2`,[order.org_id,order.id,input.message,hours(access.serverNow,MARKETPLACE_RESPONSE_HOURS)]);
   await outbox(db,order,order.mentor_id,'clarification_requested',row.published_version!);
 });
}
export async function acceptHumanReview(request:FastifyRequest,id:string,input:HumanReviewCommandInput,services:MarketplaceServiceAvailability=MARKETPLACE_SERVICES) {
 return command(request,id,input,'accept',services,async(db,scope,order,row)=>{
   if(!row||row.status!=='delivered'||!services.human_review||order.status!=='awaiting_inputs'||!(await humanReviewContentAccess(db,scope,order)).allowed)throw conflict();
   if(order.human_review_cancellation_pending_at)throw conflict();
   await db.query(`UPDATE marketplace_human_reviews SET status='completed',completed_at=clock_timestamp(),revision=revision+1,updated_at=clock_timestamp() WHERE org_id=$1 AND order_id=$2`,[order.org_id,order.id]);
   await outbox(db,order,order.mentor_id,'accepted',row.published_version!);
 });
}
export async function getHumanReviewVersion(request:FastifyRequest,id:string,version:number,services:MarketplaceServiceAvailability=MARKETPLACE_SERVICES) {
 void services;
 return withMarketplaceOrder(request,id,{write:false},async(db,scope,order)=>{
   const row=await rowFor(db,order),access=await humanReviewContentAccess(db,scope,order);if(!row||!access.allowed)throw missing();
   return auditedDelivery(db,scope,order,row,version);
 });
}
