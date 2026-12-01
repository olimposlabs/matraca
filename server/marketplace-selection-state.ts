import type { PoolClient } from 'pg';
import { marketplaceCurationAllowsSql } from './marketplace-curation-state.js';
import { offerProfileCompatibilityIssues, publishedOfferDocumentSchema } from './mentor-offer-schema.js';
import { professionalProfileSchema } from './mentor-profiles.js';
import type { EducationQuery } from './permissions.js';

export type SelectionStatus = 'reserved' | 'released' | 'expired' | 'converted';
type EndReason = 'manual' | 'expired' | 'blocked' | 'ineligible';

export interface MarketplaceSelection {
  id: string;
  proposalId: string;
  proposalVersion: number;
  requestVersion: number;
  status: SelectionStatus;
  expiresAt: string;
  endedAt: string | null;
  serverNow: string;
  orderId?: string;
}

type SelectionRow = {
  id: string; request_id: string; proposal_id: string; proposal_version: number; request_version: number;
  status: SelectionStatus; expires_at: Date; ended_at: Date | null; server_now: Date;
  request_expires_at: Date | null; proposal_valid_until: Date; scope_current: boolean;
  publication: unknown; document: unknown;
  order_id: string | null;
};

const selectionJoins = `
    FROM marketplace_selections s
    JOIN marketplace_requests reserved_request ON (reserved_request.org_id,reserved_request.id,reserved_request.client_id)=(s.org_id,s.request_id,s.client_id)
    JOIN marketplace_proposals p ON (p.org_id,p.id,p.request_id,p.client_id,p.mentor_id)
      =(s.org_id,s.proposal_id,s.request_id,s.client_id,s.mentor_id)
    JOIN marketplace_proposal_versions v ON (v.org_id,v.proposal_id,v.version,v.request_version)
      =(s.org_id,s.proposal_id,s.proposal_version,s.request_version)
    JOIN orgs o ON o.id=s.org_id
    JOIN users c ON (c.org_id,c.id)=(s.org_id,s.client_id)
    JOIN users m ON (m.org_id,m.id)=(s.org_id,s.mentor_id)
    LEFT JOIN mentor_applications a ON (a.org_id,a.user_id)=(m.org_id,m.id)
    LEFT JOIN mentor_profiles profile ON (profile.org_id,profile.user_id)=(m.org_id,m.id)
    CROSS JOIN (SELECT clock_timestamp() AS server_now) time`;
const selectionScope = `
    reserved_request.status='selection_reserved' AND reserved_request.published_version=s.request_version
        AND reserved_request.created_at>time.server_now-interval '365 days'
        AND ${marketplaceCurationAllowsSql('profile','s.org_id','s.mentor_id','s.created_at')}
        AND ${marketplaceCurationAllowsSql('request','s.org_id','s.request_id','s.created_at')}
        AND p.status='submitted' AND p.current_version=s.proposal_version
        AND o.kind='matraca' AND o.status='active' AND o.privacy_erasure_started_at IS NULL
        AND c.status='active' AND c.archived_at IS NULL AND c.privacy_erasure_started_at IS NULL AND 'student'=ANY(c.roles)
        AND m.status='active' AND m.archived_at IS NULL AND m.privacy_erasure_started_at IS NULL AND 'mentor'=ANY(m.roles)
        AND a.status='approved' AND NOT EXISTS (
          SELECT 1 FROM mentor_profile_events e WHERE (e.org_id,e.user_id)=(s.org_id,s.mentor_id)
            AND e.action='suspend' AND e.created_at>=s.created_at
        ) AND NOT EXISTS (
          SELECT 1 FROM marketplace_blocks b WHERE b.org_id=s.org_id AND (b.active OR b.updated_at>=s.created_at)
            AND ((b.blocker_id,b.blocked_id)=(s.client_id,s.mentor_id) OR (b.blocker_id,b.blocked_id)=(s.mentor_id,s.client_id))
        )
        AND profile.published->'serviceCapabilities' ? (v.document->>'serviceType')
        AND profile.published->'formats' ? (v.document->>'format')
        AND EXISTS (
          SELECT 1 FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(profile.published->'languages')='array'
            THEN profile.published->'languages' ELSE '[]'::jsonb END) AS language(value)
          WHERE lower(normalize(btrim(language.value)))=lower(normalize(btrim(v.document->>'language')))
        )`;

/** SQL predicate for the board's request alias r, evaluated before pagination. */
export const boardHasLiveSelection = `EXISTS (
  SELECT 1 ${selectionJoins}
  WHERE (s.org_id,s.request_id)=(r.org_id,r.id) AND s.status='reserved'
    AND s.expires_at>time.server_now AND reserved_request.expires_at>time.server_now AND v.valid_until>time.server_now
    AND ${selectionScope}
)`;

async function selectionRows(query: EducationQuery, orgId: string, requestIds: string[], selectionId?: string) {
  return (await query.query<SelectionRow>(`
    SELECT DISTINCT ON (s.request_id) s.id,s.request_id,s.proposal_id,s.proposal_version,s.request_version,s.status,s.expires_at,s.ended_at,
      time.server_now,reserved_request.expires_at AS request_expires_at,v.valid_until AS proposal_valid_until,
      profile.published AS publication,v.document,
      (SELECT o.id FROM marketplace_orders o WHERE o.org_id=s.org_id AND o.selection_id=s.id) AS order_id,
      ${selectionScope} AS scope_current
    ${selectionJoins}
    WHERE s.org_id=$1 AND s.request_id=ANY($2::uuid[]) AND ($3::uuid IS NULL OR s.id=$3)
    ORDER BY s.request_id,(s.status='reserved') DESC,s.created_at DESC,s.id DESC`,
  [orgId, requestIds, selectionId ?? null])).rows;
}

async function selectionRow(query: EducationQuery, orgId: string, requestId: string, selectionId?: string) {
  return (await selectionRows(query, orgId, [requestId], selectionId))[0];
}

function endReason(row: SelectionRow): 'expired' | 'ineligible' | null {
  if (row.status !== 'reserved') return null;
  if (row.expires_at <= row.server_now || !row.request_expires_at || row.request_expires_at <= row.server_now
    || row.proposal_valid_until <= row.server_now) return 'expired';
  if (!row.scope_current) return 'ineligible';
  const profile = professionalProfileSchema.safeParse(row.publication);
  const offer = publishedOfferDocumentSchema.safeParse(row.document);
  if (!profile.success || !offer.success || offerProfileCompatibilityIssues(offer.data, profile.data).length) return 'ineligible';
  return null;
}

function selectionView(row: SelectionRow): MarketplaceSelection {
  const reason = endReason(row);
  return {
    id: row.id, proposalId: row.proposal_id, proposalVersion: row.proposal_version, requestVersion: row.request_version,
    status: reason === 'expired' ? 'expired' : reason ? 'released' : row.status,
    expiresAt: row.expires_at.toISOString(), endedAt: row.ended_at?.toISOString() ?? null,
    serverNow: row.server_now.toISOString(),
    ...(row.status === 'converted' && row.order_id ? { orderId: row.order_id } : {}),
  };
}

/** Caller has already authorized access to this request. The read itself never changes a deadline. */
export async function readRequestSelection(query: EducationQuery, orgId: string, requestId: string, selectionId?: string) {
  const row = await selectionRow(query, orgId, requestId, selectionId);
  return row ? selectionView(row) : null;
}

export async function readRequestSelections(query: EducationQuery, orgId: string, requestIds: string[]) {
  return new Map((await selectionRows(query, orgId, requestIds)).map(row => [row.request_id, selectionView(row)]));
}

/** All transitions serialize on the request row, even when initiated by a participant in a conversation. */
async function finishSelection(client: PoolClient, orgId: string, requestId: string, selectionId: string, reason: EndReason) {
  const finished = await client.query(`UPDATE marketplace_selections
    SET status=$4,ended_reason=$5,ended_at=clock_timestamp()
    WHERE org_id=$1 AND request_id=$2 AND id=$3 AND status='reserved'`,
  [orgId, requestId, selectionId, reason === 'expired' ? 'expired' : 'released', reason]);
  if (!finished.rowCount) return false;
  await client.query(`UPDATE marketplace_requests
    SET status=CASE WHEN expires_at>clock_timestamp() AND created_at>clock_timestamp()-interval '365 days' THEN 'open' ELSE 'expired' END,
      revision=revision+1,updated_at=clock_timestamp()
    WHERE org_id=$1 AND id=$2 AND status='selection_reserved'`, [orgId, requestId]);
  return true;
}

export async function reconcileRequestSelection(client: PoolClient, orgId: string, requestId: string) {
  const row = await selectionRow(client, orgId, requestId);
  if (!row) return false;
  const reason = endReason(row);
  if (!reason) return false;
  return finishSelection(client, orgId, requestId, row.id, reason);
}

export async function releaseRequestSelection(client: PoolClient, orgId: string, requestId: string, selectionId: string,
  fallback: 'manual' | 'ineligible' = 'manual') {
  const row = await selectionRow(client, orgId, requestId, selectionId);
  if (!row || row.status !== 'reserved') return false;
  return finishSelection(client, orgId, requestId, row.id, endReason(row) ?? fallback);
}

/** Approval calls this while holding the current pair, request, proposal and selection locks. */
export async function convertMarketplaceSelection(client: PoolClient, orgId: string, requestId: string, selectionId: string) {
  const row = await selectionRow(client, orgId, requestId, selectionId);
  if (!row || row.status !== 'reserved' || endReason(row)) return false;
  const result = await client.query(`
    WITH moment AS MATERIALIZED (SELECT clock_timestamp() AS now),
    contracted AS (
      UPDATE marketplace_requests r
      SET status='contracted',revision=r.revision+1,updated_at=moment.now
      FROM marketplace_selections s, moment
      WHERE (r.org_id,r.id)=(s.org_id,s.request_id) AND (s.org_id,s.request_id,s.id)=($1,$2,$3)
        AND r.status='selection_reserved' AND r.published_version=s.request_version
        AND s.status='reserved' AND s.expires_at>moment.now
        AND r.expires_at>moment.now AND r.created_at>moment.now-interval '365 days'
      RETURNING r.org_id,r.id,moment.now
    )
    UPDATE marketplace_selections s
    SET status='converted',ended_reason='contracted',ended_at=contracted.now
    FROM contracted WHERE (s.org_id,s.request_id)=(contracted.org_id,contracted.id) AND s.id=$3
  `, [orgId, requestId, selectionId]);
  return result.rowCount === 1;
}

/** Caller holds the pair lock and no request lock yet. Requests are locked in the same order for every pair. */
export async function releasePairSelections(client: PoolClient, orgId: string, firstId: string, secondId: string) {
  const requests = await client.query<{ request_id: string; selection_id: string }>(`
    SELECT r.id AS request_id,s.id AS selection_id
    FROM marketplace_requests r JOIN marketplace_selections s ON (s.org_id,s.request_id)=(r.org_id,r.id)
    WHERE r.org_id=$1 AND s.status='reserved'
      AND ((s.client_id,s.mentor_id)=($2,$3) OR (s.client_id,s.mentor_id)=($3,$2))
    ORDER BY r.id FOR UPDATE OF r`, [orgId, firstId, secondId]);
  for (const row of requests.rows) {
    const current = await selectionRow(client, orgId, row.request_id, row.selection_id);
    if (current?.status === 'reserved') {
      await finishSelection(client, orgId, row.request_id, row.selection_id, endReason(current) === 'expired' ? 'expired' : 'blocked');
    }
  }
}
