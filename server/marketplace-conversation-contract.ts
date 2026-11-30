import { z } from 'zod';
import type { PublishedOfferDocument } from './mentor-offer-schema.js';

export const MARKETPLACE_INTERACTION_LIMITS = {
  messageLength:2000,reportLength:1000,messagesPerProposal:200,
  messagesPerAccount:30,messagesPerConversation:10,reportsPerDay:3,blockChanges:10,
} as const;
const text=(max:number)=>z.string().transform(value=>value.normalize('NFC').trim())
  .pipe(z.string().min(1).max(max).refine(value=>!value.includes('\0')));
const revision=z.number().int().min(1).max(2_147_483_647);
export const marketplaceMessageSchema=z.object({clientKey:z.uuid(),expectedProposalVersion:revision,
  body:text(MARKETPLACE_INTERACTION_LIMITS.messageLength)}).strict();
export const marketplaceReportSchema=z.object({clientKey:z.uuid(),expectedProposalVersion:revision,
  messageId:z.uuid().nullable(),category:z.enum(['spam','harassment','privacy','other']),
  description:text(MARKETPLACE_INTERACTION_LIMITS.reportLength)}).strict();
export const marketplaceBlockSchema=z.object({expectedBlockRevision:z.number().int().min(0).max(2_147_483_647)}).strict();
export const marketplaceReportDecisionSchema=z.object({expectedRevision:revision,action:z.enum(['resolve','dismiss']),
  hideMessage:z.boolean(),reason:text(MARKETPLACE_INTERACTION_LIMITS.reportLength)}).strict()
  .refine(value=>!value.hideMessage||value.action==='resolve');
export const marketplacePageSchema=z.object({page:z.coerce.number().int().min(1).max(1000).default(1),
  pageSize:z.coerce.number().int().min(1).max(50).default(20)}).strict();
export type MessageCreate=z.infer<typeof marketplaceMessageSchema>;
export type ReportCreate=z.infer<typeof marketplaceReportSchema>;
export type ReportDecisionCreate=z.infer<typeof marketplaceReportDecisionSchema>;
export type ReportStatus='open'|'resolved'|'dismissed';
export type ReportCategory=ReportCreate['category'];
export interface ConversationAccess {
  canRead:boolean;canSend:boolean;canReport:boolean;canBlock:boolean;
  ownBlockActive:boolean;ownBlockRevision:number;reason:'interaction_unavailable'|null;
}
export interface ConversationMessage {
  id:string;proposalVersion:number;sender:'you'|'client'|'mentor';senderLabel:string;
  body:string|null;contentState:'visible'|'hidden'|'removed';createdAt:string;
}
export interface MessagesPage {
  messages:ConversationMessage[];page:number;pageSize:number;hasMore:boolean;access:ConversationAccess;
}
export interface ReportSummary {
  id:string;status:ReportStatus;category:ReportCategory;messageId:string|null;createdAt:string;closedAt:string|null;
}
export interface ReportsPage {reports:ReportSummary[];page:number;pageSize:number;hasMore:boolean}
export interface OperatorReportSummary extends ReportSummary {
  orgId:string;proposalId:string;reportRevision:number;
}
export interface OperatorReportsPage {reports:OperatorReportSummary[];page:number;pageSize:number;hasMore:boolean}
export interface OperatorContextMessage {
  id:string;proposalVersion:number;sender:'client'|'mentor';body:string|null;
  contentState:'visible'|'hidden'|'removed';createdAt:string;reported:boolean;
}
export interface OperatorReportDetail {
  report:OperatorReportSummary;
  context:{description:string;proposalVersion:number;document:PublishedOfferDocument|null;messages:OperatorContextMessage[]}|null;
  decision:{action:'resolve'|'dismiss';hideMessage:boolean;reason:string|null;createdAt:string}|null;
  canDecide:boolean;
}

export interface OwnMarketplaceBlock {blockId:string;revision:number;createdAt:string;updatedAt:string;peerLabel:string}
export interface OwnBlocksPage {blocks:OwnMarketplaceBlock[];page:number;pageSize:number;hasMore:boolean}
