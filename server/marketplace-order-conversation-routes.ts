import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { assertMutation } from './auth.js';
import { marketplacePageSchema, marketplaceReportDecisionSchema } from './marketplace-conversation-contract.js';
import { interactionParse, interactionPath } from './marketplace-conversations.js';
import {
  changeMarketplaceOrderConversationBlockTx, markMarketplaceOrderConversationReadTx,
  readMarketplaceOrderConversationTx, sendMarketplaceOrderMessageTx, type MarketplaceOrderConversationRuntime,
} from './marketplace-order-conversation.js';
import {
  marketplaceOrderConversationBlockSchema, marketplaceOrderConversationMessageSchema,
  marketplaceOrderConversationReadSchema, marketplaceOrderConversationReportSchema,
} from './marketplace-order-conversation-contract.js';
import {
  createMarketplaceOrderConversationReportTx, decideMarketplaceOrderReport, listMarketplaceOrderReports,
  readMarketplaceOrderConversationReportsTx, readMarketplaceOrderReport,
} from './marketplace-order-conversation-reports.js';
import { withMarketplaceOrder } from './marketplace-order-scope.js';

const reportQueue = marketplacePageSchema.extend({ status: z.enum(['open', 'resolved', 'dismissed']).default('open') });
const bounded = { bodyLimit: 16_384 };

export async function registerMarketplaceOrderConversations(app: FastifyInstance, runtime: MarketplaceOrderConversationRuntime) {
  const base = '/api/marketplace/orders/:id/conversation';
  app.get(base, request => {
    const { id } = interactionParse(interactionPath, request.params);
    const page = interactionParse(marketplacePageSchema, request.query);
    return withMarketplaceOrder(request, id, { write: false }, (db, scope, order) =>
      readMarketplaceOrderConversationTx(db, scope, order, page, runtime));
  });
  app.post(`${base}/messages`, bounded, async (request, reply) => {
    assertMutation(request);
    const { id } = interactionParse(interactionPath, request.params);
    const input = interactionParse(marketplaceOrderConversationMessageSchema, request.body);
    const { created, ...result } = await withMarketplaceOrder(request, id, { write: true }, (db, scope, order) =>
      sendMarketplaceOrderMessageTx(db, scope, order, input, runtime));
    return reply.code(created ? 201 : 200).send({ ...result, replay: !created });
  });
  app.post(`${base}/read`, bounded, request => {
    assertMutation(request);
    const { id } = interactionParse(interactionPath, request.params);
    const { throughRevision } = interactionParse(marketplaceOrderConversationReadSchema, request.body);
    return withMarketplaceOrder(request, id, { write: true }, (db, scope, order) =>
      markMarketplaceOrderConversationReadTx(db, scope, order, throughRevision, runtime));
  });
  app.put(`${base}/block`, bounded, request => {
    assertMutation(request);
    const { id } = interactionParse(interactionPath, request.params);
    const input = interactionParse(marketplaceOrderConversationBlockSchema, request.body);
    return withMarketplaceOrder(request, id, { write: true }, (db, scope, order) =>
      changeMarketplaceOrderConversationBlockTx(db, scope, order, input, runtime));
  });
  app.get(`${base}/reports`, request => {
    const { id } = interactionParse(interactionPath, request.params);
    const page = interactionParse(marketplacePageSchema, request.query);
    return withMarketplaceOrder(request, id, { write: false }, (db, scope, order) =>
      readMarketplaceOrderConversationReportsTx(db, scope, order, page, runtime));
  });
  app.post(`${base}/reports`, bounded, async (request, reply) => {
    assertMutation(request);
    const { id } = interactionParse(interactionPath, request.params);
    const input = interactionParse(marketplaceOrderConversationReportSchema, request.body);
    const { created, report } = await withMarketplaceOrder(request, id, { write: true }, (db, scope, order) =>
      createMarketplaceOrderConversationReportTx(db, scope, order, input, runtime));
    return reply.code(created ? 201 : 200).send({ report, replay: !created });
  });

  const operator = '/api/backoffice/marketplace/order-reports';
  app.get(operator, request => listMarketplaceOrderReports(request, interactionParse(reportQueue, request.query), runtime));
  app.get(`${operator}/:id`, request =>
    readMarketplaceOrderReport(request, interactionParse(interactionPath, request.params).id, runtime));
  app.post(`${operator}/:id/decisions`, bounded, request => {
    assertMutation(request);
    return decideMarketplaceOrderReport(request, interactionParse(interactionPath, request.params).id,
      interactionParse(marketplaceReportDecisionSchema, request.body), runtime);
  });
}
