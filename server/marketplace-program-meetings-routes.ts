import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { assertMutation } from './auth.js';
import {
  MarketplaceCalendarError, marketplaceRescheduleDecisionSchema, marketplaceSlotSearchSchema,
} from './marketplace-calendar-contract.js';
import { privateLessonAttendanceCommandSchema, privateLessonVenueCommandSchema } from './marketplace-private-lesson-contract.js';
import {
  marketplaceProgramMeetingRescheduleSchema, marketplaceProgramMeetingScheduleSchema,
} from './marketplace-program-meetings-contract.js';
import {
  decideMarketplaceProgramMeetingReschedule, proposeMarketplaceProgramMeetingReschedule,
  readMarketplaceProgramMeeting, reportMarketplaceProgramMeetingAttendance, scheduleMarketplaceProgramMeeting,
  searchMarketplaceProgramMeetingSlots, setMarketplaceProgramMeetingVenue, type MarketplaceProgramMeetingRuntime,
} from './marketplace-program-meetings.js';

const meetingPath = z.object({
  id: z.uuid(),
  meetingNumber: z.string().regex(/^(?:[1-9]|1[0-9]|2[0-4])$/u).transform(Number),
}).strict();
const proposalPath = meetingPath.extend({ proposalId: z.uuid() });
const bodyLimit = { bodyLimit: 8192 };

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new MarketplaceCalendarError(400, 'Confira os dados do encontro da mentoria.');
  return parsed.data;
}

export async function registerMarketplaceProgramMeetings(app: FastifyInstance, runtime: MarketplaceProgramMeetingRuntime) {
  const base = '/api/marketplace/orders/:id/program/meetings/:meetingNumber';
  app.get(`${base}/booking`, request =>
    readMarketplaceProgramMeeting(request, parse(meetingPath, request.params), runtime));
  app.get(`${base}/slots`, request =>
    searchMarketplaceProgramMeetingSlots(request, parse(meetingPath, request.params), parse(marketplaceSlotSearchSchema, request.query), runtime));

  app.post(`${base}/booking`, bodyLimit, async (request, reply) => {
    assertMutation(request);
    const result = await scheduleMarketplaceProgramMeeting(
      request, parse(meetingPath, request.params), parse(marketplaceProgramMeetingScheduleSchema, request.body), runtime,
    );
    return reply.code(result.replay ? 200 : 201).send(result);
  });
  app.post(`${base}/reschedule`, bodyLimit, request => {
    assertMutation(request);
    return proposeMarketplaceProgramMeetingReschedule(
      request, parse(meetingPath, request.params), parse(marketplaceProgramMeetingRescheduleSchema, request.body), runtime,
    );
  });
  for (const action of ['accept', 'decline'] as const) {
    app.post(`${base}/reschedule/:proposalId/${action}`, bodyLimit, request => {
      assertMutation(request);
      const { proposalId, ...target } = parse(proposalPath, request.params);
      const input = parse(marketplaceRescheduleDecisionSchema, request.body);
      return decideMarketplaceProgramMeetingReschedule(request, target, { proposalId, ...input }, action, runtime);
    });
  }
  app.put(`${base}/venue`, bodyLimit, request => {
    assertMutation(request);
    return setMarketplaceProgramMeetingVenue(
      request, parse(meetingPath, request.params), parse(privateLessonVenueCommandSchema, request.body), runtime,
    );
  });
  app.post(`${base}/attendance`, bodyLimit, request => {
    assertMutation(request);
    return reportMarketplaceProgramMeetingAttendance(
      request, parse(meetingPath, request.params), parse(privateLessonAttendanceCommandSchema, request.body), runtime,
    );
  });
}
