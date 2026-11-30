import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { JourneyActor } from './client-journey-fixture.js';
import { createMarketplaceOrderFixture, orders, ownOrders } from './marketplace-order-fixture.js';
import type { CheckoutSource, MarketplaceOrder, MarketplacePaymentOutcome } from '../server/marketplace-order-contract.js';
import { applyPrivacy, privacyPlan } from '../server/privacy-retention.js';

const hour = 3_600_000;
const quarter = 900_000;
function inHours(hours: number) {
  const slot = new Date(Math.ceil((Date.now() + hours * hour) / quarter) * quarter);
  // Keep all portions of the synthetic busy interval inside one local calendar day.
  if (slot.getUTCHours() >= 22) { slot.setUTCDate(slot.getUTCDate() + 1); slot.setUTCHours(1, 0, 0, 0); }
  else if (slot.getUTCHours() === 0) slot.setUTCHours(1, 0, 0, 0);
  return slot.toISOString();
}

describe('Checkout e conservação do horário da aula particular', () => {
  let f: Awaited<ReturnType<typeof createMarketplaceOrderFixture>>;
  const adapters = new Map<string, () => Promise<MarketplacePaymentOutcome>>();
  let fixedNow: number | null = null;
  beforeAll(async () => {
    f = await createMarketplaceOrderFixture({
      services: ['private_lesson'], requirePrivateLessonBooking: true,
      paymentOutcome: ({ eventId }) => adapters.get(eventId)?.() ?? 'approved',
    }, { offsetMs: (databaseNow) => fixedNow === null ? 0 : fixedNow - databaseNow.getTime() });
  });
  beforeEach(() => { fixedNow = null; });
  afterAll(async () => { await f?.close(); });

  async function setup() {
    const people = await f.setup();
    const response = await f.call(people.mentor, '/api/marketplace/me/calendar', 'PUT', {
      expectedRevision: 0, timeZone: 'UTC', exceptions: [], minNoticeMinutes: 0,
      bufferBeforeMinutes: 10, bufferAfterMinutes: 10,
      weekly: Array.from({ length: 7 }, (_, index) => ({ weekday: index + 1, startMinute: 0, endMinute: 1440 })),
    });
    expect(response.statusCode, response.body).toBe(200);
    return people;
  }

  async function offer(mentor: JourneyActor): Promise<CheckoutSource> {
    const result = await f.offer(mentor, 'private_lesson');
    return { kind: 'offer', offerId: result.id, offerVersion: result.published!.version };
  }

  function pay(customer: JourneyActor, order: MarketplaceOrder, eventId = randomUUID()) {
    return f.call(customer, `${orders}/${order.id}/simulate-payment`, 'POST', { eventId });
  }

  async function approve(customer: JourneyActor, order: MarketplaceOrder) {
    const paid = await pay(customer, order);
    expect(paid.statusCode, paid.body).toBe(200);
    const view = paid.json<{ order: MarketplaceOrder }>().order;
    expect(view).toMatchObject({ paymentStatus: 'approved', booking: { status: 'confirmed', id: order.booking!.id } });
    return view;
  }

  it('exige horário e reserva uma única vaga mesmo entre ofertas diferentes', async () => {
    const { customer, mentor, stranger } = await setup();
    const first = await offer(mentor), second = await offer(mentor), startsAt = inHours(49);
    const from = startsAt.slice(0, 10);
    const available = await f.call(customer, `${ownOrders}/slots`, 'POST', { source: first, from, days: 1 });
    expect(available.statusCode, available.body).toBe(200);
    const slots = available.json<{ slots: { startsAt: string; timeZone: string }[] }>().slots;
    expect(slots.some(slot => slot.startsAt === startsAt && slot.timeZone === 'UTC')).toBe(true);
    const bootstrap = await f.preview(customer, first);
    expect(bootstrap.bookingSlot).toBeNull();
    expect(bootstrap.finance.policyVersion).toBe('marketplace-payment-private-lesson-v1');
    expect((await f.call(customer, ownOrders, 'POST', {
      source: first, clientKey: randomUUID(), termsConfirmed: true, previewFingerprint: bootstrap.previewFingerprint,
    })).statusCode).toBe(409);
    const before = await Promise.all([f.preview(customer, first, startsAt), f.preview(stranger, second, startsAt)]);
    const results = await Promise.all([customer, stranger].map((actor, index) =>
      f.call(actor, ownOrders, 'POST', { source: [first, second][index], startsAt, clientKey: randomUUID(),
        termsConfirmed: true, previewFingerprint: before[index].previewFingerprint })));
    expect(results.map(result => result.statusCode).sort(), results.map(result => result.body).join('\n')).toEqual([201, 409]);
    const winner = results.findIndex(result => result.statusCode === 201);
    const held = results[winner].json<{ order: MarketplaceOrder }>().order;
    expect(held.booking).toMatchObject({ status: 'held', startsAt, holdExpiresAt: held.checkoutExpiresAt });
    const paid = await approve([customer, stranger][winner], held);
    expect(paid.finance).toEqual(bootstrap.finance);
    expect((await f.db.query('SELECT 1 FROM marketplace_private_lesson_outbox WHERE order_id=$1 AND kind=$2', [paid.id, 'reminder'])).rowCount).toBe(2);
  });

  it('compensa aprovação de proposta que chega depois do fim da reserva', async () => {
    const { customer, mentor } = await setup();
    const { source } = await f.selection(customer, mentor, 'private_lesson');
    const { order } = await f.create(customer, source, inHours(25));
    const eventId = randomUUID();
    let entered!: () => void, release!: (outcome: MarketplacePaymentOutcome) => void;
    const ready = new Promise<void>(resolve => { entered = resolve; });
    adapters.set(eventId, () => { entered(); return new Promise(resolve => { release = resolve; }); });
    const pending = pay(customer, order, eventId);
    await Promise.race([ready, pending.then(response => { throw new Error(response.body); })]);
    fixedNow = Date.parse(order.checkoutExpiresAt) + 1;
    release('approved');
    const response = await pending;
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().order).toMatchObject({ paymentStatus: 'refunded', status: 'cancelled', cancellationReason: 'booking_unavailable' });
    expect((await pay(customer, order, eventId)).json().replay).toBe(true);
    expect((await f.db.query('SELECT 1 FROM marketplace_private_lessons WHERE order_id=$1', [order.id])).rowCount).toBe(0);
    expect((await f.db.query('SELECT status FROM marketplace_requests WHERE id=$1', [source.requestId])).rows[0].status).not.toBe('contracted');
    const ledger = (await f.db.query('SELECT kind FROM marketplace_money_entries WHERE order_id=$1 ORDER BY kind', [order.id])).rows;
    expect(ledger).toEqual([{ kind: 'capture' }, { kind: 'full_refund' }]);
  });

  it('estorna no limite exato de 24h e encaminha o primeiro instante posterior uma única vez', async () => {
    const { customer, mentor, operator } = await setup();
    const source = await offer(mentor), startsAt = inHours(49), cutoff = Date.parse(startsAt) - 24 * hour;
    const first = await approve(customer, (await f.create(customer, source, startsAt)).order);
    fixedNow = cutoff - 1;
    const read = async (id: string) => (await f.call(customer, `${orders}/${id}`)).json<{ order: MarketplaceOrder }>().order;
    expect((await read(first.id)).cancellationMode).toBe('full_refund');
    fixedNow = cutoff;
    const canceled = await f.call(customer, `${orders}/${first.id}/cancel`, 'POST', {
      clientKey: randomUUID(), expectedRevision: first.revision,
      expectedBookingId: first.booking!.id, expectedCancellationMode: 'full_refund',
    });
    expect(canceled.statusCode, canceled.body).toBe(200);
    expect(canceled.json().order).toMatchObject({ paymentStatus: 'refunded', booking: { status: 'released' } });

    fixedNow = null;
    const second = await approve(customer, (await f.create(customer, source, startsAt)).order);
    fixedNow = cutoff + 1;
    expect((await read(second.id)).cancellationMode).toBe('operational');
    const payload = { clientKey: randomUUID(), expectedRevision: second.revision, expectedBookingId: second.booking!.id };
    const cancel = (expectedCancellationMode: string) =>
      f.call(customer, `${orders}/${second.id}/cancel`, 'POST', { ...payload, expectedCancellationMode });
    expect((await f.call(customer, `${orders}/${second.id}/cancel`, 'POST', {
      clientKey: payload.clientKey, expectedRevision: payload.expectedRevision, expectedCancellationMode: 'operational',
    })).statusCode).toBe(409);
    expect((await f.call(customer, `${orders}/${second.id}/cancel`, 'POST', payload)).statusCode).toBe(409);
    expect((await f.call(customer, `${orders}/${second.id}/cancel`, 'POST', {
      ...payload, expectedBookingId: first.booking!.id, expectedCancellationMode: 'operational',
    })).statusCode).toBe(409);
    expect((await cancel('full_refund')).statusCode).toBe(409);
    const operational = await cancel('operational');
    expect(operational.statusCode, operational.body).toBe(200);
    expect(operational.json().order).toMatchObject({ paymentStatus: 'approved', cancellationPending: true, canCancel: false });
    expect((await cancel('operational')).json().replay).toBe(true);
    const backoffice = await f.call(operator, `/api/backoffice/marketplace/orders/${second.id}`);
    expect(backoffice.statusCode, backoffice.body).toBe(200);
    expect(backoffice.json().order).toMatchObject({
      document: null, paymentStatus: 'approved', lessonCase: { reason: 'late_cancellation', openedAt: new Date(fixedNow).toISOString() },
    });
    expect((await f.db.query('SELECT kind FROM marketplace_money_entries WHERE order_id=$1', [second.id])).rows).toEqual([{ kind: 'capture' }]);
  });

  it('expurga agenda e aula próxima do mentor e conserva somente comprovante e caso', async () => {
    const { customer, mentor } = await setup();
    const { order } = await f.create(customer, await offer(mentor), inHours(4));
    await approve(customer, order);
    const scope = { orgId: mentor.orgId, userId: mentor.userId };
    const manifest = await privacyPlan(f.db, f.storage, scope);
    expect(manifest.marketplace).toMatchObject({ privateLessons: 1, bookings: 1, mentorCalendars: 1, lessonNotifications: 2 });
    await applyPrivacy(f.db, f.storage, scope, manifest.fingerprint);
    const receipt = (await f.call(customer, `${orders}/${order.id}`)).json().order;
    expect(receipt).toMatchObject({ paymentStatus: 'approved', cancellationPending: true, document: null, booking: null, canCancel: false });
    expect((await f.db.query('SELECT reason FROM marketplace_private_lesson_cases WHERE order_id=$1', [order.id])).rows).toEqual([{ reason: 'privacy_removed' }]);
    expect((await f.db.query('SELECT 1 FROM marketplace_mentor_calendars WHERE mentor_id=$1', [mentor.userId])).rowCount).toBe(0);
  });
});
