import { createHash,randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { PoolClient } from 'pg';
import { marketplaceCurationAllowsSql } from './marketplace-curation-state.js';
import { z } from 'zod';
import { assertMutation } from './auth.js';
import { withMarketplacePair,withMarketplaceActor,withMarketplaceOwnBlock,type MarketplacePairScope,type MarketplaceOwnBlockScope } from './marketplace-access-scope.js';
import { consumeMarketplaceAction,MarketplaceInteractionError } from './marketplace-action-limits.js';
import { MARKETPLACE_INTERACTION_LIMITS,marketplaceMessageSchema,marketplaceBlockSchema,marketplacePageSchema,
  type ConversationAccess,type ConversationMessage,type MessageCreate,type MessagesPage,type OwnBlocksPage } from './marketplace-conversation-contract.js';
import { offerProfileCompatibilityIssues,publishedOfferDocumentSchema } from './mentor-offer-schema.js';
import { readRequestSelection,releasePairSelections } from './marketplace-selection-state.js';

export function interactionParse<T>(schema:z.ZodType<T>,input:unknown):T {
  const result=schema.safeParse(input);
  if(!result.success) throw new MarketplaceInteractionError(400,'Confira os dados da interação.');
  return result.data;
}
export const interactionPath=z.object({id:z.uuid()}).strict();
export const interactionFingerprint=(input:unknown)=>createHash('sha256').update(JSON.stringify(input)).digest('hex');
export const interactionUnavailable=()=>new MarketplaceInteractionError(403,'Esta interação está indisponível.');
export const interactionConflict=()=>new MarketplaceInteractionError(409,'Esta interação mudou. Recarregue antes de continuar.');
export type MessageRow={id:string;proposal_version:number;sender_id:string;body:string|null;body_removed_at:Date|null;
  hidden_at:Date|null;fingerprint:string|null;created_at:Date};
export const messageColumns='id,proposal_version,sender_id,body,body_removed_at,hidden_at,fingerprint,created_at';

export function messageView(row:MessageRow,scope:MarketplacePairScope):ConversationMessage {
  const removed=!scope.contentAvailable||!!row.body_removed_at;
  const hidden=!!row.hidden_at;
  const sender=row.sender_id===scope.actor.user.id?'you':row.sender_id===scope.clientId?'client':'mentor';
  return {id:row.id,proposalVersion:row.proposal_version,sender,
    senderLabel:sender==='you'?'Você':sender==='client'?'Cliente deste pedido':scope.mentorProfile?.displayName??'Mentor',
    body:removed||hidden?null:row.body,contentState:removed?'removed':hidden?'hidden':'visible',createdAt:row.created_at.toISOString()};
}

export async function conversationAccess(client:PoolClient,scope:MarketplacePairScope):Promise<ConversationAccess> {
  const own=(await client.query<{active:boolean;revision:number}>(`SELECT active,revision FROM marketplace_blocks
    WHERE org_id=$1 AND blocker_id=$2 AND blocked_id=$3`,
  [scope.orgId,scope.actor.user.id,scope.actorSide==='client'?scope.mentorId:scope.clientId])).rows[0];
  const canRead=scope.contentAvailable&&(scope.actorSide==='client'||scope.mentorApproved);
  let canSend=canRead&&scope.clientActive&&scope.mentorApproved&&!scope.blocked&&scope.proposal?.status==='submitted';
  if(canSend) {
    const version=(await client.query<{document:unknown;current:boolean}>(`SELECT v.document,
      v.valid_until>clock_timestamp() AND r.expires_at>clock_timestamp() AND r.created_at>clock_timestamp()-interval '365 days'
      AND r.published_version=v.request_version AND r.status IN ('open','selection_reserved')
      AND ${marketplaceCurationAllowsSql('profile','v.org_id','v.mentor_id')}
      AND ${marketplaceCurationAllowsSql('request','r.org_id','r.id')} AS current
      FROM marketplace_proposal_versions v JOIN marketplace_requests r ON (r.org_id,r.id)=(v.org_id,v.request_id)
      WHERE v.org_id=$1 AND v.proposal_id=$2 AND v.version=$3`,
    [scope.orgId,scope.proposalId,scope.proposal?.currentVersion])).rows[0];
    const parsed=publishedOfferDocumentSchema.safeParse(version?.document);
    canSend=!!version?.current&&parsed.success&&!!scope.mentorProfile
      &&offerProfileCompatibilityIssues(parsed.data,scope.mentorProfile).length===0;
    if(canSend) {
      const selection=await readRequestSelection(client,scope.orgId,scope.requestId);
      canSend=selection?.status!=='reserved'||selection.proposalId===scope.proposalId;
    }
  }
  return {canRead,canSend,canReport:scope.contentAvailable,canBlock:scope.contentAvailable,
    ownBlockActive:own?.active??false,ownBlockRevision:own?.revision??0,reason:canSend?null:'interaction_unavailable'};
}

async function readMessages(client:PoolClient,scope:MarketplacePairScope,page:{page:number;pageSize:number}):Promise<MessagesPage> {
  const access=await conversationAccess(client,scope);
  if(!access.canRead) return {...page,messages:[],hasMore:false,access};
  const rows=(await client.query<MessageRow>(`SELECT ${messageColumns} FROM marketplace_messages
    WHERE org_id=$1 AND proposal_id=$2 ORDER BY created_at,id LIMIT $3 OFFSET $4`,
  [scope.orgId,scope.proposalId,page.pageSize+1,(page.page-1)*page.pageSize])).rows;
  return {...page,messages:rows.slice(0,page.pageSize).map(row=>messageView(row,scope)),hasMore:rows.length>page.pageSize,access};
}
async function sendMessage(client:PoolClient,scope:MarketplacePairScope,input:MessageCreate) {
  const access=await conversationAccess(client,scope);
  if(!access.canRead) throw interactionUnavailable();
  const fingerprint=interactionFingerprint({proposalId:scope.proposalId,...input,clientKey:undefined});
  const old=(await client.query<MessageRow>(`SELECT ${messageColumns} FROM marketplace_messages
    WHERE org_id=$1 AND proposal_id=$2 AND sender_id=$3 AND client_key=$4`,
  [scope.orgId,scope.proposalId,scope.actor.user.id,input.clientKey])).rows[0];
  if(old) {
    if(old.fingerprint!==fingerprint) throw interactionConflict();
    return {created:false,message:messageView(old,scope),access};
  }
  if(!access.canSend) throw interactionUnavailable();
  if(scope.proposal?.currentVersion!==input.expectedProposalVersion) throw interactionConflict();
  const count=(await client.query<{count:number}>('SELECT count(*)::int AS count FROM marketplace_messages WHERE org_id=$1 AND proposal_id=$2',
    [scope.orgId,scope.proposalId])).rows[0].count;
  if(count>=MARKETPLACE_INTERACTION_LIMITS.messagesPerProposal) throw new MarketplaceInteractionError(429,'Esta conversa atingiu o limite de mensagens.');
  await consumeMarketplaceAction(client,scope.orgId,scope.actor.user.id,'message_send','account',MARKETPLACE_INTERACTION_LIMITS.messagesPerAccount,900);
  await consumeMarketplaceAction(client,scope.orgId,scope.actor.user.id,'message_send',scope.proposalId!,MARKETPLACE_INTERACTION_LIMITS.messagesPerConversation,900);
  // Quota locks can outlive a commercial deadline even though request/proposal rows remain stable.
  const currentAccess=await conversationAccess(client,scope);
  if(!currentAccess.canSend) throw interactionUnavailable();
  const row=(await client.query<MessageRow>(`INSERT INTO marketplace_messages
    (id,org_id,request_id,proposal_id,client_id,mentor_id,sender_id,proposal_version,body,client_key,fingerprint)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING ${messageColumns}`,
  [randomUUID(),scope.orgId,scope.requestId,scope.proposalId,scope.clientId,scope.mentorId,scope.actor.user.id,
    input.expectedProposalVersion,input.body,input.clientKey,fingerprint])).rows[0];
  return {created:true,message:messageView(row,scope),access:currentAccess};
}
export async function assertInteractionHorizon(client:PoolClient,scope:{orgId:string;requestId:string}) {
  const available=await client.query(`SELECT 1 FROM marketplace_requests WHERE org_id=$1 AND id=$2
    AND created_at>clock_timestamp()-interval '365 days'`,[scope.orgId,scope.requestId]);
  if(!available.rowCount) throw interactionUnavailable();
}

async function changeBlock(client:PoolClient,scope:MarketplacePairScope,active:boolean,expectedRevision:number) {
  if(!scope.contentAvailable) throw interactionUnavailable();
  const peer=scope.actorSide==='client'?scope.mentorId:scope.clientId;
  const old=(await client.query<{active:boolean;revision:number}>(`SELECT active,revision FROM marketplace_blocks
    WHERE org_id=$1 AND blocker_id=$2 AND blocked_id=$3 FOR UPDATE`,[scope.orgId,scope.actor.user.id,peer])).rows[0];
  if((old?.active??false)===active) return {access:await conversationAccess(client,scope),selectionReleased:false};
  if((old?.revision??0)!==expectedRevision) throw interactionConflict();
  let selectionReleased=false;
  if(active) {
    const reserved=await client.query(`SELECT 1 FROM marketplace_selections WHERE org_id=$1 AND status='reserved'
      AND ((client_id,mentor_id)=($2,$3) OR (client_id,mentor_id)=($3,$2)) LIMIT 1`,[scope.orgId,scope.actor.user.id,peer]);
    await releasePairSelections(client,scope.orgId,scope.actor.user.id,peer);
    selectionReleased=!!reserved.rowCount;
  }
  await consumeMarketplaceAction(client,scope.orgId,scope.actor.user.id,'block_change','account',MARKETPLACE_INTERACTION_LIMITS.blockChanges,900);
  await assertInteractionHorizon(client,scope);
  await client.query(`INSERT INTO marketplace_blocks(org_id,blocker_id,blocked_id,active) VALUES($1,$2,$3,$4)
    ON CONFLICT(org_id,blocker_id,blocked_id) DO UPDATE SET active=EXCLUDED.active,
    revision=marketplace_blocks.revision+1,updated_at=clock_timestamp()`,[scope.orgId,scope.actor.user.id,peer,active]);
  scope.blocked=!!(await client.query(`SELECT 1 FROM marketplace_blocks WHERE org_id=$1 AND active
    AND ((blocker_id,blocked_id)=($2,$3) OR (blocker_id,blocked_id)=($3,$2))`,[scope.orgId,scope.actor.user.id,peer])).rowCount;
  return {access:await conversationAccess(client,scope),selectionReleased};
}

async function unblockOwnPerson(client:PoolClient,scope:MarketplaceOwnBlockScope,expectedRevision:number) {
  if(!scope.block.active) return {blockId:scope.blockId,revision:scope.block.revision,active:false as const};
  if(scope.block.revision!==expectedRevision) throw interactionConflict();
  await consumeMarketplaceAction(client,scope.orgId,scope.actor.user.id,'block_change','account',MARKETPLACE_INTERACTION_LIMITS.blockChanges,900);
  const result=(await client.query<{revision:number}>(`UPDATE marketplace_blocks SET active=false,revision=revision+1,updated_at=clock_timestamp()
    WHERE org_id=$1 AND blocker_id=$2 AND blocked_id=$3 AND id=$4 AND active RETURNING revision`,
  [scope.orgId,scope.actor.user.id,scope.peerId,scope.blockId])).rows[0];
  if(!result) throw interactionConflict();
  return {blockId:scope.blockId,revision:result.revision,active:false as const};
}

export async function registerMarketplaceConversations(app:FastifyInstance) {
  const base='/api/marketplace/proposals/:id',bounded={bodyLimit:16384},own='/api/marketplace/me/blocks';
  app.get(own,request=>{
    const page=interactionParse(marketplacePageSchema,request.query);
    return withMarketplaceActor(request,['student','mentor'],async(client,actor)=>{
      const rows=(await client.query<{id:string;revision:number;created_at:Date;updated_at:Date}>(
        `SELECT b.id,b.revision,b.created_at,b.updated_at FROM marketplace_blocks b
          JOIN users peer ON (peer.org_id,peer.id)=(b.org_id,b.blocked_id)
          WHERE b.org_id=$1 AND b.blocker_id=$2 AND b.active AND peer.privacy_erasure_started_at IS NULL
          ORDER BY b.created_at DESC,b.id LIMIT $3 OFFSET $4`,
        [actor.org.id,actor.user.id,page.pageSize+1,(page.page-1)*page.pageSize])).rows;
      // A pair can have switched professional/client roles. Do not deanonymize an old client using a current public profile.
      return {...page,blocks:rows.slice(0,page.pageSize).map(row=>({blockId:row.id,revision:row.revision,
        createdAt:row.created_at.toISOString(),updatedAt:row.updated_at.toISOString(),peerLabel:'Pessoa bloqueada'})),
      hasMore:rows.length>page.pageSize} satisfies OwnBlocksPage;
    });
  });
  app.post(`${own}/:blockId/unblock`,bounded,request=>{
    assertMutation(request);
    const {blockId}=interactionParse(z.object({blockId:z.uuid()}).strict(),request.params),
      input=interactionParse(z.object({expectedRevision:z.number().int().min(1).max(2_147_483_647)}).strict(),request.body);
    return withMarketplaceOwnBlock(request,blockId,(client,scope)=>unblockOwnPerson(client,scope,input.expectedRevision));
  });
  app.get(`${base}/messages`,request=>{
    const {id}=interactionParse(interactionPath,request.params),page=interactionParse(marketplacePageSchema,request.query);
    return withMarketplacePair(request,{proposalId:id},{write:false},(client,scope)=>readMessages(client,scope,page));
  });
  app.post(`${base}/messages`,bounded,async(request,reply)=>{
    assertMutation(request);const {id}=interactionParse(interactionPath,request.params),input=interactionParse(marketplaceMessageSchema,request.body);
    const result=await withMarketplacePair(request,{proposalId:id},{write:true},(client,scope)=>sendMessage(client,scope,input));
    return reply.code(result.created?201:200).send({message:result.message,access:result.access});
  });
  for(const action of ['block','unblock'] as const) app.post(`${base}/${action}`,bounded,request=>{
    assertMutation(request);const {id}=interactionParse(interactionPath,request.params),input=interactionParse(marketplaceBlockSchema,request.body);
    return withMarketplacePair(request,{proposalId:id},{write:true,lockLevel:'pair'},
      (client,scope)=>changeBlock(client,scope,action==='block',input.expectedBlockRevision));
  });
}
