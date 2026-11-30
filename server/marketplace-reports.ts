import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { PoolClient } from 'pg';
import { assertMutation } from './auth.js';
import { requireMentorOperator } from './mentor-profiles.js';
import { withMarketplacePair,withMarketplaceReportOperator,type MarketplacePairScope,type MarketplaceOperatorScope } from './marketplace-access-scope.js';
import { consumeMarketplaceAction,MarketplaceInteractionError } from './marketplace-action-limits.js';
import { assertInteractionHorizon,interactionConflict,interactionFingerprint,interactionParse,interactionPath,interactionUnavailable,messageColumns,type MessageRow } from './marketplace-conversations.js';
import { MARKETPLACE_INTERACTION_LIMITS,marketplacePageSchema,marketplaceReportSchema,marketplaceReportDecisionSchema,
  type ReportCreate,type ReportDecisionCreate,type ReportSummary,type ReportsPage,type OperatorReportSummary,type OperatorReportsPage,
  type OperatorReportDetail,type OperatorContextMessage,type ReportStatus,type ReportCategory } from './marketplace-conversation-contract.js';
import { publishedOfferDocumentSchema } from './mentor-offer-schema.js';
import { z } from 'zod';

type ReportRow={id:string;org_id:string;proposal_id:string;proposal_version:number;message_id:string|null;reporter_id:string;
  category:ReportCategory;description:string|null;content_removed_at:Date|null;status:ReportStatus;revision:number;
  fingerprint:string|null;created_at:Date;closed_at:Date|null};
const reportColumns='id,org_id,proposal_id,proposal_version,message_id,reporter_id,category,description,content_removed_at,status,revision,fingerprint,created_at,closed_at';
const reportView=(row:ReportRow):ReportSummary=>({id:row.id,status:row.status,category:row.category,messageId:row.message_id,
  createdAt:row.created_at.toISOString(),closedAt:row.closed_at?.toISOString()??null});
const operatorView=(row:ReportRow):OperatorReportSummary=>({...reportView(row),orgId:row.org_id,proposalId:row.proposal_id,reportRevision:row.revision});
async function readOwnReports(client:PoolClient,scope:MarketplacePairScope,page:{page:number;pageSize:number}):Promise<ReportsPage> {
  const rows=(await client.query<ReportRow>(`SELECT ${reportColumns} FROM marketplace_reports
    WHERE org_id=$1 AND proposal_id=$2 AND reporter_id=$3 ORDER BY created_at DESC,id DESC LIMIT $4 OFFSET $5`,
  [scope.orgId,scope.proposalId,scope.actor.user.id,page.pageSize+1,(page.page-1)*page.pageSize])).rows;
  return {...page,reports:rows.slice(0,page.pageSize).map(reportView),hasMore:rows.length>page.pageSize};
}
async function createReport(client:PoolClient,scope:MarketplacePairScope,input:ReportCreate) {
  if(!scope.contentAvailable) throw interactionUnavailable();
  const fingerprint=interactionFingerprint({proposalId:scope.proposalId,...input,clientKey:undefined});
  const old=(await client.query<ReportRow>(`SELECT ${reportColumns} FROM marketplace_reports
    WHERE org_id=$1 AND reporter_id=$2 AND client_key=$3`,[scope.orgId,scope.actor.user.id,input.clientKey])).rows[0];
  if(old) {
    if(old.fingerprint!==fingerprint) throw interactionConflict();
    return {created:false,report:reportView(old)};
  }
  if(input.messageId) {
    const message=(await client.query<{sender_id:string;proposal_version:number;body_removed_at:Date|null}>(`SELECT sender_id,proposal_version,body_removed_at
      FROM marketplace_messages WHERE org_id=$1 AND proposal_id=$2 AND id=$3`,[scope.orgId,scope.proposalId,input.messageId])).rows[0];
    if(!message||message.sender_id===scope.actor.user.id) throw new MarketplaceInteractionError(404,'Mensagem não encontrada neste contexto.');
    if(message.body_removed_at) throw interactionUnavailable();
    if(message.proposal_version!==input.expectedProposalVersion) throw interactionConflict();
  } else if(scope.proposal?.currentVersion!==input.expectedProposalVersion) throw interactionConflict();
  const existing=await client.query(`SELECT 1 FROM marketplace_reports WHERE org_id=$1 AND proposal_id=$2 AND reporter_id=$3
    AND message_id IS NOT DISTINCT FROM $4::uuid AND status='open'`,[scope.orgId,scope.proposalId,scope.actor.user.id,input.messageId]);
  if(existing.rowCount) throw new MarketplaceInteractionError(409,'Já existe uma denúncia sua aberta para este contexto.');
  await consumeMarketplaceAction(client,scope.orgId,scope.actor.user.id,'report_submit','account',MARKETPLACE_INTERACTION_LIMITS.reportsPerDay,86400);
  await assertInteractionHorizon(client,scope);
  const row=(await client.query<ReportRow>(`INSERT INTO marketplace_reports
    (id,org_id,request_id,proposal_id,client_id,mentor_id,reporter_id,proposal_version,message_id,category,description,client_key,fingerprint)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING ${reportColumns}`,
  [randomUUID(),scope.orgId,scope.requestId,scope.proposalId,scope.clientId,scope.mentorId,scope.actor.user.id,
    input.expectedProposalVersion,input.messageId,input.category,input.description,input.clientKey,fingerprint])).rows[0];
  return {created:true,report:reportView(row)};
}

async function reportRow(client:PoolClient,scope:MarketplaceOperatorScope,write=false) {
  const row=(await client.query<ReportRow>(`SELECT ${reportColumns} FROM marketplace_reports
    WHERE org_id=$1 AND id=$2 ${write?'FOR UPDATE':'FOR SHARE'}`,[scope.orgId,scope.reportId])).rows[0];
  if(!row) throw new MarketplaceInteractionError(404,'Denúncia não encontrada.');
  return row;
}
async function recordContextAccess(client:PoolClient,scope:MarketplaceOperatorScope,row:ReportRow,reason:'reported_context'|'content_removed'|'case_closed') {
  // No new references are written once either target enters erasure.
  if(!scope.contentAvailable) return;
  await client.query(`INSERT INTO marketplace_moderation_access_events
    (target_org_id,report_id,actor_org_id,actor_user_id,outcome,reason_code,bucket)
    VALUES($1,$2,$3,$4,$5,$6,date_bin(interval '10 minutes',clock_timestamp(),timestamptz '2000-01-01')) ON CONFLICT DO NOTHING`,
  [scope.orgId,row.id,scope.actor.org.id,scope.actor.user.id,reason==='reported_context'?'allowed':'unavailable',reason]);
}
function contextMessage(row:MessageRow,scope:MarketplaceOperatorScope,target:string):OperatorContextMessage {
  return {id:row.id,proposalVersion:row.proposal_version,sender:row.sender_id===scope.clientId?'client':'mentor',
    body:row.body_removed_at?null:row.body,contentState:row.body_removed_at?'removed':row.hidden_at?'hidden':'visible',
    createdAt:row.created_at.toISOString(),reported:row.id===target};
}
async function reportDetail(client:PoolClient,scope:MarketplaceOperatorScope):Promise<OperatorReportDetail> {
  const row=await reportRow(client,scope);
  const last=(await client.query<{action:'resolve'|'dismiss';hide_message:boolean;reason:string|null;content_removed_at:Date|null;created_at:Date}>(
    `SELECT action,hide_message,reason,content_removed_at,created_at FROM marketplace_report_decisions
      WHERE org_id=$1 AND report_id=$2 ORDER BY report_revision DESC LIMIT 1`,[scope.orgId,row.id])).rows[0];
  const available=scope.contentAvailable&&!row.content_removed_at;
  const result:OperatorReportDetail={report:operatorView(row),context:null,decision:last?{
    action:last.action,hideMessage:last.hide_message,reason:available&&!last.content_removed_at?last.reason:null,createdAt:last.created_at.toISOString()}:null,
  canDecide:available&&row.status==='open'};
  if(!available||row.status!=='open') {
    await recordContextAccess(client,scope,row,available?'case_closed':'content_removed');
    return result;
  }
  const version=(await client.query<{document:unknown}>(`SELECT document FROM marketplace_proposal_versions
    WHERE org_id=$1 AND proposal_id=$2 AND version=$3`,[scope.orgId,scope.proposalId,row.proposal_version])).rows[0];
  const document=publishedOfferDocumentSchema.safeParse(version?.document);
  const messages:OperatorContextMessage[]=[];
  if(row.message_id) {
    const target=(await client.query<MessageRow>(`SELECT ${messageColumns} FROM marketplace_messages
      WHERE org_id=$1 AND proposal_id=$2 AND id=$3`,[scope.orgId,scope.proposalId,row.message_id])).rows[0];
    if(target) {
      const before=(await client.query<MessageRow>(`SELECT ${messageColumns} FROM marketplace_messages
        WHERE org_id=$1 AND proposal_id=$2 AND (created_at,id)<(SELECT created_at,id FROM marketplace_messages WHERE org_id=$1 AND proposal_id=$2 AND id=$3)
        ORDER BY created_at DESC,id DESC LIMIT 1`,
      [scope.orgId,scope.proposalId,target.id])).rows[0];
      const after=(await client.query<MessageRow>(`SELECT ${messageColumns} FROM marketplace_messages
        WHERE org_id=$1 AND proposal_id=$2 AND (created_at,id)>(SELECT created_at,id FROM marketplace_messages WHERE org_id=$1 AND proposal_id=$2 AND id=$3)
        ORDER BY created_at,id LIMIT 1`,
      [scope.orgId,scope.proposalId,target.id])).rows[0];
      for(const message of [before,target,after]) if(message) messages.push(contextMessage(message,scope,target.id));
    }
  }
  await recordContextAccess(client,scope,row,'reported_context');
  result.context={description:row.description!,proposalVersion:row.proposal_version,document:document.success?document.data:null,messages};
  return result;
}
async function decideReport(client:PoolClient,scope:MarketplaceOperatorScope,input:ReportDecisionCreate) {
  const row=await reportRow(client,scope,true);
  if(!scope.contentAvailable||row.content_removed_at) throw interactionUnavailable();
  if(row.status!=='open'||row.revision!==input.expectedRevision) throw interactionConflict();
  if(input.hideMessage&&!row.message_id) throw new MarketplaceInteractionError(400,'Esta denúncia não aponta uma mensagem para ocultar.');
  if(input.hideMessage) {
    const target=(await client.query<{hidden_at:Date|null;body_removed_at:Date|null}>(`SELECT hidden_at,body_removed_at FROM marketplace_messages
      WHERE org_id=$1 AND proposal_id=$2 AND id=$3 FOR UPDATE`,[scope.orgId,scope.proposalId,row.message_id])).rows[0];
    if(!target||target.body_removed_at) throw interactionConflict();
    if(!target.hidden_at) await client.query(`UPDATE marketplace_messages SET hidden_at=clock_timestamp()
      WHERE org_id=$1 AND proposal_id=$2 AND id=$3`,[scope.orgId,scope.proposalId,row.message_id]);
  }
  await client.query(`UPDATE marketplace_reports SET status=$3,revision=revision+1,closed_at=clock_timestamp()
    WHERE org_id=$1 AND id=$2`,[scope.orgId,row.id,input.action==='resolve'?'resolved':'dismissed']);
  await client.query(`INSERT INTO marketplace_report_decisions
    (id,org_id,report_id,report_revision,action,hide_message,reason,actor_org_id,actor_user_id)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,[randomUUID(),scope.orgId,row.id,row.revision+1,input.action,input.hideMessage,
      input.reason,scope.actor.org.id,scope.actor.user.id]);
  return reportDetail(client,scope);
}
const queueSchema=marketplacePageSchema.extend({status:z.enum(['open','resolved','dismissed']).default('open')}).strict();
export async function registerMarketplaceReports(app:FastifyInstance) {
  const base='/api/marketplace/proposals/:id/reports',operator='/api/backoffice/marketplace/reports',bounded={bodyLimit:16384};
  app.get(base,request=>{
    const {id}=interactionParse(interactionPath,request.params),page=interactionParse(marketplacePageSchema,request.query);
    return withMarketplacePair(request,{proposalId:id},{write:false},(client,scope)=>readOwnReports(client,scope,page));
  });
  app.post(base,bounded,async(request,reply)=>{
    assertMutation(request);const {id}=interactionParse(interactionPath,request.params),input=interactionParse(marketplaceReportSchema,request.body);
    const result=await withMarketplacePair(request,{proposalId:id},{write:true},(client,scope)=>createReport(client,scope,input));
    return reply.code(result.created?201:200).send({report:result.report});
  });
  app.get(operator,async request=>{
    const page=interactionParse(queueSchema,request.query);
    return app.db.transaction(async client=>{
      await requireMentorOperator(request,client);
      const rows=(await client.query<ReportRow>(`SELECT rep.id,rep.org_id,rep.proposal_id,rep.proposal_version,rep.message_id,rep.reporter_id,
        rep.category,rep.status,rep.revision,rep.created_at,rep.closed_at FROM marketplace_reports rep
        JOIN marketplace_requests r ON (r.org_id,r.id)=(rep.org_id,rep.request_id)
        JOIN orgs o ON o.id=rep.org_id
        JOIN users c ON (c.org_id,c.id)=(rep.org_id,rep.client_id) JOIN users m ON (m.org_id,m.id)=(rep.org_id,rep.mentor_id)
        WHERE rep.status=$1 AND o.kind='matraca' AND o.privacy_erasure_started_at IS NULL
          AND c.privacy_erasure_started_at IS NULL AND m.privacy_erasure_started_at IS NULL
          AND r.created_at>clock_timestamp()-interval '365 days' AND rep.content_removed_at IS NULL
        ORDER BY rep.created_at,rep.id LIMIT $2 OFFSET $3`,[page.status,page.pageSize+1,(page.page-1)*page.pageSize])).rows;
      return {reports:rows.slice(0,page.pageSize).map(operatorView),page:page.page,pageSize:page.pageSize,hasMore:rows.length>page.pageSize} satisfies OperatorReportsPage;
    });
  });
  app.get(`${operator}/:id`,request=>{
    const {id}=interactionParse(interactionPath,request.params);
    return withMarketplaceReportOperator(request,id,false,(client,scope)=>reportDetail(client,scope));
  });
  app.post(`${operator}/:id/decisions`,bounded,request=>{
    assertMutation(request);const {id}=interactionParse(interactionPath,request.params),input=interactionParse(marketplaceReportDecisionSchema,request.body);
    return withMarketplaceReportOperator(request,id,true,(client,scope)=>decideReport(client,scope,input));
  });
}
