import { z } from 'zod';
import type { MarketplaceService } from './marketplace-access.js';

export const marketplaceQueueFocusSchema = z.enum(['all', 'action', 'waiting', 'operation']).default('all');
export const marketplaceQueueDeadlineSchema = z.enum(['all', 'overdue', 'week', 'undated']).default('all');
export type MarketplaceQueueFocus = z.infer<typeof marketplaceQueueFocusSchema>;
export type MarketplaceQueueDeadline = z.infer<typeof marketplaceQueueDeadlineSchema>;

export type MarketplaceOrderAction =
  | 'payment' | 'checkout_expired' | 'operation' | 'unavailable'
  | 'share_recording' | 'start_review' | 'deliver_review' | 'reply_to_clarification' | 'open_review'
  | 'add_meeting_location' | 'upcoming_meeting' | 'report_attendance' | 'respond_to_reschedule'
  | 'publish_lesson_summary' | 'accept_lesson_summary'
  | 'publish_program_plan' | 'update_program_progress' | 'schedule_program_meeting'
  | 'reply_to_check_in' | 'publish_program_final' | 'accept_program_final' | 'program_ended';

export interface MarketplaceOrderAttention {
  action: MarketplaceOrderAction;
  state: Exclude<MarketplaceQueueFocus, 'all'>;
  dueAt: string | null;
  overdue: boolean;
}

export interface MarketplaceUpcomingService {
  orderId: string;
  serviceType: MarketplaceService;
  attention: MarketplaceOrderAttention;
}
