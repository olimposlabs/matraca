import { z } from 'zod';
import type { MarketplaceBooking } from './marketplace-calendar-contract.js';

const text = (max: number) => z.string().trim().min(1).max(max)
  .refine(value => !value.includes('\0'), 'Texto inválido.');
const meetingUrl = text(2048).transform((value, context) => {
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password && url.href.length <= 2048) return url.href;
  } catch { /* Invalid URL. */ }
  context.addIssue({ code: 'custom', message: 'Informe um link HTTPS sem usuário ou senha.' });
  return z.NEVER;
});

export const privateLessonVenueSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('online'), url: meetingUrl }).strict(),
  z.object({ kind: z.literal('in_person'), address: text(1000) }).strict(),
]);
export const privateLessonAttendanceSchema = z.enum(['held', 'other_absent']);
export const privateLessonCaseReasonSchema = z.enum([
  'absence_reported', 'attendance_disputed', 'late_cancellation', 'privacy_removed',
]);

export const privateLessonCommandSchema = z.object({
  expectedRevision: z.number().int().min(1).max(2_147_483_647),
  expectedBookingId: z.uuid(),
  clientKey: z.uuid(),
}).strict();
export const privateLessonVenueCommandSchema = privateLessonCommandSchema.extend({ venue: privateLessonVenueSchema });
export const privateLessonAttendanceCommandSchema = privateLessonCommandSchema.extend({ claim: privateLessonAttendanceSchema });
export const privateLessonSummaryCommandSchema = privateLessonCommandSchema.extend({
  summary: text(3000),
  nextStep: text(1000),
});

export type PrivateLessonVenue = z.infer<typeof privateLessonVenueSchema>;
export type PrivateLessonAttendance = z.infer<typeof privateLessonAttendanceSchema>;
export type PrivateLessonCaseReason = z.infer<typeof privateLessonCaseReasonSchema>;
export type PrivateLessonCommand = z.infer<typeof privateLessonCommandSchema>;
export type PrivateLessonVenueCommand = z.infer<typeof privateLessonVenueCommandSchema>;
export type PrivateLessonAttendanceCommand = z.infer<typeof privateLessonAttendanceCommandSchema>;
export type PrivateLessonSummaryCommand = z.infer<typeof privateLessonSummaryCommandSchema>;
export type PrivateLessonStatus = 'awaiting_booking' | 'scheduled' | 'awaiting_attendance' | 'needs_operation'
  | 'awaiting_summary' | 'delivered' | 'completed' | 'cancelled' | 'removed';

export interface PrivateLessonCase {
  reason: PrivateLessonCaseReason;
  openedAt: string;
}

export interface PrivateLessonView {
  viewer: 'client' | 'mentor';
  revision: number;
  status: PrivateLessonStatus;
  booking: MarketplaceBooking | null;
  format: PrivateLessonVenue['kind'] | null;
  objectives: string[];
  venue: PrivateLessonVenue | null;
  attendance: { client: PrivateLessonAttendance | null; mentor: PrivateLessonAttendance | null };
  summary: { summary: string; nextStep: string; authorLabel: string; deliveredAt: string } | null;
  acceptedAt: string | null;
  operationalCase: PrivateLessonCase | null;
  reminderAt: string | null;
  serverNow: string;
  canSetVenue: boolean;
  canReportAttendance: boolean;
  canPublishSummary: boolean;
  canAcceptSummary: boolean;
}

export interface PrivateLessonCommandResult {
  lesson: PrivateLessonView;
  replay: boolean;
}

export class PrivateLessonError extends Error {
  constructor(public readonly statusCode: 400 | 403 | 404 | 409, message: string) { super(message); }
}
