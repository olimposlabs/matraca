import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createMarketplaceOrderFixture } from './marketplace-order-fixture.js';
import type { MarketplaceOrderRow } from '../server/marketplace-order-scope.js';
import type { MarketplaceCalendarDraft } from '../server/marketplace-calendar-contract.js';
import { marketplaceBookingStartsAtSchema, marketplaceCalendarDraftSchema } from '../server/marketplace-calendar-contract.js';
import {
  listMarketplaceSlotsTx, lockMarketplaceCalendarTx, quoteMarketplaceSlotTx, readMarketplaceCalendarTx,
  saveMarketplaceCalendarTx, type MarketplaceCalendarTarget,
} from '../server/marketplace-calendars.js';
import {
  acceptMarketplaceRescheduleTx, confirmMarketplaceBookingHoldTx, insertMarketplaceBookingHoldTx,
  proposeMarketplaceRescheduleTx, readAdmissibleMarketplaceBookingHoldTx, readCurrentConfirmedBookingTx,
  readMarketplaceOrderBookingTx, releaseMarketplaceBookingsTx,
} from '../server/marketplace-bookings.js';

const openWeek = Array.from({ length: 7 }, (_, index) => ({
  weekday: index + 1, startMinute: 0, endMinute: 1440,
}));
const config = (partial: Partial<MarketplaceCalendarDraft> = {}): MarketplaceCalendarDraft => ({
  timeZone: 'UTC', weekly: openWeek, exceptions: [], minNoticeMinutes: 0, bufferBeforeMinutes: 0,
  bufferAfterMinutes: 0, ...partial,
});
const tomorrowUtc = (now: Date) => new Date(now.getTime() + 86_400_000).toISOString().slice(0, 10);

describe('AV12 calendar windows and occupancy', () => {
  let f: Awaited<ReturnType<typeof createMarketplaceOrderFixture>>;
  beforeAll(async () => { f = await createMarketplaceOrderFixture(); });
  afterAll(async () => { await f?.close(); });

  async function orderFixture(service: 'private_lesson' | 'development_mentoring' = 'private_lesson') {
    const people = await f.setup(), offer = await f.offer(people.mentor, service);
    const created = await f.create(people.customer, { kind: 'offer', offerId: offer.id, offerVersion: 1 });
    const order = (await f.db.query<MarketplaceOrderRow>('SELECT * FROM marketplace_orders WHERE id=$1', [created.order.id])).rows[0];
    return { ...people, order, offer };
  }

  function availability(order: MarketplaceOrderRow, durationMinutes = 50): MarketplaceCalendarTarget {
    return { orgId: order.org_id, mentorId: order.mentor_id, availableFrom: null, latestEndsAt: order.content_expires_at, durationMinutes };
  }

  it('validates recurring windows, exception dates, IANA identifier and CAS', async () => {
    const { mentor } = await f.setup();
    expect(marketplaceCalendarDraftSchema.safeParse(config({
      weekly: [{ weekday: 1, startMinute: 10, endMinute: 100 }, { weekday: 1, startMinute: 99, endMinute: 110 }],
    })).success).toBe(false);
    expect(marketplaceCalendarDraftSchema.safeParse(config({
      exceptions: [{ date: '2026-02-30', windows: [] }],
    })).success).toBe(false);
    expect(marketplaceCalendarDraftSchema.safeParse(config({
      exceptions: [{ date: '2026-12-01', windows: [] }, { date: '2026-12-01', windows: [] }],
    })).success).toBe(false);
    expect(marketplaceBookingStartsAtSchema.safeParse('0000-01-01T10:00:00Z').success).toBe(false);
    expect(marketplaceBookingStartsAtSchema.safeParse('2026-12-01T10:00:00-03:00')).toMatchObject({
      success: true, data: '2026-12-01T13:00:00.000Z',
    });
    const save = (draft: MarketplaceCalendarDraft, expectedRevision: number) => f.db.transaction(db =>
      saveMarketplaceCalendarTx(db, mentor.orgId, mentor.userId, { ...draft, expectedRevision }));
    expect(await f.db.transaction(db => readMarketplaceCalendarTx(db, mentor.orgId, mentor.userId)))
      .toMatchObject({ revision: 0, timeZone: 'America/Sao_Paulo', weekly: [] });
    await expect(save(config({ timeZone: 'Mars/Unknown' }), 0)).rejects.toMatchObject({ statusCode: 400 });
    expect(await save(config(), 0)).toMatchObject({ revision: 1, timeZone: 'UTC', weekly: openWeek });
    await expect(save(config({ timeZone: 'America/New_York' }), 0)).rejects.toMatchObject({ statusCode: 409 });
    expect(await save(config({ timeZone: 'America/New_York' }), 1)).toMatchObject({ revision: 2, timeZone: 'America/New_York' });
  });

  it('enforces minimum notice and both buffers inside recurring and exception windows', async () => {
    const { mentor } = await f.setup();
    const target = {
      orgId: mentor.orgId, mentorId: mentor.userId, availableFrom: null,
      latestEndsAt: new Date('2026-12-06T00:00:00Z'), durationMinutes: 45,
    };
    const calendar = config({
      weekly: [
        { weekday: 2, startMinute: 9 * 60, endMinute: 12 * 60 },
        { weekday: 3, startMinute: 9 * 60, endMinute: 12 * 60 },
      ],
      exceptions: [{ date: '2026-12-02', windows: [] }, { date: '2026-12-03', windows: [{ startMinute: 9 * 60, endMinute: 12 * 60 }] }],
      minNoticeMinutes: 60, bufferBeforeMinutes: 15, bufferAfterMinutes: 15,
    });
    const now = new Date('2026-12-01T09:03:00Z');
    const observed = await f.db.transaction(async db => {
      await saveMarketplaceCalendarTx(db, mentor.orgId, mentor.userId, { ...calendar, expectedRevision: 0 });
      return listMarketplaceSlotsTx(db, target, { from: '2026-12-01', days: 3 }, now);
    });
    expect(observed.slots.map(slot => slot.startsAt)).toEqual([
      '2026-12-01T10:15:00.000Z', '2026-12-01T10:30:00.000Z', '2026-12-01T10:45:00.000Z', '2026-12-01T11:00:00.000Z',
      '2026-12-03T09:15:00.000Z', '2026-12-03T09:30:00.000Z', '2026-12-03T09:45:00.000Z', '2026-12-03T10:00:00.000Z',
      '2026-12-03T10:15:00.000Z', '2026-12-03T10:30:00.000Z', '2026-12-03T10:45:00.000Z', '2026-12-03T11:00:00.000Z',
    ]);
    const cut = await f.db.transaction(db => listMarketplaceSlotsTx(db, {
      ...target, availableFrom: '2026-12-03', latestEndsAt: new Date('2026-12-03T11:00:00Z'),
    }, { from: '2026-12-01', days: 3 }, now));
    expect(cut.slots.at(-1)?.startsAt).toBe('2026-12-03T10:00:00.000Z');
    expect(cut.slots.every(slot => slot.startsAt.startsWith('2026-12-03'))).toBe(true);
  });

  it('skips spring gaps and keeps distinct real instants for the two repeated fall times', async () => {
    const { mentor } = await f.setup();
    const target = {
      orgId: mentor.orgId, mentorId: mentor.userId, availableFrom: null,
      latestEndsAt: new Date('2027-01-01T00:00:00Z'), durationMinutes: 30,
    };
    await f.db.transaction(db => saveMarketplaceCalendarTx(db, mentor.orgId, mentor.userId, {
      ...config({ timeZone: 'America/New_York', weekly: [{ weekday: 7, startMinute: 60, endMinute: 240 }] }),
      expectedRevision: 0,
    }));
    const slots = (day: string, now: string) => f.db.transaction(db => listMarketplaceSlotsTx(db, target, { from: day, days: 1 }, new Date(now)));
    const spring = await slots('2026-03-08', '2026-03-07T12:00:00Z');
    expect(spring.slots.map(slot => slot.startsAt)).toEqual([
      '2026-03-08T06:00:00.000Z', '2026-03-08T06:15:00.000Z', '2026-03-08T07:00:00.000Z',
      '2026-03-08T07:15:00.000Z', '2026-03-08T07:30:00.000Z',
    ]);
    const fall = await slots('2026-11-01', '2026-10-31T11:00:00Z');
    expect(fall.slots.map(slot => slot.startsAt)).toEqual(expect.arrayContaining([
      '2026-11-01T05:00:00.000Z', '2026-11-01T06:00:00.000Z',
    ]));
    expect(fall.slots.map(slot => slot.startsAt)).not.toContain('2026-11-01T05:45:00.000Z');
    const quoted = await f.db.transaction(db => quoteMarketplaceSlotTx(db, target, '2026-11-01T01:00:00-05:00',
      new Date('2026-10-31T11:00:00Z')));
    expect(quoted?.slot).toEqual(fall.slots.find(slot => slot.startsAt === '2026-11-01T06:00:00.000Z'));
  });

  it('serializes occupied intervals across lesson and mentoring, then admits a new hold after expiry', async () => {
    const { customer, mentor, person, order: first } = await orderFixture(), secondCustomer = await person(['student']);
    expect(customer.userId).not.toBe(secondCustomer.userId);
    const program = await f.offer(mentor, 'development_mentoring');
    const secondOrder = (await f.create(secondCustomer, { kind: 'offer', offerId: program.id, offerVersion: 1 })).order;
    const second = (await f.db.query<MarketplaceOrderRow>('SELECT * FROM marketplace_orders WHERE id=$1', [secondOrder.id])).rows[0];
    const now = (await f.db.query<{ now: Date }>('SELECT clock_timestamp() AS now')).rows[0].now;
    const day = tomorrowUtc(now), starts = `${day}T13:00:00.000Z`, adjacent = `${day}T14:00:00.000Z`;
    await f.db.transaction(db => saveMarketplaceCalendarTx(db, mentor.orgId, mentor.userId, {
      ...config({ bufferAfterMinutes: 15 }), expectedRevision: 0,
    }));
    const results = await Promise.all([first, second].map(order => f.db.transaction(async db => {
      await db.query('SELECT id FROM marketplace_orders WHERE id=$1 FOR UPDATE', [order.id]);
      await lockMarketplaceCalendarTx(db, order.org_id, order.mentor_id);
      const quote = await quoteMarketplaceSlotTx(db, availability(order), starts, now);
      return quote ? insertMarketplaceBookingHoldTx(db, order, quote, now) : null;
    })));
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await f.db.transaction(db => quoteMarketplaceSlotTx(db, availability(second), adjacent, now))).toBeNull();
    const booking = results.find(result => result !== null)!;
    const expired = new Date(booking.holdExpiresAt!), winner = results[0] ? first : second;
    const states = await f.db.transaction(async db => {
      await db.query('SELECT id FROM marketplace_orders WHERE id=$1 FOR UPDATE', [winner.id]);
      await lockMarketplaceCalendarTx(db, winner.org_id, winner.mentor_id);
      return {
        admission: await readAdmissibleMarketplaceBookingHoldTx(db, winner.org_id, winner.id, expired),
        projection: await readMarketplaceOrderBookingTx(db, winner.org_id, winner.id, expired),
        available: await quoteMarketplaceSlotTx(db, availability(second), starts, expired),
      };
    });
    expect(states.admission).toBeNull();
    expect(states.projection).toMatchObject({ status: 'expired', id: booking.id });
    expect(states.available?.slot.startsAt).toBe(starts);
  });

  it('preserves the confirmed interval until a replacement becomes confirmed and releases without the calendar lock', async () => {
    const { mentor, order } = await orderFixture();
    const now = (await f.db.query<{ now: Date }>('SELECT clock_timestamp() AS now')).rows[0].now;
    const day = tomorrowUtc(now), old = `${day}T10:00:00.000Z`, proposed = `${day}T10:30:00.000Z`;
    await f.db.transaction(db => saveMarketplaceCalendarTx(db, mentor.orgId, mentor.userId, {
      ...config(), expectedRevision: 0,
    }));
    const initial = await f.db.transaction(async db => {
      await db.query('SELECT id FROM marketplace_orders WHERE id=$1 FOR UPDATE', [order.id]);
      await lockMarketplaceCalendarTx(db, order.org_id, order.mentor_id);
      const quote = await quoteMarketplaceSlotTx(db, availability(order), old, now);
      await insertMarketplaceBookingHoldTx(db, order, quote!, now);
      const pending = await readAdmissibleMarketplaceBookingHoldTx(db, order.org_id, order.id, now);
      return confirmMarketplaceBookingHoldTx(db, pending!, now);
    });
    const replacement = await f.db.transaction(async db => {
      await db.query('SELECT id FROM marketplace_orders WHERE id=$1 FOR UPDATE', [order.id]);
      await lockMarketplaceCalendarTx(db, order.org_id, order.mentor_id);
      const quote = await quoteMarketplaceSlotTx(db, { ...availability(order), excludeBookingId: initial.id }, proposed, now);
      return proposeMarketplaceRescheduleTx(db, order, initial, quote!, now, 'mentor');
    });
    expect(await f.db.transaction(db => readCurrentConfirmedBookingTx(db, order.org_id, order.id))).toEqual(initial);
    const confirmed = await f.db.transaction(async db => {
      await db.query('SELECT id FROM marketplace_orders WHERE id=$1 FOR UPDATE', [order.id]);
      await lockMarketplaceCalendarTx(db, order.org_id, order.mentor_id);
      return acceptMarketplaceRescheduleTx(db, initial, replacement, now);
    });
    expect(confirmed).toMatchObject({ startsAt: proposed, status: 'confirmed' });
    expect((await f.db.query('SELECT status FROM marketplace_bookings WHERE id=$1', [initial.id])).rows[0])
      .toEqual({ status: 'superseded' });
    const otherTransaction = await f.db.pool.connect();
    try {
      await otherTransaction.query('BEGIN');
      await lockMarketplaceCalendarTx(otherTransaction, order.org_id, order.mentor_id);
      await f.db.transaction(async db => {
        await db.query("SET LOCAL lock_timeout='1s'");
        await db.query('SELECT id FROM marketplace_orders WHERE id=$1 FOR UPDATE', [order.id]);
        await releaseMarketplaceBookingsTx(db, order.org_id, order.id, 'order_cancelled');
      });
    } finally {
      await otherTransaction.query('ROLLBACK');
      otherTransaction.release();
    }
    expect(await f.db.transaction(db => readMarketplaceOrderBookingTx(db, order.org_id, order.id, now)))
      .toMatchObject({ id: confirmed.id, startsAt: proposed, status: 'released' });
  });
});
