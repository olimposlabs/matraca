import { createHash } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import type { PoolClient } from 'pg';
import type { MarketplaceServiceAvailability } from './marketplace-access.js';
import type { MarketplaceParticipantsScope } from './marketplace-access-scope.js';
import {
  acceptMarketplaceRescheduleTx, bookingConflict, declineMarketplaceRescheduleTx,
  proposeMarketplaceRescheduleTx, readMarketplaceOrderBookingTx, readPendingMarketplaceRescheduleTx,
  scheduleMarketplaceProgramBookingTx, type BookingSide, type MarketplaceBookingRow,
} from './marketplace-bookings.js';
import type { MarketplaceCalendarClock } from './marketplace-calendar-clock.js';
import {
  MarketplaceCalendarError, type MarketplaceBooking, type MarketplaceSlotSearch,
} from './marketplace-calendar-contract.js';
import {
  listMarketplaceSlotsTx, lockMarketplaceCalendarTx, quoteMarketplaceSlotTx, type MarketplaceCalendarTarget,
} from './marketplace-calendars.js';
import { withMarketplaceOrder, type MarketplaceOrderRow } from './marketplace-order-scope.js';
import type {
  PrivateLessonAttendance, PrivateLessonAttendanceCommand, PrivateLessonVenue, PrivateLessonVenueCommand,
} from './marketplace-private-lesson-contract.js';
import type {
  MarketplaceProgramMeetingReschedule, MarketplaceProgramMeetingSchedule,
  MarketplaceProgramMeetingStatus, MarketplaceProgramMeetingView,
} from './marketplace-program-meetings-contract.js';
import {
  markMarketplaceProgramActivityTx, openMarketplaceProgramCaseTx, readMarketplaceProgramMeetingEligibilityTx,
} from './marketplace-programs.js';
import { publishedOfferDocumentSchema } from './mentor-offer-schema.js';

export interface MarketplaceProgramMeetingTarget { id: string; meetingNumber: number }
export interface MarketplaceProgramMeetingRuntime {
  clock: MarketplaceCalendarClock;
  services: MarketplaceServiceAvailability;
}

interface MeetingRow {
  revision: number;
  booking_id: string | null;
  venue: PrivateLessonVenue | null;
  client_claim: PrivateLessonAttendance | null;
  mentor_claim: PrivateLessonAttendance | null;
  document: unknown;
  paid: boolean;
}
type Program = NonNullable<Awaited<ReturnType<typeof readMarketplaceProgramMeetingEligibilityTx>>>;
type ProgramOffer = Extract<ReturnType<typeof publishedOfferDocumentSchema.parse>, { serviceType: 'development_mentoring' }>;
interface MeetingContext {
  order: MarketplaceOrderRow;
  meetingNumber: number;
  meeting: MeetingRow;
  program: Program;
  document: ProgramOffer;
  now: Date;
  side: BookingSide;
  booking: MarketplaceBooking | null;
  current: MarketplaceBooking | null;
  pending: MarketplaceBookingRow | null;
  activePair: boolean;
  writesEnabled: boolean;
}

const notFound = () => new MarketplaceCalendarError(404, 'Encontro da mentoria não encontrado.');
const denied = () => new MarketplaceCalendarError(403, 'Você não pode executar esta ação neste encontro.');
const conflict = () => new MarketplaceCalendarError(409, 'O encontro mudou ou esta ação não está disponível.');

function participant(scope: MarketplaceParticipantsScope, order: MarketplaceOrderRow, now: Date): BookingSide {
  if (order.service_type !== 'development_mentoring' || !scope.partiesAvailable || order.source_removed_at
    || order.content_expires_at <= now || scope.actorSide === 'operator'
    || (scope.actorSide === 'client' ? !scope.clientActive : !scope.mentorApproved || scope.blocked)) throw notFound();
  return scope.actorSide;
}

async function readContext(
  db: PoolClient, scope: MarketplaceParticipantsScope, order: MarketplaceOrderRow, meetingNumber: number,
  runtime: MarketplaceProgramMeetingRuntime,
): Promise<MeetingContext> {
  participant(scope, order, await runtime.clock(db));
  const program = await readMarketplaceProgramMeetingEligibilityTx(db, order);
  if (!program || meetingNumber > program.meetingCount) throw notFound();
  const meeting = (await db.query<MeetingRow>(`
    SELECT m.revision,m.booking_id,m.venue,m.client_claim,m.mentor_claim,d.document,(p.status='approved') AS paid
    FROM marketplace_program_meetings m
    JOIN marketplace_order_documents d ON (d.org_id,d.order_id)=(m.org_id,m.order_id)
    JOIN marketplace_payments p ON (p.org_id,p.order_id)=(m.org_id,m.order_id)
    WHERE m.org_id=$1 AND m.order_id=$2 AND m.meeting_number=$3 AND d.content_removed_at IS NULL`,
  [order.org_id, order.id, meetingNumber])).rows[0];
  const parsed = publishedOfferDocumentSchema.safeParse(meeting?.document);
  if (!meeting || !parsed.success || parsed.data.serviceType !== 'development_mentoring') throw notFound();
  const now = await runtime.clock(db), side = participant(scope, order, now);
  const booking = await readMarketplaceOrderBookingTx(db, order.org_id, order.id, now, meetingNumber);
  const current = booking?.status === 'confirmed' && booking.id === meeting.booking_id ? booking : null;
  const pending = current ? await readPendingMarketplaceRescheduleTx(db, order.org_id, order.id, now, meetingNumber) : null;
  return {
    order, meetingNumber, meeting, program, document: parsed.data, now, side, booking, current,
    pending: pending && pending.replaces_booking_id === current?.id ? pending : null,
    activePair: order.status === 'awaiting_inputs' && meeting.paid && scope.clientActive && scope.mentorApproved && !scope.blocked,
    writesEnabled: runtime.services.development_mentoring,
  };
}

function venueOpen(ctx: MeetingContext): boolean {
  return ctx.activePair && !ctx.program.closed && !ctx.program.caseReason && ctx.now < ctx.program.activityEndsAt
    && !!ctx.current && Date.parse(ctx.current.endsAt) > ctx.now.getTime();
}
function scheduleOpen(ctx: MeetingContext): boolean {
  return ctx.writesEnabled && ctx.activePair && !ctx.program.closed && !ctx.program.caseReason && ctx.now < ctx.program.activityEndsAt;
}
function canSchedule(ctx: MeetingContext): boolean {
  return scheduleOpen(ctx) && ctx.side === 'client' && ctx.meetingNumber > 1 && ctx.meeting.booking_id === null && !ctx.booking;
}
function canRematch(ctx: MeetingContext): boolean {
  return scheduleOpen(ctx) && !!ctx.current && Date.parse(ctx.current.startsAt) > ctx.now.getTime()
    && !ctx.meeting.client_claim && !ctx.meeting.mentor_claim;
}
function otherClaim(ctx: MeetingContext): PrivateLessonAttendance | null {
  return ctx.side === 'client' ? ctx.meeting.mentor_claim : ctx.meeting.client_claim;
}
function canReportAttendance(ctx: MeetingContext): boolean {
  const ownClaim = ctx.side === 'client' ? ctx.meeting.client_claim : ctx.meeting.mentor_claim;
  const mayContest = ctx.program.caseReason === 'absence_reported' && ctx.program.caseMeetingNumber === ctx.meetingNumber
    && otherClaim(ctx) === 'other_absent';
  return ctx.writesEnabled && ctx.activePair && !ctx.program.closed && ctx.now < ctx.program.closesAt
    && !!ctx.current && Date.parse(ctx.current.endsAt) <= ctx.now.getTime() && !ownClaim && (!ctx.program.caseReason || mayContest);
}

async function meetingCalendar(db: PoolClient, ctx: MeetingContext): Promise<MarketplaceCalendarTarget> {
  const neighbors = (await db.query<{ previous_end: Date | null; next_start: Date | null }>(`
    SELECT max(b.ends_at) FILTER(WHERE m.meeting_number<$3) AS previous_end,
      min(b.starts_at) FILTER(WHERE m.meeting_number>$3) AS next_start
    FROM marketplace_program_meetings m JOIN marketplace_bookings b
      ON (b.org_id,b.order_id,b.meeting_number,b.id)=(m.org_id,m.order_id,m.meeting_number,m.booking_id)
    WHERE m.org_id=$1 AND m.order_id=$2 AND b.status='confirmed'`,
  [ctx.order.org_id, ctx.order.id, ctx.meetingNumber])).rows[0];
  return {
    orgId: ctx.order.org_id, mentorId: ctx.order.mentor_id, durationMinutes: ctx.document.details.meetingMinutes,
    availableFrom: null, earliestStartsAt: new Date(Math.max(ctx.program.startsAt.getTime(), neighbors.previous_end?.getTime() ?? -Infinity)),
    latestEndsAt: new Date(Math.min(ctx.program.activityEndsAt.getTime(), ctx.order.content_expires_at.getTime(),
      neighbors.next_start?.getTime() ?? Infinity)),
    excludeBookingId: ctx.current?.id,
  };
}

async function pendingFitsBounds(db: PoolClient, ctx: MeetingContext, pending: MarketplaceBookingRow): Promise<boolean> {
  const target = await meetingCalendar(db, ctx);
  return (!target.earliestStartsAt || pending.starts_at >= target.earliestStartsAt) && pending.busy_ends_at <= target.latestEndsAt;
}

function meetingStatus(ctx: MeetingContext): MarketplaceProgramMeetingStatus {
  if (ctx.order.status === 'cancelled') return 'cancelled';
  const { client_claim, mentor_claim } = ctx.meeting;
  if (client_claim === 'other_absent' || mentor_claim === 'other_absent') return 'needs_operation';
  if (client_claim === 'held' && mentor_claim === 'held') return 'completed';
  if (ctx.program.closed || ctx.program.caseReason || ctx.now >= ctx.program.closesAt) return 'closed';
  if (!ctx.current) return ctx.now < ctx.program.activityEndsAt ? 'unscheduled' : 'closed';
  return Date.parse(ctx.current.endsAt) <= ctx.now.getTime() ? 'awaiting_attendance' : 'scheduled';
}

async function meetingView(db: PoolClient, ctx: MeetingContext): Promise<MarketplaceProgramMeetingView> {
  const { meeting, pending, now } = ctx;
  const rematch = canRematch(ctx);
  return {
    meetingNumber: ctx.meetingNumber, revision: meeting.revision, status: meetingStatus(ctx), format: ctx.document.format,
    booking: ctx.booking, serverNow: now.toISOString(),
    pendingReschedule: pending?.proposed_by ? {
      id: pending.id, startsAt: pending.starts_at.toISOString(), endsAt: pending.ends_at.toISOString(),
      timeZone: pending.time_zone, expiresAt: pending.hold_expires_at.toISOString(), proposedBy: pending.proposed_by,
      canAccept: rematch && pending.proposed_by !== ctx.side && await pendingFitsBounds(db, ctx, pending), canDecline: true,
    } : null,
    venue: venueOpen(ctx) ? meeting.venue : null,
    attendance: { client: meeting.client_claim, mentor: meeting.mentor_claim },
    canSchedule: canSchedule(ctx), canPropose: rematch && !pending,
    canSetVenue: ctx.writesEnabled && ctx.side === 'mentor' && venueOpen(ctx), canReportAttendance: canReportAttendance(ctx),
  };
}

export async function readMarketplaceProgramMeeting(
  request: FastifyRequest, target: MarketplaceProgramMeetingTarget, runtime: MarketplaceProgramMeetingRuntime,
) {
  return withMarketplaceOrder(request, target.id, { write: false }, async (db, scope, order) =>
    meetingView(db, await readContext(db, scope, order, target.meetingNumber, runtime)));
}

export async function searchMarketplaceProgramMeetingSlots(
  request: FastifyRequest, target: MarketplaceProgramMeetingTarget, search: MarketplaceSlotSearch,
  runtime: MarketplaceProgramMeetingRuntime,
) {
  return withMarketplaceOrder(request, target.id, { write: false }, async (db, scope, order) => {
    const ctx = await readContext(db, scope, order, target.meetingNumber, runtime);
    if (!canSchedule(ctx) && (!canRematch(ctx) || ctx.pending)) throw conflict();
    const view = await listMarketplaceSlotsTx(db, await meetingCalendar(db, ctx), search, ctx.now);
    return { ...view, slots: view.slots.filter(slot => slot.startsAt !== ctx.current?.startsAt) };
  });
}

type MeetingCommand = 'schedule' | 'reschedule' | 'accept' | 'decline' | 'venue' | 'attendance';

async function command<T extends { clientKey: string }>(
  request: FastifyRequest, target: MarketplaceProgramMeetingTarget, input: T, action: MeetingCommand,
  runtime: MarketplaceProgramMeetingRuntime, apply: (db: PoolClient, ctx: MeetingContext) => Promise<string>,
) {
  return withMarketplaceOrder(request, target.id, { write: true }, async (db, scope, order) => {
    participant(scope, order, await runtime.clock(db));
    const actorId = scope.actor.user.id;
    const intent = createHash('sha256').update(JSON.stringify({ action, meetingNumber: target.meetingNumber, ...input })).digest('hex');
    const previous = (await db.query<{ fingerprint: string }>(`
      SELECT fingerprint FROM marketplace_booking_commands WHERE org_id=$1 AND order_id=$2 AND actor_id=$3 AND client_key=$4`,
    [order.org_id, order.id, actorId, input.clientKey])).rows[0];
    if (previous) {
      if (previous.fingerprint !== intent) throw conflict();
      const ctx = await readContext(db, scope, order, target.meetingNumber, runtime);
      return { ...await meetingView(db, ctx), replay: true };
    }
    if (action === 'schedule' || action === 'reschedule' || action === 'accept') {
      await lockMarketplaceCalendarTx(db, order.org_id, order.mentor_id);
    }
    const ctx = await readContext(db, scope, order, target.meetingNumber, runtime);
    const bookingId = await apply(db, ctx);
    await db.query(`INSERT INTO marketplace_booking_commands(org_id,order_id,actor_id,client_key,booking_id,fingerprint)
      VALUES($1,$2,$3,$4,$5,$6)`, [order.org_id, order.id, actorId, input.clientKey, bookingId, intent]);
    const updated = await readContext(db, scope, order, target.meetingNumber, runtime);
    return { ...await meetingView(db, updated), replay: false };
  });
}

async function setBooking(db: PoolClient, ctx: MeetingContext, booking: MarketplaceBooking) {
  const result = await db.query(`
    UPDATE marketplace_program_meetings SET booking_id=$4,venue=NULL,revision=revision+1,updated_at=$5
    WHERE org_id=$1 AND order_id=$2 AND meeting_number=$3 AND revision=$6`,
  [ctx.order.org_id, ctx.order.id, ctx.meetingNumber, booking.id, ctx.now, ctx.meeting.revision]);
  if (result.rowCount !== 1) throw conflict();
}

export async function scheduleMarketplaceProgramMeeting(
  request: FastifyRequest, target: MarketplaceProgramMeetingTarget, input: MarketplaceProgramMeetingSchedule,
  runtime: MarketplaceProgramMeetingRuntime,
) {
  return command(request, target, input, 'schedule', runtime, async (db, ctx) => {
    if (ctx.side !== 'client') throw denied();
    if (!canSchedule(ctx) || ctx.meeting.revision !== input.expectedRevision) throw conflict();
    const quote = await quoteMarketplaceSlotTx(db, await meetingCalendar(db, ctx), input.startsAt, ctx.now);
    if (!quote) throw bookingConflict();
    const booking = await scheduleMarketplaceProgramBookingTx(
      db, ctx.order, quote, ctx.now, ctx.program.activityEndsAt, ctx.meetingNumber,
    );
    await setBooking(db, ctx, booking);
    return booking.id;
  });
}

export async function proposeMarketplaceProgramMeetingReschedule(
  request: FastifyRequest, target: MarketplaceProgramMeetingTarget, input: MarketplaceProgramMeetingReschedule,
  runtime: MarketplaceProgramMeetingRuntime,
) {
  return command(request, target, input, 'reschedule', runtime, async (db, ctx) => {
    const current = ctx.current;
    if (!canRematch(ctx) || !current || ctx.pending || current.id !== input.expectedBookingId
      || ctx.meeting.revision !== input.expectedRevision || current.startsAt === input.startsAt) throw conflict();
    const quote = await quoteMarketplaceSlotTx(db, await meetingCalendar(db, ctx), input.startsAt, ctx.now);
    if (!quote) throw bookingConflict();
    return (await proposeMarketplaceRescheduleTx(db, ctx.order, current, quote, ctx.now, ctx.side)).id;
  });
}

export async function decideMarketplaceProgramMeetingReschedule(
  request: FastifyRequest, target: MarketplaceProgramMeetingTarget, input: { proposalId: string; clientKey: string },
  action: 'accept' | 'decline', runtime: MarketplaceProgramMeetingRuntime,
) {
  return command(request, target, input, action, runtime, async (db, ctx) => {
    const { current, pending } = ctx;
    if (!pending || pending.id !== input.proposalId) throw conflict();
    if (action === 'accept') {
      if (pending.proposed_by === ctx.side) throw denied();
      if (!current || !canRematch(ctx) || !await pendingFitsBounds(db, ctx, pending)) throw conflict();
      await setBooking(db, ctx, await acceptMarketplaceRescheduleTx(db, current, pending, ctx.now));
    } else {
      await declineMarketplaceRescheduleTx(db, pending, ctx.now);
    }
    return pending.id;
  });
}

export async function setMarketplaceProgramMeetingVenue(
  request: FastifyRequest, target: MarketplaceProgramMeetingTarget, input: PrivateLessonVenueCommand,
  runtime: MarketplaceProgramMeetingRuntime,
) {
  return command(request, target, input, 'venue', runtime, async (db, ctx) => {
    if (ctx.side !== 'mentor') throw denied();
    if (!ctx.writesEnabled || !venueOpen(ctx) || !ctx.current || ctx.current.id !== input.expectedBookingId
      || ctx.meeting.revision !== input.expectedRevision) throw conflict();
    if (ctx.document.format !== input.venue.kind) throw new MarketplaceCalendarError(400, 'Informe o destino correspondente ao formato contratado.');
    const result = await db.query(`
      UPDATE marketplace_program_meetings SET venue=$4,revision=revision+1,updated_at=$5
      WHERE org_id=$1 AND order_id=$2 AND meeting_number=$3 AND revision=$6`,
    [ctx.order.org_id, ctx.order.id, ctx.meetingNumber, input.venue, ctx.now, ctx.meeting.revision]);
    if (result.rowCount !== 1) throw conflict();
    return ctx.current.id;
  });
}

export async function reportMarketplaceProgramMeetingAttendance(
  request: FastifyRequest, target: MarketplaceProgramMeetingTarget, input: PrivateLessonAttendanceCommand,
  runtime: MarketplaceProgramMeetingRuntime,
) {
  return command(request, target, input, 'attendance', runtime, async (db, ctx) => {
    if (!canReportAttendance(ctx) || !ctx.current || ctx.current.id !== input.expectedBookingId
      || ctx.meeting.revision !== input.expectedRevision) throw conflict();
    const result = await db.query(`
      UPDATE marketplace_program_meetings SET ${ctx.side}_claim=$4,${ctx.side}_reported_at=$5,revision=revision+1,updated_at=$5
      WHERE org_id=$1 AND order_id=$2 AND meeting_number=$3 AND revision=$6`,
    [ctx.order.org_id, ctx.order.id, ctx.meetingNumber, input.claim, ctx.now, ctx.meeting.revision]);
    if (result.rowCount !== 1) throw conflict();
    await markMarketplaceProgramActivityTx(db, ctx.order, ctx.now);
    const counterpart = otherClaim(ctx);
    if (input.claim === 'other_absent' || counterpart === 'other_absent') {
      await openMarketplaceProgramCaseTx(db, ctx.order, {
        reason: counterpart ? 'attendance_disputed' : 'absence_reported',
        actor: ctx.side, now: ctx.now, meetingNumber: ctx.meetingNumber,
      });
    }
    return ctx.current.id;
  });
}
