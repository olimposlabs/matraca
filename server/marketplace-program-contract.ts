import { z } from 'zod';
import { offerDateSchema } from './mentor-offer-schema.js';

const text = (maximum: number, minimum = 1) => z.string().refine(value => !value.includes('\0'))
  .transform(value => value.normalize('NFC').trim()).pipe(z.string().min(minimum).max(maximum));
const uuid = z.uuid().transform(value => value.toLowerCase());
const version = z.number().int().min(1).max(2_147_483_647);
const itemStatus = z.enum(['planned', 'in_progress', 'completed']);
const objectives = z.array(text(180)).min(1).max(8)
  .refine(values => new Set(values).size === values.length);

export const marketplaceProgramOrderPath = z.object({ id: uuid }).strict();
export const marketplaceProgramCheckInPath = marketplaceProgramOrderPath.extend({ checkInId: uuid });
export const marketplaceProgramHistoryQuery = z.object({
  beforeVersion: z.coerce.number().int().min(1).max(2_147_483_647).optional(),
  pageSize: z.coerce.number().int().min(1).max(30).default(10),
}).strict();
export const marketplaceProgramCommandSchema = z.object({ expectedRevision: version, clientKey: uuid }).strict();
export const marketplaceProgramPlanItemSchema = z.object({
  id: uuid,
  kind: z.enum(['milestone', 'task']),
  title: text(160),
  description: text(1000, 0),
  dueOn: offerDateSchema.nullable(),
  required: z.boolean(),
}).strict();
export const marketplaceProgramPlanSchema = z.object({
  diagnosis: text(3000),
  objectives,
  items: z.array(marketplaceProgramPlanItemSchema).min(2).max(24).refine(items =>
    new Set(items.map(item => item.id)).size === items.length
    && items.some(item => item.kind === 'milestone' && item.required)
    && items.some(item => item.kind === 'task' && item.required)),
}).strict();
export const marketplaceProgramPlanCommandSchema = marketplaceProgramCommandSchema.extend(marketplaceProgramPlanSchema.shape);
export const marketplaceProgramProgressCommandSchema = marketplaceProgramCommandSchema.extend({
  itemId: uuid, status: itemStatus, response: text(2000, 0).default(''),
});
export const marketplaceProgramCheckInCommandSchema = marketplaceProgramCommandSchema.extend({
  message: text(2000), grantId: uuid.optional(),
});
export const marketplaceProgramReplyCommandSchema = marketplaceProgramCommandSchema.extend({ message: text(2000) });
export const marketplaceProgramFinalCommandSchema = marketplaceProgramCommandSchema.extend({
  summary: text(3000), nextStep: text(1000),
});
export const marketplaceProgramAcceptCommandSchema = marketplaceProgramCommandSchema.extend({ expectedFinalVersion: version });

export type MarketplaceProgramCommand = z.infer<typeof marketplaceProgramCommandSchema>;
export type MarketplaceProgramPlanItem = z.infer<typeof marketplaceProgramPlanItemSchema>;
export type MarketplaceProgramPlanDocument = z.infer<typeof marketplaceProgramPlanSchema>;
export type MarketplaceProgramPlanCommand = z.infer<typeof marketplaceProgramPlanCommandSchema>;
export type MarketplaceProgramProgressCommand = z.infer<typeof marketplaceProgramProgressCommandSchema>;
export type MarketplaceProgramCheckInCommand = z.infer<typeof marketplaceProgramCheckInCommandSchema>;
export type MarketplaceProgramReplyCommand = z.infer<typeof marketplaceProgramReplyCommandSchema>;
export type MarketplaceProgramFinalCommand = z.infer<typeof marketplaceProgramFinalCommandSchema>;
export type MarketplaceProgramAcceptCommand = z.infer<typeof marketplaceProgramAcceptCommandSchema>;
export type MarketplaceProgramHistoryQuery = z.infer<typeof marketplaceProgramHistoryQuery>;
export type MarketplaceProgramCaseReason = 'absence_reported' | 'attendance_disputed' | 'material_unavailable'
  | 'cancellation_requested' | 'privacy_removed';

export interface MarketplaceProgramCase {
  reason: MarketplaceProgramCaseReason;
  openedAt: string;
}

export interface MarketplaceProgramTerms {
  durationWeeks: number;
  meetingCount: number;
  meetingMinutes: number;
  checkInsPerWeek: number;
  responseBusinessDays: number;
}

export interface MarketplaceProgramPlan extends MarketplaceProgramPlanDocument {
  version: number;
  authorLabel: string;
  publishedAt: string;
}

export interface MarketplaceProgramPlanPage {
  versions: MarketplaceProgramPlan[];
  nextBeforeVersion: number | null;
}

export interface MarketplaceProgramProgress {
  itemId: string;
  planVersion: number;
  status: z.infer<typeof itemStatus>;
  response: string;
  authorLabel: string;
  updatedAt: string;
}

export interface MarketplaceProgramCheckIn {
  id: string;
  week: number;
  message: string;
  authorLabel: string;
  submittedAt: string;
  responseDueAt: string;
  evidence: { state: 'none' | 'available' | 'unavailable'; grantId: string | null };
  reply: { message: string; authorLabel: string; repliedAt: string } | null;
  overdue: boolean;
  canReply: boolean;
}

export interface MarketplaceProgramFinal {
  version: number;
  planVersion: number;
  summary: string;
  nextStep: string;
  authorLabel: string;
  deliveredAt: string;
}

export type MarketplaceProgramStatus = 'scheduled' | 'active' | 'closing' | 'awaiting_acceptance'
  | 'completed' | 'expired' | 'needs_operation' | 'cancelled' | 'removed';

export interface MarketplaceProgramView {
  viewer: 'client' | 'mentor';
  revision: number;
  status: MarketplaceProgramStatus;
  startsAt: string | null;
  activityEndsAt: string | null;
  closesAt: string | null;
  timeZone: string | null;
  serverNow: string;
  terms: MarketplaceProgramTerms | null;
  objectives: string[];
  plan: MarketplaceProgramPlan | null;
  planHistory: MarketplaceProgramPlan[];
  planHistoryHasMore: boolean;
  progress: MarketplaceProgramProgress[];
  checkIns: MarketplaceProgramCheckIn[];
  checkInWeek: number | null;
  checkInsRemaining: number;
  final: MarketplaceProgramFinal | null;
  acceptedAt: string | null;
  operationalCase: MarketplaceProgramCase | null;
  meetingsHeld: number;
  canPublishPlan: boolean;
  canUpdateProgress: boolean;
  canOpenCheckIn: boolean;
  canReplyCheckIns: boolean;
  canPublishFinal: boolean;
  canAcceptFinal: boolean;
}

export interface MarketplaceProgramCommandResult {
  program: MarketplaceProgramView;
  replay: boolean;
}

export class MarketplaceProgramError extends Error {
  constructor(public readonly statusCode: 400 | 403 | 404 | 409 | 422, message: string) { super(message); }
}
