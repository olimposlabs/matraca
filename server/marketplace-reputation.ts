import type { PoolClient } from 'pg';
import type { MarketplaceParticipantsScope } from './marketplace-access-scope.js';
import { consumeMarketplaceAction, MarketplaceInteractionError } from './marketplace-action-limits.js';
import type { MarketplaceCalendarClock } from './marketplace-calendar-clock.js';
import { MARKETPLACE_INTERACTION_LIMITS, type ReportCategory } from './marketplace-conversation-contract.js';
import { interactionFingerprint } from './marketplace-conversations.js';
import type { MarketplaceOrderRow } from './marketplace-order-scope.js';
import type {
  MarketplaceOrderReputationView, MarketplaceReputationContent, MarketplaceReputationDecision, MarketplaceReputationModeration,
  MarketplaceReputationModerationAction, MarketplaceReputationReply, MarketplaceReputationReport, MarketplaceReputationReportsPage,
  MarketplaceReputationReportStatus, MarketplaceReputationReportSummary, MarketplaceReputationSide, MarketplaceReputationWrite,
  PublicMarketplaceReputation, PublicMarketplaceReview,
} from './marketplace-reputation-contract.js';

type Page = { page: number; pageSize: number };
type Content = Pick<MarketplaceReputationContent, 'rating' | 'comment' | 'reply'>;
type ReviewRow = Content & {
  id: string; revision: number; content_revision: number; has_reported: boolean;
  hidden_by_report_id: string | null; hidden_reply_by_report_id: string | null;
};
type ReportRow = {
  id: string; side: MarketplaceReputationSide; category: ReportCategory; created_at: Date; closed_at: Date | null;
  service_type: MarketplaceOrderRow['service_type']; content_revision: number; description: string;
};
type Input = ({ action: 'write' } & MarketplaceReputationWrite)
  | ({ action: 'reply' } & MarketplaceReputationReply)
  | ({ action: 'report' } & MarketplaceReputationReport);

const keys = (order: MarketplaceOrderRow) => [order.org_id, order.id] as const;
const missing = () => new MarketplaceInteractionError(404, 'Avaliação não encontrada.');
const denied = () => new MarketplaceInteractionError(403, 'Esta ação está indisponível para seu perfil.');
const conflict = () => new MarketplaceInteractionError(409, 'A avaliação mudou. Consulte a versão atual antes de continuar.');

function activeSide(scope: MarketplaceParticipantsScope) {
  if (scope.actorSide === 'client' && scope.clientActive) return 'client';
  if (scope.actorSide === 'mentor' && scope.mentorActive) return 'mentor';
  throw denied();
}

function contentAvailable(scope: MarketplaceParticipantsScope, order: MarketplaceOrderRow, now: Date) {
  return scope.partiesAvailable && !order.source_removed_at && order.content_expires_at > now;
}

async function currentReviewTx(db: PoolClient, order: MarketplaceOrderRow, side?: MarketplaceReputationSide) {
  return (await db.query<ReviewRow>(`
    SELECT r.id,r.revision,r.content_revision,r.hidden_by_report_id,r.hidden_reply_by_report_id,v.rating,v.comment,v.reply,
      EXISTS (SELECT 1 FROM marketplace_reputation_reports report
        WHERE (report.review_id,report.content_revision,report.side)=(r.id,r.content_revision,$3)) AS has_reported
    FROM marketplace_reputations r JOIN marketplace_reputation_versions v
      ON (v.review_id,v.org_id,v.order_id,v.revision)=(r.id,r.org_id,r.order_id,r.content_revision)
    WHERE (r.org_id,r.order_id)=($1,$2) AND r.removed_at IS NULL AND v.rating IS NOT NULL`, [...keys(order), side ?? null])).rows[0];
}

async function participantState(
  db: PoolClient, scope: MarketplaceParticipantsScope, order: MarketplaceOrderRow, now: Date,
): Promise<{ row?: ReviewRow; view: MarketplaceOrderReputationView }> {
  const side = activeSide(scope);
  const view: MarketplaceOrderReputationView = { viewer: side, review: null, canReview: false, canReply: false, canReport: false };
  if (!contentAvailable(scope, order, now)) return { view };
  const row = await currentReviewTx(db, order, side);
  if (row) {
    const canSeeReview = side === 'client' || !row.hidden_by_report_id;
    const canSeeReply = side === 'mentor' || !row.hidden_reply_by_report_id;
    view.review = { id: row.id, revision: row.revision, rating: canSeeReview ? row.rating : null,
      comment: canSeeReview ? row.comment : null, reply: canSeeReply ? row.reply : null,
      hidden: !!row.hidden_by_report_id, replyHidden: !!row.hidden_reply_by_report_id };
    view.canReply = side === 'mentor' && scope.mentorApproved && !scope.blocked && canSeeReview;
    view.canReport = !row.has_reported && (side === 'mentor' ? canSeeReview : canSeeReply && !!row.reply);
  }
  if (side === 'client') view.canReview = !!row || (await db.query<{ accepted: boolean }>(
    'SELECT marketplace_reputation_accepted($1,$2) AS accepted', [...keys(order)])).rows[0].accepted;
  return { row, view };
}

export async function readMarketplaceOrderReputationTx(
  db: PoolClient, scope: MarketplaceParticipantsScope, order: MarketplaceOrderRow, clock: MarketplaceCalendarClock,
) {
  return (await participantState(db, scope, order, await clock(db))).view;
}

async function commandAlreadyApplied(
  db: PoolClient, scope: MarketplaceParticipantsScope, order: MarketplaceOrderRow, clientKey: string, fingerprint: string,
) {
  const existing = (await db.query<{ fingerprint: string | null }>(`
    SELECT fingerprint FROM marketplace_reputation_commands
    WHERE (org_id,order_id,actor_org_id,actor_user_id,client_key)=($1,$2,$3,$4,$5)`,
  [...keys(order), scope.actor.org.id, scope.actor.user.id, clientKey])).rows[0];
  if (existing && existing.fingerprint !== fingerprint) throw conflict();
  return !!existing;
}

async function recordCommand(
  db: PoolClient, scope: MarketplaceParticipantsScope, order: MarketplaceOrderRow,
  input: { reviewId: string; revision: number; clientKey: string; fingerprint: string;
    action: Input['action'] | MarketplaceReputationModerationAction; reportId?: string; reason?: string },
) {
  await db.query(`INSERT INTO marketplace_reputation_commands
    (org_id,order_id,actor_org_id,actor_user_id,review_id,review_revision,client_key,fingerprint,action,report_id,decision_reason)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
  [...keys(order), scope.actor.org.id, scope.actor.user.id, input.reviewId, input.revision, input.clientKey,
    input.fingerprint, input.action, input.reportId ?? null, input.reason ?? null]);
}

/** The order lock serializes edits, moderation and retention across both participants. */
export async function writeMarketplaceReputationTx(
  db: PoolClient, scope: MarketplaceParticipantsScope, order: MarketplaceOrderRow, input: Input, clock: MarketplaceCalendarClock,
) {
  const side = activeSide(scope), now = await clock(db);
  if (!contentAvailable(scope, order, now) || (input.action === 'write' && side !== 'client')
    || (input.action === 'reply' && side !== 'mentor')) throw denied();
  const { row, view } = await participantState(db, scope, order, now);
  const fingerprint = interactionFingerprint({ ...input, clientKey: undefined });
  if (await commandAlreadyApplied(db, scope, order, input.clientKey, fingerprint)) return { ...view, replay: true };
  if (input.expectedRevision !== (row?.revision ?? 0)) throw conflict();
  let reviewId: string, reportId: string | undefined, content: Content | null = null;
  const revision = (row?.revision ?? 0) + 1;
  if (input.action === 'write' && view.canReview) {
    reviewId = row?.id ?? (await db.query<{ id: string }>(`INSERT INTO marketplace_reputations
      (org_id,order_id,client_id,mentor_id) VALUES($1,$2,$3,$4) RETURNING id`,
    [...keys(order), order.client_id, order.mentor_id])).rows[0].id;
    content = { rating: input.rating, comment: input.comment,
      reply: row?.rating === input.rating && row.comment === input.comment ? row.reply : null };
  } else if (input.action === 'reply' && row && view.canReply) {
    reviewId = row.id;
    content = { rating: row.rating, comment: row.comment, reply: input.reply };
  } else if (input.action === 'report' && row && view.canReport) {
    reviewId = row.id;
    await consumeMarketplaceAction(db, order.org_id, scope.actor.user.id, 'reputation_report', 'account',
      MARKETPLACE_INTERACTION_LIMITS.reportsPerDay, 86400);
    reportId = (await db.query<{ id: string }>(`INSERT INTO marketplace_reputation_reports
      (org_id,order_id,review_id,content_revision,side,category,description) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
    [...keys(order), reviewId, row.content_revision, side, input.category, input.description])).rows[0].id;
  } else throw conflict();
  if (content) {
    await consumeMarketplaceAction(db, order.org_id, scope.actor.user.id, 'reputation_edit', order.id,
      MARKETPLACE_INTERACTION_LIMITS.messagesPerConversation, 900);
    await db.query(`INSERT INTO marketplace_reputation_versions
      (org_id,order_id,review_id,revision,side,rating,comment,reply) VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
    [...keys(order), reviewId, revision, side, content.rating, content.comment, content.reply]);
  }
  if (row) {
    await db.query(`UPDATE marketplace_reputations SET revision=$4,content_revision=CASE WHEN $5 THEN $4 ELSE content_revision END
      WHERE (org_id,order_id,id)=($1,$2,$3)`, [...keys(order), reviewId, revision, !!content]);
  }
  await recordCommand(db, scope, order, { ...input, reviewId, revision, reportId, fingerprint });
  return { ...(await participantState(db, scope, order, await clock(db))).view, replay: false };
}

export async function readPublicMarketplaceReputationTx(
  db: PoolClient, orgId: string, mentorId: string, input: Page, now: Date,
): Promise<PublicMarketplaceReputation> {
  const offset = (input.page - 1) * input.pageSize;
  const { rows: [result] } = await db.query<{ count: number; average: number | null; reviews: PublicMarketplaceReview[] }>(`
    WITH visible AS MATERIALIZED (
      SELECT r.id,o.service_type AS "serviceType",v.rating,v.comment,
        CASE WHEN r.hidden_reply_by_report_id IS NULL THEN v.reply END AS reply,r.created_at
      FROM marketplace_reputations r
      JOIN marketplace_orders o ON (o.org_id,o.id)=(r.org_id,r.order_id)
      JOIN marketplace_reputation_versions v ON (v.review_id,v.org_id,v.order_id,v.revision)=(r.id,r.org_id,r.order_id,r.content_revision)
      JOIN users customer ON (customer.org_id,customer.id)=(r.org_id,r.client_id)
      WHERE (r.org_id,r.mentor_id)=($1,$2) AND r.hidden_by_report_id IS NULL AND r.removed_at IS NULL AND v.rating IS NOT NULL
        AND o.source_removed_at IS NULL AND date_trunc('milliseconds',o.content_expires_at)>$3
        AND customer.privacy_erasure_started_at IS NULL AND customer.archived_at IS NULL AND customer.status='active'
    ), selected AS (
      SELECT * FROM visible ORDER BY created_at DESC,id LIMIT $4 OFFSET $5
    )
    SELECT COUNT(*)::integer AS count,AVG(rating)::float8 AS average,
      COALESCE((SELECT jsonb_agg(jsonb_build_object('id',id,'serviceType',"serviceType",'rating',rating,'comment',comment,'reply',reply)
        ORDER BY created_at DESC,id) FROM selected),'[]'::jsonb) AS reviews
    FROM visible`, [orgId, mentorId, now, input.pageSize, offset]);
  return { ...result, ...input, hasMore: offset + input.pageSize < result.count };
}

const summary = (row: ReportRow): MarketplaceReputationReportSummary => ({
  id: row.id, side: row.side, category: row.category, status: row.closed_at ? 'resolved' : 'open',
  serviceType: row.service_type, createdAt: row.created_at.toISOString(),
});
const reportColumns = 'p.id,p.side,p.category,p.created_at,p.closed_at,o.service_type,p.content_revision';

export async function listMarketplaceReputationReportsTx(
  db: PoolClient, input: Page & { status: MarketplaceReputationReportStatus }, now: Date,
): Promise<MarketplaceReputationReportsPage> {
  const rows = (await db.query<ReportRow>(`
    SELECT ${reportColumns} FROM marketplace_reputation_reports p
    JOIN marketplace_reputations r ON (r.id,r.org_id,r.order_id)=(p.review_id,p.org_id,p.order_id)
    JOIN marketplace_orders o ON (o.org_id,o.id)=(p.org_id,p.order_id)
    JOIN orgs tenant ON tenant.id=o.org_id
    JOIN users customer ON (customer.org_id,customer.id)=(o.org_id,o.client_id)
    JOIN users mentor ON (mentor.org_id,mentor.id)=(o.org_id,o.mentor_id)
    WHERE (p.closed_at IS NULL)=$1 AND p.description IS NOT NULL AND r.removed_at IS NULL
      AND o.source_removed_at IS NULL AND date_trunc('milliseconds',o.content_expires_at)>$2 AND tenant.kind='matraca' AND tenant.status='active'
      AND tenant.privacy_erasure_started_at IS NULL AND customer.privacy_erasure_started_at IS NULL AND mentor.privacy_erasure_started_at IS NULL
    ORDER BY p.created_at,p.id LIMIT $3 OFFSET $4`, [
    input.status === 'open', now, input.pageSize + 1, (input.page - 1) * input.pageSize,
  ])).rows;
  return { reports: rows.slice(0, input.pageSize).map(summary), page: input.page, pageSize: input.pageSize,
    hasMore: rows.length > input.pageSize };
}

async function moderationState(
  db: PoolClient, scope: MarketplaceParticipantsScope, order: MarketplaceOrderRow, id: string, now: Date,
) {
  if (scope.actorSide !== 'operator') throw denied();
  if (!contentAvailable(scope, order, now)) throw missing();
  const row = await currentReviewTx(db, order);
  if (!row) throw missing();
  const report = (await db.query<ReportRow>(`
    SELECT ${reportColumns},p.description FROM marketplace_reputation_reports p
    JOIN marketplace_orders o ON (o.org_id,o.id)=(p.org_id,p.order_id)
    WHERE (p.org_id,p.order_id,p.id,p.review_id)=($1,$2,$3,$4) AND p.description IS NOT NULL`,
  [...keys(order), id, row.id])).rows[0];
  if (!report) throw missing();
  const hiddenBy = report.side === 'mentor' ? row.hidden_by_report_id : row.hidden_reply_by_report_id;
  const allowedActions: MarketplaceReputationModerationAction[] = !report.closed_at ? ['keep', 'hide'] : hiddenBy === id ? ['restore'] : [];
  return { row, report, allowedActions };
}

export async function readMarketplaceReputationModerationTx(
  db: PoolClient, scope: MarketplaceParticipantsScope, order: MarketplaceOrderRow, id: string, clock: MarketplaceCalendarClock,
): Promise<MarketplaceReputationModeration> {
  const { row, report, allowedActions } = await moderationState(db, scope, order, id, await clock(db));
  const reported = (await db.query<MarketplaceReputationContent>(`
    SELECT revision,rating,comment,reply FROM marketplace_reputation_versions
    WHERE (org_id,order_id,review_id,revision)=($1,$2,$3,$4) AND rating IS NOT NULL`,
  [...keys(order), row.id, report.content_revision])).rows[0];
  if (!reported) throw missing();
  const decisions = (await db.query<{ action: MarketplaceReputationModerationAction; reason: string; created_at: Date }>(`
    SELECT action,decision_reason AS reason,created_at FROM marketplace_reputation_commands
    WHERE (org_id,order_id,review_id,report_id)=($1,$2,$3,$4) AND decision_reason IS NOT NULL ORDER BY review_revision`,
  [...keys(order), row.id, report.id])).rows.map(decision => ({
    action: decision.action, reason: decision.reason, createdAt: decision.created_at.toISOString(),
  }));
  return { report: summary(report), description: report.description, reported,
    current: { revision: row.content_revision, rating: row.rating, comment: row.comment, reply: row.reply },
    expectedRevision: row.revision, allowedActions, decisions };
}

export async function decideMarketplaceReputationReportTx(
  db: PoolClient, scope: MarketplaceParticipantsScope, order: MarketplaceOrderRow, id: string, input: MarketplaceReputationDecision,
  clock: MarketplaceCalendarClock,
) {
  const { row, report, allowedActions } = await moderationState(db, scope, order, id, await clock(db));
  const fingerprint = interactionFingerprint({ ...input, reportId: id, clientKey: undefined });
  if (await commandAlreadyApplied(db, scope, order, input.clientKey, fingerprint)) {
    return { ...await readMarketplaceReputationModerationTx(db, scope, order, id, clock), replay: true };
  }
  if (input.expectedRevision !== row.revision || !allowedActions.includes(input.action)) throw conflict();
  if (!report.closed_at) {
    await db.query(`UPDATE marketplace_reputation_reports SET revision=revision+1,closed_at=clock_timestamp()
      WHERE (org_id,order_id,id)=($1,$2,$3)`, [...keys(order), id]);
  }
  const visibility = (current: string | null, side: MarketplaceReputationSide) => {
    if (report.side !== side || input.action === 'keep') return current;
    return input.action === 'hide' ? id : null;
  };
  const revision = row.revision + 1;
  await db.query(`UPDATE marketplace_reputations SET revision=$4,hidden_by_report_id=$5,hidden_reply_by_report_id=$6
    WHERE (org_id,order_id,id)=($1,$2,$3)`, [...keys(order), row.id, revision,
    visibility(row.hidden_by_report_id, 'mentor'), visibility(row.hidden_reply_by_report_id, 'client')]);
  await recordCommand(db, scope, order, { ...input, reviewId: row.id, revision, reportId: id, fingerprint });
  return { ...await readMarketplaceReputationModerationTx(db, scope, order, id, clock), replay: false };
}
