import type { FastifyRequest } from 'fastify';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { identityContext, requireIdentity, type AuthIdentity } from './auth.js';
import type { EducationQuery } from './permissions.js';
import type { MarketplaceCurationState } from './marketplace-curation-contract.js';
import { marketplaceCurationAllowsSql,readMarketplaceCurationState } from './marketplace-curation-state.js';
import type { MarketplaceService, MentorApplicationStatus } from './marketplace-access.js';

export interface ProfessionalProfile {
  displayName:string;bio:string;specialties:string[];languages:string[];declaredExperience:string;
  formats:('online'|'in_person')[];serviceCapabilities:MarketplaceService[];
}
export interface PublicMentor extends ProfessionalProfile {mentorId:string;avatarUrl:string|null}
export interface MentorAssetSummary {id:string;kind:'avatar'|'proof';contentType:string;width:number;height:number;
  bytes:number;createdAt:string;expiresAt:string|null;available:boolean}
export type MentorReviewStatus='draft'|'pending'|'approved'|'rejected';
export type MentorDecision='approve'|'reject'|'suspend'|'reopen';
export interface MentorProfileEvent {id:string;action:MentorDecision|'submit'|'withdraw';reason:string|null;
  profileRevision:number;applicationRevision:number;createdAt:string}
export interface MentorProfileHistory {events:MentorProfileEvent[]}
export interface MentorProfileView {
  application:{status:MentorApplicationStatus;revision:number};
  profile:{revision:number;reviewStatus:MentorReviewStatus;submittedRevision:number|null;publishedRevision:number|null;
    publishedAt:string|null;draft:ProfessionalProfile;avatarAssetId:string|null;proofAssetIds:string[];
    lastDecision:{action:MentorDecision;reason:string|null;at:string;profileRevision:number}|null};
  published:PublicMentor|null;assets:MentorAssetSummary[];curation:MarketplaceCurationState;
}
export interface MentorQueueRow {mentorId:string;orgId:string;displayName:string;applicationStatus:MentorApplicationStatus;
  applicationRevision:number;reviewStatus:MentorReviewStatus;revision:number;submittedRevision:number|null;
  publishedRevision:number|null;updatedAt:string}
export interface MentorQueue {applications:MentorQueueRow[];page:number;pageSize:number;total:number}
export interface MentorTarget {orgId:string;userId:string;application:{status:MentorApplicationStatus;revision:number}}
export class MentorProfileError extends Error {
  constructor(public readonly statusCode:400|401|403|404|409,message:string){super(message);}
}
const unique=<T,>(items:T[])=>new Set(items).size===items.length;
export const professionalProfileSchema=z.object({
  displayName:z.string().trim().max(100),bio:z.string().trim().max(2000),declaredExperience:z.string().trim().max(1200),
  specialties:z.array(z.string().trim().min(1).max(80)).max(8).refine(unique),
  languages:z.array(z.string().trim().min(1).max(40)).max(5).refine(unique),
  formats:z.array(z.enum(['online','in_person'])).max(2).refine(unique),
  serviceCapabilities:z.array(z.enum(['private_lesson','human_review','development_mentoring'])).max(3).refine(unique),
}).strict();
const emptyDraft=():ProfessionalProfile=>({displayName:'',bio:'',declaredExperience:'',specialties:[],languages:[],formats:[],serviceCapabilities:[]});
const conflict=()=>new MentorProfileError(409,'Este perfil mudou. Recarregue antes de continuar.');
const missing=()=>new MentorProfileError(404,'Perfil profissional não encontrado.');
type ProfileRow={revision:number;review_status:MentorReviewStatus;draft:unknown;submitted_revision:number|null;published:unknown;
  published_revision:number|null;published_at:Date|null;avatar_asset_id:string|null;published_avatar_asset_id:string|null};
const profileColumns='revision,review_status,draft,submitted_revision,published,published_revision,published_at,avatar_asset_id,published_avatar_asset_id';
const iso=(date:Date|null)=>date?.toISOString()??null;

async function lockTarget(client:PoolClient,orgId:string,userId:string,write:boolean):Promise<MentorTarget> {
  const eligible=await client.query(`SELECT u.id FROM users u JOIN orgs o ON o.id=u.org_id
    WHERE u.id=$1 AND u.org_id=$2 AND 'mentor'=ANY(u.roles) AND u.status='active' AND u.archived_at IS NULL
      AND o.kind='matraca' AND o.status='active' AND u.privacy_erasure_started_at IS NULL AND o.privacy_erasure_started_at IS NULL
    FOR SHARE OF u,o`,[userId,orgId]);
  if(!eligible.rowCount) throw missing();
  const application=(await client.query<MentorTarget['application']>(`SELECT status,revision FROM mentor_applications
    WHERE org_id=$1 AND user_id=$2 ${write?'FOR UPDATE':'FOR SHARE'}`,[orgId,userId])).rows[0];
  if(!application) throw missing();
  return {orgId,userId,application};
}
/** Shared by profile commands and the asset boundary. Lock application before profile/assets. */
export async function withMentorOwner<T>(request:FastifyRequest,write:boolean,
  run:(client:PoolClient,actor:AuthIdentity,target:MentorTarget)=>Promise<T>):Promise<T> {
  const initial=await requireIdentity(request,['mentor']);
  if(initial.org.kind!=='matraca') throw new MentorProfileError(403,'Use a área profissional do Matraca.');
  return request.server.db.transaction(async client=>{
    await client.query('SELECT pg_advisory_xact_lock_shared(hashtextextended($1,4))',[initial.org.id]);
    const actor=await requireIdentity(request,['mentor'],client);
    if(actor.org.kind!=='matraca'||actor.org.id!==initial.org.id||actor.user.id!==initial.user.id) throw new MentorProfileError(403,'Sua autorização mudou.');
    const target=await lockTarget(client,actor.org.id,actor.user.id,write);
    if(write&&target.application.status==='suspended') throw new MentorProfileError(403,'O cadastro profissional está suspenso.');
    return run(client,actor,target);
  });
}
export async function requireMentorOperator(request:FastifyRequest,client?:PoolClient) {
  const actor=await requireIdentity(request,['operator'],client);
  if(actor.org.kind!=='backoffice') throw new MentorProfileError(403,'A curadoria é exclusiva da operação.');
  return actor;
}
export async function withMentorOperator<T>(request:FastifyRequest,userId:string,write:boolean,
  run:(client:PoolClient,actor:AuthIdentity,target:MentorTarget)=>Promise<T>):Promise<T> {
  await requireMentorOperator(request);
  const targetOrg=(await request.server.db.query<{org_id:string}>('SELECT org_id FROM users WHERE id=$1',[userId])).rows[0]?.org_id;
  if(!targetOrg) throw missing();
  return request.server.db.transaction(async client=>{
    await client.query('SELECT pg_advisory_xact_lock_shared(hashtextextended($1,4))',[targetOrg]);
    const actor=await requireMentorOperator(request,client);
    const target=await lockTarget(client,targetOrg,userId,write);
    return run(client,actor,target);
  });
}
async function profileRow(query:EducationQuery,target:MentorTarget,lock=false) {
  return (await query.query<ProfileRow>(`SELECT ${profileColumns} FROM mentor_profiles
    WHERE org_id=$1 AND user_id=$2 ${lock?'FOR UPDATE':''}`,[target.orgId,target.userId])).rows[0]??null;
}
export async function readMentorAssetSummaries(query:EducationQuery,target:MentorTarget,ids:string[]):Promise<MentorAssetSummary[]> {
  if(!ids.length) return [];
  const rows=await query.query<{id:string;kind:'avatar'|'proof';content_type:string;width:number;height:number;byte_length:string;
    created_at:Date;expires_at:Date|null;available:boolean}>(`SELECT id,kind,content_type,width,height,byte_length,created_at,expires_at,
    retired_at IS NULL AND removed_at IS NULL AND (expires_at IS NULL OR expires_at>clock_timestamp()) AS available
    FROM mentor_assets WHERE org_id=$1 AND user_id=$2 AND id=ANY($3::uuid[]) ORDER BY created_at,id`,[target.orgId,target.userId,ids]);
  return rows.rows.map(row=>({id:row.id,kind:row.kind,contentType:row.content_type,width:row.width,height:row.height,
    bytes:Number(row.byte_length),createdAt:row.created_at.toISOString(),expiresAt:iso(row.expires_at),available:row.available}));
}
export function publicMentorFromSnapshot(userId:string,published:unknown,avatarAvailable:boolean):PublicMentor|null {
  const parsed=professionalProfileSchema.safeParse(published);
  if(!parsed.success) return null;
  return {...parsed.data,mentorId:userId,avatarUrl:avatarAvailable?`/api/marketplace/mentors/${userId}/avatar`:null};
}
export async function readMentorProfile(query:EducationQuery,target:MentorTarget):Promise<MentorProfileView> {
  const row=await profileRow(query,target);
  const proofs=(await query.query<{asset_id:string}>(`SELECT asset_id FROM mentor_profile_proofs
    WHERE org_id=$1 AND user_id=$2 ORDER BY position`,[target.orgId,target.userId])).rows.map(item=>item.asset_id);
  const ids=[row?.avatar_asset_id,row?.published_avatar_asset_id,...proofs].filter((id):id is string=>!!id);
  const assets=await readMentorAssetSummaries(query,target,ids);
  const last=(await query.query<{action:MentorDecision;reason:string|null;created_at:Date;profile_revision:number}>(
    `SELECT action,reason,created_at,profile_revision FROM mentor_profile_events WHERE org_id=$1 AND user_id=$2
      AND action IN ('approve','reject','suspend','reopen') ORDER BY created_at DESC,id DESC LIMIT 1`,[target.orgId,target.userId])).rows[0];
  const curation=await readMarketplaceCurationState(query,target.orgId,'profile',target.userId);
  return {application:target.application,profile:{revision:row?.revision??0,reviewStatus:row?.review_status??'draft',
    submittedRevision:row?.submitted_revision??null,publishedRevision:row?.published_revision??null,publishedAt:iso(row?.published_at??null),
    draft:row?professionalProfileSchema.parse({...emptyDraft(),...row.draft as object}):emptyDraft(),
    avatarAssetId:row?.avatar_asset_id??null,proofAssetIds:proofs,
    lastDecision:last?{action:last.action,reason:last.reason,at:last.created_at.toISOString(),profileRevision:last.profile_revision}:null},
    published:target.application.status==='approved'&&row?.published
      ?publicMentorFromSnapshot(target.userId,row.published,assets.some(item=>item.id===row.published_avatar_asset_id&&item.available)):null,assets,curation};
}
export async function readMentorProfileHistory(query:EducationQuery,target:MentorTarget):Promise<MentorProfileHistory> {
  const rows=await query.query<{id:string;action:MentorProfileEvent['action'];reason:string|null;profile_revision:number;application_revision:number;created_at:Date}>(
    `SELECT id,action,reason,profile_revision,application_revision,created_at FROM mentor_profile_events
     WHERE org_id=$1 AND user_id=$2 ORDER BY created_at DESC,id DESC LIMIT 100`,[target.orgId,target.userId]);
  return {events:rows.rows.map(row=>({id:row.id,action:row.action,reason:row.reason,profileRevision:row.profile_revision,
    applicationRevision:row.application_revision,createdAt:row.created_at.toISOString()}))};
}
export async function validateMentorAssets(client:PoolClient,target:MentorTarget,avatarId:string|null,proofIds:string[]) {
  const ids=[...(avatarId?[avatarId]:[]),...proofIds];
  if(new Set(ids).size!==ids.length||proofIds.length>3) throw new MentorProfileError(400,'Confira a foto e as comprovações.');
  if(!ids.length) return;
  const assets=(await client.query<{id:string;kind:string;available:boolean}>(`SELECT id,kind,
    retired_at IS NULL AND removed_at IS NULL AND (expires_at IS NULL OR expires_at>clock_timestamp()) AS available
    FROM mentor_assets WHERE org_id=$1 AND user_id=$2 AND id=ANY($3::uuid[]) ORDER BY id FOR SHARE`,[target.orgId,target.userId,ids])).rows;
  if(assets.length!==ids.length) throw new MentorProfileError(404,'Arquivo profissional não encontrado.');
  // Re-evaluate expiration after waiting for asset locks.
  const live=await client.query(`SELECT id FROM mentor_assets WHERE org_id=$1 AND user_id=$2 AND id=ANY($3::uuid[])
    AND retired_at IS NULL AND removed_at IS NULL AND (expires_at IS NULL OR expires_at>clock_timestamp())`,[target.orgId,target.userId,ids]);
  if(live.rowCount!==ids.length) throw new MentorProfileError(409,'Um arquivo expirou ou foi removido. Atualize a seleção.');
  if(assets.some(asset=>asset.kind!==(asset.id===avatarId?'avatar':'proof'))) throw new MentorProfileError(400,'Use uma foto de perfil e comprovações nos campos correspondentes.');
}
export async function saveMentorProfile(client:PoolClient,target:MentorTarget,input:{expectedRevision:number;draft:ProfessionalProfile;avatarAssetId:string|null;proofAssetIds:string[]}) {
  const current=await profileRow(client,target,true);
  if((current?.revision??0)!==input.expectedRevision) throw conflict();
  if(current?.submitted_revision!==null&&current?.submitted_revision!==undefined) throw new MentorProfileError(409,'Retire a submissão antes de editar.');
  await validateMentorAssets(client,target,input.avatarAssetId,input.proofAssetIds);
  await client.query(`INSERT INTO mentor_profiles(org_id,user_id,draft,avatar_asset_id) VALUES($1,$2,$3,$4)
    ON CONFLICT(org_id,user_id) DO UPDATE SET draft=EXCLUDED.draft,avatar_asset_id=EXCLUDED.avatar_asset_id,
      revision=mentor_profiles.revision+1,review_status='draft',updated_at=clock_timestamp()`,[target.orgId,target.userId,input.draft,input.avatarAssetId]);
  await client.query('DELETE FROM mentor_profile_proofs WHERE org_id=$1 AND user_id=$2',[target.orgId,target.userId]);
  for(const [position,id] of input.proofAssetIds.entries()) await client.query(
    'INSERT INTO mentor_profile_proofs(org_id,user_id,asset_id,position) VALUES($1,$2,$3,$4)',[target.orgId,target.userId,id,position]);
  return readMentorProfile(client,target);
}
async function transition(client:PoolClient,target:MentorTarget,actor:AuthIdentity,profileRevision:number,
  action:MentorProfileEvent['action'],status:MentorApplicationStatus,reason:string|null=null) {
  const application=(await client.query<MentorTarget['application']>(`UPDATE mentor_applications SET status=$3,revision=revision+1,
    updated_at=clock_timestamp() WHERE org_id=$1 AND user_id=$2 RETURNING status,revision`,[target.orgId,target.userId,status])).rows[0];
  await client.query(`INSERT INTO mentor_profile_events(org_id,user_id,profile_revision,application_revision,action,reason,actor_org_id,actor_user_id)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,[target.orgId,target.userId,profileRevision,application.revision,action,reason,actor.org.id,actor.user.id]);
  target.application=application;
}
const ready=(draft:ProfessionalProfile)=>draft.displayName.length>=2&&draft.bio.length>=20&&draft.specialties.length>0
  &&draft.languages.length>0&&draft.formats.length>0&&draft.serviceCapabilities.length>0;
async function revisionProfile(client:PoolClient,target:MentorTarget,input:{expectedRevision:number;expectedApplicationRevision:number}) {
  if(target.application.revision!==input.expectedApplicationRevision) throw conflict();
  const row=await profileRow(client,target,true);
  if((row?.revision??0)!==input.expectedRevision) throw conflict();
  return row;
}
export async function submitMentorProfile(client:PoolClient,target:MentorTarget,actor:AuthIdentity,
  input:{expectedRevision:number;expectedApplicationRevision:number}) {
  const row=await revisionProfile(client,target,input);
  if(!row||!ready(professionalProfileSchema.parse({...emptyDraft(),...row.draft as object}))) throw new MentorProfileError(400,'Complete nome profissional, apresentação, especialidades, idiomas, formatos e serviços.');
  if(row.submitted_revision!==null) throw new MentorProfileError(409,'Este perfil já está em análise.');
  const proofIds=(await client.query<{asset_id:string}>('SELECT asset_id FROM mentor_profile_proofs WHERE org_id=$1 AND user_id=$2 ORDER BY position',[target.orgId,target.userId])).rows.map(item=>item.asset_id);
  await validateMentorAssets(client,target,row.avatar_asset_id,proofIds);
  await client.query("UPDATE mentor_profiles SET review_status='pending',submitted_revision=revision,updated_at=clock_timestamp() WHERE org_id=$1 AND user_id=$2",[target.orgId,target.userId]);
  await transition(client,target,actor,row.revision,'submit',target.application.status==='approved'?'approved':'pending');
  return readMentorProfile(client,target);
}
export async function withdrawMentorProfile(client:PoolClient,target:MentorTarget,actor:AuthIdentity,
  input:{expectedRevision:number;expectedApplicationRevision:number}) {
  const row=await revisionProfile(client,target,input);
  if(!row||row.submitted_revision===null) throw new MentorProfileError(409,'Não há submissão em análise.');
  await client.query("UPDATE mentor_profiles SET review_status='draft',submitted_revision=NULL,updated_at=clock_timestamp() WHERE org_id=$1 AND user_id=$2",[target.orgId,target.userId]);
  await transition(client,target,actor,row.revision,'withdraw',target.application.status==='approved'?'approved':'draft');
  return readMentorProfile(client,target);
}
export async function decideMentorProfile(client:PoolClient,target:MentorTarget,actor:AuthIdentity,
  input:{expectedRevision:number;expectedApplicationRevision:number;action:MentorDecision;reason:string}) {
  const row=await revisionProfile(client,target,input);
  if(input.action==='suspend') {
    if(target.application.status==='suspended') throw conflict();
    if(row) await client.query("UPDATE mentor_profiles SET review_status='draft',submitted_revision=NULL,updated_at=clock_timestamp() WHERE org_id=$1 AND user_id=$2",[target.orgId,target.userId]);
    await transition(client,target,actor,row?.revision??0,'suspend','suspended',input.reason);
    await client.query(`WITH published AS (
      SELECT id FROM mentor_offers WHERE org_id=$1 AND mentor_id=$2 AND status='published' ORDER BY id FOR UPDATE
    )
    UPDATE mentor_offers o SET status='paused',revision=o.revision+1,updated_at=clock_timestamp()
      FROM published WHERE o.id=published.id`,[target.orgId,target.userId]);
  } else if(input.action==='reopen') {
    if(target.application.status!=='suspended') throw new MentorProfileError(409,'Somente uma candidatura suspensa pode ser reaberta.');
    await transition(client,target,actor,row?.revision??0,'reopen','draft',input.reason);
  } else {
    if(target.application.status==='suspended'||!row||row.submitted_revision!==row.revision) throw new MentorProfileError(409,'A decisão exige uma submissão atual em análise.');
    if(input.action==='approve') {
      const proofIds=(await client.query<{asset_id:string}>('SELECT asset_id FROM mentor_profile_proofs WHERE org_id=$1 AND user_id=$2 ORDER BY position',[target.orgId,target.userId])).rows.map(item=>item.asset_id);
      await validateMentorAssets(client,target,row.avatar_asset_id,proofIds);
      await client.query(`UPDATE mentor_profiles SET published=draft,published_revision=revision,published_at=clock_timestamp(),
        published_avatar_asset_id=avatar_asset_id,review_status='approved',submitted_revision=NULL,updated_at=clock_timestamp()
        WHERE org_id=$1 AND user_id=$2`,[target.orgId,target.userId]);
      await transition(client,target,actor,row.revision,'approve','approved',input.reason);
    } else {
      await client.query("UPDATE mentor_profiles SET review_status='rejected',submitted_revision=NULL,updated_at=clock_timestamp() WHERE org_id=$1 AND user_id=$2",[target.orgId,target.userId]);
      await transition(client,target,actor,row.revision,'reject',target.application.status==='approved'?'approved':'rejected',input.reason);
    }
  }
  return readMentorProfile(client,target);
}

/** Public reads resolve the current host and eligibility again, never a draft or arbitrary asset key. */
export async function withPublicMentor<T>(request:FastifyRequest,userId:string,
  run:(client:PoolClient,target:MentorTarget,row:ProfileRow,mentor:PublicMentor)=>Promise<T>) {
  const initial=identityContext(request);
  if(initial.org.kind!=='matraca') throw missing();
  return request.server.db.transaction(async client=>{
    await client.query('SELECT pg_advisory_xact_lock_shared(hashtextextended($1,4))',[initial.org.id]);
    await requirePublicHost(client,initial.org.id,initial.hostname);
    const target=await lockTarget(client,initial.org.id,userId,false);
    const row=await profileRow(client,target);
    if(target.application.status!=='approved'||!row?.published
      ||(await readMarketplaceCurationState(client,target.orgId,'profile',target.userId)).hidden) throw missing();
    const assets=await readMentorAssetSummaries(client,target,row.published_avatar_asset_id?[row.published_avatar_asset_id]:[]);
    const mentor=publicMentorFromSnapshot(userId,row.published,assets.some(item=>item.available));
    if(!mentor) throw missing();
    return run(client,target,row,mentor);
  });
}
export async function requirePublicHost(client:PoolClient,orgId:string,hostname:string) {
  if(!(await client.query(`SELECT o.id FROM orgs o JOIN domains d ON d.org_id=o.id WHERE o.id=$1 AND d.hostname=$2
    AND o.kind='matraca' AND o.status='active' AND o.privacy_erasure_started_at IS NULL FOR SHARE OF o,d`,[orgId,hostname])).rowCount) throw missing();
}
export async function listPublicMentors(request:FastifyRequest,input:{page:number;pageSize:number}) {
  const initial=identityContext(request);if(initial.org.kind!=='matraca') throw missing();
  return request.server.db.transaction(async client=>{
    await client.query('SELECT pg_advisory_xact_lock_shared(hashtextextended($1,4))',[initial.org.id]);
    await requirePublicHost(client,initial.org.id,initial.hostname);
    const rows=(await client.query<{user_id:string;published:unknown;avatar_available:boolean}>(`SELECT p.user_id,p.published,
      EXISTS(SELECT 1 FROM mentor_assets m WHERE m.id=p.published_avatar_asset_id AND m.org_id=p.org_id AND m.user_id=p.user_id
        AND m.retired_at IS NULL AND m.removed_at IS NULL) AS avatar_available
      FROM mentor_profiles p JOIN mentor_applications a ON a.org_id=p.org_id AND a.user_id=p.user_id
      JOIN users u ON u.org_id=p.org_id AND u.id=p.user_id
      WHERE p.org_id=$1 AND a.status='approved' AND p.published IS NOT NULL AND u.status='active' AND u.archived_at IS NULL
        AND 'mentor'=ANY(u.roles) AND u.privacy_erasure_started_at IS NULL
        AND ${marketplaceCurationAllowsSql('profile','p.org_id','p.user_id')}
      ORDER BY p.published_at DESC,p.user_id LIMIT $2 OFFSET $3`,
    [initial.org.id,input.pageSize+1,(input.page-1)*input.pageSize])).rows;
    const mentors=rows.slice(0,input.pageSize).map(row=>publicMentorFromSnapshot(row.user_id,row.published,row.avatar_available)).filter((mentor):mentor is PublicMentor=>!!mentor);
    return {mentors,page:input.page,pageSize:input.pageSize,hasMore:rows.length>input.pageSize};
  });
}
export async function listMentorQueue(request:FastifyRequest,input:{page:number;pageSize:number;status?:MentorApplicationStatus}):Promise<MentorQueue> {
  return request.server.db.transaction(async client=>{
    await requireMentorOperator(request,client);
    const filter=`o.kind='matraca' AND o.status='active' AND o.privacy_erasure_started_at IS NULL
      AND u.status='active' AND u.archived_at IS NULL AND u.privacy_erasure_started_at IS NULL AND 'mentor'=ANY(u.roles)
      AND ($1::text IS NULL OR a.status=$1 OR ($1='pending' AND p.review_status='pending'))`;
    const joins='FROM mentor_applications a JOIN users u ON u.id=a.user_id AND u.org_id=a.org_id JOIN orgs o ON o.id=a.org_id LEFT JOIN mentor_profiles p ON p.org_id=a.org_id AND p.user_id=a.user_id';
    const total=(await client.query<{total:number}>(`SELECT count(*)::int AS total ${joins} WHERE ${filter}`,[input.status??null])).rows[0].total;
    const rows=(await client.query<Omit<MentorQueueRow,'updatedAt'>&{updatedAt:Date}>(`SELECT a.user_id AS "mentorId",a.org_id AS "orgId",
      coalesce(p.draft->>'displayName','') AS "displayName",a.status AS "applicationStatus",a.revision AS "applicationRevision",
      coalesce(p.review_status,'draft') AS "reviewStatus",coalesce(p.revision,0) AS revision,p.submitted_revision AS "submittedRevision",
      p.published_revision AS "publishedRevision",coalesce(p.updated_at,a.updated_at) AS "updatedAt" ${joins} WHERE ${filter}
      ORDER BY coalesce(p.updated_at,a.updated_at),a.user_id LIMIT $2 OFFSET $3`,[input.status??null,input.pageSize,(input.page-1)*input.pageSize])).rows;
    return {applications:rows.map(row=>({...row,updatedAt:row.updatedAt.toISOString()})),total,page:input.page,pageSize:input.pageSize};
  });
}
