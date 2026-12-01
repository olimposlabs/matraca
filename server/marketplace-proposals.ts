import { createHash, randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { marketplaceCurationAllowsSql } from './marketplace-curation-state.js';
import type { AuthIdentity } from './auth.js';
import type { MarketplacePairScope } from './marketplace-access-scope.js';
import { readPublicRequestSummary } from './marketplace-request-schema.js';
import {
  readRequestSelection, readRequestSelections, reconcileRequestSelection, type MarketplaceSelection,
} from './marketplace-selection-state.js';
import type { MarketplaceService } from './marketplace-access.js';
import { buildPublishedOfferDocument, getOfferPolicy } from './mentor-offer-policy.js';
import {
  normalizeOfferLanguage, offerProfileCompatibilityIssues, publishedOfferDocumentSchema, type OfferDraft, type PublishedOfferDocument,
} from './mentor-offer-schema.js';
import { publicMentorFromSnapshot } from './mentor-profiles.js';

export type ProposalStatus = 'submitted' | 'withdrawn' | 'expired' | 'outdated' | 'selected' | 'accepted' | 'not_selected';
export type ProposalViewer = 'client' | 'mentor';
export interface MarketplaceProposal {
  id: string;
  requestId: string;
  requestTitle: string | null;
  requestVersion: number;
  revision: number;
  version: number;
  status: ProposalStatus;
  validUntil: string;
  document: PublishedOfferDocument;
  mentor: { mentorId: string; displayName: string; avatarUrl: string | null };
  selection: MarketplaceSelection | null;
  canRevise: boolean;
  canWithdraw: boolean;
  eligibleForSelection: boolean;
  unavailableReason: string | null;
  viewer: ProposalViewer;
  serverNow: string;
}
export interface ProposalPreview {
  document: PublishedOfferDocument;
  policyVersion: string;
  requestVersion: number;
  validForHours: number;
  serverNow: string;
}
export interface ProposalPage {
  proposals: MarketplaceProposal[];
  page: number;
  pageSize: number;
  hasMore: boolean;
}

export class MarketplaceProposalError extends Error {
  constructor(public readonly statusCode: 400 | 403 | 404 | 409, message: string) { super(message); }
}
const missing = () => new MarketplaceProposalError(404, 'Proposta ou pedido indisponível.');
const conflict = () => new MarketplaceProposalError(409, 'O pedido ou a proposta mudou. Recarregue antes de continuar.');

export type ProposalTerms = { expectedRequestVersion: number; draft: OfferDraft; validForHours: number };
type SendTerms = ProposalTerms & { policyVersion: string };
type ProposalIdentity = { id: string; revision: number; status: 'submitted' | 'withdrawn'; current_version: number };
type RequestRow = {
  id: string; status: string; revision: number; service_type: MarketplaceService;
  published_version: number | null; expires_at: Date | null; request_summary: unknown; server_now: Date;
};

export async function currentProposalRequest(client: PoolClient, scope: MarketplacePairScope) {
  const row = (await client.query<RequestRow>(`
    SELECT r.id,r.status,r.revision,r.service_type,r.published_version,r.expires_at,v.summary AS request_summary,
      clock_timestamp() AS server_now
    FROM marketplace_requests r LEFT JOIN marketplace_request_versions v
      ON (v.org_id,v.request_id,v.client_id,v.version)=(r.org_id,r.id,r.client_id,r.published_version)
    WHERE (r.org_id,r.id,r.client_id)=($1,$2,$3) AND r.created_at>clock_timestamp()-interval '365 days'
      AND ${marketplaceCurationAllowsSql('profile','r.org_id','$4')}
      AND ${marketplaceCurationAllowsSql('request','r.org_id','r.id')}`,
  [scope.orgId, scope.requestId, scope.clientId, scope.mentorId])).rows[0];
  if (!row || !scope.contentAvailable) throw missing();
  return row;
}

function requireMentor(scope: MarketplacePairScope) {
  if (scope.actorSide !== 'mentor' || scope.mentorId === scope.clientId || !scope.mentorApproved || !scope.mentorProfile) {
    throw new MarketplaceProposalError(403, 'A proposta exige um mentor aprovado no Matraca.');
  }
  return scope.mentorProfile;
}

function writableRequest(row: RequestRow, scope: MarketplacePairScope, expectedVersion: number) {
  if (row.published_version !== expectedVersion) throw conflict();
  if (scope.blocked || !scope.clientActive || row.status !== 'open' || !row.expires_at || row.expires_at <= row.server_now) {
    throw new MarketplaceProposalError(409, 'Este pedido não está disponível para receber proposta.');
  }
}

function proposalDocument(scope: MarketplacePairScope, row: RequestRow, terms: SendTerms) {
  const profile = requireMentor(scope);
  writableRequest(row, scope, terms.expectedRequestVersion);
  if (terms.draft.serviceType !== row.service_type) throw new MarketplaceProposalError(400, 'Use o tipo de serviço do pedido.');
  const document = buildPublishedOfferDocument(terms.draft, terms.policyVersion);
  const requested = readPublicRequestSummary(row.request_summary);
  if (!requested) throw missing();
  if (normalizeOfferLanguage(requested.language) !== normalizeOfferLanguage(document.language) || requested.format !== document.format) {
    throw new MarketplaceProposalError(400, 'Use o idioma e o formato publicados no pedido.');
  }
  const issues = offerProfileCompatibilityIssues(document, profile);
  if (issues.length) throw new MarketplaceProposalError(400, issues[0].message);
  return document;
}

export async function previewMarketplaceProposal(client: PoolClient, scope: MarketplacePairScope, terms: ProposalTerms): Promise<ProposalPreview> {
  const row = await currentProposalRequest(client, scope);
  if (row.status === 'selection_reserved') {
    const current = await readRequestSelection(client, scope.orgId, scope.requestId);
    if (current && current.status !== 'reserved') row.status = 'open';
  }
  const { version: policyVersion } = getOfferPolicy(row.service_type);
  const document = proposalDocument(scope, row, { ...terms, policyVersion });
  return { document, policyVersion, requestVersion: terms.expectedRequestVersion,
    validForHours: terms.validForHours, serverNow: row.server_now.toISOString() };
}

async function writeVersion(client: PoolClient, scope: MarketplacePairScope, request: RequestRow, id: string,
  version: number, document: PublishedOfferDocument, hours: number) {
  const result = await client.query(`
    INSERT INTO marketplace_proposal_versions(org_id,proposal_id,request_id,client_id,mentor_id,version,request_version,document,created_at,valid_until)
    SELECT $1,$2,$3,$4,$5,$6,$7,$8,t.at,least($9::timestamptz,t.at+make_interval(hours=>$10))
    FROM (SELECT clock_timestamp() at) t WHERE $9::timestamptz>t.at`,
  [scope.orgId, id, scope.requestId, scope.clientId, scope.mentorId, version, request.published_version, document, request.expires_at, hours]);
  if (!result.rowCount) throw conflict();
}

export async function sendMarketplaceProposal(client: PoolClient, scope: MarketplacePairScope, terms: SendTerms & { clientKey: string }) {
  requireMentor(scope);
  if (!scope.contentAvailable) throw missing();
  const fingerprint = createHash('sha256').update(JSON.stringify({
    requestId: scope.requestId, requestVersion: terms.expectedRequestVersion, draft: terms.draft,
    policyVersion: terms.policyVersion, hours: terms.validForHours,
  })).digest('hex');
  const existing = (await client.query<{ id: string; request_id: string; client_key: string; fingerprint: string }>(`
    SELECT id,request_id,client_key,fingerprint FROM marketplace_proposals
    WHERE org_id=$1 AND mentor_id=$3 AND (request_id=$2 OR client_key=$4)
    ORDER BY (client_key=$4) DESC LIMIT 1`,
  [scope.orgId, scope.requestId, scope.mentorId, terms.clientKey])).rows[0];
  if (existing) {
    if (existing.request_id === scope.requestId && existing.client_key === terms.clientKey && existing.fingerprint === fingerprint) {
      return { created: false, proposal: await readMarketplaceProposal(client, scope, existing.id) };
    }
    throw new MarketplaceProposalError(409, 'Este envio já foi usado ou já existe uma proposta para o pedido.');
  }
  await reconcileRequestSelection(client, scope.orgId, scope.requestId);
  const request = await currentProposalRequest(client, scope);
  const document = proposalDocument(scope, request, terms);
  const id = randomUUID();
  const claim = await client.query(`
    INSERT INTO marketplace_proposals(id,org_id,request_id,client_id,mentor_id,client_key,fingerprint,current_version)
    VALUES($1,$2,$3,$4,$5,$6,$7,1) ON CONFLICT DO NOTHING`,
  [id, scope.orgId, scope.requestId, scope.clientId, scope.mentorId, terms.clientKey, fingerprint]);
  if (!claim.rowCount) throw new MarketplaceProposalError(409, 'Este envio já foi usado ou já existe uma proposta para o pedido.');
  await writeVersion(client, scope, request, id, 1, document, terms.validForHours);
  return { created: true, proposal: await readMarketplaceProposal(client, scope, id) };
}

function expectProposal(scope: MarketplacePairScope, expectedRevision: number): ProposalIdentity {
  requireMentor(scope);
  if (!scope.contentAvailable || !scope.proposal) throw missing();
  const proposal = scope.proposal;
  if (proposal.revision !== expectedRevision) throw conflict();
  return { id: proposal.id, status: proposal.status, revision: proposal.revision, current_version: proposal.currentVersion };
}

export async function reviseMarketplaceProposal(client: PoolClient, scope: MarketplacePairScope, terms: SendTerms & { expectedRevision: number }) {
  const proposal = expectProposal(scope, terms.expectedRevision);
  await reconcileRequestSelection(client, scope.orgId, scope.requestId);
  const request = await currentProposalRequest(client, scope);
  const document = proposalDocument(scope, request, terms);
  const version = proposal.current_version + 1;
  await writeVersion(client, scope, request, proposal.id, version, document, terms.validForHours);
  await client.query(`UPDATE marketplace_proposals SET
    status='submitted',revision=revision+1,current_version=$3,updated_at=clock_timestamp() WHERE org_id=$1 AND id=$2`,
  [scope.orgId, proposal.id, version]);
  return readMarketplaceProposal(client, scope, proposal.id);
}

export async function withdrawMarketplaceProposal(client: PoolClient, scope: MarketplacePairScope, expectedRevision: number) {
  const proposal = expectProposal(scope, expectedRevision);
  if (scope.request.status === 'contracted') {
    throw new MarketplaceProposalError(409, 'O pedido já originou uma contratação.');
  }
  await reconcileRequestSelection(client, scope.orgId, scope.requestId);
  const selection = await readRequestSelection(client, scope.orgId, scope.requestId);
  if (selection?.status === 'reserved' && selection.proposalId === proposal.id) {
    throw new MarketplaceProposalError(409, 'A proposta está reservada pelo cliente.');
  }
  if (proposal.status !== 'withdrawn') {
    await client.query(`UPDATE marketplace_proposals SET status='withdrawn',revision=revision+1,updated_at=clock_timestamp()
      WHERE org_id=$1 AND id=$2`, [scope.orgId, proposal.id]);
  }
  return readMarketplaceProposal(client, scope, proposal.id);
}

type ProposalReadRow = {
  id: string; request_id: string; client_id: string; mentor_id: string; revision: number;
  status: 'submitted' | 'withdrawn'; version: number; request_version: number; valid_until: Date;
  document: unknown; request_status: string; request_expires_at: Date | null; request_version_now: number | null;
  request_title: string | null; professional: unknown; avatar_available: boolean; mentor_eligible: boolean;
  client_active: boolean; blocked: boolean; curation_available: boolean; server_now: Date;
};

async function proposalRows(client: PoolClient, orgId: string, filter: {
  clientId?: string; mentorId?: string; requestId?: string; proposalId?: string; limit: number; offset?: number;
}) {
  return (await client.query<ProposalReadRow>(`
    SELECT p.id,p.request_id,p.client_id,p.mentor_id,p.revision,p.status,v.version,v.request_version,v.valid_until,v.document,
      r.status AS request_status,r.expires_at AS request_expires_at,r.published_version AS request_version_now,
      rv.summary->>'title' AS request_title,profile.published AS professional,clock_timestamp() AS server_now,
      EXISTS(SELECT 1 FROM mentor_assets a WHERE (a.org_id,a.user_id,a.id)=(p.org_id,p.mentor_id,profile.published_avatar_asset_id)
        AND a.kind='avatar' AND a.retired_at IS NULL AND a.removed_at IS NULL) AND cur.profile_visible AS avatar_available,
      cur.profile_visible AND ${marketplaceCurationAllowsSql('request','r.org_id','r.id')} AS curation_available,
      COALESCE(app.status='approved' AND m.status='active' AND m.archived_at IS NULL AND 'mentor'=ANY(m.roles),false) AS mentor_eligible,
      c.status='active' AND c.archived_at IS NULL AND 'student'=ANY(c.roles) AS client_active,
      EXISTS(SELECT 1 FROM marketplace_blocks b WHERE b.org_id=p.org_id AND b.active
        AND ((b.blocker_id,b.blocked_id)=(p.client_id,p.mentor_id) OR (b.blocker_id,b.blocked_id)=(p.mentor_id,p.client_id))) AS blocked
    FROM marketplace_proposals p
    JOIN marketplace_proposal_versions v ON (v.org_id,v.proposal_id,v.version)=(p.org_id,p.id,p.current_version)
    JOIN marketplace_requests r ON (r.org_id,r.id,r.client_id)=(p.org_id,p.request_id,p.client_id)
    JOIN marketplace_request_versions rv ON (rv.org_id,rv.request_id,rv.client_id,rv.version)=(p.org_id,p.request_id,p.client_id,v.request_version)
    JOIN users c ON (c.org_id,c.id)=(p.org_id,p.client_id)
    JOIN users m ON (m.org_id,m.id)=(p.org_id,p.mentor_id)
    LEFT JOIN mentor_applications app ON (app.org_id,app.user_id)=(p.org_id,p.mentor_id)
    LEFT JOIN mentor_profiles profile ON (profile.org_id,profile.user_id)=(p.org_id,p.mentor_id)
    CROSS JOIN LATERAL (SELECT ${marketplaceCurationAllowsSql('profile','p.org_id','p.mentor_id')} AS profile_visible) cur
    WHERE p.org_id=$1 AND c.privacy_erasure_started_at IS NULL AND m.privacy_erasure_started_at IS NULL
      AND r.created_at>clock_timestamp()-interval '365 days'
      AND ($2::uuid IS NULL OR p.client_id=$2) AND ($3::uuid IS NULL OR p.mentor_id=$3)
      AND ($4::uuid IS NULL OR p.request_id=$4) AND ($5::uuid IS NULL OR p.id=$5)
    ORDER BY p.updated_at DESC,p.id LIMIT $6 OFFSET $7`,
  [orgId, filter.clientId ?? null, filter.mentorId ?? null, filter.requestId ?? null, filter.proposalId ?? null,
    filter.limit, filter.offset ?? 0])).rows;
}

function proposalView(row: ProposalReadRow, viewer: ProposalViewer, selection: MarketplaceSelection | null): MarketplaceProposal | null {
  const source = publishedOfferDocumentSchema.safeParse(row.document);
  if (!source.success) return null;
  const mentor = row.mentor_eligible ? publicMentorFromSnapshot(row.mentor_id, row.professional, row.avatar_available) : null;
  const held = selection?.status === 'reserved';
  const selected = held && selection.proposalId === row.id && selection.proposalVersion === row.version;
  const contracted = row.request_status === 'contracted';
  const accepted = contracted && selection?.status === 'converted'
    && selection.proposalId === row.id && selection.proposalVersion === row.version;
  const expired = !row.request_expires_at || row.request_expires_at <= row.server_now || row.valid_until <= row.server_now;
  const outdated = row.request_version !== row.request_version_now;
  const status: ProposalStatus = accepted ? 'accepted' : row.status === 'withdrawn' ? 'withdrawn' :
    contracted ? 'not_selected' : selected ? 'selected' : expired ? 'expired' : outdated ? 'outdated' : 'submitted';
  const open = row.request_status === 'open' || row.request_status === 'selection_reserved' && !held;
  const available = !!mentor && row.client_active && !row.blocked && row.curation_available;
  const compatible = !!mentor && offerProfileCompatibilityIssues(source.data, mentor).length === 0;
  const eligible = status === 'submitted' && open && available && compatible && !held;
  const reason = accepted ? 'A proposta deu origem a um pedido de serviço.' :
    status === 'not_selected' ? 'O pedido recebeu outra proposta.' :
    status === 'outdated' ? 'A proposta responde a uma versão anterior do pedido.' :
    status === 'expired' ? 'O prazo da proposta ou do pedido terminou.' :
    status === 'withdrawn' ? 'A proposta foi retirada.' :
    selected ? 'Esta versão está reservada.' : held ? 'O pedido tem uma seleção temporária.' :
    !eligible ? 'A proposta está indisponível neste momento.' : null;
  return {
    id: row.id, requestId: row.request_id, requestVersion: row.request_version, revision: row.revision,
    version: row.version, document: source.data, validUntil: row.valid_until.toISOString(),
    requestTitle: viewer === 'mentor' && !mentor ? null : row.request_title,
    mentor: { mentorId: row.mentor_id, displayName: mentor?.displayName ?? 'Mentor indisponível', avatarUrl: mentor?.avatarUrl ?? null },
    status, selection: selection?.proposalId === row.id ? selection : null,
    canRevise: viewer === 'mentor' && available && open && !held && !!row.request_expires_at && row.request_expires_at > row.server_now,
    canWithdraw: viewer === 'mentor' && !!mentor && row.status === 'submitted' && !selected && !contracted,
    eligibleForSelection: viewer === 'client' && eligible, unavailableReason: reason, viewer,
    serverNow: row.server_now.toISOString(),
  };
}

export async function readMarketplaceProposal(client: PoolClient, scope: MarketplacePairScope, id = scope.proposalId) {
  if (!scope.contentAvailable || !id) throw missing();
  const rows = await proposalRows(client, scope.orgId, {
    proposalId: id, requestId: scope.requestId, clientId: scope.clientId, mentorId: scope.mentorId, limit: 1,
  });
  if (!rows.length) throw missing();
  const selection = await readRequestSelection(client, scope.orgId, scope.requestId);
  const result = proposalView(rows[0], scope.actorSide, selection);
  if (!result) throw missing();
  return result;
}

export async function listMarketplaceProposals(client: PoolClient, actor: AuthIdentity, viewer: ProposalViewer,
  input: { requestId?: string; page: number; pageSize: number }): Promise<ProposalPage> {
  if (viewer === 'client') {
    const owner = await client.query(`SELECT 1 FROM marketplace_requests WHERE org_id=$1 AND id=$2 AND client_id=$3
      AND created_at>clock_timestamp()-interval '365 days'`, [actor.org.id, input.requestId, actor.user.id]);
    if (!owner.rowCount) throw missing();
  }
  const rows = await proposalRows(client, actor.org.id, {
    requestId: input.requestId, clientId: viewer === 'client' ? actor.user.id : undefined,
    mentorId: viewer === 'mentor' ? actor.user.id : undefined, limit: input.pageSize + 1, offset: (input.page - 1) * input.pageSize,
  });
  const selections = await readRequestSelections(client, actor.org.id, [...new Set(rows.map(row => row.request_id))]);
  const proposals = rows.slice(0, input.pageSize).map(row => proposalView(row, viewer, selections.get(row.request_id) ?? null))
    .filter(proposal => proposal !== null);
  return { proposals, page: input.page, pageSize: input.pageSize, hasMore: rows.length > input.pageSize };
}

export async function listProposalVersions(client: PoolClient, scope: MarketplacePairScope, input: { page: number; pageSize: number }) {
  if (!scope.contentAvailable || !scope.proposalId) throw missing();
  const rows = (await client.query<{ version: number; request_version: number; document: unknown; valid_until: Date; created_at: Date }>(`
    SELECT version,request_version,document,valid_until,created_at FROM marketplace_proposal_versions
    WHERE org_id=$1 AND proposal_id=$2 AND request_id=$3 AND client_id=$4 AND mentor_id=$5
    ORDER BY version DESC LIMIT $6 OFFSET $7`,
  [scope.orgId, scope.proposalId, scope.requestId, scope.clientId, scope.mentorId,
    input.pageSize + 1, (input.page - 1) * input.pageSize])).rows;
  const versions = rows.slice(0, input.pageSize).flatMap(row => {
    const parsed = publishedOfferDocumentSchema.safeParse(row.document);
    return parsed.success ? [{ version: row.version, requestVersion: row.request_version, document: parsed.data,
      validUntil: row.valid_until.toISOString(), createdAt: row.created_at.toISOString() }] : [];
  });
  return { versions, page: input.page, pageSize: input.pageSize, hasMore: rows.length > input.pageSize };
}
