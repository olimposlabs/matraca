import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { MarketplaceCurationState } from './marketplace-curation-contract.js';
import { marketplaceCurationAllowsSql,marketplaceCurationState,readMarketplaceCurationState,readMarketplaceCurationStates } from './marketplace-curation-state.js';
import type { AuthIdentity } from './auth.js';
import type { EducationQuery } from './permissions.js';
import type { MarketplaceService } from './marketplace-access.js';
import type { RequestStatus } from './marketplace-access-scope.js';
import { professionalProfileSchema } from './mentor-profiles.js';
import { normalizeRequestDraft,publicRequestSummary,readPublicRequestSummary,requestPublicationIssues,
  MarketplaceRequestError,REQUEST_LIMITS,type RequestDraft,type PublicRequestSummary,type RequestIssue } from './marketplace-request-schema.js';
import { boardHasLiveSelection,readRequestSelection,readRequestSelections,reconcileRequestSelection,type MarketplaceSelection } from './marketplace-selection-state.js';

export interface OwnRequest {
  id:string;serviceType:MarketplaceService;status:RequestStatus;effectiveStatus:RequestStatus;revision:number;draftRevision:number;draft:RequestDraft;
  published:{version:number;summary:PublicRequestSummary;publicationDays:number;createdAt:string}|null;
  expiresAt:string|null;contentExpiresAt:string;serverNow:string;pendingChanges:boolean;selection:MarketplaceSelection|null;curation:MarketplaceCurationState;
}
export interface OwnRequestSummary {id:string;title:string;serviceType:MarketplaceService;status:RequestStatus;effectiveStatus:RequestStatus;
  revision:number;publishedVersion:number|null;expiresAt:string|null;updatedAt:string;pendingChanges:boolean;curation:MarketplaceCurationState}
export interface BoardRequest {id:string;version:number;serviceType:MarketplaceService;summary:PublicRequestSummary;publishedAt:string;expiresAt:string;serverNow:string}
export interface RequestPreview {requestId:string;expectedRevision:number;publishable:boolean;issues:RequestIssue[];summary:PublicRequestSummary|null;
  publicationDays:number;proposedExpiresAt:string;contentExpiresAt:string;serverNow:string}
export type RequestPage={page:number;pageSize:number};
export type BoardFilters=RequestPage&{serviceType?:MarketplaceService;language?:string;format?:'online'|'in_person';q?:string};
interface RequestRow {id:string;service_type:MarketplaceService;status:RequestStatus;revision:number;draft_revision:number;draft:unknown;
  published_version:number|null;expires_at:Date|null;created_at:Date;updated_at:Date;server_now:Date;content_expires_at:Date;
  summary:unknown;publication_days:number|null;published_at:Date|null}
const columns=`r.id,r.service_type,r.status,r.revision,r.draft_revision,r.draft,r.published_version,r.expires_at,r.created_at,r.updated_at,
  clock_timestamp() AS server_now,r.created_at+interval '365 days' AS content_expires_at,v.summary,v.publication_days,v.created_at AS published_at`;
const join=`FROM marketplace_requests r LEFT JOIN marketplace_request_versions v
  ON(v.org_id,v.request_id,v.version)=(r.org_id,r.id,r.published_version)`;
const missing=()=>new MarketplaceRequestError(404,'Pedido não encontrado.');
const conflict=()=>new MarketplaceRequestError(409,'Este pedido mudou. Recarregue antes de continuar.');
const hash=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const different=(draft:RequestDraft,row:RequestRow)=>{
  const summary=readPublicRequestSummary(row.summary);
  return !summary||JSON.stringify(publicRequestSummary(draft))!==JSON.stringify(summary)||draft.publicationDays!==row.publication_days;
};
function effective(row:RequestRow,selection:MarketplaceSelection|null):RequestStatus {
  if(row.status==='draft'||row.status==='cancelled'||row.status==='contracted') return row.status;
  if(!row.expires_at||row.expires_at<=row.server_now||row.content_expires_at<=row.server_now) return 'expired';
  if(row.status==='selection_reserved'&&selection?.status!=='reserved') return 'open';
  return row.status;
}
async function rowFor(query:EducationQuery,actor:AuthIdentity,id:string,lock=false) {
  if(lock) await query.query('SELECT id FROM marketplace_requests WHERE id=$1 AND org_id=$2 AND client_id=$3 FOR UPDATE',[id,actor.org.id,actor.user.id]);
  const row=(await query.query<RequestRow>(`SELECT ${columns} ${join} WHERE r.id=$1 AND r.org_id=$2 AND r.client_id=$3
    AND r.created_at>clock_timestamp()-interval '365 days'`,[id,actor.org.id,actor.user.id])).rows[0];
  if(!row) throw missing();return row;
}
function ownView(row:RequestRow,selection:MarketplaceSelection|null,curation:MarketplaceCurationState):OwnRequest {
  const draft=normalizeRequestDraft(row.draft),summary=readPublicRequestSummary(row.summary);
  return {id:row.id,serviceType:row.service_type,status:row.status,effectiveStatus:effective(row,selection),revision:row.revision,
    draftRevision:row.draft_revision,draft,published:row.published_version&&summary&&row.published_at&&row.publication_days
      ?{version:row.published_version,summary,publicationDays:row.publication_days,createdAt:row.published_at.toISOString()}:null,
    expiresAt:row.expires_at?.toISOString()??null,contentExpiresAt:row.content_expires_at.toISOString(),serverNow:row.server_now.toISOString(),
    pendingChanges:different(draft,row),selection,curation};
}
export async function readOwnRequest(query:EducationQuery,actor:AuthIdentity,id:string):Promise<OwnRequest> {
  const row=await rowFor(query,actor,id);
  return ownView(row,await readRequestSelection(query,actor.org.id,id),await readMarketplaceCurationState(query,actor.org.id,'request',id));
}
export async function listOwnRequests(query:EducationQuery,actor:AuthIdentity,input:RequestPage) {
  const rows=(await query.query<RequestRow>(`SELECT ${columns} ${join} WHERE r.org_id=$1 AND r.client_id=$2
    AND r.created_at>clock_timestamp()-interval '365 days' ORDER BY r.updated_at DESC,r.id LIMIT $3 OFFSET $4`,
  [actor.org.id,actor.user.id,input.pageSize+1,(input.page-1)*input.pageSize])).rows;
  const selected=rows.slice(0,input.pageSize),selections=await readRequestSelections(query,actor.org.id,selected.map(row=>row.id));
  const curation=await readMarketplaceCurationStates(query,actor.org.id,'request',selected.map(row=>row.id));
  const requests:OwnRequestSummary[]=selected.map(row=>({id:row.id,title:normalizeRequestDraft(row.draft).title,serviceType:row.service_type,
    status:row.status,effectiveStatus:effective(row,selections.get(row.id)??null),revision:row.revision,publishedVersion:row.published_version,
    expiresAt:row.expires_at?.toISOString()??null,updatedAt:row.updated_at.toISOString(),pendingChanges:different(normalizeRequestDraft(row.draft),row),
    curation:curation.get(row.id)??marketplaceCurationState()}));
  return {requests,...input,hasMore:rows.length>input.pageSize};
}
async function event(client:PoolClient,actor:AuthIdentity,id:string,action:string,revision:number) {
  await client.query(`INSERT INTO audit_events(org_id,actor_user_id,event_type,metadata) VALUES($1,$2,$3,$4)`,
    [actor.org.id,actor.user.id,`marketplace_request_${action}`,{requestId:id,revision}]);
}
export async function createOwnRequest(client:PoolClient,actor:AuthIdentity,input:{clientKey:string;draft:RequestDraft}) {
  const draft=normalizeRequestDraft(input.draft),fingerprint=hash(draft);
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,42))',[`${actor.org.id}:${actor.user.id}`]);
  const prior=(await client.query<{id:string;fingerprint:string}>(
    'SELECT id,fingerprint FROM marketplace_requests WHERE org_id=$1 AND client_id=$2 AND client_key=$3',
    [actor.org.id,actor.user.id,input.clientKey])).rows[0];
  if(prior) {if(prior.fingerprint!==fingerprint) throw conflict();return {created:false,request:await readOwnRequest(client,actor,prior.id)};}
  const count=(await client.query<{total:number}>(`SELECT count(*)::int AS total FROM marketplace_requests
    WHERE org_id=$1 AND client_id=$2 AND status NOT IN('cancelled','contracted') AND created_at>clock_timestamp()-interval '365 days'`,[actor.org.id,actor.user.id])).rows[0].total;
  if(count>=REQUEST_LIMITS.maxRequests) throw new MarketplaceRequestError(409,'Cancele um pedido anterior antes de criar outro.');
  const id=(await client.query<{id:string}>(`INSERT INTO marketplace_requests(org_id,client_id,service_type,draft,client_key,fingerprint)
    VALUES($1,$2,$3,$4,$5,$6) RETURNING id`,[actor.org.id,actor.user.id,draft.serviceType,draft,input.clientKey,fingerprint])).rows[0].id;
  await event(client,actor,id,'created',1);return {created:true,request:await readOwnRequest(client,actor,id)};
}
async function commandRow(client:PoolClient,actor:AuthIdentity,id:string,expectedRevision:number) {
  let row=await rowFor(client,actor,id,true);if(row.revision!==expectedRevision) throw conflict();
  if(await reconcileRequestSelection(client,actor.org.id,id)) row=await rowFor(client,actor,id);
  if(row.status==='cancelled') throw new MarketplaceRequestError(409,'O pedido foi cancelado.');
  if(row.status==='contracted') throw new MarketplaceRequestError(409,'Este pedido já originou uma contratação.');
  const selection=await readRequestSelection(client,actor.org.id,id);
  if(effective(row,selection)==='selection_reserved') throw new MarketplaceRequestError(409,'Libere a seleção antes de alterar o pedido.');
  return row;
}
export async function saveOwnRequest(client:PoolClient,actor:AuthIdentity,id:string,input:{expectedRevision:number;draft:RequestDraft}) {
  const row=await commandRow(client,actor,id,input.expectedRevision),draft=normalizeRequestDraft(input.draft);
  if(draft.serviceType!==row.service_type) throw new MarketplaceRequestError(400,'O tipo de serviço não pode mudar.');
  if(JSON.stringify(normalizeRequestDraft(row.draft))===JSON.stringify(draft)) return readOwnRequest(client,actor,id);
  await client.query(`UPDATE marketplace_requests SET draft=$2,revision=revision+1,draft_revision=draft_revision+1,updated_at=clock_timestamp() WHERE id=$1`,[id,draft]);
  await event(client,actor,id,'saved',row.revision+1);return readOwnRequest(client,actor,id);
}
export async function previewOwnRequest(query:EducationQuery,actor:AuthIdentity,id:string):Promise<RequestPreview> {
  const own=await readOwnRequest(query,actor,id),draft=own.draft,issues=requestPublicationIssues(draft);
  if(['cancelled','selection_reserved','contracted'].includes(own.effectiveStatus)) issues.push({path:'status',message:'O estado atual impede a publicação.'});
  return {requestId:id,expectedRevision:own.revision,publishable:!issues.length,issues,summary:issues.length?null:publicRequestSummary(draft),
    publicationDays:draft.publicationDays,proposedExpiresAt:own.effectiveStatus==='open'&&!own.pendingChanges&&own.expiresAt?own.expiresAt
      :new Date(Math.min(new Date(own.serverNow).getTime()+draft.publicationDays*86400000,new Date(own.contentExpiresAt).getTime())).toISOString(),
    contentExpiresAt:own.contentExpiresAt,serverNow:own.serverNow};
}
export async function publishOwnRequest(client:PoolClient,actor:AuthIdentity,id:string,input:{expectedRevision:number;previewConfirmed:true}) {
  const row=await commandRow(client,actor,id,input.expectedRevision),draft=normalizeRequestDraft(row.draft);
  if(requestPublicationIssues(draft).length) throw new MarketplaceRequestError(400,'Revise os campos do resumo antes de publicar.');
  const state=effective(row,await readRequestSelection(client,actor.org.id,id));
  if(state==='open'&&!different(draft,row)) return readOwnRequest(client,actor,id);
  const version=(row.published_version??0)+1;
  await client.query(`INSERT INTO marketplace_request_versions(org_id,request_id,client_id,version,source_draft_revision,summary,publication_days)
    VALUES($1,$2,$3,$4,$5,$6,$7)`,[actor.org.id,id,actor.user.id,version,row.draft_revision,publicRequestSummary(draft),draft.publicationDays]);
  await client.query(`UPDATE marketplace_requests SET status='open',published_version=$2,expires_at=least(clock_timestamp()+$3*interval '1 day',created_at+interval '365 days'),
    revision=revision+1,updated_at=clock_timestamp() WHERE id=$1`,[id,version,draft.publicationDays]);
  await event(client,actor,id,'published',row.revision+1);return readOwnRequest(client,actor,id);
}
export async function transitionOwnRequest(client:PoolClient,actor:AuthIdentity,id:string,action:'pause'|'resume'|'cancel',expectedRevision:number) {
  const row=await commandRow(client,actor,id,expectedRevision),state=effective(row,await readRequestSelection(client,actor.org.id,id));
  const next=action==='cancel'?'cancelled':action==='pause'?'paused':'open';
  if(state===next) return readOwnRequest(client,actor,id);
  if(action==='pause'&&state!=='open'||action==='resume'&&state!=='paused') throw new MarketplaceRequestError(409,'Ação indisponível no estado atual do pedido.');
  await client.query('UPDATE marketplace_requests SET status=$2,revision=revision+1,updated_at=clock_timestamp() WHERE id=$1',[id,next]);
  await event(client,actor,id,action,row.revision+1);return readOwnRequest(client,actor,id);
}
export async function listOwnRequestVersions(query:EducationQuery,actor:AuthIdentity,id:string,input:RequestPage) {
  await rowFor(query,actor,id);
  const rows=(await query.query<{version:number;summary:unknown;publication_days:number;created_at:Date}>(`SELECT version,summary,publication_days,created_at
    FROM marketplace_request_versions WHERE org_id=$1 AND request_id=$2 AND client_id=$3 ORDER BY version DESC LIMIT $4 OFFSET $5`,
  [actor.org.id,id,actor.user.id,input.pageSize+1,(input.page-1)*input.pageSize])).rows;
  return {versions:rows.slice(0,input.pageSize).map(row=>({version:row.version,summary:readPublicRequestSummary(row.summary),publicationDays:row.publication_days,
    createdAt:row.created_at.toISOString()})),...input,hasMore:rows.length>input.pageSize};
}
export async function requireBoardMentor(client:PoolClient,actor:AuthIdentity) {
  const application=(await client.query<{status:string}>('SELECT status FROM mentor_applications WHERE org_id=$1 AND user_id=$2 FOR SHARE',[actor.org.id,actor.user.id])).rows[0];
  const profile=(await client.query<{published:unknown}>('SELECT published FROM mentor_profiles WHERE org_id=$1 AND user_id=$2',[actor.org.id,actor.user.id])).rows[0];
  if(application?.status!=='approved'||!professionalProfileSchema.safeParse(profile?.published).success) throw new MarketplaceRequestError(403,'O mural exige perfil profissional aprovado.');
}
export async function listBoardRequests(client:PoolClient,actor:AuthIdentity,input:BoardFilters,id?:string) {
  await requireBoardMentor(client,actor);
  const q=input.q?.normalize('NFC').trim().replace(/[\\%_]/g,'\\$&')??null;
  const rows=(await client.query<{id:string;service_type:MarketplaceService;published_version:number;summary:unknown;published_at:Date;expires_at:Date;server_now:Date;status:RequestStatus}>(
    `SELECT r.id,r.service_type,r.published_version,v.summary,v.created_at AS published_at,r.expires_at,clock_timestamp() AS server_now,r.status
     FROM marketplace_requests r JOIN marketplace_request_versions v ON(v.org_id,v.request_id,v.version)=(r.org_id,r.id,r.published_version)
     JOIN users c ON(c.id,c.org_id)=(r.client_id,r.org_id)
     WHERE r.org_id=$1 AND r.client_id<>$2 AND r.status IN('open','selection_reserved') AND r.expires_at>clock_timestamp()
       AND ${marketplaceCurationAllowsSql('request','r.org_id','r.id')}
       AND (r.status='open' OR NOT ${boardHasLiveSelection})
       AND r.created_at>clock_timestamp()-interval '365 days' AND c.status='active' AND c.archived_at IS NULL
       AND c.privacy_erasure_started_at IS NULL AND 'student'=ANY(c.roles)
       AND NOT EXISTS(SELECT 1 FROM marketplace_blocks b WHERE b.org_id=r.org_id AND b.active
         AND ((b.blocker_id,b.blocked_id)=(r.client_id,$2) OR(b.blocker_id,b.blocked_id)=($2,r.client_id)))
       AND($3::uuid IS NULL OR r.id=$3) AND($4::text IS NULL OR r.service_type=$4)
       AND($5::text IS NULL OR lower(v.summary->>'language')=lower($5)) AND($6::text IS NULL OR v.summary->>'format'=$6)
       AND($7::text IS NULL OR ((v.summary->>'title')||' '||(v.summary->>'objective')) ILIKE '%'||$7||'%' ESCAPE '\\')
     ORDER BY v.created_at DESC,r.id LIMIT $8 OFFSET $9`,[actor.org.id,actor.user.id,id??null,input.serviceType??null,input.language?.normalize('NFC').trim()??null,
      input.format??null,q,input.pageSize+1,(input.page-1)*input.pageSize])).rows;
  const requests:BoardRequest[]=rows.slice(0,input.pageSize).flatMap(row=>{
    const summary=readPublicRequestSummary(row.summary);if(!summary) return [];
    return [{id:row.id,version:row.published_version,serviceType:row.service_type,summary,publishedAt:row.published_at.toISOString(),expiresAt:row.expires_at.toISOString(),serverNow:row.server_now.toISOString()}];
  });
  if(id&&!requests.length) throw missing();return {requests,page:input.page,pageSize:input.pageSize,hasMore:rows.length>input.pageSize};
}
