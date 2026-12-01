import { z } from 'zod';
import type { MarketplaceService } from './marketplace-access.js';
import { marketplaceReportSchema, type ReportCategory } from './marketplace-conversation-contract.js';

export const MARKETPLACE_REPUTATION_TEXT_LIMIT = 1000;
const revision = z.number().int().min(0).max(2_147_483_646);
const command = { clientKey: z.uuid(), expectedRevision: revision };
const text = z.string().transform(value => value.normalize('NFC').trim()).pipe(
  z.string().min(1).max(MARKETPLACE_REPUTATION_TEXT_LIMIT).refine(value => !value.includes('\0')),
);

export const marketplaceReputationWriteSchema = z.object({
  ...command, rating: z.number().int().min(1).max(5), comment: text.nullable().default(null),
}).strict();
export const marketplaceReputationReplySchema = z.object({ ...command, reply: text }).strict();
export const marketplaceReputationReportSchema = z.object({
  ...command, category: marketplaceReportSchema.shape.category, description: text,
}).strict();
const moderationAction = z.enum(['keep', 'hide', 'restore']);
export const marketplaceReputationDecisionSchema = z.object({ ...command, action: moderationAction, reason: text }).strict();

export type MarketplaceReputationWrite = z.infer<typeof marketplaceReputationWriteSchema>;
export type MarketplaceReputationReply = z.infer<typeof marketplaceReputationReplySchema>;
export type MarketplaceReputationReport = z.infer<typeof marketplaceReputationReportSchema>;
export type MarketplaceReputationDecision = z.infer<typeof marketplaceReputationDecisionSchema>;
export type MarketplaceReputationModerationAction = z.infer<typeof moderationAction>;
export type MarketplaceReputationReportStatus = 'open' | 'resolved';
export type MarketplaceReputationSide = 'client' | 'mentor';

export interface PublicMarketplaceReview {
  id: string;
  serviceType: MarketplaceService;
  rating: number;
  comment: string | null;
  reply: string | null;
}

export interface PublicMarketplaceReputation {
  count: number;
  average: number | null;
  reviews: PublicMarketplaceReview[];
  page: number;
  pageSize: number;
  hasMore: boolean;
}

export interface MarketplaceReputationReview {
  id: string;
  revision: number;
  rating: number | null;
  comment: string | null;
  reply: string | null;
  hidden: boolean;
  replyHidden: boolean;
}

export interface MarketplaceOrderReputationView {
  viewer: MarketplaceReputationSide;
  review: MarketplaceReputationReview | null;
  canReview: boolean;
  canReply: boolean;
  canReport: boolean;
}

export interface MarketplaceReputationReportSummary {
  id: string;
  side: MarketplaceReputationSide;
  category: ReportCategory;
  status: MarketplaceReputationReportStatus;
  serviceType: MarketplaceService;
  createdAt: string;
}

export interface MarketplaceReputationReportsPage {
  reports: MarketplaceReputationReportSummary[];
  page: number;
  pageSize: number;
  hasMore: boolean;
}

export interface MarketplaceReputationContent {
  revision: number;
  rating: number;
  comment: string | null;
  reply: string | null;
}

export interface MarketplaceReputationModeration {
  report: MarketplaceReputationReportSummary;
  description: string;
  reported: MarketplaceReputationContent;
  current: MarketplaceReputationContent;
  expectedRevision: number;
  allowedActions: MarketplaceReputationModerationAction[];
  decisions: { action: MarketplaceReputationModerationAction; reason: string; createdAt: string }[];
}
