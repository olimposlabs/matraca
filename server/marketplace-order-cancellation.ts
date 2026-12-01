import type { PoolClient } from 'pg';
import type { MarketplaceService } from './marketplace-access.js';
import type { MarketplaceParticipantsScope } from './marketplace-access-scope.js';
import { readMarketplaceOrderBookingTx } from './marketplace-bookings.js';
import type { MarketplaceBooking } from './marketplace-calendar-contract.js';
import type { MarketplaceCancellationMode, MarketplaceCheckoutFixture } from './marketplace-order-contract.js';
import type { MarketplaceOrderRow } from './marketplace-order-scope.js';
import { marketplacePrivateLessonRefundHours, marketplaceProgramRefundHours } from './marketplace-payment-policy.js';
import { hasMarketplacePrivateLessonOccurredTx } from './marketplace-private-lessons.js';
import { readMarketplaceProgramFinanceStateTx } from './marketplace-programs.js';

export interface MarketplaceOrderBookingRequirements { requireLessonBooking: boolean; requireProgramBooking: boolean }
export function marketplaceOrderBookingRequirements(fixture?: MarketplaceCheckoutFixture): MarketplaceOrderBookingRequirements {
  return {
    requireLessonBooking: fixture?.requirePrivateLessonBooking === true || !fixture?.services.includes('private_lesson'),
    requireProgramBooking: fixture?.requireDevelopmentMentoringBooking === true || !fixture?.services.includes('development_mentoring'),
  };
}
export function requiresMarketplaceOrderBooking(service: MarketplaceService, requirements: MarketplaceOrderBookingRequirements): boolean {
  return service === 'private_lesson' ? requirements.requireLessonBooking
    : service === 'development_mentoring' && requirements.requireProgramBooking;
}

type ProgramFinance = Awaited<ReturnType<typeof readMarketplaceProgramFinanceStateTx>>;
type ProgramMilestones = Pick<NonNullable<ProgramFinance>, 'initialized' | 'activityStarted' | 'finalDelivered' | 'accepted'>;
type CancellationFacts = {
  workStarted: boolean; lessonOccurred: boolean; program: ProgramMilestones | null;
  hasBooking: boolean; confirmedStartsAt: Date | null;
};

function policy(
  order: MarketplaceOrderRow, actor: MarketplaceParticipantsScope['actorSide'], now: Date,
  requirements: MarketplaceOrderBookingRequirements, facts: CancellationFacts,
): MarketplaceCancellationMode | null {
  if (order.status === 'cancelled') return null;
  if (order.status === 'awaiting_payment') return 'void';
  if (facts.workStarted && actor !== 'mentor') return 'operational';
  if (!facts.hasBooking && !requiresMarketplaceOrderBooking(order.service_type, requirements)) return 'full_refund';
  if (facts.lessonOccurred || facts.program?.accepted) return null;
  if (facts.program && (!facts.program.initialized || facts.program.activityStarted || facts.program.finalDelivered)) return 'operational';
  const refundHours = order.service_type === 'private_lesson' ? marketplacePrivateLessonRefundHours(order.policy_version)
    : marketplaceProgramRefundHours(order.policy_version);
  if (!facts.confirmedStartsAt || refundHours === null) return 'operational';
  const refundDeadline = facts.confirmedStartsAt.getTime() - refundHours * 3_600_000;
  return actor !== 'mentor' && now.getTime() > refundDeadline ? 'operational' : 'full_refund';
}

/** Frozen contractual eligibility. A case or legacy handoff may route the refund without changing this entitlement. */
export async function readMarketplaceOrderCancellationPolicyTx(
  db: PoolClient, order: MarketplaceOrderRow, actor: MarketplaceParticipantsScope['actorSide'], now: Date,
  requirements = marketplaceOrderBookingRequirements(), known?: { booking: MarketplaceBooking | null; program: ProgramFinance | null },
) {
  if (order.source_removed_at || order.status === 'cancelled') return null;
  const scheduled = order.service_type !== 'human_review' && order.status === 'awaiting_inputs';
  const booking = known ? known.booking : scheduled ? await readMarketplaceOrderBookingTx(db, order.org_id, order.id, now) : null;
  const program = known ? known.program : order.service_type === 'development_mentoring' && scheduled
    ? await readMarketplaceProgramFinanceStateTx(db, order) : null;
  return policy(order, actor, now, requirements, {
    workStarted: !!order.human_review_work_started_at,
    lessonOccurred: scheduled && order.service_type === 'private_lesson'
      && await hasMarketplacePrivateLessonOccurredTx(db, order.org_id, order.id),
    program, hasBooking: !!booking, confirmedStartsAt: booking?.status === 'confirmed' ? new Date(booking.startsAt) : null,
  });
}

/** Reconstruct only contractual facts present at the suspension; later work/rematches cannot shorten an existing right. */
export async function mayRefundMarketplaceOrderAtSuspensionTx(db: PoolClient, order: MarketplaceOrderRow, suspendedAt: Date) {
  const facts = (await db.query<{
    starts_at: Date | null; lesson_occurred: boolean; program_initialized: boolean;
    activity_started: boolean; final_delivered: boolean; accepted: boolean;
  }>(`
    SELECT (SELECT b.starts_at FROM marketplace_bookings b
      WHERE (b.org_id,b.order_id)=(o.org_id,o.id) AND b.meeting_number=1
        AND b.confirmed_at<=$3 AND (b.ended_at IS NULL OR b.ended_at>$3)
      ORDER BY b.confirmed_at DESC,b.id LIMIT 1) AS starts_at,
      COALESCE(lesson.delivered_at<=$3 OR (lesson.client_claim='held' AND lesson.mentor_claim='held'
        AND GREATEST(lesson.client_reported_at,lesson.mentor_reported_at)<=$3),false) AS lesson_occurred,
      program.order_id IS NOT NULL AS program_initialized,
      COALESCE(program.activity_started_at<=$3,false) AS activity_started,
      COALESCE(final.delivered_at<=$3,false) AS final_delivered,COALESCE(program.accepted_at<=$3,false) AS accepted
    FROM marketplace_orders o
    LEFT JOIN marketplace_private_lessons lesson ON(lesson.org_id,lesson.order_id)=(o.org_id,o.id)
    LEFT JOIN marketplace_development_programs program ON(program.org_id,program.order_id)=(o.org_id,o.id)
    LEFT JOIN marketplace_program_final_deliveries final ON(final.org_id,final.order_id,final.version)=(o.org_id,o.id,program.final_version)
    WHERE (o.org_id,o.id)=($1,$2)`, [order.org_id, order.id, suspendedAt])).rows[0];
  if (!facts) return false;
  const program = order.service_type === 'development_mentoring' ? {
    initialized: facts.program_initialized, activityStarted: facts.activity_started, finalDelivered: facts.final_delivered, accepted: facts.accepted,
  } : null;
  return policy(order, 'client', suspendedAt, marketplaceOrderBookingRequirements(), {
    workStarted: !!order.human_review_work_started_at && order.human_review_work_started_at <= suspendedAt,
    lessonOccurred: facts.lesson_occurred, program, hasBooking: !!facts.starts_at, confirmedStartsAt: facts.starts_at,
  }) === 'full_refund';
}
