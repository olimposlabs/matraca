import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { MarketplaceSlotsView } from '../server/marketplace-calendar-contract.js';
import { listMarketplaceSlotsTx, quoteMarketplaceSlotTx } from '../server/marketplace-calendars.js';
import type { CheckoutSource, MarketplaceOrder } from '../server/marketplace-order-contract.js';
import type { MarketplaceProgramMeetingView } from '../server/marketplace-program-meetings-contract.js';
import { readMarketplaceProgramWindowTx } from '../server/marketplace-program-window.js';
import type { OfferPreview, OwnOffer } from '../server/mentor-offers.js';
import type { JourneyActor } from './client-journey-fixture.js';
import { completeOffer } from './mentor-offer-fixture.js';
import { createMarketplaceOrderFixture, orders, ownOrders } from './marketplace-order-fixture.js';

const hour = 3_600_000;
const meetingPath = (id: string, number: number) => `${orders}/${id}/program/meetings/${number}`;
const venue = { kind: 'online', url: 'https://example.test/encontro-sintetico' } as const;

describe('AV13 encontros da mentoria', () => {
  let f: Awaited<ReturnType<typeof createMarketplaceOrderFixture>>;
  let fixedNow: number | null = null;
  beforeAll(async () => {
    f = await createMarketplaceOrderFixture({
      services: ['private_lesson', 'development_mentoring'],
      requirePrivateLessonBooking: true, requireDevelopmentMentoringBooking: true,
    }, { offsetMs: dbNow => fixedNow === null ? 0 : fixedNow - dbNow.getTime() });
  });
  beforeEach(() => { fixedNow = null; });
  afterAll(async () => { await f?.close(); });

  async function people(bufferAfterMinutes = 10) {
    const actors = await f.setup(), { mentor } = actors;
    const response = await f.call(mentor, '/api/marketplace/me/calendar', 'PUT', {
      expectedRevision: 0, timeZone: 'UTC', exceptions: [], minNoticeMinutes: 0,
      bufferBeforeMinutes: 0, bufferAfterMinutes,
      weekly: Array.from({ length: 7 }, (_, i) => ({ weekday: i + 1, startMinute: 0, endMinute: 1440 })),
    });
    expect(response.statusCode, response.body).toBe(200);
    const anchor = (await f.db.query<{ now: Date }>('SELECT clock_timestamp() AS now')).rows[0].now;
    const slot = (day: number, hours = 10, minutes = 0) => {
      const at = new Date(anchor);
      at.setUTCDate(at.getUTCDate() + 2 + day);
      at.setUTCHours(hours, minutes, 0, 0);
      return at.toISOString();
    };
    return { ...actors, anchor, slot };
  }

  async function programOffer(mentor: JourneyActor, meetingCount = 3, meetingMinutes = 50): Promise<CheckoutSource> {
    const draft = completeOffer('development_mentoring');
    if (draft.serviceType !== 'development_mentoring') throw new Error('Oferta sintética inválida.');
    const base = '/api/marketplace/me/offers';
    const created = await f.call(mentor, base, 'POST', {
      clientKey: randomUUID(), draft: { ...draft, details: { ...draft.details, meetingCount, meetingMinutes } },
    });
    expect(created.statusCode, created.body).toBe(201);
    const offer = created.json<{ offer: OwnOffer }>().offer;
    const preview = (await f.call(mentor, `${base}/${offer.id}/preview`)).json<OfferPreview>();
    const published = await f.call(mentor, `${base}/${offer.id}/publish`, 'POST', {
      expectedRevision: offer.revision, policyVersion: preview.policyVersion,
    });
    expect(published.statusCode, published.body).toBe(200);
    return { kind: 'offer', offerId: offer.id, offerVersion: 1 };
  }

  async function paid(customer: JourneyActor, source: CheckoutSource, startsAt: string) {
    const { order } = await f.create(customer, source, startsAt);
    const response = await f.call(customer, `${orders}/${order.id}/simulate-payment`, 'POST', { eventId: randomUUID() });
    expect(response.statusCode, response.body).toBe(200);
    const confirmed = response.json<{ order: MarketplaceOrder }>().order;
    expect(confirmed).toMatchObject({ paymentStatus: 'approved', booking: { status: 'confirmed', meetingNumber: 1, startsAt } });
    return confirmed;
  }

  async function read(actor: JourneyActor, path: string) {
    const response = await f.call(actor, `${path}/booking`);
    expect(response.statusCode, response.body).toBe(200);
    return response.json<MarketplaceProgramMeetingView>();
  }

  const schedule = (actor: JourneyActor, path: string, startsAt: string, expectedRevision = 1, clientKey = randomUUID()) =>
    f.call(actor, `${path}/booking`, 'POST', { expectedRevision, clientKey, startsAt });

  async function scheduled(actor: JourneyActor, path: string, startsAt: string) {
    const response = await schedule(actor, path, startsAt);
    expect(response.statusCode, response.body).toBe(201);
    return response.json<MarketplaceProgramMeetingView>();
  }

  const bookingIntent = (view: MarketplaceProgramMeetingView, clientKey = randomUUID()) => ({
    expectedRevision: view.revision, expectedBookingId: view.booking!.id, clientKey,
  });

  it('filtra a abertura da mentoria pelo fechamento completo, com teto estrito', async () => {
    const { mentor, anchor, slot } = await people();
    const startsAt = slot(0), programWindow = { durationWeeks: 4, responseBusinessDays: 2 };
    const window = await f.db.transaction(db => readMarketplaceProgramWindowTx(db, { startsAt, timeZone: 'UTC' }, programWindow));
    const edge = Date.parse(window.responseClosesAt);
    await f.db.transaction(async db => {
      const target = { orgId: mentor.orgId, mentorId: mentor.userId, durationMinutes: 50, availableFrom: null,
        programWindow, latestEndsAt: new Date(edge) };
      expect(await quoteMarketplaceSlotTx(db, target, startsAt, anchor)).toBeNull();
      const rejected = await listMarketplaceSlotsTx(db, target, { from: startsAt.slice(0, 10), days: 1 }, anchor);
      expect(rejected.slots.some(item => item.startsAt === startsAt)).toBe(false);
      const allowed = await quoteMarketplaceSlotTx(db, { ...target, latestEndsAt: new Date(edge + 1) }, startsAt, anchor);
      expect(allowed?.slot.startsAt).toBe(startsAt);
      expect((await quoteMarketplaceSlotTx(db, { ...target, programWindow: undefined }, startsAt, anchor))?.slot.startsAt).toBe(startsAt);
    });
  });

  it('agenda pelo cliente após o checkout, preserva ordem e registra um único comando', async () => {
    const { customer, mentor, stranger, slot } = await people();
    const order = await paid(customer, await programOffer(mentor), slot(0));
    const second = meetingPath(order.id, 2), third = meetingPath(order.id, 3);
    fixedNow = Date.parse(order.checkoutExpiresAt) + hour;
    expect(await read(customer, second)).toMatchObject({ booking: null, status: 'unscheduled', canSchedule: true });
    expect((await f.call(stranger, second + '/booking')).statusCode).toBe(404);
    expect((await f.call(customer, meetingPath(order.id, 4) + '/booking')).statusCode).toBe(404);
    expect((await schedule(customer, meetingPath(order.id, 1), slot(1))).statusCode).toBe(409);
    expect((await schedule(mentor, second, slot(1))).statusCode).toBe(403);
    expect((await schedule(customer, second, slot(0, 8))).statusCode).toBe(409);
    const listed = await f.call(customer, `${second}/slots?from=${slot(0).slice(0, 10)}&days=1`);
    expect(listed.statusCode, listed.body).toBe(200);
    expect(listed.json<MarketplaceSlotsView>().slots.every(item => item.startsAt >= order.booking!.endsAt)).toBe(true);
    await scheduled(customer, third, slot(3));
    expect((await schedule(customer, second, slot(4))).statusCode).toBe(409);

    const clientKey = randomUUID(), startsAt = slot(2);
    const results = await Promise.all(Array.from({ length: 2 }, () => schedule(customer, second, startsAt, 1, clientKey)));
    expect(results.map(result => result.statusCode).sort(), results.map(result => result.body).join('\n')).toEqual([200, 201]);
    expect(results.map(result => result.json().replay).sort()).toEqual([false, true]);
    expect(await read(customer, second)).toMatchObject({ revision: 2, status: 'scheduled', canSchedule: false,
      booking: { status: 'confirmed', meetingNumber: 2, startsAt } });
    expect((await schedule(customer, second, slot(2, 12), 1, clientKey)).statusCode).toBe(409);
    expect((await schedule(customer, third, startsAt, 1, clientKey)).statusCode).toBe(409);
    expect((await f.db.query('SELECT count(*)::int AS commands FROM marketplace_booking_commands WHERE order_id=$1 AND client_key=$2',
      [order.id, clientKey])).rows).toEqual([{ commands: 1 }]);
  });

  it('compartilha horário e buffers da mesma mentora com o checkout de aula', async () => {
    const { customer, mentor, stranger, slot } = await people(15);
    const order = await paid(customer, await programOffer(mentor), slot(0));
    const lesson = await f.offer(mentor, 'private_lesson');
    const source = { kind: 'offer' as const, offerId: lesson.id, offerVersion: 1 };
    const startsAt = slot(2), alternative = slot(2, 11);
    const { previewFingerprint } = await f.preview(stranger, source, startsAt);
    const results = await Promise.all([
      schedule(customer, meetingPath(order.id, 2), startsAt),
      f.call(stranger, ownOrders, 'POST', { source, startsAt, previewFingerprint, termsConfirmed: true, clientKey: randomUUID() }),
    ]);
    expect(results.map(result => result.statusCode).sort(), results.map(result => result.body).join('\n')).toEqual([201, 409]);
    expect((await f.db.query('SELECT count(*)::int AS count FROM marketplace_bookings WHERE mentor_id=$1 AND starts_at=$2',
      [mentor.userId, startsAt])).rows).toEqual([{ count: 1 }]);
    const buffered = await f.call(stranger, ownOrders + '/preview', 'POST', { source, startsAt: alternative });
    expect(buffered.statusCode, buffered.body).toBe(409);
  });

  it('revalida os encontros vizinhos antes do aceite e substitui o destino privado somente no aceite', async () => {
    const { customer, mentor, stranger, slot } = await people();
    const order = await paid(customer, await programOffer(mentor), slot(0));
    const second = meetingPath(order.id, 2), third = meetingPath(order.id, 3);
    const initial = await scheduled(customer, second, slot(2));
    const address = await f.call(mentor, second + '/venue', 'PUT', { ...bookingIntent(initial), venue });
    expect(address.statusCode, address.body).toBe(200);
    const current = address.json<MarketplaceProgramMeetingView>();
    expect((await read(customer, second)).venue).toEqual(venue);
    expect((await f.call(stranger, second + '/booking')).statusCode).toBe(404);
    expect((await f.call(customer, second + '/venue', 'PUT', { ...bookingIntent(current), venue })).statusCode).toBe(403);

    const propose = (startsAt: string) => f.call(customer, second + '/reschedule', 'POST', { ...bookingIntent(current), startsAt });
    const proposed = await propose(slot(4));
    expect(proposed.statusCode, proposed.body).toBe(200);
    const staleId = proposed.json<MarketplaceProgramMeetingView>().pendingReschedule!.id;
    await scheduled(customer, third, slot(3));
    const accept = (actor: JourneyActor, id: string, clientKey = randomUUID()) =>
      f.call(actor, second + `/reschedule/${id}/accept`, 'POST', { clientKey });
    expect((await read(mentor, second)).pendingReschedule?.canAccept).toBe(false);
    expect((await accept(mentor, staleId)).statusCode).toBe(409);
    expect((await read(customer, second)).booking?.id).toBe(initial.booking?.id);
    expect((await f.call(customer, second + `/reschedule/${staleId}/decline`, 'POST', { clientKey: randomUUID() })).statusCode).toBe(200);

    const expiring = await propose(slot(2, 12));
    expect(expiring.statusCode, expiring.body).toBe(200);
    const pending = expiring.json<MarketplaceProgramMeetingView>().pendingReschedule!;
    fixedNow = Date.parse(pending.expiresAt);
    expect((await accept(mentor, pending.id)).statusCode).toBe(409);
    expect(await read(customer, second)).toMatchObject({ booking: { id: initial.booking!.id }, pendingReschedule: null });
    const reroute = await propose(slot(2, 12));
    expect(reroute.statusCode, reroute.body).toBe(200);
    const proposalId = reroute.json<MarketplaceProgramMeetingView>().pendingReschedule!.id;
    expect((await accept(customer, proposalId)).statusCode).toBe(403);
    expect((await read(customer, second)).venue).toEqual(venue);
    const decisionKey = randomUUID(), accepted = await accept(mentor, proposalId, decisionKey);
    expect(accepted.statusCode, accepted.body).toBe(200);
    expect(accepted.json()).toMatchObject({ venue: null, pendingReschedule: null, booking: { id: proposalId, status: 'confirmed' } });
    expect((await accept(mentor, proposalId, decisionKey)).json().replay).toBe(true);
    expect((await f.db.query('SELECT status FROM marketplace_bookings WHERE id=$1', [initial.booking!.id])).rows)
      .toEqual([{ status: 'superseded' }]);
    expect((await f.call(mentor, second + '/venue', 'PUT', { ...bookingIntent(current), venue })).statusCode).toBe(409);
  });

  it('registra e contesta ausência no encontro no limite da atividade, preservando a captura', async () => {
    const { customer, mentor, slot } = await people(0);
    const order = await paid(customer, await programOffer(mentor, 2, 60), slot(0));
    const first = meetingPath(order.id, 1), second = meetingPath(order.id, 2);
    const closing = (await f.db.query<{ activity_ends_at: Date; closes_at: Date }>(
      'SELECT activity_ends_at,closes_at FROM marketplace_development_programs WHERE org_id=$1 AND order_id=$2',
      [customer.orgId, order.id])).rows[0];
    const lastStartsAt = new Date(closing.activity_ends_at.getTime() - hour).toISOString();
    expect((await schedule(customer, second, closing.activity_ends_at.toISOString())).statusCode).toBe(409);
    const last = await scheduled(customer, second, lastStartsAt);
    const report = (actor: JourneyActor, path: string, input: ReturnType<typeof bookingIntent>, claim: 'held' | 'other_absent') =>
      f.call(actor, path + '/attendance', 'POST', { ...input, claim });
    expect((await report(customer, second, bookingIntent(last), 'other_absent')).statusCode).toBe(409);
    fixedNow = closing.activity_ends_at.getTime();
    const lastAtEnd = await read(customer, second);
    expect(lastAtEnd).toMatchObject({ status: 'awaiting_attendance', venue: null, canReportAttendance: true });
    const absenceIntent = bookingIntent(lastAtEnd), opened = await report(customer, second, absenceIntent, 'other_absent');
    expect(opened.statusCode, opened.body).toBe(200);
    expect(opened.json()).toMatchObject({ status: 'needs_operation', canReportAttendance: false });
    expect((await report(customer, second, absenceIntent, 'other_absent')).json().replay).toBe(true);
    expect((await read(mentor, first)).canReportAttendance).toBe(false);
    const response = await read(mentor, second);
    expect(response.canReportAttendance).toBe(true);
    const disputed = await report(mentor, second, bookingIntent(response), 'held');
    expect(disputed.statusCode, disputed.body).toBe(200);
    expect((await f.db.query('SELECT reason,meeting_number,disputed_at IS NOT NULL AS disputed FROM marketplace_program_cases WHERE order_id=$1',
      [order.id])).rows).toEqual([{ reason: 'absence_reported', meeting_number: 2, disputed: true }]);
    expect((await f.db.query('SELECT kind FROM marketplace_money_entries WHERE order_id=$1', [order.id])).rows).toEqual([{ kind: 'capture' }]);
    fixedNow = closing.closes_at.getTime();
    expect((await read(customer, second)).status).toBe('needs_operation');
  });
});
