import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { assertMutation } from './auth.js';
import type { MarketplaceParticipantsScope } from './marketplace-access-scope.js';
import { MarketplaceInteractionError } from './marketplace-action-limits.js';
import type { MarketplaceCalendarClock } from './marketplace-calendar-clock.js';
import { marketplacePageSchema } from './marketplace-conversation-contract.js';
import { interactionParse, interactionPath } from './marketplace-conversations.js';
import { withMarketplaceOrder, type MarketplaceOrderRow } from './marketplace-order-scope.js';
import {
  marketplaceReputationDecisionSchema, marketplaceReputationReplySchema, marketplaceReputationReportSchema,
  marketplaceReputationWriteSchema,
} from './marketplace-reputation-contract.js';
import {
  decideMarketplaceReputationReportTx, listMarketplaceReputationReportsTx, readMarketplaceOrderReputationTx,
  readMarketplaceReputationModerationTx, readPublicMarketplaceReputationTx, writeMarketplaceReputationTx,
} from './marketplace-reputation.js';
import { requireMentorOperator, withPublicMentor } from './mentor-profiles.js';

const participant = '/api/marketplace/orders/:id/reputation';
const operator = '/api/backoffice/marketplace/reputation';
const bounded = { bodyLimit: 8192 };
const operatorPage = marketplacePageSchema.extend({ status: z.enum(['open', 'resolved']).default('open') });

async function withReport<T>(
  request: FastifyRequest, id: string, write: boolean,
  run: (db: PoolClient, scope: MarketplaceParticipantsScope, order: MarketplaceOrderRow) => Promise<T>,
) {
  await requireMentorOperator(request);
  const { rows: [target] } = await request.server.db.query<{ order_id: string }>(
    'SELECT order_id FROM marketplace_reputation_reports WHERE id=$1', [id]);
  if (!target) throw new MarketplaceInteractionError(404, 'Denúncia de avaliação não encontrada.');
  return withMarketplaceOrder(request, target.order_id, { write, allowOperator: true }, run);
}

export async function registerMarketplaceReputation(
  app: FastifyInstance, { clock, enabled = true }: { clock: MarketplaceCalendarClock; enabled?: boolean },
) {
  if (!enabled) return;
  app.get(participant, request => {
    const { id } = interactionParse(interactionPath, request.params);
    return withMarketplaceOrder(request, id, { write: false }, (db, scope, order) =>
      readMarketplaceOrderReputationTx(db, scope, order, clock));
  });
  app.put(participant, bounded, request => {
    assertMutation(request);
    const { id } = interactionParse(interactionPath, request.params);
    const input = interactionParse(marketplaceReputationWriteSchema, request.body);
    return withMarketplaceOrder(request, id, { write: true }, (db, scope, order) =>
      writeMarketplaceReputationTx(db, scope, order, { action: 'write', ...input }, clock));
  });
  app.put(`${participant}/reply`, bounded, request => {
    assertMutation(request);
    const { id } = interactionParse(interactionPath, request.params);
    const input = interactionParse(marketplaceReputationReplySchema, request.body);
    return withMarketplaceOrder(request, id, { write: true }, (db, scope, order) =>
      writeMarketplaceReputationTx(db, scope, order, { action: 'reply', ...input }, clock));
  });
  app.post(`${participant}/reports`, bounded, async (request, reply) => {
    assertMutation(request);
    const { id } = interactionParse(interactionPath, request.params);
    const input = interactionParse(marketplaceReputationReportSchema, request.body);
    const result = await withMarketplaceOrder(request, id, { write: true }, (db, scope, order) =>
      writeMarketplaceReputationTx(db, scope, order, { action: 'report', ...input }, clock));
    return reply.code(result.replay ? 200 : 201).send(result);
  });
  app.get('/api/marketplace/mentors/:id/reputation', (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const { id } = interactionParse(interactionPath, request.params);
    const page = interactionParse(marketplacePageSchema, request.query);
    return withPublicMentor(request, id, async (db, mentor) =>
      readPublicMarketplaceReputationTx(db, mentor.orgId, mentor.userId, page, await clock(db)));
  });
  app.get(operator, request => {
    const page = interactionParse(operatorPage, request.query);
    return app.db.transaction(async db => {
      await requireMentorOperator(request, db);
      return listMarketplaceReputationReportsTx(db, page, await clock(db));
    });
  });
  app.get(`${operator}/:id`, request => {
    const { id } = interactionParse(interactionPath, request.params);
    return withReport(request, id, false, (db, scope, order) =>
      readMarketplaceReputationModerationTx(db, scope, order, id, clock));
  });
  app.post(`${operator}/:id/decision`, bounded, request => {
    assertMutation(request);
    const { id } = interactionParse(interactionPath, request.params);
    const input = interactionParse(marketplaceReputationDecisionSchema, request.body);
    return withReport(request, id, true, (db, scope, order) =>
      decideMarketplaceReputationReportTx(db, scope, order, id, input, clock));
  });
}
