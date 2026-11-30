import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { assertMutation } from './auth.js';
import type { MarketplaceServiceAvailability } from './marketplace-access.js';
import type { MarketplaceParticipantsScope } from './marketplace-access-scope.js';
import {
  acceptMarketplaceRescheduleTx, bookingConflict, declineMarketplaceRescheduleTx, type BookingSide,
  proposeMarketplaceRescheduleTx, readCurrentConfirmedBookingTx, readMarketplaceOrderBookingTx,
  readPendingMarketplaceRescheduleTx,
} from './marketplace-bookings.js';
import type { MarketplaceCalendarClock } from './marketplace-calendar-clock.js';
import {
  MarketplaceCalendarError, marketplaceCalendarSaveSchema, marketplaceRescheduleDecisionSchema,
  marketplaceRescheduleSchema, marketplaceSlotSearchSchema, type MarketplaceBooking, type MarketplaceBookingView,
} from './marketplace-calendar-contract.js';
import {
  listMarketplaceSlotsTx, lockMarketplaceCalendarTx, quoteMarketplaceSlotTx, readMarketplaceCalendarTx,
  saveMarketplaceCalendarTx, type MarketplaceCalendarTarget,
} from './marketplace-calendars.js';
import { withMarketplaceOrder, type MarketplaceOrderRow } from './marketplace-order-scope.js';
import { publishedOfferDocumentSchema } from './mentor-offer-schema.js';
import { withMentorOwner } from './mentor-profiles.js';

type CalendarOptions = {
  clock: MarketplaceCalendarClock;
  services: MarketplaceServiceAvailability;
  canRematch?: (db: PoolClient, order: MarketplaceOrderRow) => Promise<boolean>;
  onConfirmedRematch?: (db: PoolClient, order: MarketplaceOrderRow, booking: MarketplaceBooking) => Promise<void>;
};
const orderPath = z.object({ id: z.uuid() }).strict();
const proposalPath = orderPath.extend({ proposalId: z.uuid() }).strict();
const notFound = () => new MarketplaceCalendarError(404, 'Encontro não encontrado.');
const fingerprint = (intent: unknown) => createHash('sha256').update(JSON.stringify(intent)).digest('hex');

function parse<T>(schema: z.ZodType<T>, data: unknown): T {
  const result = schema.safeParse(data);
  if (!result.success) throw new MarketplaceCalendarError(400, 'Confira os dados da agenda.');
  return result.data;
}

function participantSide(scope: MarketplaceParticipantsScope, order: MarketplaceOrderRow, now: Date): BookingSide {
  if (order.service_type !== 'private_lesson' || !scope.partiesAvailable || order.source_removed_at
    || order.content_expires_at <= now || scope.actorSide === 'operator'
    || (scope.actorSide === 'client' ? !scope.clientActive : !scope.mentorActive)) throw notFound();
  return scope.actorSide;
}

async function rescheduleAllowed(
  db: PoolClient, scope: MarketplaceParticipantsScope, order: MarketplaceOrderRow, options: CalendarOptions,
): Promise<boolean> {
  return options.services.private_lesson && order.status === 'awaiting_inputs'
    && scope.clientActive && scope.mentorApproved && !scope.blocked
    && (options.canRematch ? await options.canRematch(db, order) : true);
}

async function bookingView(
  db: PoolClient, scope: MarketplaceParticipantsScope, order: MarketplaceOrderRow, options: CalendarOptions,
): Promise<MarketplaceBookingView> {
  participantSide(scope, order, await options.clock(db));
  const canChange = await rescheduleAllowed(db, scope, order, options);
  const now = await options.clock(db), side = participantSide(scope, order, now);
  const booking = await readMarketplaceOrderBookingTx(db, order.org_id, order.id, now);
  const pending = await readPendingMarketplaceRescheduleTx(db, order.org_id, order.id, now);
  const futureBooking = booking?.status === 'confirmed' && new Date(booking.startsAt) > now;
  return {
    booking, serverNow: now.toISOString(), canPropose: futureBooking && canChange && !pending,
    pendingReschedule: pending?.proposed_by ? {
      id: pending.id, startsAt: pending.starts_at.toISOString(), endsAt: pending.ends_at.toISOString(),
      timeZone: pending.time_zone, expiresAt: pending.hold_expires_at.toISOString(), proposedBy: pending.proposed_by,
      canAccept: futureBooking && canChange && pending.proposed_by !== side, canDecline: true,
    } : null,
  };
}

async function rematchTarget(
  db: PoolClient, order: MarketplaceOrderRow, current: MarketplaceBooking,
): Promise<MarketplaceCalendarTarget> {
  const stored = (await db.query<{ document: unknown }>(`
    SELECT document FROM marketplace_order_documents WHERE org_id=$1 AND order_id=$2 AND content_removed_at IS NULL`,
  [order.org_id, order.id])).rows[0];
  const parsed = publishedOfferDocumentSchema.safeParse(stored?.document);
  if (!parsed.success || parsed.data.serviceType !== 'private_lesson') throw notFound();
  return {
    orgId: order.org_id, mentorId: order.mentor_id, durationMinutes: parsed.data.details.durationMinutes,
    latestEndsAt: order.content_expires_at, availableFrom: parsed.data.availableFrom, excludeBookingId: current.id,
  };
}

async function priorCommand(
  db: PoolClient, order: MarketplaceOrderRow, actorId: string, clientKey: string, intent: string,
): Promise<boolean> {
  const prior = (await db.query<{ fingerprint: string }>(`
    SELECT fingerprint FROM marketplace_booking_commands WHERE org_id=$1 AND order_id=$2 AND actor_id=$3 AND client_key=$4`,
  [order.org_id, order.id, actorId, clientKey])).rows[0];
  if (prior && prior.fingerprint !== intent) throw bookingConflict();
  return !!prior;
}

async function recordCommand(
  db: PoolClient, order: MarketplaceOrderRow, actorId: string, clientKey: string, intent: string, bookingId: string,
): Promise<void> {
  await db.query(`INSERT INTO marketplace_booking_commands(org_id,order_id,actor_id,client_key,booking_id,fingerprint)
    VALUES($1,$2,$3,$4,$5,$6)`, [order.org_id, order.id, actorId, clientKey, bookingId, intent]);
}

export async function registerMarketplaceCalendar(app: FastifyInstance, options: CalendarOptions) {
  const calendar = '/api/marketplace/me/calendar';
  app.get(calendar, request =>
    withMentorOwner(request, false, (db, _actor, owner) => readMarketplaceCalendarTx(db, owner.orgId, owner.userId)));
  app.put(calendar, { bodyLimit: 262_144 }, request => {
    assertMutation(request);
    const input = parse(marketplaceCalendarSaveSchema, request.body);
    return withMentorOwner(request, true, (db, _actor, owner) =>
      saveMarketplaceCalendarTx(db, owner.orgId, owner.userId, input));
  });

  const booking = '/api/marketplace/orders/:id/booking';
  app.get(booking, request => {
    const { id } = parse(orderPath, request.params);
    return withMarketplaceOrder(request, id, { write: false }, (db, scope, order) => bookingView(db, scope, order, options));
  });
  app.get(`${booking}/slots`, request => {
    const { id } = parse(orderPath, request.params), search = parse(marketplaceSlotSearchSchema, request.query);
    return withMarketplaceOrder(request, id, { write: false }, async (db, scope, order) => {
      participantSide(scope, order, await options.clock(db));
      if (!await rescheduleAllowed(db, scope, order, options)) throw bookingConflict();
      const current = await readCurrentConfirmedBookingTx(db, order.org_id, order.id);
      const now = await options.clock(db);
      if (!current || new Date(current.startsAt) <= now) throw bookingConflict();
      const view = await listMarketplaceSlotsTx(db, await rematchTarget(db, order, current), search, now);
      return { ...view, slots: view.slots.filter(slot => slot.startsAt !== current.startsAt) };
    });
  });
  app.post(`${booking}/reschedule`, { bodyLimit: 4096 }, request => {
    assertMutation(request);
    const { id } = parse(orderPath, request.params), input = parse(marketplaceRescheduleSchema, request.body);
    return withMarketplaceOrder(request, id, { write: true }, async (db, scope, order) => {
      participantSide(scope, order, await options.clock(db));
      const actorId = scope.actor.user.id, intent = fingerprint({ action: 'reschedule', ...input });
      if (await priorCommand(db, order, actorId, input.clientKey, intent)) {
        return { ...await bookingView(db, scope, order, options), replay: true };
      }
      await lockMarketplaceCalendarTx(db, order.org_id, order.mentor_id);
      if (!await rescheduleAllowed(db, scope, order, options)) throw bookingConflict();
      const current = await readCurrentConfirmedBookingTx(db, order.org_id, order.id);
      if (!current || current.id !== input.expectedBookingId || current.startsAt === input.startsAt) throw bookingConflict();
      const target = await rematchTarget(db, order, current);
      const now = await options.clock(db), side = participantSide(scope, order, now);
      if (new Date(current.startsAt) <= now || await readPendingMarketplaceRescheduleTx(db, order.org_id, order.id, now)) {
        throw bookingConflict();
      }
      const quote = await quoteMarketplaceSlotTx(db, target, input.startsAt, now);
      if (!quote) throw bookingConflict();
      const proposal = await proposeMarketplaceRescheduleTx(db, order, current, quote, now, side);
      await recordCommand(db, order, actorId, input.clientKey, intent, proposal.id);
      return { ...await bookingView(db, scope, order, options), replay: false };
    });
  });
  for (const action of ['accept', 'decline'] as const) {
    app.post(`${booking}/reschedule/:proposalId/${action}`, { bodyLimit: 4096 }, request => {
      assertMutation(request);
      const { id, proposalId } = parse(proposalPath, request.params);
      const { clientKey } = parse(marketplaceRescheduleDecisionSchema, request.body);
      return withMarketplaceOrder(request, id, { write: true }, async (db, scope, order) => {
        participantSide(scope, order, await options.clock(db));
        const actorId = scope.actor.user.id, intent = fingerprint({ action, proposalId });
        if (await priorCommand(db, order, actorId, clientKey, intent)) {
          return { ...await bookingView(db, scope, order, options), replay: true };
        }
        if (action === 'accept') {
          await lockMarketplaceCalendarTx(db, order.org_id, order.mentor_id);
          if (!await rescheduleAllowed(db, scope, order, options)) throw bookingConflict();
        }
        const now = await options.clock(db), side = participantSide(scope, order, now);
        const pending = await readPendingMarketplaceRescheduleTx(db, order.org_id, order.id, now);
        if (!pending || pending.id !== proposalId) throw bookingConflict();
        if (action === 'accept') {
          if (pending.proposed_by === side) throw new MarketplaceCalendarError(403, 'A outra parte precisa aceitar o novo horário.');
          const current = await readCurrentConfirmedBookingTx(db, order.org_id, order.id);
          if (!current) throw bookingConflict();
          const replacement = await acceptMarketplaceRescheduleTx(db, current, pending, now);
          await options.onConfirmedRematch?.(db, order, replacement);
        } else await declineMarketplaceRescheduleTx(db, pending, now);
        await recordCommand(db, order, actorId, clientKey, intent, pending.id);
        return { ...await bookingView(db, scope, order, options), replay: false };
      });
    });
  }
}
