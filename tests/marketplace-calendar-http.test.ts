import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { MarketplaceBookingView, MarketplaceSlotsView } from '../server/marketplace-calendar-contract.js';
import type { CheckoutPreview, CheckoutSource, MarketplaceOrder } from '../server/marketplace-order-contract.js';
import type { OwnRequest } from '../server/marketplace-requests.js';
import type { MarketplaceProposal, ProposalPreview } from '../server/marketplace-proposals.js';
import { newRequestDraft } from '../server/marketplace-request-schema.js';
import type { JourneyActor } from './client-journey-fixture.js';
import { completeOffer, offerProfessional } from './mentor-offer-fixture.js';
import { createMarketplaceOrderFixture, ownOrders, orders } from './marketplace-order-fixture.js';

const calendarPath = '/api/marketplace/me/calendar';
const requests = '/api/marketplace/me/requests';
const bookingPath = (id: string) => `${orders}/${id}/booking`;
const tomorrow = (now: Date) => new Date(now.getTime() + 86_400_000).toISOString().slice(0, 10);

describe('AV12 marketplace booking routes', () => {
  let f: Awaited<ReturnType<typeof createMarketplaceOrderFixture>>;
  beforeAll(async () => {
    f = await createMarketplaceOrderFixture({ services: ['private_lesson'], requirePrivateLessonBooking: true });
  });
  afterAll(async () => { await f?.close(); });

  async function openCalendar(mentor: JourneyActor) {
    const response = await f.call(mentor, calendarPath, 'PUT', {
      expectedRevision: 0, timeZone: 'UTC', minNoticeMinutes: 0, bufferBeforeMinutes: 0, bufferAfterMinutes: 0,
      weekly: Array.from({ length: 7 }, (_, i) => ({ weekday: i + 1, startMinute: 0, endMinute: 1440 })),
      exceptions: [],
    });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({ revision: 1, timeZone: 'UTC' });
  }

  async function checkout(customer: JourneyActor, source: CheckoutSource, startsAt: string) {
    const preview = await f.call(customer, `${ownOrders}/preview`, 'POST', { source, startsAt });
    expect(preview.statusCode, preview.body).toBe(200);
    const { previewFingerprint, bookingSlot } = preview.json<CheckoutPreview>();
    expect(bookingSlot).toMatchObject({ startsAt, timeZone: 'UTC' });
    return { source, startsAt, previewFingerprint, clientKey: randomUUID(), termsConfirmed: true };
  }

  async function dateFromDatabase() {
    return tomorrow((await f.db.query<{ now: Date }>('SELECT clock_timestamp() AS now')).rows[0].now);
  }

  it('requires the counterparty and records each successful reschedule command once', async () => {
    const { mentor, customer, stranger } = await f.setup(), offer = await f.offer(mentor, 'private_lesson');
    await openCalendar(mentor);
    expect((await f.call(customer, calendarPath)).statusCode).toBe(403);
    const day = await dateFromDatabase(), originalStart = `${day}T10:00:00.000Z`, replacementStart = `${day}T10:30:00.000Z`;
    const source = { kind: 'offer' as const, offerId: offer.id, offerVersion: 1 };
    const create = await f.call(customer, ownOrders, 'POST', await checkout(customer, source, originalStart));
    expect(create.statusCode, create.body).toBe(201);
    const order = create.json<{ order: MarketplaceOrder }>().order;
    const payment = await f.call(customer, `${orders}/${order.id}/simulate-payment`, 'POST', { eventId: randomUUID() });
    expect(payment.statusCode, payment.body).toBe(200);
    const booking = payment.json<{ order: MarketplaceOrder }>().order.booking!;
    expect(booking).toMatchObject({ status: 'confirmed', startsAt: originalStart });
    expect((await f.call(stranger, bookingPath(order.id))).statusCode).toBe(404);
    const schedule = await f.call(customer, `${bookingPath(order.id)}/slots?from=${day}&days=1`);
    expect(schedule.statusCode, schedule.body).toBe(200);
    const options = schedule.json<MarketplaceSlotsView>().slots.map(slot => slot.startsAt);
    expect(options).toContain(replacementStart);
    expect(options).not.toContain(originalStart);

    const input = { expectedBookingId: booking.id, startsAt: replacementStart, clientKey: randomUUID() };
    const path = `${bookingPath(order.id)}/reschedule`;
    const proposed = await f.call(customer, path, 'POST', input);
    expect(proposed.statusCode, proposed.body).toBe(200);
    expect(proposed.json()).toMatchObject({
      booking: { id: booking.id, status: 'confirmed' }, canPropose: false,
      pendingReschedule: { startsAt: replacementStart, proposedBy: 'client', canAccept: false },
    });
    const proposalId = proposed.json<MarketplaceBookingView>().pendingReschedule!.id;
    const decision = { clientKey: randomUUID() };
    expect((await f.call(customer, `${path}/${proposalId}/accept`, 'POST', decision)).statusCode).toBe(403);
    expect((await f.call(customer, path, 'POST', input)).json()).toMatchObject({ replay: true });
    const received = (await f.call(mentor, bookingPath(order.id))).json<MarketplaceBookingView>();
    expect(received.pendingReschedule).toMatchObject({ id: proposalId, canAccept: true, canDecline: true });
    const accepted = await f.call(mentor, `${path}/${proposalId}/accept`, 'POST', decision);
    expect(accepted.statusCode, accepted.body).toBe(200);
    expect(accepted.json()).toMatchObject({
      booking: { id: proposalId, startsAt: replacementStart, status: 'confirmed' }, pendingReschedule: null,
    });
    expect((await f.call(mentor, `${path}/${proposalId}/accept`, 'POST', decision)).json()).toMatchObject({ replay: true });
    expect((await f.db.query('SELECT status FROM marketplace_bookings WHERE id=$1', [booking.id])).rows)
      .toEqual([{ status: 'superseded' }]);
    expect((await f.db.query('SELECT count(*)::int AS commands FROM marketplace_booking_commands WHERE order_id=$1', [order.id])).rows)
      .toEqual([{ commands: 2 }]);
  });

  async function proposals(customer: JourneyActor, mentors: JourneyActor[]) {
    const created = await f.call(customer, requests, 'POST', {
      clientKey: randomUUID(), draft: { ...newRequestDraft('private_lesson'),
        title: 'Pedido de aula sintética', objective: 'Quero praticar a abertura de uma fala.', language: 'Português',
        availability: [{ weekday: 1, period: 'morning' }] },
    });
    expect(created.statusCode, created.body).toBe(201);
    const draft = created.json<OwnRequest>();
    const publication = await f.call(customer, `${requests}/${draft.id}/publish`, 'POST', {
      expectedRevision: draft.revision, previewConfirmed: true,
    });
    expect(publication.statusCode, publication.body).toBe(200);
    const published = publication.json<OwnRequest>();
    const offers: MarketplaceProposal[] = [];
    for (const mentor of mentors) {
      const base = `/api/marketplace/requests/${draft.id}/proposals`, input = {
        expectedRequestVersion: published.published!.version, draft: completeOffer('private_lesson'), validForHours: 12,
      };
      const preview = await f.call(mentor, `${base}/preview`, 'POST', input);
      expect(preview.statusCode, preview.body).toBe(200);
      const sent = await f.call(mentor, base, 'POST', {
        ...input, clientKey: randomUUID(), policyVersion: preview.json<ProposalPreview>().policyVersion,
      });
      expect(sent.statusCode, sent.body).toBe(201);
      offers.push(sent.json<{ proposal: MarketplaceProposal }>().proposal);
    }
    return { published, offers };
  }

  async function select(customer: JourneyActor, requestId: string, requestRevision: number, proposal: MarketplaceProposal) {
    const response = await f.call(customer, `${requests}/${requestId}/select`, 'POST', {
      clientKey: randomUUID(), expectedRequestRevision: requestRevision,
      proposalId: proposal.id, proposalVersion: proposal.version, expectedProposalRevision: proposal.revision,
    });
    expect(response.statusCode, response.body).toBe(200);
    const held = response.json<{ selection: { id: string }; requestRevision: number }>();
    return { kind: 'selection' as const, requestId, selectionId: held.selection.id, proposalId: proposal.id,
      proposalVersion: proposal.version, requestRevision: held.requestRevision };
  }

  it('can switch two pending checkouts across the same calendars in opposite directions', async () => {
    const { customer: firstClient, mentor: firstMentor, operator, person } = await f.setup();
    const secondClient = await person(['student']), secondMentor = await person(['mentor']);
    await f.db.query('INSERT INTO mentor_applications(org_id,user_id) VALUES($1,$2)', [secondMentor.orgId, secondMentor.userId]);
    expect((await f.save(secondMentor, 0, offerProfessional)).statusCode).toBe(200);
    expect((await f.submit(secondMentor)).statusCode).toBe(200);
    expect((await f.decide(operator, secondMentor, 'approve')).statusCode).toBe(200);
    await openCalendar(firstMentor);
    await openCalendar(secondMentor);
    const day = await dateFromDatabase();
    const scenarios = await Promise.all([
      [firstClient, firstMentor, secondMentor],
      [secondClient, secondMentor, firstMentor],
    ].map(async ([customer, first, next]) => {
      const { published, offers } = await proposals(customer, [first, next]);
      const initial = await select(customer, published.id, published.revision, offers[0]);
      const created = await f.call(customer, ownOrders, 'POST', await checkout(customer, initial, `${day}T10:00:00.000Z`));
      expect(created.statusCode, created.body).toBe(201);
      const released = await f.call(customer, `${requests}/${published.id}/release-selection`, 'POST', {
        selectionId: initial.selectionId, expectedRequestRevision: initial.requestRevision,
      });
      expect(released.statusCode, released.body).toBe(200);
      const selected = await select(customer, published.id, released.json().requestRevision, offers[1]);
      return { customer, prior: created.json<{ order: MarketplaceOrder }>().order,
        replacement: await checkout(customer, selected, `${day}T12:00:00.000Z`) };
    }));
    const switched = await Promise.all(scenarios.map(scenario => f.call(scenario.customer, ownOrders, 'POST', scenario.replacement)));
    expect(switched.map(response => response.statusCode), switched.map(response => response.body).join('\n')).toEqual([201, 201]);
    for (const scenario of scenarios) {
      expect((await f.db.query('SELECT status FROM marketplace_bookings WHERE order_id=$1', [scenario.prior.id])).rows)
        .toEqual([{ status: 'released' }]);
    }
    for (const response of switched) {
      expect(response.json<{ order: MarketplaceOrder }>().order.booking).toMatchObject({ status: 'held' });
    }
  });
});
