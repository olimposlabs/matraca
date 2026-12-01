import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { assertMutation, IdentityError, requireIdentity } from './auth.js';
import { assertMarketplaceServiceAvailable, type MarketplaceServiceAvailability } from './marketplace-access.js';
import type { MarketplaceParticipantsScope } from './marketplace-access-scope.js';
import type { MarketplaceBooking } from './marketplace-calendar-contract.js';
import type { MarketplaceCalendarClock } from './marketplace-calendar-clock.js';
import { lockMarketplaceCalendarTx } from './marketplace-calendars.js';
import { marketplaceOrderBookingRequirements } from './marketplace-order-cancellation.js';
import { confirmMarketplaceBookingHoldTx, readAdmissibleMarketplaceBookingHoldTx } from './marketplace-bookings.js';
import {
  cancelMarketplaceOrderSchema, checkoutConfirmSchema, checkoutPreviewSchema, checkoutSlotSearchSchema, MarketplaceOrderError,
  marketplaceOrderListSchema, marketplaceOrderPath, simulateMarketplacePaymentSchema,
  type CancelMarketplaceOrder, type MarketplaceCheckoutFixture, type OrderCancellationReason,
} from './marketplace-order-contract.js';
import { marketplaceOrderAdmission, orderConflict, orderMoney, withMarketplaceOrder } from './marketplace-order-scope.js';
import {
  createMarketplaceOrder, listMarketplaceOrders, previewMarketplaceOrder, readMarketplaceOrder, readMarketplaceOrderTx,
  readMarketplaceUpcomingService, requiresMarketplaceOrderBooking, searchMarketplaceOrderSlots, type MarketplaceOrderRuntime,
} from './marketplace-orders.js';
import { applyMarketplacePaymentEffect, cancelMarketplaceOrderTx, requestMarketplaceReviewCancellation } from './marketplace-order-transitions.js';
import { simulateMarketplacePayment } from './marketplace-payment-policy.js';
import { reconcileMarketplacePaymentAfterAccessLoss } from './marketplace-payment-reconciliation.js';
import { settleMarketplacePayment, type PaymentDisposition } from './marketplace-payments.js';
import { convertMarketplaceSelection } from './marketplace-selection-state.js';
import { notifyMarketplaceMaterialReaders } from './marketplace-material-leases.js';
import { hasMarketplaceReviewRecording, missingMarketplaceReviewRecording } from './marketplace-review-checkout.js';
import { initializeMarketplacePrivateLessonTx, openMarketplacePrivateLessonCaseTx,
  readMarketplacePrivateLessonCancellationIntentTx } from './marketplace-private-lessons.js';
import { initializeMarketplaceProgramTx, openMarketplaceProgramCaseTx,
  readMarketplaceProgramCancellationIntentTx } from './marketplace-programs.js';
import { cancelMarketplaceMaterialReaders } from './marketplace-material-retention.js';
import { refundOpenMarketplaceCaseForCancellationTx } from './marketplace-service-cases.js';

const bodyLimit = { bodyLimit: 8192 };

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new MarketplaceOrderError(400, 'Confira os dados do pedido de serviço.');
  return parsed.data;
}

function participant(scope: MarketplaceParticipantsScope) {
  return { orgId: scope.actor.org.id, userId: scope.actor.user.id };
}

const eventApplied = (value: PaymentDisposition) => value === 'applied' || value === 'compensated_late_approval';

async function requireMarketplaceOperator(request: FastifyRequest) {
  const actor = await requireIdentity(request, ['operator']);
  if (actor.org.kind !== 'backoffice') throw new MarketplaceOrderError(403, 'Use a área de operação.');
}

async function priorSimulation(client: PoolClient, scope: MarketplaceParticipantsScope, orderId: string, eventId: string) {
  const existing = (await client.query<{
    order_id: string; action: string; actor_org_id: string | null; actor_user_id: string | null; disposition: PaymentDisposition;
  }>(`SELECT order_id,action,actor_org_id,actor_user_id,disposition FROM marketplace_payment_events
    WHERE org_id=$1 AND event_id=$2`, [scope.orgId, eventId])).rows[0];
  if (!existing) return null;
  if (existing.order_id !== orderId || existing.action !== 'simulate'
    || existing.actor_org_id !== scope.actor.org.id || existing.actor_user_id !== scope.actor.user.id) {
    throw new MarketplaceOrderError(409, 'Esta chave já foi usada para outra operação de pagamento.');
  }
  return existing;
}

async function simulate(
  request: FastifyRequest, orderId: string, eventId: string,
  runtime: MarketplaceOrderRuntime, fixture?: MarketplaceCheckoutFixture,
) {
  const { services, requireReviewMedia } = runtime;
  const started = await withMarketplaceOrder(request, orderId, { write: false }, async (client, scope, row) => {
    if (scope.actorSide !== 'client' || !scope.clientActive) {
      throw new MarketplaceOrderError(403, 'Somente o cliente do pedido pode simular o pagamento.');
    }
    const prior = await priorSimulation(client, scope, orderId, eventId);
    if (prior) return {
      result: { order: await readMarketplaceOrderTx(client, scope, orderId, runtime),
        replay: true as const, applied: eventApplied(prior.disposition), simulated: true as const },
    };
    assertMarketplaceServiceAvailable(row.service_type, services);
    const order = await readMarketplaceOrderTx(client, scope, orderId, runtime);
    if (!order.canSimulate || !order.document) throw new MarketplaceOrderError(409, 'O checkout não aguarda um novo pagamento.');
    if (requireReviewMedia && order.document.serviceType === 'human_review') {
      if (!await hasMarketplaceReviewRecording(client, request.server.storage, scope, order.document, row.content_expires_at)) {
        throw missingMarketplaceReviewRecording();
      }
      if (await marketplaceOrderAdmission(client, scope, row, services)) throw orderConflict();
    }
    const requiresBooking = requiresMarketplaceOrderBooking(row.service_type, runtime) || order.booking !== null;
    return { row, actor: scope.actor, document: order.document, requiresBooking };
  });
  if (started.result) return started.result;

  // The local adapter is trusted application code. Release all locks while it resolves the outcome.
  const outcome = await simulateMarketplacePayment({ orgId: started.row.org_id, orderId, eventId }, fixture?.paymentOutcome);
  const finalized = withMarketplaceOrder(request, orderId, { write: true }, async (client, scope, row) => {
    if (scope.actorSide !== 'client') throw orderConflict();
    let reason: OrderCancellationReason | null = null;
    let confirmedBooking: MarketplaceBooking | null = null;
    const actor = participant(scope);
    const settled = await settleMarketplacePayment(client, {
      orgId: row.org_id, orderId, eventId, action: 'simulate', outcome,
      money: orderMoney(row), orderStatus: row.status, actor,
    }, async () => {
      reason = await marketplaceOrderAdmission(client, scope, row, services);
      if (!reason && requireReviewMedia && outcome === 'approved' && started.document.serviceType === 'human_review') {
        const ready = await hasMarketplaceReviewRecording(client, request.server.storage, scope, started.document, row.content_expires_at);
        // Recheck the checkout clock after querying storage. A late approval is compensated.
        reason = await marketplaceOrderAdmission(client, scope, row, services) ?? (ready ? null : 'material_unavailable');
      }
      let hold: Awaited<ReturnType<typeof readAdmissibleMarketplaceBookingHoldTx>> = null;
      let bookingAdmissionAt: Date | null = null;
      if (!reason && outcome === 'approved' && started.requiresBooking) {
        await lockMarketplaceCalendarTx(client, row.org_id, row.mentor_id);
        reason = await marketplaceOrderAdmission(client, scope, row, services);
        if (!reason) {
          bookingAdmissionAt = await runtime.clock(client);
          hold = await readAdmissibleMarketplaceBookingHoldTx(client, row.org_id, row.id, bookingAdmissionAt);
          if (!hold) reason = 'booking_unavailable';
        }
      }
      if (!reason && outcome === 'approved' && row.request_id && row.selection_id
        && !await convertMarketplaceSelection(client, row.org_id, row.request_id, row.selection_id)) {
        reason = 'selection_unavailable';
      }
      if (!reason && hold && bookingAdmissionAt) {
        confirmedBooking = await confirmMarketplaceBookingHoldTx(client, hold, bookingAdmissionAt);
      }
      return reason === null;
    });
    const cancellationReason = settled.effect === 'activate' || settled.effect === 'none' ? null :
      reason ?? (outcome === 'declined' ? 'payment_declined' : 'payment_cancelled');
    await applyMarketplacePaymentEffect(client, row, settled.effect, actor, cancellationReason);
    if (settled.effect === 'activate' && confirmedBooking) {
      const activatedAt = await runtime.clock(client);
      if (row.service_type === 'private_lesson') {
        await initializeMarketplacePrivateLessonTx(client, row, confirmedBooking, activatedAt);
      } else {
        await initializeMarketplaceProgramTx(client, row, confirmedBooking, activatedAt);
      }
    }
    return { order: await readMarketplaceOrderTx(client, scope, orderId, runtime),
      replay: settled.replay, applied: eventApplied(settled.event.disposition), simulated: true as const };
  });
  try {
    return await finalized;
  } catch (error) {
    if (error instanceof IdentityError && error.statusCode === 401) {
      await reconcileMarketplacePaymentAfterAccessLoss(request.server.db, started.actor, started.row, eventId, outcome);
    }
    throw error;
  }
}

const manualReasons = {
  client: 'client_cancelled', mentor: 'mentor_cancelled', operator: 'operator_cancelled',
} as const;

async function cancel(
  request: FastifyRequest, orderId: string, input: CancelMarketplaceOrder,
  runtime: MarketplaceOrderRuntime, allowOperator: boolean,
) {
  return withMarketplaceOrder(request, orderId, { write: true, allowOperator }, async (client, scope, row) => {
    const active = scope.actorSide === 'operator' ||
      (scope.actorSide === 'client' ? scope.clientActive : scope.mentorActive);
    if (!active) throw new MarketplaceOrderError(403, 'Sua conta não pode cancelar este pedido.');
    const fingerprint = createHash('sha256').update(JSON.stringify({
      action: 'cancel', orderId, expectedRevision: input.expectedRevision,
      ...(input.expectedBookingId ? { expectedBookingId: input.expectedBookingId } : {}),
      ...(input.expectedCancellationMode ? { expectedCancellationMode: input.expectedCancellationMode } : {}),
    })).digest('hex');
    const previous = (await client.query<{ fingerprint: string }>(`SELECT fingerprint FROM marketplace_order_events
      WHERE org_id=$1 AND order_id=$2 AND actor_org_id=$3 AND actor_user_id=$4 AND client_key=$5`,
    [scope.orgId, orderId, scope.actor.org.id, scope.actor.user.id, input.clientKey])).rows[0];
    if (previous) {
      if (previous.fingerprint !== fingerprint) throw orderConflict();
      return { order: await readMarketplaceOrderTx(client, scope, orderId, runtime),
        replay: true, applied: true, simulated: true as const };
    }
    if (row.service_type !== 'human_review') {
      const readIntent = row.service_type === 'private_lesson' ? readMarketplacePrivateLessonCancellationIntentTx
        : readMarketplaceProgramCancellationIntentTx;
      const pendingIntent = await readIntent(client, row.org_id, row.id);
      if (pendingIntent?.clientKey === input.clientKey && pendingIntent.actorOrgId === scope.actor.org.id
        && pendingIntent.actorUserId === scope.actor.user.id) {
        if (pendingIntent.fingerprint !== fingerprint) throw orderConflict();
        return { order: await readMarketplaceOrderTx(client, scope, orderId, runtime),
          replay: true, applied: true, simulated: true as const };
      }
    }
    const view = await readMarketplaceOrderTx(client, scope, orderId, runtime);
    const requireBookingTerms = view.booking !== null || requiresMarketplaceOrderBooking(row.service_type, runtime);
    if (row.revision !== input.expectedRevision || !view.cancellationMode
      || (requireBookingTerms && (!input.expectedCancellationMode || (view.booking && !input.expectedBookingId)))
      || (input.expectedBookingId && view.booking?.id !== input.expectedBookingId)
      || (input.expectedCancellationMode && view.cancellationMode !== input.expectedCancellationMode)) throw orderConflict();
    const actor = participant(scope), intent = { clientKey: input.clientKey, fingerprint };
    if (view.cancellationMode === 'full_refund' && scope.actorSide === 'client'
      && await refundOpenMarketplaceCaseForCancellationTx(client, scope, row, intent, { clock: runtime.clock, bookingRequirements: runtime })) {
      return { order: await readMarketplaceOrderTx(client, scope, orderId, runtime), replay: false, applied: true, simulated: true as const };
    }
    if (view.serviceCaseOpen) throw orderConflict();
    if (view.cancellationMode === 'operational') {
      const details = { actor: scope.actorSide, now: new Date(view.serverNow),
        intent: { ...intent, actorOrgId: actor.orgId, actorUserId: actor.userId } };
      if (row.service_type === 'private_lesson') {
        await openMarketplacePrivateLessonCaseTx(client, row, { ...details, reason: 'late_cancellation' });
        await cancelMarketplaceMaterialReaders(client, [], [row.id]);
      } else if (row.service_type === 'development_mentoring') {
        await openMarketplaceProgramCaseTx(client, row, { ...details, reason: 'cancellation_requested' });
      } else {
        await requestMarketplaceReviewCancellation(client, row, actor, scope.actorSide === 'operator' ? 'operator_requested' : 'client_requested', intent);
      }
      return { order: await readMarketplaceOrderTx(client, scope, orderId, runtime), replay: false, applied: true, simulated: true as const };
    }
    const settled = await cancelMarketplaceOrderTx(client, row, input.clientKey, actor, manualReasons[scope.actorSide], intent);
    return { order: await readMarketplaceOrderTx(client, scope, orderId, runtime),
      replay: settled.replay, applied: eventApplied(settled.event.disposition), simulated: true as const };
  });
}

export async function registerMarketplaceOrders(
  app: FastifyInstance, services: MarketplaceServiceAvailability, clock: MarketplaceCalendarClock, fixture?: MarketplaceCheckoutFixture,
) {
  const customer = '/api/marketplace/me/orders';
  // Older isolated payment/material tests explicitly force a service on to build orders before upload.
  const runtime: MarketplaceOrderRuntime = { services, clock,
    requireReviewMedia: fixture?.requireHumanReviewMedia === true || !fixture?.services.includes('human_review'),
    ...marketplaceOrderBookingRequirements(fixture),
  };
  app.post(`${customer}/slots`, bodyLimit, request => {
    assertMutation(request);
    return searchMarketplaceOrderSlots(request, parse(checkoutSlotSearchSchema, request.body), runtime);
  });
  app.post(`${customer}/preview`, bodyLimit, request => {
    assertMutation(request);
    return previewMarketplaceOrder(request, parse(checkoutPreviewSchema, request.body), runtime);
  });
  app.post(customer, bodyLimit, async (request, reply) => {
    assertMutation(request);
    const response = await createMarketplaceOrder(request, parse(checkoutConfirmSchema, request.body), runtime);
    return reply.code(response.replay ? 200 : 201).send(response);
  });
  app.get(customer, request => listMarketplaceOrders(request, parse(marketplaceOrderListSchema, request.query), runtime));
  app.get(`${customer}/attention`, request => readMarketplaceUpcomingService(request, runtime));
  const participantRoute = '/api/marketplace/orders';
  const operatorRoute = '/api/backoffice/marketplace/orders';
  app.get(operatorRoute, async request => {
    await requireMarketplaceOperator(request);
    return listMarketplaceOrders(request, parse(marketplaceOrderListSchema, request.query), runtime, { allowOperator: true });
  });
  for (const [base, allowOperator] of [[participantRoute, false], [operatorRoute, true]] as const) {
    app.get(`${base}/:id`, async request => {
      if (allowOperator) await requireMarketplaceOperator(request);
      const { id } = parse(marketplaceOrderPath, request.params);
      return { order: await readMarketplaceOrder(request, id, runtime, { allowOperator }) };
    });
    app.post(`${base}/:id/cancel`, bodyLimit, async request => {
      assertMutation(request);
      if (allowOperator) await requireMarketplaceOperator(request);
      const { id } = parse(marketplaceOrderPath, request.params);
      const result = await cancel(request, id, parse(cancelMarketplaceOrderSchema, request.body), runtime, allowOperator);
      if (result.order.status === 'cancelled' || result.order.cancellationPending) {
        await notifyMarketplaceMaterialReaders(app.db, { orderIds: [id] }).catch(() => {});
      }
      return result;
    });
  }
  app.post(`${participantRoute}/:id/simulate-payment`, bodyLimit, request => {
    assertMutation(request);
    const { id } = parse(marketplaceOrderPath, request.params);
    const { eventId } = parse(simulateMarketplacePaymentSchema, request.body);
    return simulate(request, id, eventId, runtime, fixture);
  });
}
