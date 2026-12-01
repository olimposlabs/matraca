import { z } from 'zod';
import type { MarketplaceService } from './marketplace-access.js';
import { marketplaceBookingStartsAtSchema, marketplaceSlotSearchSchema, type MarketplaceBooking, type MarketplaceSlot } from './marketplace-calendar-contract.js';
import type { PrivateLessonCase } from './marketplace-private-lesson-contract.js';
import type { MarketplaceProgramCase } from './marketplace-program-contract.js';
import type { MarketplaceProgramWindow } from './marketplace-program-window.js';
import { marketplaceQueueDeadlineSchema, marketplaceQueueFocusSchema,
  type MarketplaceOrderAttention } from './marketplace-order-attention-contract.js';
import type { PublishedOfferDocument } from './mentor-offer-schema.js';

const version = z.number().int().min(1).max(2_147_483_647);
export const checkoutSourceSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('offer'), offerId: z.uuid(), offerVersion: version }).strict(),
  z.object({
    kind: z.literal('selection'), requestId: z.uuid(), selectionId: z.uuid(), proposalId: z.uuid(),
    proposalVersion: version, requestRevision: version,
  }).strict(),
]);
export const checkoutPreviewSchema = z.object({ source: checkoutSourceSchema, startsAt: marketplaceBookingStartsAtSchema.optional() }).strict();
export const checkoutSlotSearchSchema = marketplaceSlotSearchSchema.extend({ source: checkoutSourceSchema });
export const checkoutConfirmSchema = checkoutPreviewSchema.extend({
  previewFingerprint: z.string().regex(/^[0-9a-f]{64}$/u),
  clientKey: z.uuid(),
  termsConfirmed: z.literal(true),
}).strict();
export const marketplaceOrderPath = z.object({ id: z.uuid() }).strict();
export const marketplaceOrderListSchema = z.object({
  page: z.coerce.number().int().min(1).max(1000).default(1),
  pageSize: z.coerce.number().int().min(1).max(50).default(20),
  side: z.enum(['client', 'mentor']).optional(),
  focus: marketplaceQueueFocusSchema,
  deadline: marketplaceQueueDeadlineSchema,
}).strict();
export const simulateMarketplacePaymentSchema = z.object({ eventId: z.uuid() }).strict();
const cancellationMode = z.enum(['void', 'full_refund', 'operational']);
export const cancelMarketplaceOrderSchema = z.object({
  clientKey: z.uuid(), expectedRevision: version, expectedBookingId: z.uuid().optional(),
  expectedCancellationMode: cancellationMode.optional(),
}).strict();

export type CheckoutSource = z.infer<typeof checkoutSourceSchema>;
export type CheckoutPreviewInput = z.infer<typeof checkoutPreviewSchema>;
export type CheckoutSlotSearch = z.infer<typeof checkoutSlotSearchSchema>;
export type CheckoutConfirm = z.infer<typeof checkoutConfirmSchema>;
export type CancelMarketplaceOrder = z.infer<typeof cancelMarketplaceOrderSchema>;
export type MarketplaceCancellationMode = z.infer<typeof cancellationMode>;
export type MarketplaceOrderList = z.infer<typeof marketplaceOrderListSchema>;
export type MarketplaceOrderViewer = 'client' | 'mentor' | 'operator';
export type OrderStatus = 'awaiting_payment' | 'awaiting_inputs' | 'cancelled';
export type PaymentStatus = 'pending' | 'approved' | 'declined' | 'cancelled' | 'refunded';
export type MarketplacePaymentOutcome = 'pending' | 'approved' | 'declined' | 'cancelled';
export type OrderCancellationReason =
  | 'client_cancelled' | 'mentor_cancelled' | 'operator_cancelled' | 'payment_declined'
  | 'payment_cancelled' | 'checkout_expired' | 'selection_unavailable' | 'mentor_ineligible'
  | 'pair_blocked' | 'service_unavailable' | 'privacy_removed' | 'material_unavailable' | 'booking_unavailable';

export interface MoneySnapshot {
  currency: 'BRL';
  grossCents: number;
  commissionBps: number;
  commissionCents: number;
  mentorCents: number;
  policyVersion: string;
}

export interface CheckoutPreview {
  source: CheckoutSource;
  previewFingerprint: string;
  mentorLabel: string;
  document: PublishedOfferDocument;
  finance: MoneySnapshot;
  checkoutExpiresAt: string | null;
  bookingSlot: MarketplaceSlot | null;
  programWindow: MarketplaceProgramWindow | null;
  serverNow: string;
  simulated: true;
}

export type MarketplaceOrderSource =
  | { kind: 'offer'; available: true; offerId: string; offerVersion: number }
  | { kind: 'selection'; available: true; requestId: string; proposalId: string; proposalVersion: number; selectionId: string }
  | { kind: CheckoutSource['kind']; available: false };

export interface MarketplaceOrderEvent {
  kind: 'created' | 'activated' | 'cancelled' | 'work_started' | 'cancellation_requested';
  status: OrderStatus;
  createdAt: string;
}

export interface MarketplaceOrder {
  id: string;
  viewer: MarketplaceOrderViewer;
  serviceType: MarketplaceService;
  status: OrderStatus;
  paymentStatus: PaymentStatus;
  revision: number;
  source: MarketplaceOrderSource;
  document: PublishedOfferDocument | null;
  documentState: 'available' | 'removed';
  finance: MoneySnapshot;
  refundedGrossCents: number;
  serviceCaseOpen: boolean;
  cancellationReason: OrderCancellationReason | null;
  cancellationPending: boolean;
  cancellationMode: MarketplaceCancellationMode | null;
  booking: MarketplaceBooking | null;
  lessonCase: PrivateLessonCase | null;
  programCase: MarketplaceProgramCase | null;
  checkoutExpiresAt: string;
  serverNow: string;
  createdAt: string;
  contractedAt: string | null;
  cancelledAt: string | null;
  canSimulate: boolean;
  canCancel: boolean;
  events: MarketplaceOrderEvent[];
  simulated: true;
}

export interface MarketplaceOrderPage {
  orders: (MarketplaceOrder & { attention: MarketplaceOrderAttention | null })[];
  page: number;
  pageSize: number;
  hasMore: boolean;
}

export interface MarketplacePaymentInput {
  orgId: string;
  orderId: string;
  eventId: string;
}

/** Positive checkout fixtures are supplied explicitly by isolated test callers of createApp. */
export interface MarketplaceCheckoutFixture {
  services: readonly MarketplaceService[];
  /** Exercise the standard recording prerequisite even if the fixture enables checkout. */
  requireHumanReviewMedia?: true;
  /** Exercise the standard slot prerequisite even if the fixture enables checkout. */
  requirePrivateLessonBooking?: true;
  /** Exercise the standard first-meeting prerequisite even if the fixture enables checkout. */
  requireDevelopmentMentoringBooking?: true;
  paymentOutcome?: (input: Readonly<MarketplacePaymentInput>) => MarketplacePaymentOutcome | Promise<MarketplacePaymentOutcome>;
}

export class MarketplaceOrderError extends Error {
  constructor(public readonly statusCode: 400 | 403 | 404 | 409, message: string) { super(message); }
}
