import type { PoolClient } from 'pg';

type ParticipantScope = [orgId: string | null, userId: string | null];
type RevisionRow = { id: string; revision: number };
type LimitRow = { org_id: string; actor_id: string; action: string; scope_key: string; window_started_at: Date; quantity: number };

export async function marketplaceRetentionSnapshot(client: PoolClient, scope: ParticipantScope) {
  const requests = (await client.query<RevisionRow>(`
    SELECT id,revision FROM marketplace_requests WHERE
      ($1::uuid IS NULL AND created_at<=now()-interval '365 days')
      OR (org_id=$1 AND ($2::uuid IS NULL OR client_id=$2))
    ORDER BY id`, scope)).rows;
  const requestIds = requests.map(row => row.id);
  const proposals = (await client.query<RevisionRow>(`
    SELECT id,revision FROM marketplace_proposals WHERE request_id=ANY($3::uuid[])
      OR (org_id=$1 AND ($2::uuid IS NULL OR client_id=$2 OR mentor_id=$2))
    ORDER BY id`, [...scope, requestIds])).rows;
  const proposalIds = proposals.map(row => row.id);
  const reports = (await client.query<RevisionRow>(`
    SELECT id,revision FROM marketplace_reports WHERE proposal_id=ANY($1::uuid[]) ORDER BY id`, [proposalIds])).rows;
  const reportIds = reports.map(row => row.id);
  const access = (await client.query<{ id: string }>(`
    SELECT id::text FROM marketplace_moderation_access_events WHERE report_id=ANY($1::uuid[])
      OR ($2::uuid IS NULL AND occurred_at<=now()-interval '90 days') ORDER BY id`, [reportIds, scope[0]])).rows;
  const counts = (await client.query<{
    requestVersions: number; proposalVersions: number; selections: number; messages: number; decisions: number;
  }>(`SELECT
    (SELECT count(*)::int FROM marketplace_request_versions WHERE request_id=ANY($1::uuid[])) AS "requestVersions",
    (SELECT count(*)::int FROM marketplace_proposal_versions WHERE proposal_id=ANY($2::uuid[])) AS "proposalVersions",
    (SELECT count(*)::int FROM marketplace_selections WHERE proposal_id=ANY($2::uuid[])) AS selections,
    (SELECT count(*)::int FROM marketplace_messages WHERE proposal_id=ANY($2::uuid[])) AS messages,
    (SELECT count(*)::int FROM marketplace_report_decisions WHERE report_id=ANY($3::uuid[])) AS decisions`,
  [requestIds, proposalIds, reportIds])).rows[0];
  const blocks = scope[0] ? (await client.query<{ blocker_id: string; blocked_id: string; revision: number }>(`
    SELECT blocker_id,blocked_id,revision FROM marketplace_blocks
    WHERE org_id=$1 AND ($2::uuid IS NULL OR blocker_id=$2 OR blocked_id=$2) ORDER BY blocker_id,blocked_id`, scope)).rows : [];
  const limits = (await client.query<LimitRow>(`
    SELECT org_id,actor_id,action,scope_key,window_started_at,quantity FROM marketplace_action_limits
    WHERE scope_key=ANY($3::text[])
      OR (org_id=$1 AND ($2::uuid IS NULL OR actor_id=$2))
      OR ($1::uuid IS NULL AND window_started_at+make_interval(secs=>window_seconds)<=now())
    ORDER BY org_id,actor_id,action,scope_key`, [...scope, proposalIds])).rows;
  return {
    requests, proposals, reports, access, counts, blocks, limits,
    preview: { requests: requests.length, proposals: proposals.length, reports: reports.length,
      accessEvents: access.length, blocks: blocks.length, rateLimits: limits.length, ...counts },
  };
}

type MarketplaceRetention = Awaited<ReturnType<typeof marketplaceRetentionSnapshot>>;

/** The caller has entered privacy maintenance as schema owner. All physical removal here is transactional. */
export async function eraseMarketplaceRetention(client: PoolClient, manifest: MarketplaceRetention, scope: ParticipantScope) {
  const requestIds = manifest.requests.map(row => row.id);
  const proposalIds = manifest.proposals.map(row => row.id);
  const reportIds = manifest.reports.map(row => row.id);
  if (!scope[0] && requestIds.length) {
    await client.query('SELECT id FROM marketplace_requests WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE', [requestIds]);
    const changed = await client.query(`SELECT 1 FROM marketplace_proposals
      WHERE request_id=ANY($1::uuid[]) AND NOT (id=ANY($2::uuid[])) LIMIT 1`, [requestIds, proposalIds]);
    if (changed.rowCount) throw new Error('A seleção de pedidos mudou. Emita nova simulação antes de aplicar.');
  }
  // Refresh dependent report identities once the request or the erased organization is locked.
  const latestReports = (await client.query<{ id: string }>(
    'SELECT id FROM marketplace_reports WHERE proposal_id=ANY($1::uuid[]) ORDER BY id', [proposalIds])).rows;
  if (latestReports.length !== reportIds.length || latestReports.some((row, index) => row.id !== reportIds[index])) {
    throw new Error('A seleção de denúncias mudou. Emita nova simulação antes de aplicar.');
  }

  // When only one mentor is removed, reopen the surviving customer's request if the lease belonged to that mentor.
  if (scope[0]) await client.query(`
    UPDATE marketplace_requests r
    SET status=CASE WHEN r.expires_at>clock_timestamp() AND r.created_at>clock_timestamp()-interval '365 days'
        THEN 'open' ELSE 'expired' END, revision=r.revision+1,updated_at=clock_timestamp()
    WHERE r.org_id=$1 AND r.status='selection_reserved' AND NOT (r.id=ANY($2::uuid[])) AND EXISTS (
      SELECT 1 FROM marketplace_selections s WHERE (s.org_id,s.request_id)=(r.org_id,r.id)
        AND s.status='reserved' AND s.proposal_id=ANY($3::uuid[])
    )`, [scope[0], requestIds, proposalIds]);

  await client.query('DELETE FROM marketplace_moderation_access_events WHERE report_id=ANY($1::uuid[]) OR id=ANY($2::bigint[])',
    [reportIds, manifest.access.map(row => row.id)]);
  await client.query('DELETE FROM marketplace_report_decisions WHERE report_id=ANY($1::uuid[])', [reportIds]);
  await client.query('DELETE FROM marketplace_reports WHERE id=ANY($1::uuid[])', [reportIds]);
  await client.query('DELETE FROM marketplace_messages WHERE proposal_id=ANY($1::uuid[])', [proposalIds]);
  await client.query('DELETE FROM marketplace_selections WHERE proposal_id=ANY($1::uuid[])', [proposalIds]);
  await client.query('DELETE FROM marketplace_proposal_versions WHERE proposal_id=ANY($1::uuid[])', [proposalIds]);
  await client.query('DELETE FROM marketplace_proposals WHERE id=ANY($1::uuid[])', [proposalIds]);
  await client.query('DELETE FROM marketplace_request_versions WHERE request_id=ANY($1::uuid[])', [requestIds]);
  await client.query('DELETE FROM marketplace_requests WHERE id=ANY($1::uuid[])', [requestIds]);
  if (scope[0]) await client.query(`DELETE FROM marketplace_blocks WHERE org_id=$1
    AND ($2::uuid IS NULL OR blocker_id=$2 OR blocked_id=$2)`, scope);
  await client.query(`DELETE FROM marketplace_action_limits WHERE scope_key=ANY($3::text[])
    OR (org_id=$1 AND ($2::uuid IS NULL OR actor_id=$2))
    OR ($1::uuid IS NULL AND window_started_at+make_interval(secs=>window_seconds)<=clock_timestamp())`,
  [...scope, proposalIds]);
}
