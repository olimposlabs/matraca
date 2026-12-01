import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { AuthIdentity } from './auth.js';
import type { EducationQuery } from './permissions.js';
import type { MarketplaceCurationState } from './marketplace-curation-contract.js';
import { marketplaceCurationState,readMarketplaceCurationState,readMarketplaceCurationStates } from './marketplace-curation-state.js';
import type { MarketplaceService } from './marketplace-access.js';
import { professionalProfileSchema, type MentorTarget, type ProfessionalProfile } from './mentor-profiles.js';
import { normalizeOfferDraft, OFFER_LIMITS, offerProfileCompatibilityIssues, offerPublicationIssues, offerVersionContent,
  readPublishedOfferDocument, type OfferDraft, type OfferVersionContentRow, type PublishedOfferDocument } from './mentor-offer-schema.js';
import { buildPublishedOfferDocument, getOfferPolicy } from './mentor-offer-policy.js';

export type OfferStatus='draft'|'published'|'paused'|'archived';
export interface OfferVisibilityIssue {code:string;message:string}
export interface OwnOfferVersion {
  version:number;sourceDraftRevision:number;profilePublishedRevision:number;document:PublishedOfferDocument;createdAt:string;
}
export interface OwnOffer {
  id:string;serviceType:MarketplaceService;status:OfferStatus;revision:number;draftRevision:number;draft:OfferDraft;
  published:OwnOfferVersion|null;pendingChanges:boolean;publicVisible:boolean;visibilityIssues:OfferVisibilityIssue[];
  createdAt:string;updatedAt:string;curation:MarketplaceCurationState;
}
export interface OwnOfferSummary {
  id:string;serviceType:MarketplaceService;status:OfferStatus;revision:number;draftRevision:number;title:string;
  publishedVersion:number|null;pendingChanges:boolean;publicVisible:boolean;visibilityIssues:OfferVisibilityIssue[];updatedAt:string;curation:MarketplaceCurationState;
}
export interface OfferPreview {
  offerId:string;expectedRevision:number;policyVersion:string;publishable:boolean;
  issues:{path:string;message:string}[];document:PublishedOfferDocument|null;
}
export class MentorOfferError extends Error {
  constructor(public readonly statusCode:400|403|404|409,message:string){super(message);}
}
interface OfferRow {
  id:string;service_type:MarketplaceService;status:OfferStatus;revision:number;draft_revision:number;draft:OfferDraft;
  published_version:number|null;client_key:string;fingerprint:string;created_at:Date;updated_at:Date;
}
type VersionRow=OfferVersionContentRow&{offer_id:string;version:number;source_draft_revision:number;profile_published_revision:number;created_at:Date};
type ApprovedProfile={revision:number;data:ProfessionalProfile}|null;
const offerColumns='id,service_type,status,revision,draft_revision,draft,published_version,client_key,fingerprint,created_at,updated_at';
const versionColumns=`v.offer_id,v.version,v.source_draft_revision,v.profile_published_revision,v.created_at,o.service_type,
  v.title,v.description,v.currency,v.price_cents,v.language,v.format,v.capacity,v.available_from::text AS available_from,v.data`;
const conflict=()=>new MentorOfferError(409,'Esta oferta mudou. Recarregue antes de continuar.');
const missing=()=>new MentorOfferError(404,'Oferta não encontrada.');
const fingerprint=(draft:OfferDraft)=>createHash('sha256').update(JSON.stringify(draft)).digest('hex');

async function approvedProfile(query:EducationQuery,target:MentorTarget):Promise<ApprovedProfile> {
  const row=(await query.query<{published:unknown;published_revision:number}>(`SELECT published,published_revision FROM mentor_profiles
    WHERE org_id=$1 AND user_id=$2 AND published IS NOT NULL`,[target.orgId,target.userId])).rows[0];
  if(!row) return null;
  const parsed=professionalProfileSchema.safeParse(row.published);
  return parsed.success?{revision:row.published_revision,data:parsed.data}:null;
}
function requireApproval(target:MentorTarget,profile:ApprovedProfile) {
  if(target.application.status!=='approved'||!profile) throw new MentorOfferError(403,'A publicação de serviços exige um perfil profissional aprovado.');
}
function requireEditable(row:OfferRow,expectedRevision:number) {
  if(row.revision!==expectedRevision) throw conflict();
  if(row.status==='archived') throw new MentorOfferError(409,'Esta oferta foi arquivada e não pode ser alterada.');
}
function compatibility(document:PublishedOfferDocument,profile:ApprovedProfile):OfferVisibilityIssue[] {
  return profile?offerProfileCompatibilityIssues(document,profile.data):[{code:'profile_unavailable',message:'O perfil público está indisponível.'}];
}
function versionView(row:VersionRow):OwnOfferVersion|null {
  const document=readPublishedOfferDocument(row);
  return document?{version:row.version,sourceDraftRevision:row.source_draft_revision,
    profilePublishedRevision:row.profile_published_revision,document,createdAt:row.created_at.toISOString()}:null;
}
function visibility(row:OfferRow,version:OwnOfferVersion|null,profile:ApprovedProfile,target:MentorTarget,
  curation:MarketplaceCurationState,profileHidden:boolean):OfferVisibilityIssue[] {
  const issues:OfferVisibilityIssue[]=[];
  if(curation.hidden) issues.push({code:'offer_curated',message:'A oferta foi ocultada pela operação.'});
  if(profileHidden) issues.push({code:'profile_curated',message:'O perfil profissional foi ocultado pela operação.'});
  if(row.status!=='published') issues.push({code:'not_published',message:'A oferta não está publicada.'});
  if(target.application.status!=='approved') issues.push({code:'mentor_not_approved',message:'O cadastro profissional precisa estar aprovado.'});
  if(!profile) issues.push({code:'profile_unavailable',message:'O perfil público está indisponível.'});
  if(row.published_version!==null&&!version) issues.push({code:'invalid_version',message:'A versão publicada está indisponível.'});
  if(version&&profile) issues.push(...compatibility(version.document,profile));
  return issues;
}
function offerView(row:OfferRow,version:OwnOfferVersion|null,profile:ApprovedProfile,target:MentorTarget,
  curation:MarketplaceCurationState,profileHidden:boolean):OwnOffer {
  const issues=visibility(row,version,profile,target,curation,profileHidden);
  return {id:row.id,serviceType:row.service_type,status:row.status,revision:row.revision,draftRevision:row.draft_revision,
    draft:row.draft,published:version,pendingChanges:!version||row.draft_revision!==version.sourceDraftRevision,
    publicVisible:issues.length===0,visibilityIssues:issues,curation,createdAt:row.created_at.toISOString(),updatedAt:row.updated_at.toISOString()};
}
async function offerRow(query:EducationQuery,target:MentorTarget,id:string,lock=false):Promise<OfferRow> {
  const row=(await query.query<OfferRow>(`SELECT ${offerColumns} FROM mentor_offers WHERE org_id=$1 AND mentor_id=$2 AND id=$3 ${lock?'FOR UPDATE':''}`,
    [target.orgId,target.userId,id])).rows[0];
  if(!row) throw missing();return row;
}
async function publishedVersions(query:EducationQuery,target:MentorTarget,rows:OfferRow[]) {
  const versions=new Map<string,OwnOfferVersion|null>();if(!rows.length) return versions;
  const result=await query.query<VersionRow>(`SELECT ${versionColumns} FROM mentor_offer_versions v
    JOIN mentor_offers o ON o.id=v.offer_id AND o.org_id=v.org_id AND o.mentor_id=v.mentor_id AND o.published_version=v.version
    WHERE o.org_id=$1 AND o.mentor_id=$2 AND o.id=ANY($3::uuid[])`,[target.orgId,target.userId,rows.map(row=>row.id)]);
  for(const row of result.rows) versions.set(row.offer_id,versionView(row));
  return versions;
}
async function audit(client:PoolClient,actor:AuthIdentity,event:string,row:Pick<OfferRow,'id'|'revision'|'published_version'>) {
  await client.query('INSERT INTO audit_events(org_id,actor_user_id,event_type,metadata) VALUES($1,$2,$3,$4)',
    [actor.org.id,actor.user.id,`mentor_offer_${event}`,{offerId:row.id,revision:row.revision,version:row.published_version}]);
}
export async function readOwnOffer(query:EducationQuery,target:MentorTarget,id:string):Promise<OwnOffer> {
  const row=await offerRow(query,target,id),profile=await approvedProfile(query,target),versions=await publishedVersions(query,target,[row]);
  const curation=await readMarketplaceCurationState(query,target.orgId,'offer',id);
  const professionalCuration=await readMarketplaceCurationState(query,target.orgId,'profile',target.userId);
  return offerView(row,versions.get(id)??null,profile,target,curation,professionalCuration.hidden);
}
export async function listOwnOffers(query:EducationQuery,target:MentorTarget,input:{page:number;pageSize:number;status?:OfferStatus}) {
  const parameters=[target.orgId,target.userId,input.status??null];
  const total=(await query.query<{total:number}>(`SELECT count(*)::int AS total FROM mentor_offers
    WHERE org_id=$1 AND mentor_id=$2 AND ($3::text IS NULL OR status=$3)`,parameters)).rows[0].total;
  const rows=(await query.query<OfferRow>(`SELECT ${offerColumns} FROM mentor_offers WHERE org_id=$1 AND mentor_id=$2
    AND ($3::text IS NULL OR status=$3) ORDER BY updated_at DESC,id LIMIT $4 OFFSET $5`,[...parameters,input.pageSize,(input.page-1)*input.pageSize])).rows;
  const profile=await approvedProfile(query,target),versions=await publishedVersions(query,target,rows);
  const curation=await readMarketplaceCurationStates(query,target.orgId,'offer',rows.map(row=>row.id));
  const professionalCuration=await readMarketplaceCurationState(query,target.orgId,'profile',target.userId);
  const offers:OwnOfferSummary[]=rows.map(row=>{
    const view=offerView(row,versions.get(row.id)??null,profile,target,curation.get(row.id)??marketplaceCurationState(),professionalCuration.hidden);
    return {id:view.id,serviceType:view.serviceType,status:view.status,revision:view.revision,draftRevision:view.draftRevision,
      title:view.draft.title,publishedVersion:row.published_version,pendingChanges:view.pendingChanges,
      publicVisible:view.publicVisible,visibilityIssues:view.visibilityIssues,curation:view.curation,updatedAt:view.updatedAt};
  });
  return {offers,total,page:input.page,pageSize:input.pageSize};
}
export async function createOwnOffer(client:PoolClient,actor:AuthIdentity,target:MentorTarget,input:{clientKey:string;draft:OfferDraft}) {
  requireApproval(target,await approvedProfile(client,target));
  const draft=normalizeOfferDraft(input.draft),key=fingerprint(draft);
  const existing=(await client.query<OfferRow>(`SELECT ${offerColumns} FROM mentor_offers WHERE org_id=$1 AND mentor_id=$2 AND client_key=$3`,
    [target.orgId,target.userId,input.clientKey])).rows[0];
  if(existing) {
    if(existing.fingerprint!==key) throw new MentorOfferError(409,'Esta chave já foi usada para criar outra oferta.');
    return {created:false,offer:await readOwnOffer(client,target,existing.id)};
  }
  const count=(await client.query<{total:number}>(`SELECT count(*)::int AS total FROM mentor_offers
    WHERE org_id=$1 AND mentor_id=$2 AND status<>'archived'`,[target.orgId,target.userId])).rows[0].total;
  if(count>=OFFER_LIMITS.maxNonArchivedOffers) throw new MentorOfferError(409,`Arquive uma oferta antes de criar outra. O limite é ${OFFER_LIMITS.maxNonArchivedOffers} ofertas ativas.`);
  const row=(await client.query<OfferRow>(`INSERT INTO mentor_offers(org_id,mentor_id,service_type,draft,client_key,fingerprint)
    VALUES($1,$2,$3,$4,$5,$6) RETURNING ${offerColumns}`,[target.orgId,target.userId,draft.serviceType,draft,input.clientKey,key])).rows[0];
  await audit(client,actor,'created',row);return {created:true,offer:await readOwnOffer(client,target,row.id)};
}
export async function saveOwnOffer(client:PoolClient,actor:AuthIdentity,target:MentorTarget,id:string,input:{expectedRevision:number;draft:OfferDraft}) {
  const row=await offerRow(client,target,id,true);requireEditable(row,input.expectedRevision);requireApproval(target,await approvedProfile(client,target));
  const draft=normalizeOfferDraft(input.draft);
  if(draft.serviceType!==row.service_type) throw new MentorOfferError(400,'O tipo de serviço da oferta não pode ser alterado.');
  if(fingerprint(draft)===fingerprint(normalizeOfferDraft(row.draft))) return readOwnOffer(client,target,id);
  await client.query(`UPDATE mentor_offers SET draft=$4,draft_revision=draft_revision+1,revision=revision+1,updated_at=clock_timestamp()
    WHERE org_id=$1 AND mentor_id=$2 AND id=$3`,[target.orgId,target.userId,id,draft]);
  const updated=await offerRow(client,target,id);await audit(client,actor,'edited',updated);return readOwnOffer(client,target,id);
}
export async function previewOwnOffer(query:EducationQuery,target:MentorTarget,id:string):Promise<OfferPreview> {
  const row=await offerRow(query,target,id),profile=await approvedProfile(query,target);
  const issues=offerPublicationIssues(row.draft);
  const policy=getOfferPolicy(row.service_type);
  let document:PublishedOfferDocument|null=null;
  if(!issues.length) {
    document=buildPublishedOfferDocument(row.draft,policy.version);
    issues.push(...compatibility(document,profile).map(issue=>({path:'profile',message:issue.message})));
  }
  if(target.application.status!=='approved') issues.push({path:'profile',message:'O cadastro profissional precisa estar aprovado.'});
  if(row.status==='archived') issues.push({path:'status',message:'Ofertas arquivadas não podem ser publicadas.'});
  return {offerId:id,expectedRevision:row.revision,policyVersion:policy.version,publishable:issues.length===0,issues,document:issues.length?null:document};
}
export async function publishOwnOffer(client:PoolClient,actor:AuthIdentity,target:MentorTarget,id:string,input:{expectedRevision:number;policyVersion:string}) {
  const row=await offerRow(client,target,id,true);requireEditable(row,input.expectedRevision);
  const profile=await approvedProfile(client,target);requireApproval(target,profile);
  const document=buildPublishedOfferDocument(row.draft,input.policyVersion),issues=compatibility(document,profile);
  if(issues.length) throw new MentorOfferError(409,issues[0].message);
  const current=(await publishedVersions(client,target,[row])).get(id);
  if(row.status==='published'&&current&&current.sourceDraftRevision===row.draft_revision&&current.document.policyVersion===document.policyVersion) return readOwnOffer(client,target,id);
  const next=(await client.query<{version:number}>(`SELECT coalesce(max(version),0)+1 AS version FROM mentor_offer_versions
    WHERE org_id=$1 AND mentor_id=$2 AND offer_id=$3`,[target.orgId,target.userId,id])).rows[0].version;
  const value=offerVersionContent(document);
  await client.query(`INSERT INTO mentor_offer_versions(org_id,offer_id,mentor_id,version,source_draft_revision,profile_published_revision,
    title,description,currency,price_cents,language,format,capacity,available_from,data)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
  [target.orgId,id,target.userId,next,row.draft_revision,profile!.revision,value.title,value.description,value.currency,value.price_cents,
    value.language,value.format,value.capacity,value.available_from,value.data]);
  await client.query(`UPDATE mentor_offers SET published_version=$4,status='published',revision=revision+1,updated_at=clock_timestamp()
    WHERE org_id=$1 AND mentor_id=$2 AND id=$3`,[target.orgId,target.userId,id,next]);
  await audit(client,actor,'published',await offerRow(client,target,id));return readOwnOffer(client,target,id);
}
export async function transitionOwnOffer(client:PoolClient,actor:AuthIdentity,target:MentorTarget,id:string,
  action:'pause'|'resume'|'archive',input:{expectedRevision:number;policyVersion?:string}) {
  const row=await offerRow(client,target,id,true);requireEditable(row,input.expectedRevision);
  const profile=await approvedProfile(client,target);requireApproval(target,profile);
  if(action==='pause'&&row.status!=='published') throw new MentorOfferError(409,'Somente uma oferta publicada pode ser pausada.');
  if(action==='resume') {
    if(row.status!=='paused') throw new MentorOfferError(409,'Somente uma oferta pausada pode ser retomada.');
    const version=(await publishedVersions(client,target,[row])).get(id);
    if(!version) throw new MentorOfferError(409,'A versão publicada está indisponível.');
    const policy=getOfferPolicy(row.service_type);
    if(input.policyVersion!==policy.version||version.document.policyVersion!==policy.version) throw new MentorOfferError(409,'Revise e publique as condições atualizadas antes de retomar.');
    const issues=compatibility(version.document,profile);if(issues.length) throw new MentorOfferError(409,issues[0].message);
  }
  const state=action==='pause'?'paused':action==='resume'?'published':'archived';
  await client.query(`UPDATE mentor_offers SET status=$4,revision=revision+1,updated_at=clock_timestamp()
    WHERE org_id=$1 AND mentor_id=$2 AND id=$3`,[target.orgId,target.userId,id,state]);
  await audit(client,actor,action==='pause'?'paused':action==='resume'?'resumed':'archived',await offerRow(client,target,id));
  return readOwnOffer(client,target,id);
}
export async function listOwnOfferVersions(query:EducationQuery,target:MentorTarget,id:string,input:{page:number;pageSize:number}) {
  await offerRow(query,target,id);
  const rows=(await query.query<VersionRow>(`SELECT ${versionColumns} FROM mentor_offer_versions v
    JOIN mentor_offers o ON o.id=v.offer_id AND o.org_id=v.org_id AND o.mentor_id=v.mentor_id
    WHERE o.org_id=$1 AND o.mentor_id=$2 AND o.id=$3 ORDER BY v.version DESC LIMIT $4 OFFSET $5`,
  [target.orgId,target.userId,id,input.pageSize+1,(input.page-1)*input.pageSize])).rows;
  return {versions:rows.slice(0,input.pageSize).map(versionView).filter((value):value is OwnOfferVersion=>value!==null),
    page:input.page,pageSize:input.pageSize,hasMore:rows.length>input.pageSize};
}
