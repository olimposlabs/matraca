import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { assertMutation, IdentityError, requireIdentity } from './auth.js';
import { assertMarketplaceServiceAvailable, type MarketplaceServiceAvailability } from './marketplace-access.js';
import type { MarketplaceParticipantsScope } from './marketplace-access-scope.js';
import {
  cancelMarketplaceOrderSchema, checkoutConfirmSchema, checkoutPreviewSchema, MarketplaceOrderError,
  marketplaceOrderListSchema, marketplaceOrderPath, simulateMarketplacePaymentSchema,
  type MarketplaceCheckoutFixture, type OrderCancellationReason,
} from './marketplace-order-contract.js';
import { marketplaceOrderAdmission, orderConflict, orderMoney, withMarketplaceOrder } from './marketplace-order-scope.js';
import {
  createMarketplaceOrder, listMarketplaceOrders, previewMarketplaceOrder, readMarketplaceOrder, readMarketplaceOrderTx,
} from './marketplace-orders.js';
import { applyMarketplacePaymentEffect, cancelMarketplaceOrderTx } from './marketplace-order-transitions.js';
import { simulateMarketplacePayment } from './marketplace-payment-policy.js';
import { reconcileMarketplacePaymentAfterAccessLoss } from './marketplace-payment-reconciliation.js';
import { settleMarketplacePayment, type PaymentDisposition } from './marketplace-payments.js';
import { convertMarketplaceSelection } from './marketplace-selection-state.js';
import { notifyMarketplaceMaterialReaders } from './marketplace-material-leases.js';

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
  services: MarketplaceServiceAvailability, fixture?: MarketplaceCheckoutFixture,
) {
  const started = await withMarketplaceOrder(request, orderId, { write: false }, async (client, scope, row) => {
    if (scope.actorSide !== 'client' || !scope.clientActive) {
      throw new MarketplaceOrderError(403, 'Somente o cliente do pedido pode simular o pagamento.');
    }
    const prior = await priorSimulation(client, scope, orderId, eventId);
    if (prior) return {
      result: { order: await readMarketplaceOrderTx(client, scope, orderId, services),
        replay: true as const, applied: eventApplied(prior.disposition), simulated: true as const },
    };
    assertMarketplaceServiceAvailable(row.service_type, services);
    const order = await readMarketplaceOrderTx(client, scope, orderId, services);
    if (!order.canSimulate) throw new MarketplaceOrderError(409, 'O checkout não aguarda um novo pagamento.');
    return { row, actor: scope.actor };
  });
  if (started.result) return started.result;

  // The local adapter is trusted application code. Release all locks while it resolves the outcome.
  const outcome = await simulateMarketplacePayment({ orgId: started.row.org_id, orderId, eventId }, fixture?.paymentOutcome);
  const finalized = withMarketplaceOrder(request, orderId, { write: true }, async (client, scope, row) => {
    if (scope.actorSide !== 'client') throw orderConflict();
    let reason: OrderCancellationReason | null = null;
    const actor = participant(scope);
    const settled = await settleMarketplacePayment(client, {
      orgId: row.org_id, orderId, eventId, action: 'simulate', outcome,
      money: orderMoney(row), orderStatus: row.status, actor,
    }, async () => {
      reason = await marketplaceOrderAdmission(client, scope, row, services);
      if (!reason && outcome === 'approved' && row.request_id && row.selection_id
        && !await convertMarketplaceSelection(client, row.org_id, row.request_id, row.selection_id)) {
        reason = 'selection_unavailable';
      }
      return reason === null;
    });
    const cancellationReason = settled.effect === 'activate' || settled.effect === 'none' ? null :
      reason ?? (outcome === 'declined' ? 'payment_declined' : 'payment_cancelled');
    await applyMarketplacePaymentEffect(client, row, settled.effect, actor, cancellationReason);
    return { order: await readMarketplaceOrderTx(client, scope, orderId, services),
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
  request: FastifyRequest, orderId: string, input: { clientKey: string; expectedRevision: number },
  services: MarketplaceServiceAvailability, allowOperator: boolean,
) {
  return withMarketplaceOrder(request, orderId, { write: true, allowOperator }, async (client, scope, row) => {
    const active = scope.actorSide === 'operator' ||
      (scope.actorSide === 'client' ? scope.clientActive : scope.mentorActive);
    if (!active) throw new MarketplaceOrderError(403, 'Sua conta não pode cancelar este pedido.');
    const fingerprint = createHash('sha256').update(JSON.stringify({
      action: 'cancel', orderId, expectedRevision: input.expectedRevision,
    })).digest('hex');
    const previous = (await client.query<{ fingerprint: string }>(`SELECT fingerprint FROM marketplace_order_events
      WHERE org_id=$1 AND order_id=$2 AND actor_org_id=$3 AND actor_user_id=$4 AND client_key=$5`,
    [scope.orgId, orderId, scope.actor.org.id, scope.actor.user.id, input.clientKey])).rows[0];
    if (previous) {
      if (previous.fingerprint !== fingerprint) throw orderConflict();
      return { order: await readMarketplaceOrderTx(client, scope, orderId, services),
        replay: true, applied: true, simulated: true as const };
    }
    if (row.revision !== input.expectedRevision || row.status === 'cancelled') throw orderConflict();
    const settled = await cancelMarketplaceOrderTx(client, row, input.clientKey, participant(scope), manualReasons[scope.actorSide], {
      clientKey: input.clientKey, fingerprint,
    });
    return { order: await readMarketplaceOrderTx(client, scope, orderId, services),
      replay: settled.replay, applied: eventApplied(settled.event.disposition), simulated: true as const };
  });
}

export async function registerMarketplaceOrders(
  app: FastifyInstance, services: MarketplaceServiceAvailability, fixture?: MarketplaceCheckoutFixture,
) {
  const customer = '/api/marketplace/me/orders';
  app.post(`${customer}/preview`, bodyLimit, request => {
    assertMutation(request);
    return previewMarketplaceOrder(request, parse(checkoutPreviewSchema, request.body), services);
  });
  app.post(customer, bodyLimit, async (request, reply) => {
    assertMutation(request);
    const response = await createMarketplaceOrder(request, parse(checkoutConfirmSchema, request.body), services);
    return reply.code(response.replay ? 200 : 201).send(response);
  });
  app.get(customer, request => listMarketplaceOrders(request, parse(marketplaceOrderListSchema, request.query), services));
  const participantRoute = '/api/marketplace/orders';
  const operatorRoute = '/api/backoffice/marketplace/orders';
  app.get(operatorRoute, async request => {
    await requireMarketplaceOperator(request);
    return listMarketplaceOrders(request, parse(marketplaceOrderListSchema, request.query), services, { allowOperator: true });
  });
  for (const [base, allowOperator] of [[participantRoute, false], [operatorRoute, true]] as const) {
    app.get(`${base}/:id`, async request => {
      if (allowOperator) await requireMarketplaceOperator(request);
      const { id } = parse(marketplaceOrderPath, request.params);
      return { order: await readMarketplaceOrder(request, id, services, { allowOperator }) };
    });
    app.post(`${base}/:id/cancel`, bodyLimit, async request => {
      assertMutation(request);
      if (allowOperator) await requireMarketplaceOperator(request);
      const { id } = parse(marketplaceOrderPath, request.params);
      const result = await cancel(request, id, parse(cancelMarketplaceOrderSchema, request.body), services, allowOperator);
      if (result.order.status === 'cancelled') {
        await notifyMarketplaceMaterialReaders(app.db, { orderIds: [id] }).catch(() => {});
      }
      return result;
    });
  }
  app.post(`${participantRoute}/:id/simulate-payment`, bodyLimit, request => {
    assertMutation(request);
    const { id } = parse(marketplaceOrderPath, request.params);
    const { eventId } = parse(simulateMarketplacePaymentSchema, request.body);
    return simulate(request, id, eventId, services, fixture);
  });
}
