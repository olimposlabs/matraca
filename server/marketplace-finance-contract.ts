import type { MarketplaceService } from './marketplace-access.js';

export interface MarketplaceFinanceTotals {
  currency: 'BRL';
  capturedGrossCents: number;
  refundedGrossCents: number;
  commissionCents: number;
  mentorNetCents: number;
  awaitingPayoutCents: number;
  retainedPayoutCents: number;
  failedPayoutCents: number;
  settledPayoutCents: number;
  compensationCents: number;
}

export type MarketplaceFinanceEntryKind = 'capture' | 'partial_refund' | 'full_refund' | 'payout_settled' | 'payout_compensation';

export interface MarketplaceFinanceEntry {
  id: string;
  orderId: string;
  kind: MarketplaceFinanceEntryKind;
  grossDeltaCents: number;
  commissionDeltaCents: number;
  mentorDeltaCents: number;
  payoutDeltaCents: number;
  currency: 'BRL';
  createdAt: string;
}

export interface MarketplaceMentorFinancePage {
  totals: MarketplaceFinanceTotals;
  entries: MarketplaceFinanceEntry[];
  page: number;
  pageSize: number;
  hasMore: boolean;
  simulated: true;
}

export interface MarketplaceFailedPayoutJob {
  orderId: string;
  serviceType: MarketplaceService;
  attempts: number;
  generation: number;
  failedAt: string;
}

export interface MarketplaceFailedPayoutPage {
  jobs: MarketplaceFailedPayoutJob[];
  page: number;
  pageSize: number;
  hasMore: boolean;
}

export interface MarketplacePayoutRetryResult {
  orderId: string;
  generation: number;
  replay: boolean;
}
