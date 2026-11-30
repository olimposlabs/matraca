import { z } from 'zod';
import {
  marketplaceBookingStartsAtSchema, marketplaceRescheduleSchema, type MarketplaceBookingView,
} from './marketplace-calendar-contract.js';
import type { PrivateLessonAttendance, PrivateLessonVenue } from './marketplace-private-lesson-contract.js';

const revision = z.number().int().min(1).max(2_147_483_647);

export const marketplaceProgramMeetingScheduleSchema = z.object({
  expectedRevision: revision, startsAt: marketplaceBookingStartsAtSchema, clientKey: z.uuid(),
}).strict();

export const marketplaceProgramMeetingRescheduleSchema = marketplaceRescheduleSchema.extend({
  expectedRevision: revision,
});

export type MarketplaceProgramMeetingSchedule = z.infer<typeof marketplaceProgramMeetingScheduleSchema>;
export type MarketplaceProgramMeetingReschedule = z.infer<typeof marketplaceProgramMeetingRescheduleSchema>;

export type MarketplaceProgramMeetingStatus =
  'unscheduled' | 'scheduled' | 'awaiting_attendance' | 'completed' | 'needs_operation' | 'closed' | 'cancelled';

export interface MarketplaceProgramMeetingView extends MarketplaceBookingView {
  meetingNumber: number;
  revision: number;
  status: MarketplaceProgramMeetingStatus;
  format: PrivateLessonVenue['kind'];
  venue: PrivateLessonVenue | null;
  attendance: { client: PrivateLessonAttendance | null; mentor: PrivateLessonAttendance | null };
  canSchedule: boolean;
  canSetVenue: boolean;
  canReportAttendance: boolean;
}
