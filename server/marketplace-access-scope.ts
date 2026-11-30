import type { FastifyRequest } from 'fastify';
import type { PoolClient } from 'pg';
import { requireIdentity,type AuthIdentity,type IdentityRole } from './auth.js';
import { professionalProfileSchema,type ProfessionalProfile } from './mentor-profiles.js';
import { MarketplaceRequestError } from './marketplace-request-schema.js';
import type { MarketplaceService } from './marketplace-access.js';

export type RequestStatus='draft'|'open'|'paused'|'selection_reserved'|'contracted'|'expired'|'cancelled';
export interface MarketplacePairScope {
  actor:AuthIdentity;orgId:string;requestId:string;clientId:string;mentorId:string;proposalId:string|null;
  actorSide:'client'|'mentor';clientActive:boolean;mentorActive:boolean;mentorApproved:boolean;
  mentorProfile:ProfessionalProfile|null;contentAvailable:boolean;blocked:boolean;
  request:{id:string;serviceType:MarketplaceService;status:RequestStatus;revision:number;publishedVersion:number|null;expiresAt:Date|null;createdAt:Date};
  proposal:{id:string;status:'submitted'|'withdrawn';revision:number;currentVersion:number}|null;
}
export type MarketplaceOperatorScope=Omit<MarketplacePairScope,'actorSide'>&{actorSide:'operator';reportId:string};
type Target={proposalId:string}|{requestId:string;mentorId?:string};
type Options={write:boolean;lockLevel?:'pair'|'request'|'proposal'};
type PairIds={org_id:string;request_id:string;client_id:string;mentor_id:string;proposal_id:string|null};
type UserRow={id:string;roles:IdentityRole[];status:string;archived_at:Date|null;privacy_erasure_started_at:Date|null};
const missing=()=>new MarketplaceRequestError(404,'Negociação não encontrada.');
const denied=()=>new MarketplaceRequestError(403,'Use a área autorizada do Matraca.');

async function lockIdentities(client:PoolClient,initial:AuthIdentity,orgId:string,ids:string[]) {
  for(const id of [...new Set([initial.org.id,orgId])].sort()) {
    await client.query('SELECT pg_advisory_xact_lock_shared(hashtextextended($1,4))',[id]);
  }
  const orgs=(await client.query<{id:string;kind:string;status:string;privacy_erasure_started_at:Date|null}>(
    'SELECT id,kind,status,privacy_erasure_started_at FROM orgs WHERE id=ANY($1::uuid[]) ORDER BY id FOR SHARE',
    [[...new Set([initial.org.id,orgId])]])).rows;
  const users=(await client.query<UserRow>(`SELECT id,roles,status,archived_at,privacy_erasure_started_at FROM users
    WHERE id=ANY($1::uuid[]) ORDER BY id FOR SHARE`,[[...new Set([initial.user.id,...ids])]])).rows;
  return {org:orgs.find(org=>org.id===orgId),users};
}
function active(user:UserRow|undefined,role:IdentityRole) {
  return !!user&&user.status==='active'&&!user.archived_at&&!user.privacy_erasure_started_at&&user.roles.includes(role);
}
function sameActor(initial:AuthIdentity,current:AuthIdentity) {
  if(initial.user.id!==current.user.id||initial.org.id!==current.org.id) throw denied();
}
async function lockMarketplacePair(client: PoolClient, orgId: string, clientId: string, mentorId: string) {
  const pair = [clientId, mentorId].sort().join(':');
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,41))', [`${orgId}:${pair}`]);
}

export interface MarketplaceParticipantsScope {
  actor: AuthIdentity;
  orgId: string;
  clientId: string;
  mentorId: string;
  actorSide: 'client' | 'mentor' | 'operator';
  clientActive: boolean;
  mentorActive: boolean;
  mentorApproved: boolean;
  mentorProfile: ProfessionalProfile | null;
  partiesAvailable: boolean;
  blocked: boolean;
}

/** An already-started simulation can reconcile without authorizing a new action or exposing a receipt. */
export async function lockMarketplaceParticipantsForReconciliation(
  client: PoolClient, original: AuthIdentity, target: { orgId: string; clientId: string; mentorId: string },
) {
  await lockIdentities(client, original, target.orgId, [target.clientId, target.mentorId]);
  await client.query('SELECT user_id FROM mentor_applications WHERE org_id=$1 AND user_id=$2 FOR SHARE',
    [target.orgId, target.mentorId]);
  await lockMarketplacePair(client, target.orgId, target.clientId, target.mentorId);
}

/** Lock both parties before source or order rows. Current roles constrain commands after the wait. */
export async function withMarketplaceParticipants<T>(
  request: FastifyRequest,
  target: { orgId: string; clientId: string; mentorId: string },
  options: { allowOperator?: boolean },
  run: (client: PoolClient, scope: MarketplaceParticipantsScope) => Promise<T>,
): Promise<T> {
  const initial = await requireIdentity(request);
  const { orgId, clientId, mentorId } = target;
  const operator = !!options.allowOperator && initial.org.kind === 'backoffice' && initial.user.roles.includes('operator');
  const own = initial.org.kind === 'matraca' && initial.org.id === orgId && [clientId, mentorId].includes(initial.user.id);
  if ((!operator && !own) || clientId === mentorId) throw missing();
  return request.server.db.transaction(async client => {
    const locked = await lockIdentities(client, initial, orgId, [clientId, mentorId]);
    const actor = await requireIdentity(request, operator ? ['operator'] : undefined, client);
    sameActor(initial, actor);
    if (locked.org?.kind !== 'matraca') throw missing();
    const application = (await client.query<{ status: string }>(`SELECT status FROM mentor_applications
      WHERE org_id=$1 AND user_id=$2 FOR SHARE`, [orgId, mentorId])).rows[0];
    const profile = (await client.query<{ published: unknown }>(`SELECT published FROM mentor_profiles
      WHERE org_id=$1 AND user_id=$2`, [orgId, mentorId])).rows[0];
    const parsed = professionalProfileSchema.safeParse(profile?.published);
    await lockMarketplacePair(client, orgId, clientId, mentorId);
    const customer = locked.users.find(user => user.id === clientId);
    const mentor = locked.users.find(user => user.id === mentorId);
    const clientActive = active(customer, 'student');
    const mentorActive = active(mentor, 'mentor');
    const blocked = (await client.query<{ blocked: boolean }>(`SELECT EXISTS(
      SELECT 1 FROM marketplace_blocks WHERE org_id=$1 AND active
        AND ((blocker_id,blocked_id)=($2,$3) OR (blocker_id,blocked_id)=($3,$2))
    ) AS blocked`, [orgId, clientId, mentorId])).rows[0].blocked;
    return run(client, {
      actor, orgId, clientId, mentorId,
      actorSide: operator ? 'operator' : actor.user.id === clientId ? 'client' : 'mentor',
      clientActive, mentorActive,
      mentorApproved: mentorActive && application?.status === 'approved' && parsed.success,
      mentorProfile: parsed.success ? parsed.data : null,
      partiesAvailable: locked.org.status === 'active' && !locked.org.privacy_erasure_started_at
        && !!customer && !!mentor && !customer.privacy_erasure_started_at && !mentor.privacy_erasure_started_at,
      blocked,
    });
  });
}
/** Single-account boundary. The actor row precedes the session lock, including after a wait. */
export async function withMarketplaceActor<T>(request:FastifyRequest,role:'student'|'mentor'|readonly ('student'|'mentor')[],
  run:(client:PoolClient,actor:AuthIdentity)=>Promise<T>):Promise<T> {
  const roles=typeof role==='string'?[role]:role;
  const initial=await requireIdentity(request,roles);if(initial.org.kind!=='matraca') throw denied();
  return request.server.db.transaction(async client=>{
    await lockIdentities(client,initial,initial.org.id,[initial.user.id]);
    const actor=await requireIdentity(request,roles,client);sameActor(initial,actor);
    if(actor.org.kind!=='matraca') throw denied();return run(client,actor);
  });
}
async function lookup(request:FastifyRequest,initial:AuthIdentity,target:Target):Promise<PairIds> {
  if('proposalId' in target) {
    const found=(await request.server.db.query<PairIds>(`SELECT org_id,request_id,client_id,mentor_id,id AS proposal_id
      FROM marketplace_proposals WHERE id=$1 AND org_id=$2 AND $3 IN(client_id,mentor_id)`,
    [target.proposalId,initial.org.id,initial.user.id])).rows[0];if(!found) throw missing();return found;
  }
  const found=(await request.server.db.query<{org_id:string;id:string;client_id:string}>(
    'SELECT org_id,id,client_id FROM marketplace_requests WHERE id=$1 AND org_id=$2',[target.requestId,initial.org.id])).rows[0];
  if(!found) throw missing();
  const mentorId=target.mentorId??initial.user.id;
  if(target.mentorId&&found.client_id!==initial.user.id) throw missing();
  if(mentorId===found.client_id) throw missing();
  return {org_id:found.org_id,request_id:found.id,client_id:found.client_id,mentor_id:mentorId,proposal_id:null};
}
async function pairScope(client:PoolClient,actor:AuthIdentity,ids:PairIds,options:Options,
  locked:Awaited<ReturnType<typeof lockIdentities>>):Promise<Omit<MarketplacePairScope,'actorSide'>> {
  const application=(await client.query<{status:string}>(`SELECT status FROM mentor_applications
    WHERE org_id=$1 AND user_id=$2 FOR SHARE`,[ids.org_id,ids.mentor_id])).rows[0];
  const snapshot=(await client.query<{published:unknown}>(
    'SELECT published FROM mentor_profiles WHERE org_id=$1 AND user_id=$2',[ids.org_id,ids.mentor_id])).rows[0];
  const parsed=professionalProfileSchema.safeParse(snapshot?.published);
  await lockMarketplacePair(client,ids.org_id,ids.client_id,ids.mentor_id);
  const level=options.lockLevel??'proposal',lock=options.write?'FOR UPDATE':'FOR SHARE';
  if(level!=='pair') await client.query(`SELECT id FROM marketplace_requests WHERE id=$1 AND org_id=$2 ${lock}`,[ids.request_id,ids.org_id]);
  if(level==='proposal'&&ids.proposal_id) await client.query(`SELECT id FROM marketplace_proposals WHERE id=$1 AND org_id=$2 ${lock}`,[ids.proposal_id,ids.org_id]);
  // Re-read after row/advisory waits; no text is selected by this boundary.
  const requestRow=(await client.query<{id:string;service_type:MarketplaceService;status:RequestStatus;revision:number;
    published_version:number|null;expires_at:Date|null;created_at:Date;content_current:boolean}>(`SELECT id,service_type,status,revision,
    published_version,expires_at,created_at,created_at>clock_timestamp()-interval '365 days' AS content_current
    FROM marketplace_requests WHERE id=$1 AND org_id=$2 AND client_id=$3`,[ids.request_id,ids.org_id,ids.client_id])).rows[0];
  if(!requestRow) throw missing();
  const proposal=ids.proposal_id?(await client.query<{id:string;status:'submitted'|'withdrawn';revision:number;current_version:number}>(
    `SELECT id,status,revision,current_version FROM marketplace_proposals
      WHERE id=$1 AND org_id=$2 AND request_id=$3 AND client_id=$4 AND mentor_id=$5`,
    [ids.proposal_id,ids.org_id,ids.request_id,ids.client_id,ids.mentor_id])).rows[0]:null;
  if(ids.proposal_id&&!proposal) throw missing();
  const clientUser=locked.users.find(user=>user.id===ids.client_id),mentorUser=locked.users.find(user=>user.id===ids.mentor_id);
  const clientActive=active(clientUser,'student'),mentorActive=active(mentorUser,'mentor');
  const contentAvailable=!!locked.org&&locked.org.kind==='matraca'&&locked.org.status==='active'&&!locked.org.privacy_erasure_started_at
    &&!!clientUser&&!!mentorUser&&!clientUser.privacy_erasure_started_at&&!mentorUser.privacy_erasure_started_at&&requestRow.content_current;
  const blocked=(await client.query<{blocked:boolean}>(`SELECT EXISTS(SELECT 1 FROM marketplace_blocks WHERE org_id=$1 AND active
    AND ((blocker_id,blocked_id)=($2,$3) OR (blocker_id,blocked_id)=($3,$2))) AS blocked`,[ids.org_id,ids.client_id,ids.mentor_id])).rows[0].blocked;
  return {actor,orgId:ids.org_id,requestId:ids.request_id,clientId:ids.client_id,mentorId:ids.mentor_id,proposalId:ids.proposal_id,
    clientActive,mentorActive,mentorApproved:mentorActive&&application?.status==='approved'&&parsed.success,
    mentorProfile:parsed.success?parsed.data:null,contentAvailable,blocked,
    request:{id:requestRow.id,serviceType:requestRow.service_type,status:requestRow.status,revision:requestRow.revision,
      publishedVersion:requestRow.published_version,expiresAt:requestRow.expires_at,createdAt:requestRow.created_at},
    proposal:proposal?{id:proposal.id,status:proposal.status,revision:proposal.revision,currentVersion:proposal.current_version}:null};
}
export async function withMarketplacePair<T>(request:FastifyRequest,target:Target,options:Options,
  run:(client:PoolClient,scope:MarketplacePairScope)=>Promise<T>):Promise<T> {
  const initial=await requireIdentity(request,['student','mentor']);if(initial.org.kind!=='matraca') throw denied();
  const ids=await lookup(request,initial,target),side=initial.user.id===ids.client_id?'client':'mentor';
  if(side==='mentor'&&initial.user.id!==ids.mentor_id) throw missing();
  return request.server.db.transaction(async client=>{
    const locked=await lockIdentities(client,initial,ids.org_id,[ids.client_id,ids.mentor_id]);
    const actor=await requireIdentity(request,[side==='client'?'student':'mentor'],client);sameActor(initial,actor);
    if(actor.org.kind!=='matraca') throw denied();
    const scope=await pairScope(client,actor,ids,options,locked);return run(client,{...scope,actorSide:side});
  });
}
export async function withMarketplaceReportOperator<T>(request:FastifyRequest,reportId:string,write:boolean,
  run:(client:PoolClient,scope:MarketplaceOperatorScope)=>Promise<T>):Promise<T> {
  const initial=await requireIdentity(request,['operator']);if(initial.org.kind!=='backoffice') throw denied();
  const ids=(await request.server.db.query<PairIds>(`SELECT org_id,request_id,client_id,mentor_id,proposal_id
    FROM marketplace_reports WHERE id=$1`,[reportId])).rows[0];if(!ids) throw missing();
  return request.server.db.transaction(async client=>{
    const locked=await lockIdentities(client,initial,ids.org_id,[ids.client_id,ids.mentor_id]);
    const actor=await requireIdentity(request,['operator'],client);sameActor(initial,actor);
    if(actor.org.kind!=='backoffice') throw denied();
    const scope=await pairScope(client,actor,ids,{write,lockLevel:'proposal'},locked);
    return run(client,{...scope,actorSide:'operator',reportId});
  });
}

export interface MarketplaceOwnBlockScope {
  actor:AuthIdentity;orgId:string;blockId:string;peerId:string;
  block:{active:boolean;revision:number;created_at:Date;updated_at:Date};
}
/** Own protective controls survive the conversation; never discover an arbitrary peer through this boundary. */
export async function withMarketplaceOwnBlock<T>(request:FastifyRequest,blockId:string,
  run:(client:PoolClient,scope:MarketplaceOwnBlockScope)=>Promise<T>):Promise<T> {
  const initial=await requireIdentity(request,['student','mentor']);if(initial.org.kind!=='matraca') throw denied();
  const existing=(await request.server.db.query<{blocked_id:string}>(`SELECT blocked_id FROM marketplace_blocks
    WHERE org_id=$1 AND blocker_id=$2 AND id=$3`,[initial.org.id,initial.user.id,blockId])).rows[0];
  if(!existing) throw missing();
  const peerId=existing.blocked_id;
  return request.server.db.transaction(async client=>{
    const locked=await lockIdentities(client,initial,initial.org.id,[initial.user.id,peerId]);
    const peer=locked.users.find(user=>user.id===peerId);
    if(!peer||peer.privacy_erasure_started_at) throw missing();
    const actor=await requireIdentity(request,['student','mentor'],client);sameActor(initial,actor);
    if(actor.org.kind!=='matraca') throw denied();
    await lockMarketplacePair(client,actor.org.id,actor.user.id,peerId);
    const block=(await client.query<MarketplaceOwnBlockScope['block']>(`SELECT active,revision,created_at,updated_at FROM marketplace_blocks
      WHERE org_id=$1 AND blocker_id=$2 AND blocked_id=$3 AND id=$4 FOR UPDATE`,[actor.org.id,actor.user.id,peerId,blockId])).rows[0];
    if(!block) throw missing();
    return run(client,{actor,orgId:actor.org.id,blockId,peerId,block});
  });
}
