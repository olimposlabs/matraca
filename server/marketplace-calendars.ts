import type { PoolClient } from 'pg';
import {
  MarketplaceCalendarError, type MarketplaceCalendarDraft, type MarketplaceCalendarView,
  type MarketplaceSlot, type MarketplaceSlotsView, type MarketplaceSlotSearch,
} from './marketplace-calendar-contract.js';

export interface MarketplaceCalendarTarget {
  orgId: string;
  mentorId: string;
  durationMinutes: number;
  availableFrom: string | null;
  latestEndsAt: Date;
  earliestStartsAt?: Date;
  programWindow?: { durationWeeks: number; responseBusinessDays: number };
  excludeBookingId?: string;
}

export interface MarketplaceCalendarQuote {
  slot: MarketplaceSlot;
  calendarRevision: number;
  busyStartsAt: Date;
  busyEndsAt: Date;
}

interface ProjectedSlot {
  starts_at: Date;
  ends_at: Date;
  busy_starts_at: Date;
  busy_ends_at: Date;
  local_date: string;
  weekday: number;
  local_busy_start: number;
  local_busy_end: number;
}

const calendarColumns = `revision,time_zone AS "timeZone",weekly,exceptions,min_notice_minutes AS "minNoticeMinutes",
  buffer_before_minutes AS "bufferBeforeMinutes",buffer_after_minutes AS "bufferAfterMinutes"`;
const emptyCalendar = (): MarketplaceCalendarView => ({
  revision: 0, timeZone: 'America/Sao_Paulo', weekly: [], exceptions: [],
  minNoticeMinutes: 0, bufferBeforeMinutes: 0, bufferAfterMinutes: 0,
});

export async function readMarketplaceCalendarTx(db: PoolClient, orgId: string, mentorId: string): Promise<MarketplaceCalendarView> {
  return (await db.query<MarketplaceCalendarView>(`SELECT ${calendarColumns} FROM marketplace_mentor_calendars
    WHERE org_id=$1 AND mentor_id=$2`, [orgId, mentorId])).rows[0] ?? emptyCalendar();
}

/** Every calendar mutation adding or extending occupancy takes this lock after the relevant orders. */
export async function lockMarketplaceCalendarTx(db: PoolClient, orgId: string, mentorId: string): Promise<void> {
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,55))', [`${orgId}:${mentorId}`]);
}

export async function saveMarketplaceCalendarTx(
  db: PoolClient, orgId: string, mentorId: string, input: MarketplaceCalendarDraft & { expectedRevision: number },
): Promise<MarketplaceCalendarView> {
  await lockMarketplaceCalendarTx(db, orgId, mentorId);
  const zone = await db.query('SELECT 1 FROM pg_timezone_names WHERE name=$1', [input.timeZone]);
  if (!zone.rowCount) throw new MarketplaceCalendarError(400, 'Informe um fuso IANA válido.');
  const values = [orgId, mentorId, input.timeZone, JSON.stringify(input.weekly), JSON.stringify(input.exceptions),
    input.minNoticeMinutes, input.bufferBeforeMinutes, input.bufferAfterMinutes];
  const result = input.expectedRevision === 0
    ? await db.query<MarketplaceCalendarView>(`INSERT INTO marketplace_mentor_calendars
        (org_id,mentor_id,revision,time_zone,weekly,exceptions,min_notice_minutes,buffer_before_minutes,buffer_after_minutes)
      VALUES($1,$2,1,$3,$4,$5,$6,$7,$8)
      ON CONFLICT DO NOTHING RETURNING ${calendarColumns}`, values)
    : await db.query<MarketplaceCalendarView>(`UPDATE marketplace_mentor_calendars
      SET revision=revision+1,time_zone=$3,weekly=$4,exceptions=$5,min_notice_minutes=$6,buffer_before_minutes=$7,
        buffer_after_minutes=$8,updated_at=clock_timestamp()
      WHERE org_id=$1 AND mentor_id=$2 AND revision=$9 RETURNING ${calendarColumns}`, [...values, input.expectedRevision]);
  if (!result.rows[0]) throw new MarketplaceCalendarError(409, 'A disponibilidade mudou. Confira a agenda antes de salvar.');
  return result.rows[0];
}

async function localDate(db: PoolClient, timeZone: string, now: Date): Promise<string> {
  return (await db.query<{ date: string }>("SELECT to_char($1::timestamptz AT TIME ZONE $2::text,'YYYY-MM-DD') AS date",
    [now, timeZone])).rows[0].date;
}

async function calendarQuotes(
  db: PoolClient, target: MarketplaceCalendarTarget, calendar: MarketplaceCalendarView, now: Date,
  search: { from: string; days: number } | { startsAt: string },
): Promise<MarketplaceCalendarQuote[]> {
  if (!calendar.revision || (!calendar.weekly.length && !calendar.exceptions.length)) return [];
  const from = 'from' in search ? search.from : null;
  const days = 'days' in search ? search.days : null;
  const startsAt = 'startsAt' in search ? search.startsAt : null;
  // Project UTC instants to local wall time so skipped wall times never become slots and repeated ones are distinct.
  const instants = (await db.query<ProjectedSlot>(`
    WITH candidates AS (
      SELECT $7::timestamptz AS starts_at WHERE $7::timestamptz IS NOT NULL
      UNION ALL
      SELECT tick FROM generate_series(
        ($8::date::timestamp AT TIME ZONE 'UTC')-interval '26 hours',
        (($8::date+$9::int)::timestamp AT TIME ZONE 'UTC')+interval '26 hours', interval '1 minute') AS tick
    ), ranges AS (
      SELECT starts_at, starts_at+make_interval(mins=>$2) AS ends_at,
        starts_at-make_interval(mins=>$3) AS busy_starts_at,
        starts_at+make_interval(mins=>$2+$4) AS busy_ends_at,
        starts_at AT TIME ZONE $1::text AS local_start
      FROM candidates
      WHERE starts_at>$5::timestamptz AND starts_at>=$5::timestamptz+make_interval(mins=>$6)
        AND starts_at+make_interval(mins=>$2+$4)<=$10::timestamptz
        AND ($12::timestamptz IS NULL OR starts_at>=$12::timestamptz)
    ), localized AS (
      SELECT *,busy_starts_at AT TIME ZONE $1::text AS local_busy_start,busy_ends_at AT TIME ZONE $1::text AS local_busy_end
      FROM ranges
      WHERE ($8::date IS NULL OR (local_start>=$8::date::timestamp AND local_start<($8::date+$9::int)::timestamp))
        AND ($11::date IS NULL OR local_start>=$11::date::timestamp)
        AND local_start=date_trunc('minute',local_start) AND mod(extract(minute FROM local_start)::int,15)=0
    )
    SELECT starts_at,ends_at,busy_starts_at,busy_ends_at,to_char(local_start,'YYYY-MM-DD') AS local_date,
      extract(isodow FROM local_start)::int AS weekday,
      (extract(epoch FROM local_busy_start-date_trunc('day',local_start))/60)::float8 AS local_busy_start,
      (extract(epoch FROM local_busy_end-date_trunc('day',local_start))/60)::float8 AS local_busy_end
    FROM localized
    WHERE local_busy_end-local_busy_start=busy_ends_at-busy_starts_at
      AND CASE WHEN $13::int IS NULL THEN true ELSE
        marketplace_program_business_due(starts_at+make_interval(hours=>$13::int*168),$1::text,$14::int)<$10::timestamptz
      END
    ORDER BY starts_at`,
  [calendar.timeZone, target.durationMinutes, calendar.bufferBeforeMinutes, calendar.bufferAfterMinutes,
    now, calendar.minNoticeMinutes, startsAt, from, days, target.latestEndsAt, target.availableFrom,
    target.earliestStartsAt ?? null, target.programWindow?.durationWeeks ?? null,
    target.programWindow?.responseBusinessDays ?? null])).rows;

  const exceptions = new Map(calendar.exceptions.map(item => [item.date, item.windows]));
  const fitsCalendar = instants.filter(item => {
    const windows = exceptions.get(item.local_date) ?? calendar.weekly.filter(window => window.weekday === item.weekday);
    return windows.some(window => window.startMinute <= item.local_busy_start && item.local_busy_end <= window.endMinute);
  });
  if (!fitsCalendar.length) return [];

  const conflicts = (await db.query<{ busy_starts_at: Date; busy_ends_at: Date }>(`
    SELECT busy_starts_at,busy_ends_at FROM marketplace_bookings WHERE org_id=$1 AND mentor_id=$2
      AND busy_starts_at<$3 AND busy_ends_at>$4 AND id IS DISTINCT FROM $6::uuid
      AND (status='confirmed' OR (status='held' AND hold_expires_at>$5))`,
  [target.orgId, target.mentorId, fitsCalendar[fitsCalendar.length - 1].busy_ends_at, fitsCalendar[0].busy_starts_at,
    now, target.excludeBookingId ?? null])).rows;
  return fitsCalendar.filter(item => !conflicts.some(conflict =>
    conflict.busy_starts_at < item.busy_ends_at && item.busy_starts_at < conflict.busy_ends_at)).map(item => ({
    slot: { startsAt: item.starts_at.toISOString(), endsAt: item.ends_at.toISOString(), timeZone: calendar.timeZone },
    calendarRevision: calendar.revision, busyStartsAt: item.busy_starts_at, busyEndsAt: item.busy_ends_at,
  }));
}

export async function listMarketplaceSlotsTx(
  db: PoolClient, target: MarketplaceCalendarTarget, search: MarketplaceSlotSearch, now: Date,
): Promise<MarketplaceSlotsView> {
  const calendar = await readMarketplaceCalendarTx(db, target.orgId, target.mentorId);
  const from = search.from ?? await localDate(db, calendar.timeZone, now), days = search.days ?? 7;
  const slots = (await calendarQuotes(db, target, calendar, now, { from, days })).map(item => item.slot);
  return { timeZone: calendar.timeZone, from, days, serverNow: now.toISOString(), slots };
}

export async function quoteMarketplaceSlotTx(
  db: PoolClient, target: MarketplaceCalendarTarget, startsAt: string, now: Date,
): Promise<MarketplaceCalendarQuote | null> {
  const calendar = await readMarketplaceCalendarTx(db, target.orgId, target.mentorId);
  return (await calendarQuotes(db, target, calendar, now, { startsAt }))[0] ?? null;
}
