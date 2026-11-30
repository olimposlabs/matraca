import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { assertMutation, requireIdentity } from './auth.js';
import type { MarketplaceServiceAvailability } from './marketplace-access.js';
import {
  HumanReviewError, humanReviewStartSchema, humanReviewDraftSchema, humanReviewSubmitSchema,
  humanReviewClarificationSchema, humanReviewAcceptSchema,
} from './marketplace-human-review-contract.js';
import {
  getHumanReview, getHumanReviewVersion, startHumanReview, saveHumanReviewDraft, submitHumanReview,
  requestHumanReviewClarification, acceptHumanReview,
} from './marketplace-human-reviews.js';

const orderPath = z.object({ id: z.uuid() }).strict();
const versionPath = orderPath.extend({ version: z.coerce.number().int().min(1).max(2_147_483_647) }).strict();
const bodyLimit = { bodyLimit: 256 * 1024 };
function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new HumanReviewError(400, 'Confira os dados da avaliação humana.');
  return parsed.data;
}
async function participant(request: FastifyRequest, mutate = false) {
  if (mutate) assertMutation(request);
  const actor = await requireIdentity(request, ['student', 'mentor']);
  if (actor.org.kind !== 'matraca') throw new HumanReviewError(404, 'Avaliação humana não encontrada.');
}

export async function registerMarketplaceHumanReviewRoutes(app: FastifyInstance, services: MarketplaceServiceAvailability) {
  const base = '/api/marketplace/orders/:id/human-review';
  app.get(base, async request => {
    await participant(request);
    return getHumanReview(request, parse(orderPath, request.params).id, services);
  });
  app.get(`${base}/versions/:version`, async request => {
    await participant(request);
    const { id, version } = parse(versionPath, request.params);
    return getHumanReviewVersion(request, id, version, services);
  });
  app.post(`${base}/start`, bodyLimit, async (request, reply) => {
    await participant(request, true);
    const result = await startHumanReview(request, parse(orderPath, request.params).id, parse(humanReviewStartSchema, request.body), services);
    return reply.code(result.replay ? 200 : 201).send(result);
  });
  app.put(`${base}/draft`, bodyLimit, async request => {
    await participant(request, true);
    return saveHumanReviewDraft(request, parse(orderPath, request.params).id, parse(humanReviewDraftSchema, request.body), services);
  });
  app.post(`${base}/submit`, bodyLimit, async (request, reply) => {
    await participant(request, true);
    const result = await submitHumanReview(request, parse(orderPath, request.params).id, parse(humanReviewSubmitSchema, request.body), services);
    return reply.code(result.replay ? 200 : 201).send(result);
  });
  app.post(`${base}/clarification`, bodyLimit, async request => {
    await participant(request, true);
    return requestHumanReviewClarification(request, parse(orderPath, request.params).id, parse(humanReviewClarificationSchema, request.body), services);
  });
  app.post(`${base}/accept`, bodyLimit, async request => {
    await participant(request, true);
    return acceptHumanReview(request, parse(orderPath, request.params).id, parse(humanReviewAcceptSchema, request.body), services);
  });
}
