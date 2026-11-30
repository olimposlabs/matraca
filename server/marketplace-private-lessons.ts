import { createHash } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import type { PoolClient } from 'pg';
import type { MarketplaceParticipantsScope } from './marketplace-access-scope.js';
import { readCurrentConfirmedBookingTx } from './marketplace-bookings.js';
import { createMarketplaceCalendarClock, type MarketplaceCalendarClock } from './marketplace-calendar-clock.js';
import type { MarketplaceBooking } from './marketplace-calendar-contract.js';
import { withMarketplaceOrder, type MarketplaceOrderRow } from './marketplace-order-scope.js';
import {
  PrivateLessonError,
  type PrivateLessonAttendance, type PrivateLessonAttendanceCommand, type PrivateLessonCase, type PrivateLessonCaseReason,
  type PrivateLessonCommand, type PrivateLessonCommandResult, type PrivateLessonStatus, type PrivateLessonSummaryCommand,
  type PrivateLessonVenue, type PrivateLessonVenueCommand, type PrivateLessonView,
} from './marketplace-private-lesson-contract.js';
import { publishedOfferDocumentSchema } from './mentor-offer-schema.js';

type LessonOrderKey = Pick<MarketplaceOrderRow, 'org_id' | 'id' | 'service_type'>;
type LessonSide = 'client' | 'mentor';
type LessonCommandKind = 'venue' | 'attendance' | 'summary' | 'accept';
type NotificationKind = 'reminder' | 'summary_delivered' | 'summary_accepted';

type LessonRow = {
  revision: number;
  booking_id: string;
  venue: PrivateLessonVenue | null;
  client_claim: PrivateLessonAttendance | null;
  mentor_claim: PrivateLessonAttendance | null;
  summary: string | null;
  next_step: string | null;
  summary_author_label: string | null;
  delivered_at: Date | null;
  accepted_at: Date | null;
};

export interface MarketplacePrivateLessonCancellationIntent {
  actorOrgId: string;
  actorUserId: string;
  clientKey: string;
  fingerprint: string;
}

const actualClock = createMarketplaceCalendarClock();
const reminderLeadMs = 24 * 60 * 60 * 1000;
const conflict = () => new PrivateLessonError(409, 'A aula mudou ou esta ação não está disponível no momento.');
const denied = () => new PrivateLessonError(403, 'Você não pode executar esta ação nesta aula.');
const missing = () => new PrivateLessonError(404, 'Aula particular não encontrada.');

async function readLessonRowTx(db: PoolClient, order: LessonOrderKey): Promise<LessonRow | null> {
  const result = await db.query<LessonRow>(`SELECT revision,booking_id,venue,client_claim,mentor_claim,
    summary,next_step,summary_author_label,delivered_at,accepted_at FROM marketplace_private_lessons
    WHERE org_id=$1 AND order_id=$2`, [order.org_id, order.id]);
  return result.rows[0] ?? null;
}

export async function readMarketplacePrivateLessonCaseTx(
  db: PoolClient, orgId: string, orderId: string,
): Promise<PrivateLessonCase | null> {
  const { rows: [item] } = await db.query<{ reason: PrivateLessonCaseReason; opened_at: Date }>(`
    SELECT CASE WHEN disputed_at IS NOT NULL THEN 'attendance_disputed' ELSE reason END AS reason,opened_at
    FROM marketplace_private_lesson_cases WHERE org_id=$1 AND order_id=$2`, [orgId, orderId]);
  return item ? { reason: item.reason, openedAt: item.opened_at.toISOString() } : null;
}

export async function readMarketplacePrivateLessonCancellationIntentTx(
  db: PoolClient, orgId: string, orderId: string,
): Promise<MarketplacePrivateLessonCancellationIntent | null> {
  const { rows: [intent] } = await db.query<MarketplacePrivateLessonCancellationIntent>(`
    SELECT cancellation_actor_org_id AS "actorOrgId",cancellation_actor_user_id AS "actorUserId",
      cancellation_client_key AS "clientKey",cancellation_fingerprint AS fingerprint
    FROM marketplace_private_lesson_cases
    WHERE org_id=$1 AND order_id=$2 AND cancellation_client_key IS NOT NULL`, [orgId, orderId]);
  return intent ?? null;
}

export async function hasMarketplacePrivateLessonOccurredTx(db: PoolClient, orgId: string, orderId: string): Promise<boolean> {
  const { rows: [result] } = await db.query<{ occurred: boolean }>(`
    SELECT EXISTS(SELECT 1 FROM marketplace_private_lessons
      WHERE org_id=$1 AND order_id=$2 AND (client_claim='held' AND mentor_claim='held' OR delivered_at IS NOT NULL)) AS occurred`,
  [orgId, orderId]);
  return result.occurred;
}

export async function invalidateMarketplacePrivateLessonRemindersTx(db: PoolClient, order: LessonOrderKey, now?: Date) {
  if (order.service_type !== 'private_lesson') return;
  await db.query(`UPDATE marketplace_private_lesson_outbox SET invalidated_at=COALESCE($3,clock_timestamp())
    WHERE org_id=$1 AND order_id=$2 AND kind='reminder' AND invalidated_at IS NULL`,
  [order.org_id, order.id, now ?? null]);
}

/** Caller holds the marketplace order for update. A case records an operational handoff, without touching payment. */
export async function openMarketplacePrivateLessonCaseTx(
  db: PoolClient, order: LessonOrderKey,
  input: {
    reason: PrivateLessonCaseReason;
    actor: LessonSide | 'operator' | 'system';
    intent?: MarketplacePrivateLessonCancellationIntent;
    now?: Date;
  },
): Promise<PrivateLessonCase> {
  if (order.service_type !== 'private_lesson') throw conflict();
  const { intent } = input;
  if (intent) {
    const previous = await readMarketplacePrivateLessonCancellationIntentTx(db, order.org_id, order.id);
    if (previous && (previous.actorOrgId !== intent.actorOrgId || previous.actorUserId !== intent.actorUserId
      || previous.clientKey !== intent.clientKey || previous.fingerprint !== intent.fingerprint)) throw conflict();
  }
  await db.query(`INSERT INTO marketplace_private_lesson_cases AS c(org_id,order_id,reason,reported_by,opened_at,
      cancellation_actor_org_id,cancellation_actor_user_id,cancellation_client_key,cancellation_fingerprint)
    VALUES($1,$2,$3,$4,COALESCE($5,clock_timestamp()),$6,$7,$8,$9)
    ON CONFLICT(org_id,order_id) DO UPDATE SET
      disputed_at=CASE WHEN c.reason='absence_reported' AND EXCLUDED.reason='attendance_disputed'
        THEN COALESCE(c.disputed_at,EXCLUDED.opened_at) ELSE c.disputed_at END,
      cancellation_actor_org_id=COALESCE(c.cancellation_actor_org_id,EXCLUDED.cancellation_actor_org_id),
      cancellation_actor_user_id=COALESCE(c.cancellation_actor_user_id,EXCLUDED.cancellation_actor_user_id),
      cancellation_client_key=COALESCE(c.cancellation_client_key,EXCLUDED.cancellation_client_key),
      cancellation_fingerprint=COALESCE(c.cancellation_fingerprint,EXCLUDED.cancellation_fingerprint)
    WHERE (c.reason='absence_reported' AND EXCLUDED.reason='attendance_disputed' AND c.disputed_at IS NULL)
      OR (c.cancellation_client_key IS NULL AND EXCLUDED.cancellation_client_key IS NOT NULL)`,
  [order.org_id, order.id, input.reason, input.actor, input.now ?? null, intent?.actorOrgId ?? null,
    intent?.actorUserId ?? null, intent?.clientKey ?? null, intent?.fingerprint ?? null]);
  await invalidateMarketplacePrivateLessonRemindersTx(db, order, input.now);
  const operationalCase = await readMarketplacePrivateLessonCaseTx(db, order.org_id, order.id);
  if (!operationalCase) throw conflict();
  return operationalCase;
}

async function enqueue(
  db: PoolClient, order: LessonOrderKey, bookingId: string, recipientIds: string[], kind: NotificationKind, dueAt: Date,
) {
  await db.query(`INSERT INTO marketplace_private_lesson_outbox(org_id,order_id,booking_id,recipient_id,kind,due_at)
    SELECT $1,$2,$3,r.recipient_id,$5,$6 FROM unnest($4::uuid[]) AS r(recipient_id)
    ON CONFLICT(org_id,order_id,booking_id,recipient_id,kind) DO NOTHING`,
  [order.org_id, order.id, bookingId, recipientIds, kind, dueAt]);
}

async function enqueueReminder(db: PoolClient, order: MarketplaceOrderRow, booking: MarketplaceBooking, now: Date) {
  const dueAt = new Date(Math.max(now.getTime(), Date.parse(booking.startsAt) - reminderLeadMs));
  await enqueue(db, order, booking.id, [order.client_id, order.mentor_id], 'reminder', dueAt);
}

/** Caller has confirmed the booking and activated its payment in the same transaction. */
export async function initializeMarketplacePrivateLessonTx(
  db: PoolClient, order: MarketplaceOrderRow, booking: MarketplaceBooking, now?: Date,
) {
  if (order.service_type !== 'private_lesson' || booking.meetingNumber !== 1) return;
  if (booking.status !== 'confirmed') throw conflict();
  const created = await db.query(`INSERT INTO marketplace_private_lessons(org_id,order_id,client_id,mentor_id,booking_id)
    SELECT o.org_id,o.id,o.client_id,o.mentor_id,b.id FROM marketplace_orders o
    JOIN marketplace_payments p ON (p.org_id,p.order_id)=(o.org_id,o.id)
    JOIN marketplace_bookings b ON (b.org_id,b.order_id)=(o.org_id,o.id)
    WHERE o.org_id=$1 AND o.id=$2 AND b.id=$3 AND b.status='confirmed' AND b.meeting_number=1
      AND o.service_type='private_lesson' AND o.status='awaiting_inputs' AND p.status='approved'
    ON CONFLICT(org_id,order_id) DO NOTHING`, [order.org_id, order.id, booking.id]);
  if (!created.rowCount) {
    const existing = await readLessonRowTx(db, order);
    if (existing?.booking_id !== booking.id) throw conflict();
    return;
  }
  await enqueueReminder(db, order, booking, now ?? await actualClock(db));
}

/** The agenda owns booking eligibility and calls this while holding the order, before starting rescheduling. */
export async function mayRescheduleMarketplacePrivateLessonTx(db: PoolClient, order: MarketplaceOrderRow): Promise<boolean> {
  if (order.service_type !== 'private_lesson') return true;
  if (order.status !== 'awaiting_inputs') return false;
  const { rows: [result] } = await db.query<{ allowed: boolean }>(`
    SELECT EXISTS(SELECT 1 FROM marketplace_private_lessons l WHERE l.org_id=$1 AND l.order_id=$2
      AND l.client_claim IS NULL AND l.mentor_claim IS NULL AND l.delivered_at IS NULL AND NOT EXISTS(
        SELECT 1 FROM marketplace_private_lesson_cases c WHERE (c.org_id,c.order_id)=(l.org_id,l.order_id)
      )) AS allowed`, [order.org_id, order.id]);
  return result.allowed;
}

/** The old venue and its reminders belong to the old appointment. Never disclose them on its replacement. */
export async function syncMarketplacePrivateLessonBookingTx(
  db: PoolClient, order: MarketplaceOrderRow, booking: MarketplaceBooking, now?: Date,
) {
  if (order.service_type !== 'private_lesson' || booking.meetingNumber !== 1) return;
  if (booking.status !== 'confirmed' || !await mayRescheduleMarketplacePrivateLessonTx(db, order)) throw conflict();
  const current = await readLessonRowTx(db, order);
  if (current?.booking_id === booking.id) return;
  const at = now ?? await actualClock(db);
  const result = await db.query(`UPDATE marketplace_private_lessons
    SET booking_id=$3,venue=NULL,revision=revision+1,updated_at=$4
    WHERE org_id=$1 AND order_id=$2`, [order.org_id, order.id, booking.id, at]);
  if (!result.rowCount) throw conflict();
  await invalidateMarketplacePrivateLessonRemindersTx(db, order, at);
  await enqueueReminder(db, order, booking, at);
}

function statusOf(
  order: MarketplaceOrderRow, visible: boolean, operationalCase: PrivateLessonCase | null, current: boolean,
  row: LessonRow | null, concludedSlot: boolean, twoConfirmations: boolean,
): PrivateLessonStatus {
  if (!visible) return 'removed';
  if (order.status === 'cancelled') return 'cancelled';
  if (operationalCase) return 'needs_operation';
  if (row?.accepted_at) return 'completed';
  if (row?.delivered_at) return 'delivered';
  if (!current) return 'awaiting_booking';
  if (!concludedSlot) return 'scheduled';
  return twoConfirmations ? 'awaiting_summary' : 'awaiting_attendance';
}

async function viewTx(
  db: PoolClient, scope: MarketplaceParticipantsScope, order: MarketplaceOrderRow, clock: MarketplaceCalendarClock,
): Promise<PrivateLessonView> {
  const side = scope.actorSide;
  if (order.service_type !== 'private_lesson' || side === 'operator') throw missing();
  const ownRole = side === 'client' ? scope.clientActive : scope.mentorActive;
  if (!ownRole) throw denied();

  const booking = await readCurrentConfirmedBookingTx(db, order.org_id, order.id);
  const row = await readLessonRowTx(db, order);
  const operationalCase = await readMarketplacePrivateLessonCaseTx(db, order.org_id, order.id);
  const { rows: [payment] } = await db.query<{ status: string; document: unknown; content_removed_at: Date | null }>(`
    SELECT p.status,d.document,d.content_removed_at FROM marketplace_payments p
    LEFT JOIN marketplace_order_documents d ON(d.org_id,d.order_id)=(p.org_id,p.order_id)
    WHERE p.org_id=$1 AND p.order_id=$2`, [order.org_id, order.id]);
  const now = await clock(db);
  const parsed = publishedOfferDocumentSchema.safeParse(payment?.document);
  const offer = parsed.success && parsed.data.serviceType === 'private_lesson' ? parsed.data : null;
  const visible = !!offer && scope.partiesAvailable && !order.source_removed_at && !payment?.content_removed_at
    && order.content_expires_at > now && (side === 'client' || scope.mentorApproved && !scope.blocked);
  const current = !!row && !!booking && row.booking_id === booking.id;
  const live = visible && current && scope.clientActive && scope.mentorApproved && !scope.blocked
    && order.status === 'awaiting_inputs' && payment?.status === 'approved';
  const concludedSlot = !!booking && Date.parse(booking.endsAt) <= now.getTime();
  const twoConfirmations = row?.client_claim === 'held' && row.mentor_claim === 'held';
  const venueOpen = live && !operationalCase && !concludedSlot;
  const ownClaim = side === 'client' ? row?.client_claim : row?.mentor_claim;
  const { rows: [reminder] } = venueOpen ? await db.query<{ due_at: Date }>(`
    SELECT due_at FROM marketplace_private_lesson_outbox WHERE org_id=$1 AND order_id=$2 AND booking_id=$3
      AND recipient_id=$4 AND kind='reminder' AND invalidated_at IS NULL`,
  [order.org_id, order.id, booking?.id, scope.actor.user.id]) : { rows: [] };

  return {
    viewer: side,
    revision: visible ? row?.revision ?? 0 : 0,
    status: statusOf(order, visible, operationalCase, current, row, concludedSlot, twoConfirmations),
    booking: visible && current ? booking : null,
    format: visible ? offer.format : null,
    objectives: visible ? offer.objectives : [],
    venue: venueOpen ? row.venue : null,
    attendance: { client: visible ? row?.client_claim ?? null : null, mentor: visible ? row?.mentor_claim ?? null : null },
    summary: visible && row?.delivered_at && row.summary && row.next_step && row.summary_author_label
      ? { summary: row.summary, nextStep: row.next_step, authorLabel: row.summary_author_label, deliveredAt: row.delivered_at.toISOString() }
      : null,
    acceptedAt: visible ? row?.accepted_at?.toISOString() ?? null : null,
    operationalCase: visible ? operationalCase : null,
    reminderAt: reminder?.due_at.toISOString() ?? null,
    serverNow: now.toISOString(),
    canSetVenue: venueOpen && side === 'mentor',
    canReportAttendance: live && concludedSlot && !ownClaim && (!operationalCase || operationalCase.reason === 'absence_reported'),
    canPublishSummary: live && !operationalCase && side === 'mentor' && twoConfirmations && !row.delivered_at,
    canAcceptSummary: live && !operationalCase && side === 'client' && !!row.delivered_at && !row.accepted_at,
  };
}

export async function getMarketplacePrivateLesson(request: FastifyRequest, id: string, clock: MarketplaceCalendarClock) {
  return withMarketplaceOrder(request, id, { write: false }, (db, scope, order) => viewTx(db, scope, order, clock));
}

type LessonCommandEffect = (
  db: PoolClient, scope: MarketplaceParticipantsScope, order: MarketplaceOrderRow, view: PrivateLessonView,
) => Promise<void>;

async function command(
  request: FastifyRequest, id: string, input: PrivateLessonCommand, kind: LessonCommandKind,
  clock: MarketplaceCalendarClock, effect: LessonCommandEffect,
): Promise<PrivateLessonCommandResult> {
  return withMarketplaceOrder(request, id, { write: true }, async (db, scope, order) => {
    if (order.service_type !== 'private_lesson' || scope.actorSide === 'operator') throw missing();
    const view = await viewTx(db, scope, order, clock);
    if (view.status === 'removed') throw missing();
    const fingerprint = createHash('sha256').update(JSON.stringify({ kind, ...input })).digest('hex');
    const { rows: [prior] } = await db.query<{ fingerprint: string }>(`
      SELECT fingerprint FROM marketplace_private_lesson_commands
      WHERE org_id=$1 AND order_id=$2 AND actor_id=$3 AND client_key=$4`,
    [order.org_id, order.id, scope.actor.user.id, input.clientKey]);
    if (prior) {
      if (prior.fingerprint !== fingerprint) throw conflict();
      return { lesson: view, replay: true };
    }
    if (view.revision !== input.expectedRevision || view.booking?.id !== input.expectedBookingId) throw conflict();
    await effect(db, scope, order, view);
    await db.query(`INSERT INTO marketplace_private_lesson_commands(org_id,order_id,actor_id,client_key,fingerprint,kind,revision)
      VALUES($1,$2,$3,$4,$5,$6,$7)`, [order.org_id, order.id, scope.actor.user.id, input.clientKey, fingerprint, kind, view.revision + 1]);
    return { lesson: await viewTx(db, scope, order, clock), replay: false };
  });
}

export async function setMarketplacePrivateLessonVenue(
  request: FastifyRequest, id: string, input: PrivateLessonVenueCommand, clock: MarketplaceCalendarClock,
) {
  return command(request, id, input, 'venue', clock, async (db, scope, order, view) => {
    if (scope.actorSide !== 'mentor') throw denied();
    if (!view.canSetVenue) throw conflict();
    if (view.format !== input.venue.kind) throw new PrivateLessonError(400, 'Informe o destino correspondente ao formato contratado.');
    await db.query(`UPDATE marketplace_private_lessons SET venue=$3,revision=revision+1,updated_at=$4
      WHERE org_id=$1 AND order_id=$2`, [order.org_id, order.id, input.venue, view.serverNow]);
  });
}

export async function reportMarketplacePrivateLessonAttendance(
  request: FastifyRequest, id: string, input: PrivateLessonAttendanceCommand, clock: MarketplaceCalendarClock,
) {
  return command(request, id, input, 'attendance', clock, async (db, scope, order, view) => {
    if (!view.canReportAttendance) throw conflict();
    const side = scope.actorSide === 'client' ? 'client' : 'mentor';
    await db.query(`UPDATE marketplace_private_lessons SET ${side}_claim=$3,${side}_reported_at=$4,
      revision=revision+1,updated_at=$4 WHERE org_id=$1 AND order_id=$2`, [order.org_id, order.id, input.claim, view.serverNow]);
    const counterpart = view.attendance[side === 'client' ? 'mentor' : 'client'];
    if (input.claim === 'other_absent' || counterpart === 'other_absent') {
      const reason = counterpart ? 'attendance_disputed' : 'absence_reported';
      await openMarketplacePrivateLessonCaseTx(db, order, { reason, actor: side, now: new Date(view.serverNow) });
    }
  });
}

export async function publishMarketplacePrivateLessonSummary(
  request: FastifyRequest, id: string, input: PrivateLessonSummaryCommand, clock: MarketplaceCalendarClock,
) {
  return command(request, id, input, 'summary', clock, async (db, scope, order, view) => {
    if (scope.actorSide !== 'mentor') throw denied();
    if (!view.canPublishSummary || !scope.mentorProfile) throw conflict();
    await db.query(`UPDATE marketplace_private_lessons SET summary=$3,next_step=$4,summary_author_id=$5,
      summary_author_label=$6,delivered_at=$7,revision=revision+1,updated_at=$7 WHERE org_id=$1 AND order_id=$2`,
    [order.org_id, order.id, input.summary, input.nextStep, scope.actor.user.id, scope.mentorProfile.displayName, view.serverNow]);
    await enqueue(db, order, input.expectedBookingId, [order.client_id], 'summary_delivered', new Date(view.serverNow));
  });
}

export async function acceptMarketplacePrivateLessonSummary(
  request: FastifyRequest, id: string, input: PrivateLessonCommand, clock: MarketplaceCalendarClock,
) {
  return command(request, id, input, 'accept', clock, async (db, scope, order, view) => {
    if (scope.actorSide !== 'client') throw denied();
    if (!view.canAcceptSummary) throw conflict();
    await db.query(`UPDATE marketplace_private_lessons SET accepted_at=$3,revision=revision+1,updated_at=$3
      WHERE org_id=$1 AND order_id=$2`, [order.org_id, order.id, view.serverNow]);
    await enqueue(db, order, input.expectedBookingId, [order.mentor_id], 'summary_accepted', new Date(view.serverNow));
  });
}
