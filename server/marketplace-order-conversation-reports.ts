import type { FastifyRequest } from 'fastify';
import type { PoolClient } from 'pg';
import type { MarketplaceParticipantsScope } from './marketplace-access-scope.js';
import { consumeMarketplaceAction, MarketplaceInteractionError } from './marketplace-action-limits.js';
import {
  MARKETPLACE_INTERACTION_LIMITS, type ReportCategory, type ReportDecisionCreate, type ReportStatus, type ReportSummary,
} from './marketplace-conversation-contract.js';
import { interactionConflict, interactionFingerprint, interactionUnavailable } from './marketplace-conversations.js';
import { invalidateMarketplaceMessageNotificationTx } from './marketplace-notifications.js';
import { readMarketplaceOrderConversationAccessTx, type MarketplaceOrderConversationRuntime } from './marketplace-order-conversation.js';
import type {
  MarketplaceOrderConversationReport, MarketplaceOrderConversationReportsPage, MarketplaceOrderReportCreate,
  OperatorMarketplaceOrderReport, OperatorMarketplaceOrderReportDetail,
} from './marketplace-order-conversation-contract.js';
import { withMarketplaceOrder, type MarketplaceOrderRow } from './marketplace-order-scope.js';
import { requireMentorOperator } from './mentor-profiles.js';

interface ReportRow {
  id: string;
  org_id: string;
  order_id: string | null;
  message_id: string | null;
  order_message_id: string | null;
  status: ReportStatus;
  revision: number;
  category: ReportCategory;
  fingerprint: string | null;
  description: string | null;
  content_removed_at: Date | null;
  created_at: Date;
  closed_at: Date | null;
}

const reportColumns = 'id,org_id,order_id,message_id,order_message_id,status,revision,category,fingerprint,description,content_removed_at,created_at,closed_at';
const notFound = () => new MarketplaceInteractionError(404, 'Denúncia não encontrada.');

function reportSummary(row: ReportRow): ReportSummary {
  return { id: row.id, status: row.status,
    category: row.category, messageId: row.order_message_id ?? row.message_id,
    createdAt: row.created_at.toISOString(), closedAt: row.closed_at?.toISOString() ?? null };
}
function reportView(row: ReportRow): MarketplaceOrderConversationReport {
  return { ...reportSummary(row), origin: row.order_id ? 'order' : 'proposal' };
}
function operatorView(row: ReportRow): OperatorMarketplaceOrderReport {
  return { ...reportSummary(row), orgId: row.org_id, orderId: row.order_id!, reportRevision: row.revision };
}

export async function readMarketplaceOrderConversationReportsTx(
  client: PoolClient, scope: MarketplaceParticipantsScope, order: MarketplaceOrderRow, page: { page: number; pageSize: number },
  runtime: MarketplaceOrderConversationRuntime,
): Promise<MarketplaceOrderConversationReportsPage> {
  if (!(await readMarketplaceOrderConversationAccessTx(client, scope, order, runtime)).canRead) {
    return { ...page, reports: [], hasMore: false };
  }
  const rows = (await client.query<ReportRow>(`
    SELECT ${reportColumns} FROM marketplace_reports r
    WHERE r.org_id=$1 AND r.reporter_id=$2 AND (r.order_id=$3 OR (
      r.proposal_id=$4 AND r.proposal_version=$5 AND (r.message_id IS NULL OR EXISTS(
        SELECT 1 FROM marketplace_messages m WHERE m.org_id=$1 AND m.proposal_id=$4
          AND m.proposal_version=$5 AND m.id=r.message_id AND m.created_at<=$6
      ))
    )) ORDER BY r.created_at DESC,r.id DESC LIMIT $7 OFFSET $8`,
  [scope.orgId, scope.actor.user.id, order.id, order.proposal_id, order.proposal_version, order.contracted_at,
    page.pageSize + 1, (page.page - 1) * page.pageSize])).rows;
  return { ...page, reports: rows.slice(0, page.pageSize).map(reportView), hasMore: rows.length > page.pageSize };
}

async function reportOrigin(client: PoolClient, order: MarketplaceOrderRow, actorId: string, messageId: string | null) {
  if (!messageId) return 'order';
  const message = (await client.query<{ origin: 'order' | 'proposal'; sender_id: string; body_removed_at: Date | null }>(`
    SELECT 'order' AS origin,sender_id,body_removed_at FROM marketplace_order_messages WHERE org_id=$1 AND order_id=$2 AND id=$3
    UNION ALL
    SELECT 'proposal' AS origin,sender_id,body_removed_at FROM marketplace_messages
    WHERE org_id=$1 AND proposal_id=$4 AND proposal_version=$5 AND created_at<=$6 AND id=$3`,
  [order.org_id, order.id, messageId, order.proposal_id, order.proposal_version, order.contracted_at])).rows[0];
  if (!message || message.sender_id === actorId) throw new MarketplaceInteractionError(404, 'Mensagem não encontrada neste contexto.');
  if (message.body_removed_at) throw interactionUnavailable();
  return message.origin;
}

export async function createMarketplaceOrderConversationReportTx(
  client: PoolClient, scope: MarketplaceParticipantsScope, order: MarketplaceOrderRow, input: MarketplaceOrderReportCreate,
  runtime: MarketplaceOrderConversationRuntime,
) {
  if (!(await readMarketplaceOrderConversationAccessTx(client, scope, order, runtime)).canReport) throw interactionUnavailable();
  const actorId = scope.actor.user.id;
  const fingerprint = interactionFingerprint({ orderId: order.id, ...input, clientKey: undefined });
  const old = (await client.query<ReportRow>(`
    SELECT ${reportColumns} FROM marketplace_reports WHERE org_id=$1 AND reporter_id=$2 AND client_key=$3`,
  [scope.orgId, actorId, input.clientKey])).rows[0];
  if (old) {
    if (old.fingerprint !== fingerprint) throw interactionConflict();
    return { created: false, report: reportView(old) };
  }
  const origin = await reportOrigin(client, order, actorId, input.messageId);
  const proposalId = origin === 'proposal' ? order.proposal_id : null;
  const revision = origin === 'proposal' ? order.proposal_version : null;
  const orderId = origin === 'order' ? order.id : null;
  const existing = await client.query(`
    SELECT 1 FROM marketplace_reports WHERE org_id=$1 AND reporter_id=$2 AND status='open' AND (
      (order_id=$3 AND order_message_id IS NOT DISTINCT FROM $5::uuid)
      OR (proposal_id=$4 AND message_id IS NOT DISTINCT FROM $5::uuid)
    )`, [scope.orgId, actorId, orderId, proposalId, input.messageId]);
  if (existing.rowCount) throw new MarketplaceInteractionError(409, 'Já existe uma denúncia sua aberta para este contexto.');
  await consumeMarketplaceAction(client, scope.orgId, actorId, 'report_submit', 'account', MARKETPLACE_INTERACTION_LIMITS.reportsPerDay, 86400);
  if (!(await readMarketplaceOrderConversationAccessTx(client, scope, order, runtime)).canReport) throw interactionUnavailable();
  const row = (await client.query<ReportRow>(`
    INSERT INTO marketplace_reports
      (org_id,request_id,proposal_id,client_id,mentor_id,reporter_id,proposal_version,message_id,order_id,order_message_id,category,description,client_key,fingerprint)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) ON CONFLICT DO NOTHING RETURNING ${reportColumns}`,
  [scope.orgId, origin === 'proposal' ? order.request_id : null, proposalId, scope.clientId, scope.mentorId, actorId,
    revision, origin === 'proposal' ? input.messageId : null, orderId, origin === 'order' ? input.messageId : null,
    input.category, input.description, input.clientKey, fingerprint])).rows[0];
  if (!row) throw interactionConflict();
  return { created: true, report: reportView(row) };
}

interface OperatorTarget { reportId: string }
async function withOrderReportOperator<T>(
  request: FastifyRequest, target: OperatorTarget, write: boolean,
  run: (client: PoolClient, scope: MarketplaceParticipantsScope, order: MarketplaceOrderRow, report: ReportRow) => Promise<T>,
): Promise<T> {
  await requireMentorOperator(request);
  const reference = (await request.server.db.query<{ order_id: string }>(`
    SELECT order_id FROM marketplace_reports WHERE id=$1 AND order_id IS NOT NULL`, [target.reportId])).rows[0];
  if (!reference) throw notFound();
  return withMarketplaceOrder(request, reference.order_id, { write, allowOperator: true }, async (client, scope, order) => {
    if (scope.actorSide !== 'operator') throw notFound();
    const row = (await client.query<ReportRow>(`
      SELECT ${reportColumns} FROM marketplace_reports WHERE org_id=$1 AND order_id=$2 AND id=$3 ${write ? 'FOR UPDATE' : 'FOR SHARE'}`,
    [scope.orgId, order.id, target.reportId])).rows[0];
    if (!row) throw notFound();
    return run(client, scope, order, row);
  });
}

async function contextAvailable(
  client: PoolClient, scope: MarketplaceParticipantsScope, order: MarketplaceOrderRow, report: ReportRow,
  runtime: MarketplaceOrderConversationRuntime,
): Promise<boolean> {
  if (!scope.partiesAvailable || !order.contracted_at || order.source_removed_at || report.content_removed_at) return false;
  return order.content_expires_at > await runtime.clock(client);
}

async function auditContext(
  client: PoolClient, scope: MarketplaceParticipantsScope, order: MarketplaceOrderRow, reportId: string,
  reason: 'reported_context' | 'content_removed' | 'case_closed',
) {
  if (!scope.partiesAvailable || order.source_removed_at) return;
  await client.query(`
    INSERT INTO marketplace_moderation_access_events(target_org_id,report_id,actor_org_id,actor_user_id,outcome,reason_code,bucket)
    VALUES($1,$2,$3,$4,$5,$6,date_bin(interval '10 minutes',clock_timestamp(),timestamptz '2000-01-01')) ON CONFLICT DO NOTHING`,
  [scope.orgId, reportId, scope.actor.org.id, scope.actor.user.id, reason === 'reported_context' ? 'allowed' : 'unavailable', reason]);
}

async function operatorDetail(
  client: PoolClient, scope: MarketplaceParticipantsScope, order: MarketplaceOrderRow, report: ReportRow,
  runtime: MarketplaceOrderConversationRuntime,
): Promise<OperatorMarketplaceOrderReportDetail> {
  const available = await contextAvailable(client, scope, order, report, runtime);
  const last = (await client.query<{
    action: 'resolve' | 'dismiss'; hide_message: boolean; reason: string | null; content_removed_at: Date | null; created_at: Date;
  }>(`SELECT action,hide_message,reason,content_removed_at,created_at FROM marketplace_report_decisions
    WHERE org_id=$1 AND report_id=$2 ORDER BY report_revision DESC LIMIT 1`, [scope.orgId, report.id])).rows[0];
  const canDecide = available && report.status === 'open';
  const result: OperatorMarketplaceOrderReportDetail = {
    report: operatorView(report), context: null, canDecide,
    decision: last ? { action: last.action, hideMessage: last.hide_message,
      reason: available && !last.content_removed_at ? last.reason : null, createdAt: last.created_at.toISOString() } : null,
  };
  if (!canDecide) {
    await auditContext(client, scope, order, report.id, available ? 'case_closed' : 'content_removed');
    return result;
  }
  const target = report.order_message_id ? (await client.query<{
    id: string; sender_id: string; body: string | null; body_removed_at: Date | null; hidden_at: Date | null; created_at: Date;
  }>(`SELECT id,sender_id,body,body_removed_at,hidden_at,created_at FROM marketplace_order_messages
    WHERE org_id=$1 AND order_id=$2 AND id=$3`, [scope.orgId, order.id, report.order_message_id])).rows[0] : null;
  result.context = { description: report.description!, message: target ? {
    id: target.id, sender: target.sender_id === scope.clientId ? 'client' : 'mentor',
    body: target.body_removed_at ? null : target.body, contentState: target.body_removed_at ? 'removed' : target.hidden_at ? 'hidden' : 'visible',
    createdAt: target.created_at.toISOString(),
  } : null };
  await auditContext(client, scope, order, report.id, 'reported_context');
  return result;
}

export async function readMarketplaceOrderReport(
  request: FastifyRequest, reportId: string, runtime: MarketplaceOrderConversationRuntime,
) {
  return withOrderReportOperator(request, { reportId }, false,
    (client, scope, order, report) => operatorDetail(client, scope, order, report, runtime));
}

export async function decideMarketplaceOrderReport(
  request: FastifyRequest, reportId: string, input: ReportDecisionCreate, runtime: MarketplaceOrderConversationRuntime,
) {
  return withOrderReportOperator(request, { reportId }, true, async (client, scope, order, report) => {
    if (!await contextAvailable(client, scope, order, report, runtime)) throw interactionUnavailable();
    if (report.status !== 'open' || report.revision !== input.expectedRevision) throw interactionConflict();
    if (input.hideMessage) {
      if (!report.order_message_id) throw new MarketplaceInteractionError(400, 'Esta denúncia não aponta uma mensagem para ocultar.');
      const target = (await client.query<{ hidden_at: Date | null; body_removed_at: Date | null }>(`
        SELECT hidden_at,body_removed_at FROM marketplace_order_messages WHERE org_id=$1 AND order_id=$2 AND id=$3 FOR UPDATE`,
      [scope.orgId, order.id, report.order_message_id])).rows[0];
      if (!target || target.body_removed_at) throw interactionConflict();
      if (!target.hidden_at) {
        await client.query(`UPDATE marketplace_order_messages SET hidden_at=clock_timestamp() WHERE org_id=$1 AND order_id=$2 AND id=$3`,
          [scope.orgId, order.id, report.order_message_id]);
        await invalidateMarketplaceMessageNotificationTx(client, scope.orgId, report.order_message_id);
      }
    }
    const closedAt = await runtime.clock(client), status = input.action === 'resolve' ? 'resolved' : 'dismissed';
    await client.query(`UPDATE marketplace_reports SET status=$3,revision=revision+1,closed_at=$4 WHERE org_id=$1 AND id=$2`,
      [scope.orgId, report.id, status, closedAt]);
    await client.query(`INSERT INTO marketplace_report_decisions(org_id,report_id,report_revision,action,hide_message,reason,actor_org_id,actor_user_id)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8)`, [scope.orgId, report.id, report.revision + 1, input.action, input.hideMessage,
      input.reason, scope.actor.org.id, scope.actor.user.id]);
    return operatorDetail(client, scope, order, { ...report, status, revision: report.revision + 1, closed_at: closedAt }, runtime);
  });
}

export async function listMarketplaceOrderReports(
  request: FastifyRequest, page: { status: ReportStatus; page: number; pageSize: number }, runtime: MarketplaceOrderConversationRuntime,
) {
  return request.server.db.transaction(async (client) => {
    await requireMentorOperator(request, client);
    const now = await runtime.clock(client);
    const rows = (await client.query<ReportRow>(`
      SELECT r.id,r.org_id,r.order_id,r.order_message_id,r.message_id,r.status,r.revision,r.category,r.created_at,r.closed_at
      FROM marketplace_reports r JOIN marketplace_orders o ON (o.org_id,o.id)=(r.org_id,r.order_id)
      JOIN orgs org ON org.id=r.org_id
      JOIN users c ON (c.org_id,c.id)=(r.org_id,r.client_id)
      JOIN users m ON (m.org_id,m.id)=(r.org_id,r.mentor_id)
      WHERE r.status=$1 AND o.source_removed_at IS NULL AND o.content_expires_at>$4 AND r.content_removed_at IS NULL
        AND org.kind='matraca' AND org.status='active' AND org.privacy_erasure_started_at IS NULL
        AND c.privacy_erasure_started_at IS NULL AND m.privacy_erasure_started_at IS NULL
      ORDER BY r.created_at,r.id LIMIT $2 OFFSET $3`, [page.status, page.pageSize + 1, (page.page - 1) * page.pageSize, now])).rows;
    return { reports: rows.slice(0, page.pageSize).map(operatorView), page: page.page, pageSize: page.pageSize, hasMore: rows.length > page.pageSize };
  });
}
