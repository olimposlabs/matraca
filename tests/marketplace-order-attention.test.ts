import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { MarketplaceUpcomingService } from '../server/marketplace-order-attention-contract.js';
import type { MarketplaceOrder, MarketplaceOrderPage } from '../server/marketplace-order-contract.js';
import type { JourneyActor } from './client-journey-fixture.js';
import { createMarketplaceOrderFixture, orders, ownOrders } from './marketplace-order-fixture.js';
import { allServices } from './mentor-offer-fixture.js';

const day = 24 * 60 * 60 * 1000;

describe('AV14: fila de serviços e Hoje', () => {
  let f: Awaited<ReturnType<typeof createMarketplaceOrderFixture>>;
  let now: number | undefined;
  beforeAll(async () => {
    f = await createMarketplaceOrderFixture({
      services: allServices, requirePrivateLessonBooking: true, requireDevelopmentMentoringBooking: true,
    }, { offsetMs: databaseNow => now === undefined ? 0 : now - databaseNow.getTime() });
  });
  beforeEach(() => { now = undefined; });
  afterAll(async () => { await f?.close(); });

  async function list(actor: JourneyActor, query = '') {
    const response = await f.call(actor, `${ownOrders}${query}`);
    expect(response.statusCode, response.body).toBe(200);
    return response.json<MarketplaceOrderPage>();
  }

  async function today(actor: JourneyActor) {
    const response = await f.call(actor, `${ownOrders}/attention`);
    expect(response.statusCode, response.body).toBe(200);
    return response.json<{ service: MarketplaceUpcomingService | null }>().service;
  }

  async function pay(actor: JourneyActor, order: MarketplaceOrder) {
    const response = await f.call(actor, `${orders}/${order.id}/simulate-payment`, 'POST', { eventId: randomUUID() });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().order.paymentStatus).toBe('approved');
    return response.json<{ order: MarketplaceOrder }>().order;
  }

  it('aplica prazo e ação antes de paginar e separa o papel e a conta', async () => {
    const { customer, mentor, stranger, operator } = await f.setup();
    const offer = await f.offer(mentor);
    const source = { kind: 'offer' as const, offerId: offer.id, offerVersion: 1 };
    const due = (await f.create(customer, source)).order;
    const undated = await pay(customer, (await f.create(customer, source)).order);
    expect((await list(customer, '?pageSize=1')).orders[0].id).toBe(undated.id);
    const week = await list(customer, '?pageSize=1&focus=action&deadline=week');
    expect(week).toMatchObject({ orders: [{ id: due.id, attention: { action: 'payment', state: 'action', overdue: false } }], hasMore: false });
    expect(await today(customer)).toEqual({
      orderId: due.id, serviceType: 'human_review',
      attention: { action: 'payment', state: 'action', dueAt: due.checkoutExpiresAt, overdue: false },
    });
    expect((await list(customer, '?side=mentor')).orders).toEqual([]);
    expect((await list(mentor, '?side=mentor&focus=action')).orders).toEqual([]);
    expect((await list(mentor, '?side=mentor&focus=waiting')).orders).toHaveLength(2);
    expect(await today(stranger)).toBeNull();
    expect((await f.call(operator, `${ownOrders}/attention`)).statusCode).toBe(403);

    now = Date.parse(due.checkoutExpiresAt) + 1;
    expect((await list(customer, '?deadline=overdue')).orders).toMatchObject([
      { id: due.id, attention: { action: 'checkout_expired', state: 'waiting', overdue: true } },
    ]);
    expect(await today(customer)).toMatchObject({ orderId: undated.id, attention: { action: 'share_recording', dueAt: null } });
    await f.db.query("UPDATE users SET roles=ARRAY['teacher'] WHERE id=$1", [customer.userId]);
    expect((await f.call(customer, `${ownOrders}/attention`)).statusCode).toBe(403);
    expect((await list(customer)).orders.every(order => order.attention === null && order.document === null)).toBe(true);
  });

  it('retira a confirmação pendente de Hoje depois de bloqueio e desbloqueio', async () => {
    const { customer, mentor } = await f.setup();
    const offer = await f.offer(mentor);
    const { order } = await f.create(customer, { kind: 'offer', offerId: offer.id, offerVersion: 1 });
    expect(await today(customer)).toMatchObject({ orderId: order.id });
    await f.db.query('INSERT INTO marketplace_blocks(org_id,blocker_id,blocked_id,active) VALUES($1,$2,$3,false)',
      [customer.orgId, mentor.userId, customer.userId]);
    expect(await today(customer)).toBeNull();
    expect((await list(customer, '?focus=waiting')).orders).toMatchObject([{ id: order.id,
      attention: { action: 'unavailable', state: 'waiting' } }]);
  });

  it('acompanha o encontro confirmado da aula e da mentoria sem dados privados em Hoje', async () => {
    const { customer, mentor, person } = await f.setup();
    const otherClient = await person(['student']);
    const calendar = await f.call(mentor, '/api/marketplace/me/calendar', 'PUT', {
      expectedRevision: 0, timeZone: 'UTC', exceptions: [], minNoticeMinutes: 0,
      bufferBeforeMinutes: 0, bufferAfterMinutes: 0,
      weekly: Array.from({ length: 7 }, (_, index) => ({ weekday: index + 1, startMinute: 480, endMinute: 1080 })),
    });
    expect(calendar.statusCode, calendar.body).toBe(200);
    const lessonOffer = await f.offer(mentor, 'private_lesson');
    const { source: programSource } = await f.selection(otherClient, mentor, 'development_mentoring');
    const startsAt = new Date(Date.now() + 4 * day);
    startsAt.setUTCHours(10, 0, 0, 0);
    const lesson = await pay(customer, (await f.create(customer, {
      kind: 'offer', offerId: lessonOffer.id, offerVersion: 1,
    }, startsAt.toISOString())).order);
    const later = new Date(startsAt.getTime() + day).toISOString();
    const program = await pay(otherClient, (await f.create(otherClient, programSource, later)).order);
    expect(await today(customer)).toEqual({
      orderId: lesson.id, serviceType: 'private_lesson',
      attention: { action: 'upcoming_meeting', state: 'action', dueAt: startsAt.toISOString(), overdue: false },
    });
    expect(await today(otherClient)).toEqual({
      orderId: program.id, serviceType: 'development_mentoring',
      attention: { action: 'upcoming_meeting', state: 'action', dueAt: later, overdue: false },
    });
    expect((await list(mentor, '?side=mentor&focus=action&deadline=week')).orders).toMatchObject([
      { id: lesson.id, attention: { action: 'add_meeting_location' } },
      { id: program.id, attention: { action: 'add_meeting_location' } },
    ]);
    now = Date.parse(lesson.booking!.endsAt) + 1;
    expect(await today(customer)).toMatchObject({ orderId: lesson.id,
      attention: { action: 'report_attendance', state: 'action', overdue: true } });
    expect((await list(mentor, '?side=mentor&focus=action&deadline=overdue')).orders.map(order => order.id)).toEqual([lesson.id]);
  });
});
