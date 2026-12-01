export const marketplaceCurationKinds = ['profile', 'offer', 'request'] as const;
export type MarketplaceCurationKind = typeof marketplaceCurationKinds[number];

export const marketplaceCurationReasons = {
  hide: ['policy_violation', 'inaccurate_information', 'temporary_review'],
  restore: ['review_completed', 'correction_verified'],
} as const;
export type MarketplaceCurationAction = keyof typeof marketplaceCurationReasons;
export type MarketplaceCurationReason = typeof marketplaceCurationReasons[MarketplaceCurationAction][number];

export interface MarketplaceCurationState {
  hidden: boolean;
  revision: number;
  reasonCode: MarketplaceCurationReason | null;
  decidedAt: string | null;
}

export interface MarketplaceCurationItem {
  id: string;
  kind: MarketplaceCurationKind;
  title: string;
  status: string;
  curation: MarketplaceCurationState;
}

export interface MarketplaceCurationDecision {
  revision: number;
  publicationVersion: number;
  action: MarketplaceCurationAction;
  reasonCode: MarketplaceCurationReason;
  decidedAt: string;
  actorId: string;
}

export interface MarketplaceCurationPage {
  items: MarketplaceCurationItem[];
  page: number;
  pageSize: number;
  hasMore: boolean;
}

export interface MarketplaceCurationHistory {
  item: MarketplaceCurationItem;
  canChange: boolean;
  publication: { version: number; summary: string };
  decisions: MarketplaceCurationDecision[];
  page: number;
  pageSize: number;
  hasMore: boolean;
}

export interface MarketplaceCurationResult {
  item: MarketplaceCurationItem;
  decision: MarketplaceCurationDecision;
  replay: boolean;
}
