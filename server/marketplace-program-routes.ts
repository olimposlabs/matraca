import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { z } from 'zod';
import { assertMutation } from './auth.js';
import { MARKETPLACE_SERVICES, type MarketplaceServiceAvailability } from './marketplace-access.js';
import type { MarketplaceCalendarClock } from './marketplace-calendar-clock.js';
import { notifyMarketplaceMaterialReaders } from './marketplace-material-leases.js';
import {
  MarketplaceProgramError, marketplaceProgramAcceptCommandSchema, marketplaceProgramCheckInCommandSchema,
  marketplaceProgramCheckInPath, marketplaceProgramFinalCommandSchema, marketplaceProgramHistoryQuery, marketplaceProgramOrderPath,
  marketplaceProgramPlanCommandSchema, marketplaceProgramProgressCommandSchema, marketplaceProgramReplyCommandSchema,
} from './marketplace-program-contract.js';
import {
  acceptMarketplaceProgramFinal, getMarketplaceProgram, openMarketplaceProgramCheckIn, publishMarketplaceProgramFinal,
  publishMarketplaceProgramPlan, readMarketplaceProgramPlanHistory, replyMarketplaceProgramCheckIn, updateMarketplaceProgramProgress,
} from './marketplace-programs.js';

const bodyLimit = { bodyLimit: 64 * 1024 };

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new MarketplaceProgramError(400, 'Confira os dados do programa de mentoria.');
  return result.data;
}

function commandId(request: FastifyRequest): string {
  assertMutation(request);
  return parse(marketplaceProgramOrderPath, request.params).id;
}

export async function registerMarketplaceProgramRoutes(
  app: FastifyInstance, clock: MarketplaceCalendarClock, services: MarketplaceServiceAvailability = MARKETPLACE_SERVICES,
) {
  const base = '/api/marketplace/orders/:id/program';
  app.get(base, request => getMarketplaceProgram(request, parse(marketplaceProgramOrderPath, request.params).id, clock, services));
  app.get(base + '/plan/history', request => readMarketplaceProgramPlanHistory(request,
    parse(marketplaceProgramOrderPath, request.params).id, parse(marketplaceProgramHistoryQuery, request.query), clock, services));
  app.post(base + '/plan', { bodyLimit: 256 * 1024 }, async (request, reply) => {
    const id = commandId(request);
    const result = await publishMarketplaceProgramPlan(request, id, parse(marketplaceProgramPlanCommandSchema, request.body), clock, services);
    return reply.code(result.replay ? 200 : 201).send(result);
  });
  app.post(base + '/progress', bodyLimit, request => {
    const id = commandId(request);
    return updateMarketplaceProgramProgress(request, id, parse(marketplaceProgramProgressCommandSchema, request.body), clock, services);
  });
  app.post(base + '/check-ins', bodyLimit, async (request, reply) => {
    const id = commandId(request);
    const result = await openMarketplaceProgramCheckIn(request, id, parse(marketplaceProgramCheckInCommandSchema, request.body), clock, services);
    return reply.code(result.replay ? 200 : 201).send(result);
  });
  app.post(base + '/check-ins/:checkInId/reply', bodyLimit, request => {
    assertMutation(request);
    const { id, checkInId } = parse(marketplaceProgramCheckInPath, request.params);
    return replyMarketplaceProgramCheckIn(request, id, checkInId, parse(marketplaceProgramReplyCommandSchema, request.body), clock, services);
  });
  app.post(base + '/final', bodyLimit, async (request, reply) => {
    const id = commandId(request);
    const result = await publishMarketplaceProgramFinal(request, id, parse(marketplaceProgramFinalCommandSchema, request.body), clock, services);
    return reply.code(result.replay ? 200 : 201).send(result);
  });
  app.post(base + '/accept', bodyLimit, async request => {
    const id = commandId(request);
    const result = await acceptMarketplaceProgramFinal(request, id, parse(marketplaceProgramAcceptCommandSchema, request.body), clock, services);
    if (!result.replay) await notifyMarketplaceMaterialReaders(app.db, { orderIds: [id] }).catch(() => {});
    return result;
  });
}
