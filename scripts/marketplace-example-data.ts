import type { MarketplaceService } from '../server/marketplace-access.js';

export const marketplaceExamplesKey = 'marketplace_examples_v1';
export const marketplaceExampleEmails = {
  client: 'cliente@av17.test',
  mentor: 'mentor@av17.test',
  dual: 'dupla@av17.test',
} as const;

export type MarketplaceExampleOrigin = 'offer' | 'selection';
export type MarketplaceExampleReceipt = {
  service: MarketplaceService;
  origin: MarketplaceExampleOrigin;
  orderId: string;
};

export interface MarketplaceExamples {
  marketplaceExamples: MarketplaceExampleReceipt[];
  unavailable?: true;
}
