import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { assertMutation } from './auth.js';
import type { MarketplaceParticipantsScope } from './marketplace-access-scope.js';
import { MarketplaceInteractionError } from './marketplace-action-limits.js';
import { marketplacePageSchema } from './marketplace-conversation-contract.js';
import { interactionParse, interactionPath } from './marketplace-conversations.js';
import { withMarketplaceOrder, type MarketplaceOrderRow } from './marketplace-order-scope.js';
import {
  marketplaceOpenServiceCaseSchema, marketplaceServiceCaseDecisionSchema, marketplaceServiceCaseResponseSchema,
  type MarketplaceOperatorServiceCasesPage, type MarketplaceServiceCaseReason, type MarketplaceServiceCaseStatus,
} from './marketplace-service-case-contract.js';
import {
  decideMarketplaceServiceCaseTx, listMarketplaceServiceCasesTx, marketplaceServiceCaseSummary, openMarketplaceServiceCaseTx,
  readMarketplaceServiceCaseTx, respondMarketplaceServiceCaseTx, type MarketplaceServiceCaseRuntime,
} from './marketplace-service-cases.js';
import { requireMentorOperator } from './mentor-profiles.js';

const casePath = interactionPath.extend({ caseId: z.uuid() });
const operatorPage = marketplacePageSchema.extend({ status: z.enum(['open', 'resolved']).default('open') });
const bounded = { bodyLimit: 16_384 };

async function withOperatorCase<T>(
  request: FastifyRequest, caseId: string, write: boolean,
  run: (db: PoolClient, scope: MarketplaceParticipantsScope, order: MarketplaceOrderRow) => Promise<T>,
) {
  await requireMentorOperator(request);
  const target = (await request.server.db.query<{ order_id: string }>('SELECT order_id FROM marketplace_service_cases WHERE id=$1', [caseId])).rows[0];
  if (!target) throw new MarketplaceInteractionError(404, 'Caso de serviço não encontrado.');
  return withMarketplaceOrder(request, target.order_id, { write, allowOperator: true }, async (db, scope, order) => {
    if (scope.actorSide !== 'operator') throw new MarketplaceInteractionError(403, 'Use a área de operação.');
    return run(db, scope, order);
  });
}

export async function registerMarketplaceServiceCases(app: FastifyInstance, runtime: MarketplaceServiceCaseRuntime) {
  const base = '/api/marketplace/orders/:id/cases', operator = '/api/backoffice/marketplace/cases';
  app.get(base, request => {
    const { id } = interactionParse(interactionPath, request.params);
    return withMarketplaceOrder(request, id, { write: false }, (db, scope, order) => listMarketplaceServiceCasesTx(db, scope, order, runtime));
  });
  app.post(base, bounded, async (request, reply) => {
    assertMutation(request);
    const { id } = interactionParse(interactionPath, request.params);
    const input = interactionParse(marketplaceOpenServiceCaseSchema, request.body);
    const result = await withMarketplaceOrder(request, id, { write: true }, (db, scope, order) =>
      openMarketplaceServiceCaseTx(db, scope, order, input, runtime));
    return reply.code(result.replay ? 200 : 201).send(result);
  });
  app.get(`${base}/:caseId`, request => {
    const { id, caseId } = interactionParse(casePath, request.params);
    return withMarketplaceOrder(request, id, { write: false }, (db, scope, order) => readMarketplaceServiceCaseTx(db, scope, order, caseId, runtime));
  });
  app.post(`${base}/:caseId/responses`, bounded, async (request, reply) => {
    assertMutation(request);
    const { id, caseId } = interactionParse(casePath, request.params);
    const input = interactionParse(marketplaceServiceCaseResponseSchema, request.body);
    const result = await withMarketplaceOrder(request, id, { write: true }, (db, scope, order) =>
      respondMarketplaceServiceCaseTx(db, scope, order, caseId, input, runtime));
    return reply.code(result.replay ? 200 : 201).send(result);
  });

  app.get(operator, request => {
    const page = interactionParse(operatorPage, request.query);
    return app.db.transaction(async (db): Promise<MarketplaceOperatorServiceCasesPage> => {
      await requireMentorOperator(request, db);
      const rows = (await db.query<{
        id: string; order_id: string; service_type: MarketplaceOrderRow['service_type']; status: MarketplaceServiceCaseStatus;
        reason: MarketplaceServiceCaseReason; revision: number; opened_at: Date; resolved_at: Date | null;
      }>(`
        SELECT c.id,c.order_id,c.status,c.reason,c.revision,c.opened_at,c.resolved_at,o.service_type
        FROM marketplace_service_cases c JOIN marketplace_orders o ON (o.org_id,o.id)=(c.org_id,c.order_id)
        JOIN orgs tenant ON tenant.id=o.org_id
        WHERE c.status=$1 AND tenant.kind='matraca'
        ORDER BY c.opened_at,c.id LIMIT $2 OFFSET $3`, [page.status, page.pageSize + 1, (page.page - 1)*page.pageSize])).rows;
      return { cases: rows.slice(0, page.pageSize).map(row => marketplaceServiceCaseSummary(row, row.service_type)),
        page: page.page, pageSize: page.pageSize, hasMore: rows.length > page.pageSize };
    });
  });
  app.get(`${operator}/:id`, request => {
    const { id } = interactionParse(interactionPath, request.params);
    return withOperatorCase(request, id, false, (db, scope, order) => readMarketplaceServiceCaseTx(db, scope, order, id, runtime));
  });
  app.post(`${operator}/:id/decision`, bounded, request => {
    assertMutation(request);
    const { id } = interactionParse(interactionPath, request.params);
    const input = interactionParse(marketplaceServiceCaseDecisionSchema, request.body);
    return withOperatorCase(request, id, true, (db, scope, order) => decideMarketplaceServiceCaseTx(db, scope, order, id, input, runtime));
  });
}
