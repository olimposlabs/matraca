import { z } from 'zod';
import {
  marketplaceBlockSchema, marketplaceMessageSchema, marketplaceReportSchema,
  type ConversationAccess, type ConversationMessage, type ReportSummary, type ReportStatus,
} from './marketplace-conversation-contract.js';

const revision = z.number().int().min(0).max(2_147_483_647);

export const marketplaceOrderConversationMessageSchema = marketplaceMessageSchema.omit({ expectedProposalVersion: true })
  .extend({ expectedRevision: revision, grantId: z.uuid().optional() });
export const marketplaceOrderConversationReadSchema = z.object({ throughRevision: revision }).strict();
export const marketplaceOrderConversationBlockSchema = marketplaceBlockSchema.extend({ active: z.boolean() });
export const marketplaceOrderConversationReportSchema = marketplaceReportSchema.omit({ expectedProposalVersion: true });

export type MarketplaceOrderMessageCreate = z.infer<typeof marketplaceOrderConversationMessageSchema>;
export type MarketplaceOrderReportCreate = z.infer<typeof marketplaceOrderConversationReportSchema>;

export type MarketplaceOrderMessageAttachment =
  | { state: 'unavailable' }
  | { state: 'available'; grantId: string; kind: 'recording' | 'evaluation_report' };

export interface MarketplaceOrderConversationMessage extends Omit<ConversationMessage, 'proposalVersion'> {
  origin: 'proposal' | 'order';
  revision: number | null;
  proposalVersion: number | null;
  attachment: MarketplaceOrderMessageAttachment | null;
}

export interface MarketplaceOrderConversationReadState {
  revision: number;
  readRevision: number | null;
  unreadCount: number;
}

export interface MarketplaceOrderConversationPage extends MarketplaceOrderConversationReadState {
  access: ConversationAccess;
  messages: MarketplaceOrderConversationMessage[];
  page: number;
  pageSize: number;
  hasMore: boolean;
}

export interface MarketplaceOrderConversationReport extends ReportSummary {
  origin: 'proposal' | 'order';
}

export interface MarketplaceOrderConversationReportsPage {
  reports: MarketplaceOrderConversationReport[];
  page: number;
  pageSize: number;
  hasMore: boolean;
}

export interface OperatorMarketplaceOrderReport extends ReportSummary {
  orderId: string;
  orgId: string;
  reportRevision: number;
  status: ReportStatus;
}

export interface OperatorMarketplaceOrderReportDetail {
  report: OperatorMarketplaceOrderReport;
  context: {
    description: string;
    message: Pick<MarketplaceOrderConversationMessage, 'id' | 'body' | 'contentState' | 'createdAt'> & {
      sender: 'client' | 'mentor';
    } | null;
  } | null;
  decision: { action: 'resolve' | 'dismiss'; hideMessage: boolean; reason: string | null; createdAt: string } | null;
  canDecide: boolean;
}
