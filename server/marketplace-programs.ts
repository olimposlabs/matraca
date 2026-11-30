import { createHash } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import type { PoolClient } from 'pg';
import { MARKETPLACE_SERVICES, type MarketplaceServiceAvailability } from './marketplace-access.js';
import type { MarketplaceParticipantsScope } from './marketplace-access-scope.js';
import { createMarketplaceCalendarClock, type MarketplaceCalendarClock } from './marketplace-calendar-clock.js';
import type { MarketplaceBooking } from './marketplace-calendar-contract.js';
import { readMarketplaceMaterialAccess } from './marketplace-material-access.js';
import { cancelMarketplaceMaterialReaders } from './marketplace-material-retention.js';
import { withMarketplaceOrder, type MarketplaceOrderRow } from './marketplace-order-scope.js';
import {
  MarketplaceProgramError, marketplaceProgramPlanSchema,
  type MarketplaceProgramAcceptCommand, type MarketplaceProgramCase, type MarketplaceProgramCaseReason,
  type MarketplaceProgramCheckIn, type MarketplaceProgramCheckInCommand, type MarketplaceProgramCommand,
  type MarketplaceProgramCommandResult, type MarketplaceProgramFinal, type MarketplaceProgramFinalCommand,
  type MarketplaceProgramHistoryQuery, type MarketplaceProgramPlan, type MarketplaceProgramPlanCommand,
  type MarketplaceProgramPlanPage, type MarketplaceProgramProgress,
  type MarketplaceProgramProgressCommand, type MarketplaceProgramReplyCommand, type MarketplaceProgramStatus,
  type MarketplaceProgramTerms, type MarketplaceProgramView,
} from './marketplace-program-contract.js';
import { readMarketplaceProgramWindowTx } from './marketplace-program-window.js';
import { publishedOfferDocumentSchema } from './mentor-offer-schema.js';

type ProgramOrderKey = Pick<MarketplaceOrderRow, 'org_id' | 'id' | 'service_type'>;
type ProgramSide = MarketplaceProgramView['viewer'];
type ProgramCommandKind = 'plan' | 'progress' | 'check_in' | 'check_in_reply' | 'final' | 'accept';
type ProgramRecord = {
  revision: number;
  duration_weeks: number;
  meeting_count: number;
  meeting_minutes: number;
  check_ins_per_week: number;
  response_business_days: number;
  starts_at: Date;
  activity_ends_at: Date;
  closes_at: Date;
  time_zone: string;
  activity_started_at: Date | null;
  plan_version: number | null;
  final_version: number | null;
  accepted_at: Date | null;
  document: unknown;
  payment_status: string;
  case_reason: MarketplaceProgramCaseReason | null;
  case_opened_at: Date | null;
};
type CheckInRecord = {
  id: string;
  week_number: number;
  client_label: string;
  message: string;
  grant_id: string | null;
  had_evidence: boolean;
  submitted_at: Date;
  response_due_at: Date;
  reply: string | null;
  reply_author_label: string | null;
  replied_at: Date | null;
};

export interface MarketplaceProgramCancellationIntent {
  actorOrgId: string;
  actorUserId: string;
  clientKey: string;
  fingerprint: string;
}

const weekMs = 7 * 24 * 60 * 60 * 1000;
const inlinePlanHistory = 10;
const databaseClock = createMarketplaceCalendarClock();
const missing = () => new MarketplaceProgramError(404, 'Programa de mentoria não encontrado.');
const denied = () => new MarketplaceProgramError(403, 'Você não pode executar esta ação neste programa.');
const conflict = () => new MarketplaceProgramError(409, 'A mentoria mudou ou esta ação não está disponível no momento.');
const keys = (order: ProgramOrderKey): [string, string] => [order.org_id, order.id];

/** Called after the capture, order activation and first confirmed booking in the same transaction. */
export async function initializeMarketplaceProgramTx(
  db: PoolClient, order: MarketplaceOrderRow, booking: MarketplaceBooking, now: Date,
): Promise<void> {
  if (order.service_type !== 'development_mentoring') return;
  if (booking.meetingNumber !== 1 || booking.status !== 'confirmed') throw conflict();
  const { rows: [material] } = await db.query<{ document: unknown; content_expires_at: Date; starts_at: Date; time_zone: string }>(`
    SELECT d.document,o.content_expires_at,b.starts_at,b.time_zone FROM marketplace_orders o
    JOIN marketplace_order_documents d ON (d.org_id,d.order_id)=(o.org_id,o.id)
    JOIN marketplace_payments p ON (p.org_id,p.order_id)=(o.org_id,o.id)
    JOIN marketplace_bookings b ON (b.org_id,b.order_id)=(o.org_id,o.id)
    WHERE o.org_id=$1 AND o.id=$2 AND o.service_type='development_mentoring'
      AND o.status='awaiting_inputs' AND p.status='approved' AND d.content_removed_at IS NULL
      AND b.id=$3 AND b.meeting_number=1 AND b.status='confirmed'`, [...keys(order), booking.id]);
  const snapshot = publishedOfferDocumentSchema.safeParse(material?.document);
  if (!snapshot.success || snapshot.data.serviceType !== 'development_mentoring') throw conflict();
  const terms = snapshot.data.details;
  const window = await readMarketplaceProgramWindowTx(db, {
    startsAt: material.starts_at.toISOString(), timeZone: material.time_zone,
  }, terms);
  if (Date.parse(window.responseClosesAt) >= material.content_expires_at.getTime()) {
    throw new MarketplaceProgramError(409, 'A mentoria completa precisa caber no prazo deste pedido.');
  }

  const created = await db.query(`INSERT INTO marketplace_development_programs
    (org_id,order_id,client_id,mentor_id,duration_weeks,meeting_count,meeting_minutes,check_ins_per_week,
      response_business_days,starts_at,activity_ends_at,closes_at,time_zone,created_at,updated_at)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$14)
    ON CONFLICT(org_id,order_id) DO NOTHING`, [...keys(order), order.client_id, order.mentor_id,
    terms.durationWeeks, terms.meetingCount, terms.meetingMinutes, terms.checkInsPerWeek, terms.responseBusinessDays,
    window.startsAt, window.endsAt, window.responseClosesAt, window.timeZone, now]);
  if (!created.rowCount) return;
  await db.query(`INSERT INTO marketplace_program_meetings(org_id,order_id,meeting_number,booking_id,created_at,updated_at)
    SELECT $1,$2,number,CASE WHEN number=1 THEN $4::uuid END,$5,$5
    FROM generate_series(1,$3::integer) number`, [...keys(order), terms.meetingCount, booking.id, now]);
}

const caseReason = "CASE WHEN c.disputed_at IS NOT NULL THEN 'attendance_disputed' ELSE c.reason END";
const caseView = (reason: MarketplaceProgramCaseReason | null, openedAt: Date | null): MarketplaceProgramCase | null =>
  reason && openedAt ? { reason, openedAt: openedAt.toISOString() } : null;

/** The operational receipt can survive the deletion of all program content. */
export async function readMarketplaceProgramFinanceStateTx(db: PoolClient, order: ProgramOrderKey): Promise<{
  initialized: boolean; activityStarted: boolean; finalDelivered: boolean; accepted: boolean; case: MarketplaceProgramCase | null;
}> {
  const { rows: [row] } = await db.query<{
    initialized: boolean; activity_started: boolean; final_delivered: boolean; accepted: boolean;
    case_reason: MarketplaceProgramCaseReason | null; opened_at: Date | null;
  }>(`SELECT p.order_id IS NOT NULL AS initialized,p.activity_started_at IS NOT NULL AS activity_started,
      p.final_version IS NOT NULL AS final_delivered,p.accepted_at IS NOT NULL AS accepted,${caseReason} AS case_reason,c.opened_at
    FROM marketplace_orders o LEFT JOIN marketplace_development_programs p ON (p.org_id,p.order_id)=(o.org_id,o.id)
    LEFT JOIN marketplace_program_cases c ON (c.org_id,c.order_id)=(o.org_id,o.id)
    WHERE o.org_id=$1 AND o.id=$2 AND o.service_type='development_mentoring'`, keys(order));
  return {
    initialized: row?.initialized ?? false, activityStarted: row?.activity_started ?? false,
    finalDelivered: row?.final_delivered ?? false, accepted: row?.accepted ?? false,
    case: caseView(row?.case_reason ?? null, row?.opened_at ?? null),
  };
}

export async function readMarketplaceProgramCancellationIntentTx(
  db: PoolClient, orgId: string, orderId: string,
): Promise<MarketplaceProgramCancellationIntent | null> {
  const { rows: [row] } = await db.query<MarketplaceProgramCancellationIntent>(`
    SELECT cancellation_actor_org_id AS "actorOrgId",cancellation_actor_user_id AS "actorUserId",
      cancellation_client_key AS "clientKey",cancellation_fingerprint AS fingerprint
    FROM marketplace_program_cases WHERE org_id=$1 AND order_id=$2 AND cancellation_client_key IS NOT NULL`, [orgId, orderId]);
  return row ?? null;
}

/** The caller holds the order lock. Opening a case pauses access without deciding the payment. */
export async function openMarketplaceProgramCaseTx(
  db: PoolClient, order: ProgramOrderKey, input: {
    reason: MarketplaceProgramCaseReason;
    actor: ProgramSide | 'operator' | 'system';
    meetingNumber?: number;
    intent?: MarketplaceProgramCancellationIntent;
    now?: Date;
  },
): Promise<MarketplaceProgramCase> {
  if (order.service_type !== 'development_mentoring') throw conflict();
  const { intent } = input;
  if (intent) {
    const prior = await readMarketplaceProgramCancellationIntentTx(db, order.org_id, order.id);
    if (prior && (prior.fingerprint !== intent.fingerprint || prior.clientKey !== intent.clientKey
      || prior.actorOrgId !== intent.actorOrgId || prior.actorUserId !== intent.actorUserId)) throw conflict();
  }
  const now = input.now ?? await databaseClock(db);
  const written = await db.query(`INSERT INTO marketplace_program_cases AS c
    (org_id,order_id,reason,reported_by,meeting_number,opened_at,
      cancellation_actor_org_id,cancellation_actor_user_id,cancellation_client_key,cancellation_fingerprint)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
    ON CONFLICT(org_id,order_id) DO UPDATE SET
      disputed_at=CASE WHEN c.reason='absence_reported' AND EXCLUDED.reason='attendance_disputed'
        AND c.meeting_number=EXCLUDED.meeting_number THEN COALESCE(c.disputed_at,EXCLUDED.opened_at) ELSE c.disputed_at END,
      cancellation_actor_org_id=COALESCE(c.cancellation_actor_org_id,EXCLUDED.cancellation_actor_org_id),
      cancellation_actor_user_id=COALESCE(c.cancellation_actor_user_id,EXCLUDED.cancellation_actor_user_id),
      cancellation_client_key=COALESCE(c.cancellation_client_key,EXCLUDED.cancellation_client_key),
      cancellation_fingerprint=COALESCE(c.cancellation_fingerprint,EXCLUDED.cancellation_fingerprint)
    WHERE (c.reason='absence_reported' AND EXCLUDED.reason='attendance_disputed'
        AND c.meeting_number=EXCLUDED.meeting_number AND c.disputed_at IS NULL)
      OR (c.cancellation_client_key IS NULL AND EXCLUDED.cancellation_client_key IS NOT NULL)`,
  [...keys(order), input.reason, input.actor, input.meetingNumber ?? null, now,
    intent?.actorOrgId ?? null, intent?.actorUserId ?? null, intent?.clientKey ?? null, intent?.fingerprint ?? null]);
  if (written.rowCount) {
    await db.query(`UPDATE marketplace_development_programs SET revision=revision+1,updated_at=$3
      WHERE org_id=$1 AND order_id=$2 AND accepted_at IS NULL`, [...keys(order), now]);
    await cancelMarketplaceMaterialReaders(db, [], [order.id]);
  }
  const state = await readMarketplaceProgramFinanceStateTx(db, order);
  if (!state.case) throw conflict();
  return state.case;
}

export async function readMarketplaceProgramMeetingEligibilityTx(db: PoolClient, order: MarketplaceOrderRow): Promise<{
  revision: number; startsAt: Date; activityEndsAt: Date; closesAt: Date; timeZone: string; meetingCount: number;
  closed: boolean; caseReason: MarketplaceProgramCaseReason | null; caseMeetingNumber: number | null;
} | null> {
  if (order.service_type !== 'development_mentoring' || order.source_removed_at) return null;
  const { rows: [row] } = await db.query<{
    revision: number; starts_at: Date; activity_ends_at: Date; closes_at: Date; time_zone: string; meeting_count: number;
    closed: boolean; case_reason: MarketplaceProgramCaseReason | null; case_meeting_number: number | null;
  }>(`SELECT p.revision,p.starts_at,p.activity_ends_at,p.closes_at,p.time_zone,p.meeting_count,
      (p.final_version IS NOT NULL OR payment.status<>'approved') AS closed,
      ${caseReason} AS case_reason,c.meeting_number AS case_meeting_number
    FROM marketplace_development_programs p
    JOIN marketplace_payments payment ON (payment.org_id,payment.order_id)=(p.org_id,p.order_id)
    LEFT JOIN marketplace_program_cases c ON (c.org_id,c.order_id)=(p.org_id,p.order_id)
    WHERE p.org_id=$1 AND p.order_id=$2`, keys(order));
  return row ? {
    revision: row.revision, startsAt: row.starts_at, activityEndsAt: row.activity_ends_at, closesAt: row.closes_at,
    timeZone: row.time_zone, meetingCount: row.meeting_count, closed: row.closed || order.status !== 'awaiting_inputs',
    caseReason: row.case_reason, caseMeetingNumber: row.case_meeting_number,
  } : null;
}

/** Scheduling, requesting consent, and providing a destination are preparation, not program work. */
export async function markMarketplaceProgramActivityTx(db: PoolClient, order: ProgramOrderKey, now: Date): Promise<void> {
  await db.query(`UPDATE marketplace_development_programs SET revision=revision+1,activity_started_at=$3,updated_at=$3
    WHERE org_id=$1 AND order_id=$2 AND activity_started_at IS NULL AND final_version IS NULL
      AND created_at<=$3 AND closes_at>$3`, [...keys(order), now]);
}

async function readPlans(
  db: PoolClient, order: ProgramOrderKey, limit: number, beforeVersion?: number,
): Promise<MarketplaceProgramPlan[]> {
  const { rows } = await db.query<{ version: number; document: unknown; author_label: string; published_at: Date }>(`
    SELECT version,document,author_label,published_at FROM marketplace_program_plan_versions
    WHERE org_id=$1 AND order_id=$2 AND ($4::integer IS NULL OR version<$4) ORDER BY version DESC LIMIT $3`,
  [...keys(order), limit, beforeVersion ?? null]);
  return rows.map(row => ({
    ...marketplaceProgramPlanSchema.parse(row.document), version: row.version,
    authorLabel: row.author_label, publishedAt: row.published_at.toISOString(),
  }));
}

async function readProgress(db: PoolClient, order: ProgramOrderKey): Promise<MarketplaceProgramProgress[]> {
  const { rows } = await db.query<{
    item_id: string; plan_version: number; status: MarketplaceProgramProgress['status'];
    response: string; author_label: string; recorded_at: Date;
  }>(`SELECT DISTINCT ON (item_id) item_id,plan_version,status,response,author_label,recorded_at FROM marketplace_program_progress
    WHERE org_id=$1 AND order_id=$2 ORDER BY item_id,revision DESC`, keys(order));
  return rows.map(row => ({
    itemId: row.item_id, planVersion: row.plan_version, status: row.status, response: row.response,
    authorLabel: row.author_label, updatedAt: row.recorded_at.toISOString(),
  }));
}

async function readFinal(db: PoolClient, order: ProgramOrderKey, version: number): Promise<MarketplaceProgramFinal> {
  const { rows: [row] } = await db.query<{
    version: number; plan_version: number; summary: string; next_step: string; author_label: string; delivered_at: Date;
  }>(`SELECT version,plan_version,summary,next_step,author_label,delivered_at FROM marketplace_program_final_deliveries
    WHERE org_id=$1 AND order_id=$2 AND version=$3`, [...keys(order), version]);
  return {
    version: row.version, planVersion: row.plan_version, summary: row.summary, nextStep: row.next_step,
    authorLabel: row.author_label, deliveredAt: row.delivered_at.toISOString(),
  };
}

async function readCheckIns(
  db: PoolClient, scope: MarketplaceParticipantsScope, order: MarketplaceOrderRow, now: Date,
  evidenceAllowed: boolean, canReply: boolean, services: MarketplaceServiceAvailability, clock: MarketplaceCalendarClock,
): Promise<MarketplaceProgramCheckIn[]> {
  const { rows } = await db.query<CheckInRecord>(`SELECT * FROM marketplace_program_check_ins
    WHERE org_id=$1 AND order_id=$2 ORDER BY week_number,sequence`, keys(order));
  const grantIds = new Set<string>();
  if (evidenceAllowed && rows.some(row => row.grant_id)) {
    const grants = (await db.query<{ id: string }>(`
      SELECT id FROM marketplace_material_grants WHERE org_id=$1 AND order_id=$2 AND revoked_at IS NULL AND expires_at>$3`,
    [...keys(order), now])).rows;
    for (const { id } of grants) {
      if (!rows.some(row => row.grant_id === id)) continue;
      const access = await readMarketplaceMaterialAccess(db, scope, order, id, 'metadata', services, clock);
      if (access.ok) grantIds.add(id);
    }
  }
  return rows.map(row => {
    const grantId = row.grant_id && grantIds.has(row.grant_id) ? row.grant_id : null;
    const evidence: MarketplaceProgramCheckIn['evidence'] = {
      state: grantId ? 'available' : row.had_evidence ? 'unavailable' : 'none', grantId,
    };
    return {
      id: row.id, week: row.week_number, message: row.message, authorLabel: row.client_label, evidence,
      submittedAt: row.submitted_at.toISOString(), responseDueAt: row.response_due_at.toISOString(),
      reply: row.reply !== null && row.reply_author_label && row.replied_at
        ? { message: row.reply, authorLabel: row.reply_author_label, repliedAt: row.replied_at.toISOString() } : null,
      overdue: !row.replied_at && row.response_due_at <= now, canReply: canReply && !row.replied_at,
    };
  });
}

function inactiveView(viewer: ProgramSide, now: Date, status: MarketplaceProgramView['status']): MarketplaceProgramView {
  return {
    viewer, status, serverNow: now.toISOString(), revision: 0,
    startsAt: null, activityEndsAt: null, closesAt: null, timeZone: null, terms: null, objectives: [],
    plan: null, planHistory: [], planHistoryHasMore: false, progress: [], checkIns: [], checkInWeek: null, checkInsRemaining: 0,
    final: null, acceptedAt: null, operationalCase: null, meetingsHeld: 0,
    canPublishPlan: false, canUpdateProgress: false, canOpenCheckIn: false, canReplyCheckIns: false,
    canPublishFinal: false, canAcceptFinal: false,
  };
}

function statusOf(order: MarketplaceOrderRow, row: ProgramRecord, operationalCase: MarketplaceProgramCase | null,
  now: Date): MarketplaceProgramStatus {
  if (order.status === 'cancelled') return 'cancelled';
  if (operationalCase) return 'needs_operation';
  if (row.accepted_at) return 'completed';
  if (row.final_version) return 'awaiting_acceptance';
  if (now >= row.closes_at) return 'expired';
  if (now >= row.activity_ends_at) return 'closing';
  return now >= row.starts_at ? 'active' : 'scheduled';
}

async function viewTx(
  db: PoolClient, scope: MarketplaceParticipantsScope, order: MarketplaceOrderRow,
  clock: MarketplaceCalendarClock, services: MarketplaceServiceAvailability,
): Promise<MarketplaceProgramView> {
  const viewer = scope.actorSide;
  if (order.service_type !== 'development_mentoring' || viewer === 'operator') throw missing();
  if (!(viewer === 'client' ? scope.clientActive : scope.mentorActive)) throw denied();
  const { rows: [row] } = await db.query<ProgramRecord>(`SELECT p.*,d.document,payment.status AS payment_status,
      ${caseReason} AS case_reason,c.opened_at AS case_opened_at
    FROM marketplace_development_programs p
    JOIN marketplace_order_documents d ON(d.org_id,d.order_id)=(p.org_id,p.order_id) AND d.content_removed_at IS NULL
    JOIN marketplace_payments payment ON(payment.org_id,payment.order_id)=(p.org_id,p.order_id)
    LEFT JOIN marketplace_program_cases c ON(c.org_id,c.order_id)=(p.org_id,p.order_id)
    WHERE p.org_id=$1 AND p.order_id=$2`, keys(order));
  const now = await clock(db);
  if (!row && order.status === 'awaiting_payment') throw missing();
  const snapshot = publishedOfferDocumentSchema.safeParse(row?.document);
  if (!row || order.source_removed_at || order.content_expires_at <= now || !scope.partiesAvailable
    || !snapshot.success || snapshot.data.serviceType !== 'development_mentoring'
    || (viewer === 'mentor' && (!scope.mentorApproved || scope.blocked))) {
    return inactiveView(viewer, now, order.status === 'cancelled' ? 'cancelled' : 'removed');
  }

  const operationalCase = caseView(row.case_reason, row.case_opened_at);
  const status = statusOf(order, row, operationalCase, now);
  const live = !operationalCase && order.status === 'awaiting_inputs' && row.payment_status === 'approved'
    && scope.clientActive && scope.mentorApproved && !scope.blocked && services.development_mentoring;
  const active = live && status === 'active';
  const planning = live && (status === 'scheduled' || status === 'active');
  const closing = live && status === 'closing';
  const canReply = viewer === 'mentor' && (active || closing);
  const planHistory = await readPlans(db, order, inlinePlanHistory + 2);
  const plan = planHistory.shift() ?? null;
  const planHistoryHasMore = planHistory.length > inlinePlanHistory;
  if (planHistoryHasMore) planHistory.pop();
  const progress = await readProgress(db, order);
  const checkIns = await readCheckIns(db, scope, order, now, active, canReply, services, clock);
  const final = row.final_version ? await readFinal(db, order, row.final_version) : null;
  const { rows: [{ held }] } = await db.query<{ held: number }>(`
    SELECT count(*)::int AS held FROM marketplace_program_meetings
    WHERE org_id=$1 AND order_id=$2 AND client_claim='held' AND mentor_claim='held'`, keys(order));
  const checkInWeek = active ? Math.floor((now.getTime() - row.starts_at.getTime()) / weekMs) + 1 : null;
  const checkInsRemaining = checkInWeek
    ? row.check_ins_per_week - checkIns.filter(checkIn => checkIn.week === checkInWeek).length : 0;
  const completedItems = new Set(progress.filter(item => item.status === 'completed').map(item => item.itemId));
  const meetsPlan = !!plan && plan.items.every(item => !item.required || completedItems.has(item.id));
  const terms: MarketplaceProgramTerms = {
    durationWeeks: row.duration_weeks, meetingCount: row.meeting_count, meetingMinutes: row.meeting_minutes,
    checkInsPerWeek: row.check_ins_per_week, responseBusinessDays: row.response_business_days,
  };
  return {
    viewer, revision: row.revision, status, serverNow: now.toISOString(), startsAt: row.starts_at.toISOString(),
    activityEndsAt: row.activity_ends_at.toISOString(), closesAt: row.closes_at.toISOString(), timeZone: row.time_zone,
    terms, objectives: snapshot.data.objectives, plan, planHistory, planHistoryHasMore, progress, checkIns,
    checkInWeek, checkInsRemaining, final,
    acceptedAt: row.accepted_at?.toISOString() ?? null, operationalCase, meetingsHeld: held,
    canPublishPlan: viewer === 'mentor' && planning,
    canUpdateProgress: viewer === 'client' && planning && !!plan,
    canOpenCheckIn: viewer === 'client' && active && checkInsRemaining > 0,
    canReplyCheckIns: checkIns.some(checkIn => checkIn.canReply),
    canPublishFinal: viewer === 'mentor' && closing && held === row.meeting_count && meetsPlan && checkIns.every(checkIn => checkIn.reply),
    canAcceptFinal: viewer === 'client' && live && status === 'awaiting_acceptance',
  };
}

export async function getMarketplaceProgram(
  request: FastifyRequest, id: string, clock: MarketplaceCalendarClock, services: MarketplaceServiceAvailability = MARKETPLACE_SERVICES,
) {
  return withMarketplaceOrder(request, id, { write: false }, (db, scope, order) => viewTx(db, scope, order, clock, services));
}

export async function readMarketplaceProgramPlanHistory(
  request: FastifyRequest, id: string, query: MarketplaceProgramHistoryQuery,
  clock: MarketplaceCalendarClock, services: MarketplaceServiceAvailability,
): Promise<MarketplaceProgramPlanPage> {
  return withMarketplaceOrder(request, id, { write: false }, async (db, scope, order) => {
    const current = await viewTx(db, scope, order, clock, services);
    if (!current.revision) throw missing();
    const versions = await readPlans(db, order, query.pageSize + 1, query.beforeVersion);
    const hasMore = versions.length > query.pageSize;
    if (hasMore) versions.pop();
    return { versions, nextBeforeVersion: hasMore ? versions.at(-1)!.version : null };
  });
}

type ProgramEffect = (
  db: PoolClient, scope: MarketplaceParticipantsScope, order: MarketplaceOrderRow, view: MarketplaceProgramView,
) => Promise<void>;

async function command(
  request: FastifyRequest, id: string, input: MarketplaceProgramCommand, kind: ProgramCommandKind,
  side: ProgramSide, clock: MarketplaceCalendarClock, services: MarketplaceServiceAvailability,
  effect: ProgramEffect, checkInId?: string,
): Promise<MarketplaceProgramCommandResult> {
  return withMarketplaceOrder(request, id, { write: true }, async (db, scope, order) => {
    if (order.service_type !== 'development_mentoring' || scope.actorSide === 'operator') throw missing();
    if (scope.actorSide !== side) throw denied();
    const view = await viewTx(db, scope, order, clock, services);
    if (!view.revision) throw missing();
    const fingerprint = createHash('sha256').update(JSON.stringify({ kind, checkInId, ...input })).digest('hex');
    const { rows: [prior] } = await db.query<{ fingerprint: string }>(`
      SELECT fingerprint FROM marketplace_program_commands WHERE org_id=$1 AND order_id=$2 AND actor_id=$3 AND client_key=$4`,
    [...keys(order), scope.actor.user.id, input.clientKey]);
    if (prior) {
      if (prior.fingerprint !== fingerprint) throw conflict();
      return { program: view, replay: true };
    }
    if (view.revision !== input.expectedRevision) throw conflict();
    await effect(db, scope, order, view);
    await db.query(`INSERT INTO marketplace_program_commands(org_id,order_id,actor_id,client_key,revision,fingerprint,kind)
      VALUES($1,$2,$3,$4,$5,$6,$7)`, [...keys(order), scope.actor.user.id, input.clientKey, view.revision + 1, fingerprint, kind]);
    return { program: await viewTx(db, scope, order, clock, services), replay: false };
  });
}

function authorLabel(scope: MarketplaceParticipantsScope) {
  return scope.actorSide === 'mentor' ? scope.mentorProfile!.displayName
    : scope.actor.user.name.trim().slice(0, 160) || 'Cliente';
}

async function advance(
  db: PoolClient, order: ProgramOrderKey, now: string, change: { activity?: boolean; plan?: number; final?: number; accepted?: boolean } = {},
) {
  await db.query(`UPDATE marketplace_development_programs SET revision=revision+1,updated_at=$3,
    activity_started_at=CASE WHEN $4 THEN COALESCE(activity_started_at,$3) ELSE activity_started_at END,
    plan_version=COALESCE($5,plan_version),final_version=COALESCE($6,final_version),
    accepted_at=CASE WHEN $7 THEN $3 ELSE accepted_at END WHERE org_id=$1 AND order_id=$2`,
  [...keys(order), now, change.activity ?? false, change.plan ?? null, change.final ?? null, change.accepted ?? false]);
}

export async function publishMarketplaceProgramPlan(
  request: FastifyRequest, id: string, input: MarketplaceProgramPlanCommand,
  clock: MarketplaceCalendarClock, services: MarketplaceServiceAvailability,
) {
  return command(request, id, input, 'plan', 'mentor', clock, services, async (db, scope, order, view) => {
    if (!view.canPublishPlan) throw conflict();
    const { rows: [dates] } = await db.query<{ first: string; last: string }>(`
      SELECT to_char(starts_at AT TIME ZONE time_zone,'YYYY-MM-DD') AS first,
        to_char(activity_ends_at AT TIME ZONE time_zone,'YYYY-MM-DD') AS last
      FROM marketplace_development_programs WHERE org_id=$1 AND order_id=$2`, keys(order));
    if (input.items.some(item => item.dueOn && (item.dueOn < dates.first || item.dueOn > dates.last))) {
      throw new MarketplaceProgramError(400, 'Use prazos de tarefas dentro do período de atividades da mentoria.');
    }
    const revisedItems = new Set(input.items.map(item => item.id));
    // IDs preserve the definition originally signed, even after an unused item was removed.
    const changed = await db.query(`SELECT 1 FROM marketplace_program_plan_versions p
      CROSS JOIN LATERAL jsonb_array_elements(p.document->'items') AS previous(item)
      JOIN jsonb_array_elements($3::jsonb) AS revised(item) ON revised.item->>'id'=previous.item->>'id'
      WHERE p.org_id=$1 AND p.order_id=$2 AND revised.item IS DISTINCT FROM previous.item LIMIT 1`,
    [...keys(order), JSON.stringify(input.items)]);
    if (changed.rowCount || view.progress.some(item => !revisedItems.has(item.itemId))) {
      throw new MarketplaceProgramError(409, 'Mantenha os itens que já têm progresso. Use um novo item para uma tarefa diferente.');
    }
    const version = (view.plan?.version ?? 0) + 1;
    const document = { diagnosis: input.diagnosis, objectives: input.objectives, items: input.items };
    await db.query(`INSERT INTO marketplace_program_plan_versions(org_id,order_id,version,author_id,author_label,document,published_at)
      VALUES($1,$2,$3,$4,$5,$6,$7)`, [...keys(order), version, scope.actor.user.id, authorLabel(scope), document, view.serverNow]);
    await advance(db, order, view.serverNow, { activity: true, plan: version });
  });
}

export async function updateMarketplaceProgramProgress(
  request: FastifyRequest, id: string, input: MarketplaceProgramProgressCommand,
  clock: MarketplaceCalendarClock, services: MarketplaceServiceAvailability,
) {
  return command(request, id, input, 'progress', 'client', clock, services, async (db, scope, order, view) => {
    if (!view.canUpdateProgress || !view.plan?.items.some(item => item.id === input.itemId)) throw conflict();
    await db.query(`INSERT INTO marketplace_program_progress(org_id,order_id,item_id,revision,plan_version,client_id,author_label,status,response,recorded_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`, [...keys(order), input.itemId, view.revision + 1,
      view.plan.version, scope.actor.user.id, authorLabel(scope), input.status, input.response, view.serverNow]);
    await advance(db, order, view.serverNow);
  });
}

export async function openMarketplaceProgramCheckIn(
  request: FastifyRequest, id: string, input: MarketplaceProgramCheckInCommand,
  clock: MarketplaceCalendarClock, services: MarketplaceServiceAvailability,
) {
  return command(request, id, input, 'check_in', 'client', clock, services, async (db, scope, order, view) => {
    if (!view.canOpenCheckIn || !view.terms || !view.checkInWeek || !view.startsAt || !view.activityEndsAt || !view.closesAt) throw conflict();
    const evidence = input.grantId
      ? await readMarketplaceMaterialAccess(db, scope, order, input.grantId, 'metadata', services, clock) : null;
    const now = await clock(db);
    if (evidence && (!evidence.ok || evidence.access.expiresAt <= now)) {
      throw new MarketplaceProgramError(422, 'A evidência está indisponível. Escolha um compartilhamento ativo ou envie somente o texto.');
    }
    const week = Math.floor((now.getTime() - Date.parse(view.startsAt)) / weekMs) + 1;
    if (now.getTime() >= Date.parse(view.activityEndsAt) || week !== view.checkInWeek) throw conflict();
    const sequence = view.terms.checkInsPerWeek - view.checkInsRemaining + 1;
    await db.query(`INSERT INTO marketplace_program_check_ins(org_id,order_id,week_number,sequence,client_id,client_label,message,
      grant_id,had_evidence,submitted_at,response_due_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$8::uuid IS NOT NULL,$9,LEAST($12::timestamptz,marketplace_program_business_due($9,$10,$11)))`,
    [...keys(order), week, sequence, scope.actor.user.id, authorLabel(scope), input.message, input.grantId ?? null,
      now, view.timeZone, view.terms.responseBusinessDays, view.closesAt]);
    await advance(db, order, now.toISOString(), { activity: true });
  });
}

export async function replyMarketplaceProgramCheckIn(
  request: FastifyRequest, id: string, checkInId: string, input: MarketplaceProgramReplyCommand,
  clock: MarketplaceCalendarClock, services: MarketplaceServiceAvailability,
) {
  return command(request, id, input, 'check_in_reply', 'mentor', clock, services, async (db, scope, order, view) => {
    if (!view.checkIns.some(checkIn => checkIn.id === checkInId && checkIn.canReply)) throw conflict();
    await db.query(`UPDATE marketplace_program_check_ins SET reply=$4,reply_author_id=$5,reply_author_label=$6,replied_at=$7
      WHERE org_id=$1 AND order_id=$2 AND id=$3 AND replied_at IS NULL`,
    [...keys(order), checkInId, input.message, scope.actor.user.id, authorLabel(scope), view.serverNow]);
    await advance(db, order, view.serverNow);
  }, checkInId);
}

export async function publishMarketplaceProgramFinal(
  request: FastifyRequest, id: string, input: MarketplaceProgramFinalCommand,
  clock: MarketplaceCalendarClock, services: MarketplaceServiceAvailability,
) {
  return command(request, id, input, 'final', 'mentor', clock, services, async (db, scope, order, view) => {
    if (!view.canPublishFinal || !view.plan) throw conflict();
    const version = 1;
    await db.query(`INSERT INTO marketplace_program_final_deliveries
      (org_id,order_id,version,plan_version,author_id,author_label,summary,next_step,delivered_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [...keys(order), version, view.plan.version, scope.actor.user.id, authorLabel(scope), input.summary, input.nextStep, view.serverNow]);
    await advance(db, order, view.serverNow, { final: version });
  });
}

export async function acceptMarketplaceProgramFinal(
  request: FastifyRequest, id: string, input: MarketplaceProgramAcceptCommand,
  clock: MarketplaceCalendarClock, services: MarketplaceServiceAvailability,
) {
  return command(request, id, input, 'accept', 'client', clock, services, async (db, _scope, order, view) => {
    if (!view.canAcceptFinal || view.final?.version !== input.expectedFinalVersion) throw conflict();
    await advance(db, order, view.serverNow, { accepted: true });
    await cancelMarketplaceMaterialReaders(db, [], [order.id]);
  });
}
