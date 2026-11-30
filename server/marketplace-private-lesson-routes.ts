import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { assertMutation, requireIdentity } from './auth.js';
import type { MarketplaceCalendarClock } from './marketplace-calendar-clock.js';
import {
  PrivateLessonError,
  privateLessonAttendanceCommandSchema, privateLessonCommandSchema,
  privateLessonSummaryCommandSchema, privateLessonVenueCommandSchema,
} from './marketplace-private-lesson-contract.js';
import {
  acceptMarketplacePrivateLessonSummary, getMarketplacePrivateLesson,
  publishMarketplacePrivateLessonSummary, reportMarketplacePrivateLessonAttendance, setMarketplacePrivateLessonVenue,
} from './marketplace-private-lessons.js';

const orderPath = z.object({ id: z.uuid() }).strict();
const bodyLimit = { bodyLimit: 16 * 1024 };

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new PrivateLessonError(400, 'Confira os dados da aula particular.');
  return result.data;
}

async function requireParticipant(request: FastifyRequest, mutation = false) {
  if (mutation) assertMutation(request);
  const identity = await requireIdentity(request, ['student', 'mentor']);
  if (identity.org.kind !== 'matraca') throw new PrivateLessonError(404, 'Aula particular não encontrada.');
  return parse(orderPath, request.params).id;
}

export async function registerMarketplacePrivateLessonRoutes(app: FastifyInstance, clock: MarketplaceCalendarClock) {
  const base = '/api/marketplace/orders/:id/lesson';
  app.get(base, async request => getMarketplacePrivateLesson(request, await requireParticipant(request), clock));
  app.put(`${base}/venue`, bodyLimit, async request => {
    const id = await requireParticipant(request, true);
    return setMarketplacePrivateLessonVenue(request, id, parse(privateLessonVenueCommandSchema, request.body), clock);
  });
  app.post(`${base}/attendance`, bodyLimit, async request => {
    const id = await requireParticipant(request, true);
    return reportMarketplacePrivateLessonAttendance(request, id, parse(privateLessonAttendanceCommandSchema, request.body), clock);
  });
  app.post(`${base}/summary`, bodyLimit, async (request, reply) => {
    const id = await requireParticipant(request, true);
    const result = await publishMarketplacePrivateLessonSummary(request, id, parse(privateLessonSummaryCommandSchema, request.body), clock);
    return reply.code(result.replay ? 200 : 201).send(result);
  });
  app.post(`${base}/accept`, bodyLimit, async request => {
    const id = await requireParticipant(request, true);
    return acceptMarketplacePrivateLessonSummary(request, id, parse(privateLessonCommandSchema, request.body), clock);
  });
}
