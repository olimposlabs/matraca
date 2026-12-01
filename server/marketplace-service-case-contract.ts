import { z } from 'zod';
import type { MarketplaceService } from './marketplace-access.js';

export const marketplaceManualCaseReasons = ['cancellation_requested', 'quality_disputed', 'absence_reported'] as const;
export const marketplaceServiceCaseReasons = [
  ...marketplaceManualCaseReasons, 'late_delivery', 'attendance_disputed', 'material_unavailable', 'mentor_suspended', 'privacy_removed',
] as const;
export type MarketplaceManualCaseReason = typeof marketplaceManualCaseReasons[number];
export type MarketplaceServiceCaseReason = typeof marketplaceServiceCaseReasons[number];
export type MarketplaceServiceCaseStatus = 'open' | 'resolved';
export type MarketplaceServiceCaseSide = 'client' | 'mentor' | 'operator' | 'system';

const revision = z.number().int().min(1).max(2_147_483_647);
const text = z.string().transform(value => value.normalize('NFC').trim()).pipe(
  z.string().min(1).max(2000).refine(value => !value.includes('\0')),
);
export const marketplaceOpenServiceCaseSchema = z.object({
  clientKey: z.uuid(), expectedOrderRevision: revision, reason: z.enum(marketplaceManualCaseReasons), narrative: text,
  meetingNumber: z.number().int().min(1).max(24).optional(), expectedBookingId: z.uuid().optional(),
}).strict().refine(value => value.reason === 'absence_reported'
  ? value.meetingNumber !== undefined && value.expectedBookingId !== undefined
  : value.meetingNumber === undefined && value.expectedBookingId === undefined);
export const marketplaceServiceCaseResponseSchema = z.object({ clientKey: z.uuid(), expectedRevision: revision, narrative: text }).strict();
export const marketplaceServiceCaseDecisionReasons = ['service_records', 'participant_agreement', 'retained_receipt'] as const;
export type MarketplaceServiceCaseDecisionReason = typeof marketplaceServiceCaseDecisionReasons[number];
const decisionFields = { clientKey: z.uuid(), expectedRevision: revision, reason: text.optional(),
  reasonCode: z.enum(marketplaceServiceCaseDecisionReasons), releasePayout: z.boolean() };
export const marketplaceServiceCaseDecisionSchema = z.discriminatedUnion('action', [
  z.object({ ...decisionFields, action: z.literal('close_without_refund') }).strict(),
  z.object({ ...decisionFields, action: z.literal('refund'),
    grossCents: z.union([z.number().int().min(1).max(100_000_000), z.literal('remaining')]) }).strict(),
]);

export type MarketplaceOpenServiceCase = z.infer<typeof marketplaceOpenServiceCaseSchema>;
export type MarketplaceServiceCaseResponse = z.infer<typeof marketplaceServiceCaseResponseSchema>;
export type MarketplaceServiceCaseDecisionInput = z.infer<typeof marketplaceServiceCaseDecisionSchema>;

export interface MarketplaceServiceCaseMeeting {
  meetingNumber: number;
  bookingId: string;
  startsAt: string;
  endsAt: string;
}

export interface MarketplaceServiceCaseSummary {
  id: string;
  orderId: string;
  serviceType: MarketplaceService;
  status: MarketplaceServiceCaseStatus;
  reason: MarketplaceServiceCaseReason;
  revision: number;
  openedAt: string;
  decidedAt: string | null;
}

export interface MarketplaceServiceCasesPage {
  orderId: string;
  orderRevision: number;
  canOpen: boolean;
  allowedReasons: MarketplaceManualCaseReason[];
  eligibleMeetings: MarketplaceServiceCaseMeeting[];
  cases: MarketplaceServiceCaseSummary[];
}

export interface MarketplaceOperatorServiceCasesPage {
  cases: MarketplaceServiceCaseSummary[];
  page: number;
  pageSize: number;
  hasMore: boolean;
}

export interface MarketplaceServiceCaseEvidence {
  booking: MarketplaceServiceCaseMeeting | null;
  attendance: { client: 'held' | 'other_absent' | null; mentor: 'held' | 'other_absent' | null } | null;
  delivery: { version: number | null; dueAt: string | null; deliveredAt: string | null; acceptedAt: string | null } | null;
}

export interface MarketplaceServiceCaseFact {
  reason: MarketplaceServiceCaseReason;
  side: MarketplaceServiceCaseSide;
  observedAt: string;
  meetingNumber: number | null;
}

export interface MarketplaceServiceCaseDetail {
  case: MarketplaceServiceCaseSummary;
  canRespond: boolean;
  canDecide: boolean;
  canWriteNarrative: boolean;
  remainingGrossCents: number;
  canReleasePayout: boolean;
  requiresFullRefund: boolean;
  narratives: {
    id: string; kind: 'opening' | 'response' | 'decision'; side: Exclude<MarketplaceServiceCaseSide, 'system'>;
    text: string; createdAt: string;
  }[];
  facts: MarketplaceServiceCaseFact[];
  decision: {
    id: string;
    action: MarketplaceServiceCaseDecisionInput['action'];
    reasonCode: MarketplaceServiceCaseDecisionReason;
    actorSide: 'operator' | 'client';
    releasePayout: boolean;
    refund: { grossCents: number; commissionCents: number; mentorCents: number; remainingGrossCents: number; currency: 'BRL' } | null;
  } | null;
  evidence: MarketplaceServiceCaseEvidence | null;
}
