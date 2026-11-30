import { z } from 'zod';
import type { MarketplaceOrderViewer } from './marketplace-order-contract.js';

export const MARKETPLACE_MATERIAL_NOTICE_VERSION = 'marketplace-human-material-v1';
export const MARKETPLACE_RECORDING_RETENTION_DAYS = 30;
export const MARKETPLACE_REPORT_RETENTION_DAYS = 365;
export const MARKETPLACE_CLARIFICATION_HOURS = 48;
export const MARKETPLACE_RESPONSE_HOURS = 48;

const revision = z.number().int().min(0).max(2_147_483_647);
export const materialKindSchema = z.enum(['recording', 'evaluation_report']);
export const materialResourceSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('recording'), recordingId: z.uuid() }).strict(),
  z.object({ kind: z.literal('evaluation_report'), evaluationId: z.uuid(), parentGrantId: z.uuid() }).strict(),
]);
export const materialCandidatesSchema = z.object({
  kind: materialKindSchema,
  page: z.coerce.number().int().min(1).max(1000).default(1),
  pageSize: z.coerce.number().int().min(1).max(50).default(20),
}).strict();
export const materialPreviewSchema = z.object({ resource: materialResourceSchema, expectedMaterialsRevision: revision }).strict();
export const materialGrantSchema = materialPreviewSchema.extend({
  previewFingerprint: z.string().regex(/^[0-9a-f]{64}$/u),
  noticeVersion: z.literal(MARKETPLACE_MATERIAL_NOTICE_VERSION),
  clientKey: z.uuid(),
  consentConfirmed: z.literal(true),
}).strict();
export const materialRevokeSchema = z.object({ expectedMaterialsRevision: revision, clientKey: z.uuid() }).strict();
export const materialGrantPath = z.object({ id: z.uuid(), grantId: z.uuid() }).strict();

export type MaterialKind = z.infer<typeof materialKindSchema>;
export type MaterialResource = z.infer<typeof materialResourceSchema>;
export type MaterialCandidatesInput = z.infer<typeof materialCandidatesSchema>;
export type MaterialPreviewInput = z.infer<typeof materialPreviewSchema>;
export type MaterialGrantInput = z.infer<typeof materialGrantSchema>;
export type MaterialRevokeInput = z.infer<typeof materialRevokeSchema>;
export type MaterialState = 'missing' | 'ready' | 'blocked';
export type MaterialGrantState = 'active' | 'revoked' | 'expired' | 'unavailable';
export type MaterialReason =
  | 'order_unavailable' | 'service_unavailable' | 'client_unavailable' | 'mentor_unavailable' | 'pair_blocked'
  | 'recording_unavailable' | 'report_unavailable' | 'parent_unavailable' | 'media_incompatible'
  | 'duration_exceeded' | 'insufficient_retention' | 'expired' | 'revoked';

export interface MaterialCandidate {
  resource: MaterialResource;
  label: string;
  mediaKind: 'audio' | 'video' | null;
  durationSeconds: number | null;
  createdAt: string;
  expiresAt: string;
  available: boolean;
  reason: MaterialReason | null;
}

export interface MaterialCandidatesPage {
  candidates: MaterialCandidate[];
  page: number;
  pageSize: number;
  hasMore: boolean;
  materialsRevision: number;
}

export interface MaterialPreview {
  resource: MaterialResource;
  recipientLabel: string;
  purposeLabel: string;
  noticeVersion: typeof MARKETPLACE_MATERIAL_NOTICE_VERSION;
  noticeText: string;
  materialsRevision: number;
  expiresAt: string | null;
  coverageUntil: string | null;
  serverNow: string;
  available: boolean;
  reason: MaterialReason | null;
  previewFingerprint: string | null;
}

export type MaterialResourceView =
  | { kind: 'recording'; mediaKind: 'audio' | 'video'; durationSeconds: number; mediaUrl: string }
  | { kind: 'evaluation_report'; reportUrl: string; exportUrl: string };

export interface MaterialGrantView {
  id: string;
  kind: MaterialKind;
  parentGrantId: string | null;
  status: MaterialGrantState;
  grantedAt: string;
  expiresAt: string;
  revokedAt: string | null;
  available: boolean;
  reason: MaterialReason | null;
  resource: MaterialResourceView | null;
  canRevoke: boolean;
}

export interface MarketplaceMaterialsView {
  viewer: MarketplaceOrderViewer;
  materialsRevision: number;
  state: MaterialState;
  reason: MaterialReason | null;
  grants: MaterialGrantView[];
  canGrant: boolean;
  canRevoke: boolean;
  serverNow: string;
}

export interface MaterialCommandResult {
  materials: MarketplaceMaterialsView;
  replay: boolean;
}

export class MarketplaceMaterialError extends Error {
  constructor(public readonly statusCode: 400 | 403 | 404 | 409 | 429, message: string) { super(message); }
}
