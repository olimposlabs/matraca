import type { PoolClient } from 'pg';
import { MarketplaceCalendarError, type MarketplaceBooking } from './marketplace-calendar-contract.js';
import type { MarketplaceCalendarQuote } from './marketplace-calendars.js';
import type { MarketplaceOrderRow } from './marketplace-order-scope.js';

const holdMinutes = 15;
type BookingOrder = Pick<MarketplaceOrderRow,
  'org_id' | 'id' | 'client_id' | 'mentor_id' | 'service_type' | 'checkout_expires_at'>;
export type BookingSide = 'client' | 'mentor';

export interface MarketplaceBookingRow {
  id: string;
  org_id: string;
  order_id: string;
  meeting_number: number;
  revision: number;
  status: Exclude<MarketplaceBooking['status'], 'expired'>;
  starts_at: Date;
  ends_at: Date;
  busy_ends_at: Date;
  time_zone: string;
  hold_expires_at: Date;
  replaces_booking_id: string | null;
  proposed_by: BookingSide | null;
}

export const bookingConflict = () => new MarketplaceCalendarError(409, 'O horário mudou ou já está indisponível.');

export function marketplaceBookingView(row: MarketplaceBookingRow, now: Date): MarketplaceBooking {
  const status = row.status === 'held' && row.hold_expires_at <= now ? 'expired' : row.status;
  return {
    id: row.id, revision: row.revision, status, startsAt: row.starts_at.toISOString(),
    endsAt: row.ends_at.toISOString(), timeZone: row.time_zone, meetingNumber: row.meeting_number,
    holdExpiresAt: row.status === 'held' ? row.hold_expires_at.toISOString() : null,
  };
}

export async function readMarketplaceOrderBookingTx(
  db: PoolClient, orgId: string, orderId: string, now: Date, meetingNumber = 1,
): Promise<MarketplaceBooking | null> {
  const row = (await db.query<MarketplaceBookingRow>(`
    SELECT * FROM marketplace_bookings WHERE org_id=$1 AND order_id=$2 AND meeting_number=$3
      AND (replaces_booking_id IS NULL OR confirmed_at IS NOT NULL)
    ORDER BY (status='confirmed') DESC,(status='superseded'),confirmed_at DESC NULLS LAST,id LIMIT 1`,
  [orgId, orderId, meetingNumber])).rows[0];
  return row ? marketplaceBookingView(row, now) : null;
}

export async function readCurrentConfirmedBookingTx(
  db: PoolClient, orgId: string, orderId: string, meetingNumber = 1,
): Promise<MarketplaceBooking | null> {
  const row = (await db.query<MarketplaceBookingRow>(`
    SELECT * FROM marketplace_bookings WHERE org_id=$1 AND order_id=$2 AND meeting_number=$3 AND status='confirmed'`,
  [orgId, orderId, meetingNumber])).rows[0];
  // A confirmed booking's projection does not use the observation time.
  return row ? marketplaceBookingView(row, row.starts_at) : null;
}

/** Caller holds the order and the mentor's calendar lock, and just validated the exact interval. */
async function insertHeldBooking(
  db: PoolClient, order: BookingOrder, quote: MarketplaceCalendarQuote, now: Date, upperDeadline: Date,
  meetingNumber: number, previous: { bookingId: string; side: BookingSide } | null,
): Promise<MarketplaceBookingRow> {
  if (order.service_type === 'human_review') throw bookingConflict();
  const startsAt = new Date(quote.slot.startsAt);
  const expiresAt = new Date(Math.min(upperDeadline.getTime(), startsAt.getTime(), now.getTime() + holdMinutes * 60_000));
  if (expiresAt <= now) throw bookingConflict();
  return (await db.query<MarketplaceBookingRow>(`
    INSERT INTO marketplace_bookings
      (org_id,order_id,client_id,mentor_id,meeting_number,calendar_revision,time_zone,starts_at,ends_at,
       busy_starts_at,busy_ends_at,hold_expires_at,replaces_booking_id,proposed_by,created_at,updated_at)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$15) RETURNING *`,
  [order.org_id, order.id, order.client_id, order.mentor_id, meetingNumber, quote.calendarRevision,
    quote.slot.timeZone, startsAt, quote.slot.endsAt, quote.busyStartsAt, quote.busyEndsAt, expiresAt,
    previous?.bookingId ?? null, previous?.side ?? null, now])).rows[0];
}

export async function insertMarketplaceBookingHoldTx(
  db: PoolClient, order: BookingOrder, quote: MarketplaceCalendarQuote, now: Date, meetingNumber = 1,
): Promise<MarketplaceBooking> {
  return marketplaceBookingView(await insertHeldBooking(db, order, quote, now, order.checkout_expires_at, meetingNumber, null), now);
}

export async function readAdmissibleMarketplaceBookingHoldTx(
  db: PoolClient, orgId: string, orderId: string, now: Date, meetingNumber = 1,
): Promise<MarketplaceBookingRow | null> {
  return (await db.query<MarketplaceBookingRow>(`
    SELECT * FROM marketplace_bookings WHERE org_id=$1 AND order_id=$2 AND meeting_number=$3
      AND replaces_booking_id IS NULL AND status='held' AND hold_expires_at>$4 AND starts_at>$4 FOR UPDATE`,
  [orgId, orderId, meetingNumber, now])).rows[0] ?? null;
}

/** approvedAt is the admission instant from after acquiring the calendar lock, which is held until commit. */
export async function confirmMarketplaceBookingHoldTx(
  db: PoolClient, hold: MarketplaceBookingRow, approvedAt: Date,
): Promise<MarketplaceBooking> {
  const row = (await db.query<MarketplaceBookingRow>(`
    UPDATE marketplace_bookings SET status='confirmed',revision=revision+1,confirmed_at=$5,updated_at=$5
    WHERE id=$1 AND org_id=$2 AND order_id=$3 AND revision=$4 AND status='held' AND hold_expires_at>$5
      AND starts_at>$5 RETURNING *`,
  [hold.id, hold.org_id, hold.order_id, hold.revision, approvedAt])).rows[0];
  if (!row) throw bookingConflict();
  return marketplaceBookingView(row, approvedAt);
}

/** The paid order and calendar are locked. Later meetings never depend on the checkout deadline. */
export async function scheduleMarketplaceProgramBookingTx(
  db: PoolClient, order: BookingOrder, quote: MarketplaceCalendarQuote, now: Date, activityEndsAt: Date, meetingNumber: number,
): Promise<MarketplaceBooking> {
  if (order.service_type !== 'development_mentoring' || meetingNumber < 2) throw bookingConflict();
  const hold = await insertHeldBooking(db, order, quote, now, activityEndsAt, meetingNumber, null);
  return confirmMarketplaceBookingHoldTx(db, hold, now);
}

/** This update only removes occupied intervals. The caller holds the order; no additional calendar lock is needed. */
export async function releaseMarketplaceBookingsTx(
  db: PoolClient, orgId: string, orderId: string, reason: 'order_cancelled' | 'privacy_removed',
): Promise<void> {
  await db.query(`
    UPDATE marketplace_bookings SET status='released',revision=revision+1,ended_at=clock_timestamp(),
      updated_at=clock_timestamp(),end_reason=$3 WHERE org_id=$1 AND order_id=$2 AND status IN('held','confirmed')`,
  [orgId, orderId, reason]);
}

/** Cancel future capacity while retaining any confirmed appointment that already started. */
export async function releaseFutureMarketplaceBookingsTx(
  db: PoolClient, orgId: string, orderId: string, reason: 'order_cancelled' | 'privacy_removed', now: Date,
): Promise<void> {
  await db.query(`
    UPDATE marketplace_bookings SET status='released',revision=revision+1,ended_at=$4,updated_at=$4,end_reason=$3
    WHERE org_id=$1 AND order_id=$2 AND (status='held' OR (status='confirmed' AND starts_at>$4))`,
  [orgId, orderId, reason, now]);
}

export async function readPendingMarketplaceRescheduleTx(
  db: PoolClient, orgId: string, orderId: string, now: Date, meetingNumber = 1,
): Promise<MarketplaceBookingRow | null> {
  return (await db.query<MarketplaceBookingRow>(`
    SELECT * FROM marketplace_bookings WHERE org_id=$1 AND order_id=$2 AND meeting_number=$3
      AND replaces_booking_id IS NOT NULL AND status='held' AND hold_expires_at>$4`,
  [orgId, orderId, meetingNumber, now])).rows[0] ?? null;
}

export async function proposeMarketplaceRescheduleTx(
  db: PoolClient, order: BookingOrder, current: MarketplaceBooking, quote: MarketplaceCalendarQuote, now: Date, side: BookingSide,
): Promise<MarketplaceBookingRow> {
  await db.query(`
    UPDATE marketplace_bookings SET status='released',revision=revision+1,ended_at=$4,updated_at=$4,end_reason='reschedule_expired'
    WHERE org_id=$1 AND order_id=$2 AND meeting_number=$3 AND replaces_booking_id IS NOT NULL
      AND status='held' AND hold_expires_at<=$4`, [order.org_id, order.id, current.meetingNumber, now]);
  return insertHeldBooking(db, order, quote, now, new Date(current.startsAt), current.meetingNumber, {
    bookingId: current.id, side,
  });
}

export async function acceptMarketplaceRescheduleTx(
  db: PoolClient, current: MarketplaceBooking, replacement: MarketplaceBookingRow, acceptedAt: Date,
): Promise<MarketplaceBooking> {
  if (replacement.replaces_booking_id !== current.id || replacement.hold_expires_at <= acceptedAt) throw bookingConflict();
  // The replacement already occupies the new interval. Change the two published booking states in one transaction.
  const updated = await db.query(`
    UPDATE marketplace_bookings SET status='superseded',revision=revision+1,ended_at=$5,updated_at=$5,end_reason='rescheduled'
    WHERE id=$1 AND org_id=$2 AND order_id=$3 AND revision=$4 AND status='confirmed' AND starts_at>$5`,
  [current.id, replacement.org_id, replacement.order_id, current.revision, acceptedAt]);
  if (updated.rowCount !== 1) throw bookingConflict();
  return confirmMarketplaceBookingHoldTx(db, replacement, acceptedAt);
}

export async function declineMarketplaceRescheduleTx(
  db: PoolClient, replacement: MarketplaceBookingRow, observedAt: Date,
): Promise<void> {
  const updated = await db.query(`
    UPDATE marketplace_bookings SET status='released',revision=revision+1,ended_at=$5,updated_at=$5,end_reason='reschedule_declined'
    WHERE id=$1 AND org_id=$2 AND order_id=$3 AND revision=$4 AND status='held' AND replaces_booking_id IS NOT NULL
      AND hold_expires_at>$5`, [replacement.id, replacement.org_id, replacement.order_id, replacement.revision, observedAt]);
  if (updated.rowCount !== 1) throw bookingConflict();
}
