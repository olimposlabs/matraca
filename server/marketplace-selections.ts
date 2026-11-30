import { createHash, randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { AuthIdentity } from './auth.js';
import type { MarketplacePairScope, RequestStatus } from './marketplace-access-scope.js';
import { MarketplaceProposalError, currentProposalRequest } from './marketplace-proposals.js';
import { readRequestSelection, reconcileRequestSelection, releaseRequestSelection } from './marketplace-selection-state.js';
import { offerProfileCompatibilityIssues, publishedOfferDocumentSchema } from './mentor-offer-schema.js';

export type SelectProposalInput = {
  clientKey: string;
  expectedRequestRevision: number;
  proposalId: string;
  expectedProposalRevision: number;
  proposalVersion: number;
};

const missing = () => new MarketplaceProposalError(404, 'Pedido ou seleção indisponível.');
const conflict = () => new MarketplaceProposalError(409, 'O pedido ou a proposta mudou. Recarregue antes de selecionar.');

async function selectionResult(client: PoolClient, orgId: string, requestId: string, selectionId: string) {
  const selection = await readRequestSelection(client, orgId, requestId, selectionId);
  const row = (await client.query<{ status: RequestStatus; revision: number; time_valid: boolean; server_now: Date }>(`
    SELECT status,revision,expires_at>clock_timestamp() AS time_valid,clock_timestamp() AS server_now
    FROM marketplace_requests WHERE org_id=$1 AND id=$2`, [orgId, requestId])).rows[0];
  if (!selection || !row) throw missing();
  const current = row.status === 'selection_reserved' ? await readRequestSelection(client, orgId, requestId) : null;
  const requestStatus = row.status === 'selection_reserved' && current?.status !== 'reserved'
    ? row.time_valid ? 'open' : 'expired' : row.status;
  return { selection, requestRevision: row.revision, requestStatus, serverNow: row.server_now.toISOString() };
}

export async function selectMarketplaceProposal(client: PoolClient, scope: MarketplacePairScope, requestId: string, input: SelectProposalInput) {
  if (!scope.contentAvailable || scope.actorSide !== 'client' || scope.requestId !== requestId || scope.proposalId !== input.proposalId) {
    throw missing();
  }
  const fingerprint = createHash('sha256').update(JSON.stringify({
    requestRevision: input.expectedRequestRevision, proposalId: input.proposalId,
    proposalRevision: input.expectedProposalRevision, proposalVersion: input.proposalVersion,
  })).digest('hex');
  const replay = (await client.query<{ id: string; fingerprint: string }>(`
    SELECT id,fingerprint FROM marketplace_selections WHERE org_id=$1 AND request_id=$2 AND client_key=$3`,
  [scope.orgId, requestId, input.clientKey])).rows[0];
  if (replay) {
    if (replay.fingerprint !== fingerprint) throw conflict();
    return selectionResult(client, scope.orgId, requestId, replay.id);
  }

  const proposal = scope.proposal;
  if (scope.request.revision !== input.expectedRequestRevision || !proposal ||
      proposal.revision !== input.expectedProposalRevision || proposal.currentVersion !== input.proposalVersion) throw conflict();
  await reconcileRequestSelection(client, scope.orgId, requestId);
  const current = await currentProposalRequest(client, scope);
  if (current.status === 'selection_reserved') throw new MarketplaceProposalError(409, 'O pedido já tem uma seleção temporária.');
  if (current.status !== 'open' || !current.expires_at || current.expires_at <= current.server_now || proposal.status !== 'submitted'
    || !scope.clientActive || !scope.mentorApproved || !scope.mentorProfile || scope.blocked) throw conflict();
  const version = (await client.query<{ request_version: number; valid_until: Date; document: unknown }>(`
    SELECT request_version,valid_until,document FROM marketplace_proposal_versions
    WHERE (org_id,proposal_id,request_id,client_id,mentor_id,version)=($1,$2,$3,$4,$5,$6)`,
  [scope.orgId, proposal.id, requestId, scope.clientId, scope.mentorId, input.proposalVersion])).rows[0];
  if (!version || version.request_version !== current.published_version || version.valid_until <= current.server_now) throw conflict();
  const document = publishedOfferDocumentSchema.safeParse(version.document);
  if (!document.success || offerProfileCompatibilityIssues(document.data, scope.mentorProfile).length) throw conflict();

  const id = randomUUID();
  const result = await client.query(`
    INSERT INTO marketplace_selections(id,org_id,request_id,client_id,mentor_id,proposal_id,proposal_version,request_version,
      client_key,fingerprint,created_at,expires_at)
    SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,t.at,least(t.at+interval '15 minutes',$11::timestamptz,$12::timestamptz)
    FROM (SELECT clock_timestamp() at) t WHERE $11::timestamptz>t.at AND $12::timestamptz>t.at`,
  [id, scope.orgId, requestId, scope.clientId, scope.mentorId, proposal.id, input.proposalVersion,
    version.request_version, input.clientKey, fingerprint, version.valid_until, current.expires_at]);
  if (!result.rowCount) throw conflict();
  await client.query(`UPDATE marketplace_requests SET status='selection_reserved',revision=revision+1,updated_at=clock_timestamp()
    WHERE org_id=$1 AND id=$2`, [scope.orgId, requestId]);
  return selectionResult(client, scope.orgId, requestId, id);
}

export async function releaseMarketplaceSelection(client: PoolClient, actor: AuthIdentity, requestId: string,
  input: { expectedRequestRevision: number; selectionId: string }) {
  const request = (await client.query<{ revision: number }>(`
    SELECT revision FROM marketplace_requests WHERE (org_id,id,client_id)=($1,$2,$3)
      AND created_at>clock_timestamp()-interval '365 days' FOR UPDATE`,
  [actor.org.id, requestId, actor.user.id])).rows[0];
  if (!request) throw missing();
  if (request.revision !== input.expectedRequestRevision) throw conflict();
  if (!await releaseRequestSelection(client, actor.org.id, requestId, input.selectionId)) throw missing();
  return selectionResult(client, actor.org.id, requestId, input.selectionId);
}
