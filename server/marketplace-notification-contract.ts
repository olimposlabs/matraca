export const marketplaceNotificationKinds = [
  'message_received', 'proposal_received', 'proposal_selected', 'order_activated', 'order_cancelled',
  'human_review_delivered', 'human_review_clarification_requested', 'human_review_accepted',
  'lesson_reminder', 'lesson_summary_delivered', 'lesson_summary_accepted', 'program_meeting_reminder',
  'program_plan_published', 'program_check_in', 'program_check_in_reply', 'program_final_published', 'program_final_accepted',
] as const;

export type MarketplaceNotificationKind = typeof marketplaceNotificationKinds[number];
export type MarketplaceNotificationSide = 'client' | 'mentor';

export interface MarketplaceNotification {
  id: string;
  kind: MarketplaceNotificationKind;
  orderId: string | null;
  proposalId: string | null;
  createdAt: string;
  availableAt: string;
  readAt: string | null;
}

export interface MarketplaceNotificationPage {
  notifications: MarketplaceNotification[];
  unreadCount: number;
  page: number;
  pageSize: number;
  hasMore: boolean;
}

export interface MarketplaceNotificationPreferences {
  optionalReminders: boolean;
}
