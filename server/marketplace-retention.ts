import { randomUUID } from 'node:crypto';
import { unlink } from 'node:fs/promises';
import type { PoolClient } from 'pg';
import { marketplaceNotificationMailboxPaths } from './marketplace-notification-worker.js';
import { listMarketplaceNotificationErasureTx, purgeMarketplaceNotificationEventsTx } from './marketplace-notifications.js';
import type { MarketplaceOrderRow } from './marketplace-order-scope.js';
import { cancelMarketplaceOrderTx, requestMarketplaceReviewCancellation } from './marketplace-order-transitions.js';
import { marketplacePrivateLessonRefundHours, marketplaceProgramRefundHours } from './marketplace-payment-policy.js';
import {
  hasMarketplacePrivateLessonOccurredTx, openMarketplacePrivateLessonCaseTx, readMarketplacePrivateLessonCaseTx,
} from './marketplace-private-lessons.js';
import { openMarketplaceProgramCaseTx, readMarketplaceProgramFinanceStateTx } from './marketplace-programs.js';
import {
  eraseMarketplaceServiceCaseContentTx, hasOpenMarketplaceServiceCaseTx, readMarketplaceServiceCaseRetentionTx,
} from './marketplace-service-cases.js';
import { materializeMarketplaceSuspensionRefundRightsTx } from './marketplace-service-case-suspensions.js';
import { marketplaceCurationErasureSnapshotTx, purgeMarketplaceCurationTx } from './marketplace-curation.js';
import { eraseMarketplaceReputationContentTx, readMarketplaceReputationRetentionTx } from './marketplace-reputation-retention.js';

type ParticipantScope = [orgId: string | null, userId: string | null];
type RevisionRow = { id: string; revision: number };
type LimitRow = { org_id: string; actor_id: string; action: string; scope_key: string; window_started_at: Date; quantity: number };
type RetainedOrder = RevisionRow & { request_id: string | null; selection_id: string | null; payment_revision: number | null;
  review_revision: number | null; review_status: string | null; lesson_revision: number | null; program_revision: number | null;
  booking_revisions: string[]; program_meeting_revisions: string[] };

export async function marketplaceRetentionSnapshot(client: PoolClient, scope: ParticipantScope, offerIds: string[] = []) {
  const requests = (await client.query<RevisionRow>(`
    SELECT id,revision FROM marketplace_requests WHERE
      ($1::uuid IS NULL AND created_at<=now()-interval '365 days')
      OR (org_id=$1 AND ($2::uuid IS NULL OR client_id=$2))
    ORDER BY id`, scope)).rows;
  const requestIds = requests.map(row => row.id);
  const orders = (await client.query<RetainedOrder>(`
    SELECT o.id,o.revision,o.request_id,o.selection_id,p.revision AS payment_revision,
      hr.revision AS review_revision,hr.status AS review_status,l.revision AS lesson_revision,program.revision AS program_revision,
      ARRAY(SELECT b.id::text||':'||b.revision FROM marketplace_bookings b
        WHERE (b.org_id,b.order_id)=(o.org_id,o.id) ORDER BY b.id) AS booking_revisions,
      ARRAY(SELECT meeting.meeting_number::text||':'||meeting.revision FROM marketplace_program_meetings meeting
        WHERE (meeting.org_id,meeting.order_id)=(o.org_id,o.id) ORDER BY meeting.meeting_number) AS program_meeting_revisions
    FROM marketplace_orders o
    LEFT JOIN marketplace_payments p ON (p.org_id,p.order_id)=(o.org_id,o.id)
    LEFT JOIN marketplace_order_documents d ON (d.org_id,d.order_id)=(o.org_id,o.id)
    LEFT JOIN marketplace_human_reviews hr ON (hr.org_id,hr.order_id)=(o.org_id,o.id)
    LEFT JOIN marketplace_private_lessons l ON (l.org_id,l.order_id)=(o.org_id,o.id)
    LEFT JOIN marketplace_development_programs program ON (program.org_id,program.order_id)=(o.org_id,o.id)
    WHERE (o.source_removed_at IS NULL OR d.document IS NOT NULL)
      AND (($1::uuid IS NULL AND (o.content_expires_at<=now() OR o.request_id=ANY($3::uuid[])))
        OR (o.org_id=$1 AND ($2::uuid IS NULL OR o.client_id=$2 OR o.mentor_id=$2)))
    ORDER BY o.id`, [...scope, requestIds])).rows;
  const proposals = (await client.query<RevisionRow>(`
    SELECT id,revision FROM marketplace_proposals WHERE request_id=ANY($3::uuid[])
      OR (org_id=$1 AND ($2::uuid IS NULL OR client_id=$2 OR mentor_id=$2))
    ORDER BY id`, [...scope, requestIds])).rows;
  const proposalIds = proposals.map(row => row.id);
  const orderIds = orders.map(row => row.id);
  const serviceCases = await readMarketplaceServiceCaseRetentionTx(client, orderIds, !scope[0]);
  const reputation = await readMarketplaceReputationRetentionTx(client, orderIds);
  const curationScope = { orgId: scope[0], userId: scope[1], offerIds, requestIds };
  const curation = await marketplaceCurationErasureSnapshotTx(client, curationScope);
  const reports = (await client.query<RevisionRow>(`
    SELECT id,revision FROM marketplace_reports WHERE proposal_id=ANY($1::uuid[]) OR order_id=ANY($2::uuid[]) ORDER BY id`,
  [proposalIds, orderIds])).rows;
  const reportIds = reports.map(row => row.id);
  const notifications = await listMarketplaceNotificationErasureTx(client, {
    orderIds, proposalIds, orgId: scope[0], userId: scope[1],
  });
  const orderMessages = (await client.query(`
    SELECT id,revision,hidden_at,body_removed_at,grant_id FROM marketplace_order_messages
    WHERE order_id=ANY($1::uuid[]) ORDER BY id`, [orderIds])).rows;
  const orderReads = (await client.query(`
    SELECT order_id,reader_id,last_read_revision FROM marketplace_order_conversation_reads
    WHERE order_id=ANY($1::uuid[]) ORDER BY order_id,reader_id`, [orderIds])).rows;
  const access = (await client.query<{ id: string }>(`
    SELECT id::text FROM marketplace_moderation_access_events WHERE report_id=ANY($1::uuid[])
      OR ($2::uuid IS NULL AND occurred_at<=now()-interval '90 days') ORDER BY id`, [reportIds, scope[0]])).rows;
  const counts = (await client.query<{
    requestVersions: number; proposalVersions: number; selections: number; messages: number; decisions: number;
    humanReviewDeliveries: number; humanReviewNotifications: number;
    lessonNotifications: number; programMeetings: number; programPlanVersions: number; programProgress: number;
    programCheckIns: number; programFinalDeliveries: number;
  }>(`SELECT
    (SELECT count(*)::int FROM marketplace_request_versions WHERE request_id=ANY($1::uuid[])) AS "requestVersions",
    (SELECT count(*)::int FROM marketplace_proposal_versions WHERE proposal_id=ANY($2::uuid[])) AS "proposalVersions",
    (SELECT count(*)::int FROM marketplace_selections WHERE proposal_id=ANY($2::uuid[])) AS selections,
    (SELECT count(*)::int FROM marketplace_messages WHERE proposal_id=ANY($2::uuid[])) AS messages,
    (SELECT count(*)::int FROM marketplace_report_decisions WHERE report_id=ANY($3::uuid[])) AS decisions,
    (SELECT count(*)::int FROM marketplace_human_review_deliveries WHERE order_id=ANY($4::uuid[])) AS "humanReviewDeliveries",
    (SELECT count(*)::int FROM marketplace_human_review_outbox WHERE order_id=ANY($4::uuid[])) AS "humanReviewNotifications",
    (SELECT count(*)::int FROM marketplace_private_lesson_outbox WHERE order_id=ANY($4::uuid[])) AS "lessonNotifications",
    (SELECT count(*)::int FROM marketplace_program_meetings WHERE order_id=ANY($4::uuid[])) AS "programMeetings",
    (SELECT count(*)::int FROM marketplace_program_plan_versions WHERE order_id=ANY($4::uuid[])) AS "programPlanVersions",
    (SELECT count(*)::int FROM marketplace_program_progress WHERE order_id=ANY($4::uuid[])) AS "programProgress",
    (SELECT count(*)::int FROM marketplace_program_check_ins WHERE order_id=ANY($4::uuid[])) AS "programCheckIns",
    (SELECT count(*)::int FROM marketplace_program_final_deliveries WHERE order_id=ANY($4::uuid[])) AS "programFinalDeliveries"`,
  [requestIds, proposalIds, reportIds, orderIds])).rows[0];
  const blocks = scope[0] ? (await client.query<{ blocker_id: string; blocked_id: string; revision: number }>(`
    SELECT blocker_id,blocked_id,revision FROM marketplace_blocks
    WHERE org_id=$1 AND ($2::uuid IS NULL OR blocker_id=$2 OR blocked_id=$2) ORDER BY blocker_id,blocked_id`, scope)).rows : [];
  const limits = (await client.query<LimitRow>(`
    SELECT org_id,actor_id,action,scope_key,window_started_at,quantity FROM marketplace_action_limits
    WHERE scope_key=ANY($3::text[])
      OR (org_id=$1 AND ($2::uuid IS NULL OR actor_id=$2))
      OR ($1::uuid IS NULL AND window_started_at+make_interval(secs=>window_seconds)<=now())
    ORDER BY org_id,actor_id,action,scope_key`, [...scope, [...proposalIds, ...orderIds]])).rows;
  const calendars = scope[0] ? (await client.query<{ mentor_id: string; revision: number }>(`
    SELECT mentor_id,revision FROM marketplace_mentor_calendars
    WHERE org_id=$1 AND ($2::uuid IS NULL OR mentor_id=$2) ORDER BY mentor_id`, scope)).rows : [];
  return {
    requests, orders, proposals, reports, access, counts, blocks, limits, calendars, notifications, orderMessages, orderReads,
    serviceCases, reputation, curationScope, curation,
    preview: { requests: requests.length, proposals: proposals.length, reports: reports.length,
      orderDocuments: orders.length, humanReviews: orders.filter(row => row.review_revision !== null).length,
      privateLessons: orders.filter(row => row.lesson_revision !== null).length,
      developmentPrograms: orders.filter(row => row.program_revision !== null).length,
      bookings: orders.reduce((total, row) => total + row.booking_revisions.length, 0), mentorCalendars: calendars.length,
      accessEvents: access.length, blocks: blocks.length, rateLimits: limits.length, notifications: notifications.length,
      orderMessages: orderMessages.length, orderConversationReads: orderReads.length, serviceCases: serviceCases.cases.length,
      serviceCaseNarratives: serviceCases.narratives.length, serviceCaseAccessEvents: serviceCases.access.length,
      reputationReviews: reputation.reviews.length, reputationReports: reputation.reports.length,
      curationEvents: curation.reduce((total, target) => total + target.count, 0), ...counts },
  };
}

type MarketplaceRetention = Awaited<ReturnType<typeof marketplaceRetentionSnapshot>>;

/** Routine raw recording expiry pauses work without touching completed deliveries or finance. */
export async function flagMarketplaceReviewsWithExpiredMedia(client: PoolClient, recordingIds: string[]) {
  if (!recordingIds.length) return;
  const orders = (await client.query<MarketplaceOrderRow>(`SELECT o.* FROM marketplace_orders o
    JOIN marketplace_human_reviews hr ON (o.org_id,o.id)=(hr.org_id,hr.order_id)
    WHERE hr.recording_id=ANY($1::uuid[]) AND hr.status IN('in_progress','in_revision')
      AND o.status='awaiting_inputs' AND o.human_review_cancellation_pending_at IS NULL
    ORDER BY o.id FOR UPDATE OF o`, [recordingIds])).rows;
  for (const order of orders) {
    const active = await client.query(`SELECT 1 FROM marketplace_human_reviews
      WHERE org_id=$1 AND order_id=$2 AND status IN('in_progress','in_revision')`, [order.org_id, order.id]);
    if (active.rowCount) await requestMarketplaceReviewCancellation(client, order, null, 'material_unavailable');
  }
}

async function mayRefundBeforeFirstMeeting(client: PoolClient, order: MarketplaceOrderRow, refundHours: number | null) {
  if (refundHours === null) return false;
  const { rows: [booking] } = await client.query<{ refundable: boolean }>(`
    SELECT starts_at>=date_trunc('milliseconds',clock_timestamp())+make_interval(hours=>$3) AS refundable
    FROM marketplace_bookings WHERE org_id=$1 AND order_id=$2 AND meeting_number=1 AND status='confirmed'`,
  [order.org_id, order.id, refundHours]);
  return booking?.refundable === true;
}

async function eraseOrderDocuments(client: PoolClient, rows: MarketplaceOrderRow[]) {
  if (!rows.length) return;
  // Keep the database timestamp's precision after waiting for a concurrent suspension.
  const { now } = (await client.query<{ now: string }>('SELECT clock_timestamp()::text AS now')).rows[0];
  for (const row of rows) {
    await materializeMarketplaceSuspensionRefundRightsTx(client, row, now);
    if (await hasOpenMarketplaceServiceCaseTx(client, row.org_id, row.id)) {
      await client.query(`SELECT marketplace_observe_service_case($1,$2,'privacy_removed','privacy_removal','system',clock_timestamp())`,
        [row.org_id, row.id]);
    } else if (row.status !== 'cancelled') {
      if (row.human_review_work_started_at) {
        const review = (await client.query<{ status: string }>(`SELECT status FROM marketplace_human_reviews
          WHERE org_id=$1 AND order_id=$2`, [row.org_id, row.id])).rows[0];
        if (review?.status !== 'completed') await requestMarketplaceReviewCancellation(client, row, null, 'privacy_removed');
      } else if (row.service_type === 'human_review' || row.status !== 'awaiting_inputs') {
        await cancelMarketplaceOrderTx(client, row, randomUUID(), null, 'privacy_removed');
      } else if (row.service_type === 'private_lesson') {
        if (!await readMarketplacePrivateLessonCaseTx(client, row.org_id, row.id)
          && !await hasMarketplacePrivateLessonOccurredTx(client, row.org_id, row.id)) {
          if (await mayRefundBeforeFirstMeeting(client, row, marketplacePrivateLessonRefundHours(row.policy_version))) {
            await cancelMarketplaceOrderTx(client, row, randomUUID(), null, 'privacy_removed');
          } else await openMarketplacePrivateLessonCaseTx(client, row, { reason: 'privacy_removed', actor: 'system' });
        }
      } else {
        const program = await readMarketplaceProgramFinanceStateTx(client, row);
        if (!program.case && !program.accepted) {
          if (program.initialized && !program.activityStarted && !program.finalDelivered
            && await mayRefundBeforeFirstMeeting(client, row, marketplaceProgramRefundHours(row.policy_version))) {
            await cancelMarketplaceOrderTx(client, row, randomUUID(), null, 'privacy_removed');
          } else await openMarketplaceProgramCaseTx(client, row, { reason: 'privacy_removed', actor: 'system' });
        }
      }
    }
    await client.query(`UPDATE marketplace_order_documents SET document=NULL,content_removed_at=clock_timestamp()
      WHERE org_id=$1 AND order_id=$2 AND document IS NOT NULL`, [row.org_id, row.id]);
    await client.query(`UPDATE marketplace_orders SET
      offer_id=NULL,offer_version=NULL,request_id=NULL,request_version=NULL,proposal_id=NULL,proposal_version=NULL,selection_id=NULL,
      source_removed_at=clock_timestamp() WHERE org_id=$1 AND id=$2 AND source_removed_at IS NULL`, [row.org_id, row.id]);
  }
}

async function eraseOrderActivity(client: PoolClient, orderIds: string[]) {
  if (!orderIds.length) return;
  await client.query('DELETE FROM marketplace_order_conversation_reads WHERE order_id=ANY($1::uuid[])', [orderIds]);
  await client.query('DELETE FROM marketplace_order_messages WHERE order_id=ANY($1::uuid[])', [orderIds]);
  await client.query('DELETE FROM marketplace_human_review_outbox WHERE order_id=ANY($1::uuid[])', [orderIds]);
  await client.query('DELETE FROM marketplace_human_review_commands WHERE order_id=ANY($1::uuid[])', [orderIds]);
  await client.query('DELETE FROM marketplace_human_review_deliveries WHERE order_id=ANY($1::uuid[])', [orderIds]);
  await client.query('DELETE FROM marketplace_human_reviews WHERE order_id=ANY($1::uuid[])', [orderIds]);
  await client.query('DELETE FROM marketplace_private_lesson_outbox WHERE order_id=ANY($1::uuid[])', [orderIds]);
  await client.query('DELETE FROM marketplace_private_lesson_commands WHERE order_id=ANY($1::uuid[])', [orderIds]);
  await client.query('DELETE FROM marketplace_private_lessons WHERE order_id=ANY($1::uuid[])', [orderIds]);
  await client.query('DELETE FROM marketplace_program_commands WHERE order_id=ANY($1::uuid[])', [orderIds]);
  await client.query('DELETE FROM marketplace_program_progress WHERE order_id=ANY($1::uuid[])', [orderIds]);
  await client.query('DELETE FROM marketplace_program_check_ins WHERE order_id=ANY($1::uuid[])', [orderIds]);
  await client.query('DELETE FROM marketplace_program_final_deliveries WHERE order_id=ANY($1::uuid[])', [orderIds]);
  await client.query('DELETE FROM marketplace_program_plan_versions WHERE order_id=ANY($1::uuid[])', [orderIds]);
  await client.query('DELETE FROM marketplace_program_meetings WHERE order_id=ANY($1::uuid[])', [orderIds]);
  await client.query('DELETE FROM marketplace_development_programs WHERE order_id=ANY($1::uuid[])', [orderIds]);
  await client.query('DELETE FROM marketplace_booking_commands WHERE order_id=ANY($1::uuid[])', [orderIds]);
  await client.query('DELETE FROM marketplace_bookings WHERE order_id=ANY($1::uuid[])', [orderIds]);
}

/** The caller has entered privacy maintenance as schema owner. All physical removal here is transactional. */
export async function eraseMarketplaceRetention(
  client: PoolClient, manifest: MarketplaceRetention, scope: ParticipantScope, storageRoot: string,
) {
  const requestIds = manifest.requests.map(row => row.id);
  const proposalIds = manifest.proposals.map(row => row.id);
  const reportIds = manifest.reports.map(row => row.id);
  const orderIds = manifest.orders.map(row => row.id);
  if (orderIds.length) {
    // A suspension updates the application before its offer rows. Match that order on the routine sweep too.
    await client.query(`SELECT a.user_id FROM mentor_applications a WHERE EXISTS(
      SELECT 1 FROM marketplace_orders o WHERE o.id=ANY($1::uuid[]) AND (o.org_id,o.mentor_id)=(a.org_id,a.user_id)
    ) ORDER BY a.org_id,a.user_id FOR SHARE OF a`, [orderIds]);
  }
  const orderRequestIds = manifest.orders.flatMap(order => order.request_id ? [order.request_id] : []);
  const lockRequestIds = [...new Set([...requestIds, ...orderRequestIds])];
  if (lockRequestIds.length) {
    await client.query('SELECT id FROM marketplace_requests WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE', [lockRequestIds]);
  }
  if (!scope[0] && requestIds.length) {
    const changed = await client.query(`SELECT 1 FROM marketplace_proposals
      WHERE request_id=ANY($1::uuid[]) AND NOT (id=ANY($2::uuid[])) LIMIT 1`, [requestIds, proposalIds]);
    if (changed.rowCount) throw new Error('A seleção de pedidos mudou. Emita nova simulação antes de aplicar.');
  }
  const selectionIds = manifest.orders.flatMap(order => order.selection_id ? [order.selection_id] : []);
  if (proposalIds.length) {
    await client.query('SELECT id FROM marketplace_proposals WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE', [proposalIds]);
  }
  if (selectionIds.length) {
    await client.query('SELECT id FROM marketplace_selections WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE', [selectionIds]);
  }
  const orders = orderIds.length ? (await client.query<MarketplaceOrderRow>(
    'SELECT * FROM marketplace_orders WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE', [orderIds])).rows : [];
  // Refresh dependent cases only after their commercial scope is locked.
  const latestReports = (await client.query<RevisionRow>(
    'SELECT id,revision FROM marketplace_reports WHERE proposal_id=ANY($1::uuid[]) OR order_id=ANY($2::uuid[]) ORDER BY id FOR UPDATE',
  [proposalIds, orderIds])).rows;
  if (latestReports.length !== reportIds.length || latestReports.some((row, index) =>
    row.id !== reportIds[index] || row.revision !== manifest.reports[index].revision)) {
    throw new Error('A seleção de denúncias mudou. Emita nova simulação antes de aplicar.');
  }
  const latestCases = await readMarketplaceServiceCaseRetentionTx(client, orderIds);
  if (latestCases.cases.length !== manifest.serviceCases.cases.length || latestCases.cases.some((row, index) =>
    row.id !== manifest.serviceCases.cases[index].id || row.revision !== manifest.serviceCases.cases[index].revision)) {
    throw new Error('A seleção de casos mudou. Emita nova simulação antes de aplicar.');
  }
  const latestReputation = await readMarketplaceReputationRetentionTx(client, orderIds);
  if (JSON.stringify(latestReputation) !== JSON.stringify(manifest.reputation)) {
    throw new Error('A seleção de avaliações do marketplace mudou. Emita nova simulação antes de aplicar.');
  }
  const latestCuration = await marketplaceCurationErasureSnapshotTx(client, manifest.curationScope);
  if (JSON.stringify(latestCuration) !== JSON.stringify(manifest.curation)) {
    throw new Error('A seleção de decisões de curadoria mudou. Emita nova simulação antes de aplicar.');
  }

  // Keep receipts and finance, unlink source versions, and clear copied terms before source retention.
  await eraseOrderDocuments(client, orders);
  await eraseMarketplaceServiceCaseContentTx(client, orderIds, manifest.serviceCases.access);
  await eraseMarketplaceReputationContentTx(client, orderIds);
  await purgeMarketplaceCurationTx(client, manifest.curationScope);
  const noticeScope = { orderIds, proposalIds, orgId: scope[0], userId: scope[1] };
  const noticeRefs = await listMarketplaceNotificationErasureTx(client, noticeScope);
  const noticeFiles = new Set([...manifest.notifications, ...noticeRefs]
    .flatMap(ref => marketplaceNotificationMailboxPaths(storageRoot, ref)));
  for (const file of noticeFiles) {
    await unlink(file).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error; });
  }
  await purgeMarketplaceNotificationEventsTx(client, noticeScope);
  if (scope[0]) await client.query('DELETE FROM marketplace_mentor_calendars WHERE org_id=$1 AND mentor_id=ANY($2::uuid[])',
    [scope[0], manifest.calendars.map(row => row.mentor_id)]);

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
  await eraseOrderActivity(client, orderIds);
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
  [...scope, [...proposalIds, ...orderIds]]);
}
