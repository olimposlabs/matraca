import type { PoolClient } from 'pg';
import type { MarketplaceOrderRow } from './marketplace-order-scope.js';
import type {
  MarketplaceServiceCaseEvidence, MarketplaceServiceCaseMeeting,
} from './marketplace-service-case-contract.js';

type MeetingRow = { id: string; meeting_number: number; starts_at: Date; ends_at: Date };

function meetingView(row: MeetingRow): MarketplaceServiceCaseMeeting {
  return { bookingId: row.id, meetingNumber: row.meeting_number, startsAt: row.starts_at.toISOString(), endsAt: row.ends_at.toISOString() };
}

export async function readServiceCaseMeetingsTx(db: PoolClient, order: MarketplaceOrderRow, now: Date) {
  if (order.service_type === 'human_review') return [];
  const rows = (await db.query<MeetingRow>(`
    SELECT b.id,b.meeting_number,b.starts_at,b.ends_at FROM marketplace_bookings b
    LEFT JOIN marketplace_private_lessons l ON (l.org_id,l.order_id,l.booking_id)=(b.org_id,b.order_id,b.id)
    LEFT JOIN marketplace_program_meetings m ON (m.org_id,m.order_id,m.meeting_number,m.booking_id)=(b.org_id,b.order_id,b.meeting_number,b.id)
    WHERE b.org_id=$1 AND b.order_id=$2 AND b.status='confirmed' AND b.ends_at<=$3
      AND (l.booking_id IS NOT NULL OR m.booking_id IS NOT NULL)
      AND (COALESCE(l.client_claim,m.client_claim) IS DISTINCT FROM 'held'
        OR COALESCE(l.mentor_claim,m.mentor_claim) IS DISTINCT FROM 'held')
    ORDER BY b.meeting_number`, [order.org_id, order.id, now])).rows;
  return rows.map(meetingView);
}

export async function readServiceCaseDeliveryTx(
  db: PoolClient, order: MarketplaceOrderRow,
): Promise<MarketplaceServiceCaseEvidence['delivery']> {
  const row = (await db.query<{ version: number | null; due: Date | null; delivered: Date | null; accepted: Date | null }>(`
    SELECT r.published_version AS version,
      CASE WHEN r.status='in_revision' THEN r.clarification_due_at ELSE r.delivery_due_at END AS due,
      r.delivered_at AS delivered,r.completed_at AS accepted
    FROM marketplace_human_reviews r WHERE r.org_id=$1 AND r.order_id=$2
    UNION ALL
    SELECT CASE WHEN l.delivered_at IS NOT NULL THEN 1 END,NULL::timestamptz,l.delivered_at,l.accepted_at
    FROM marketplace_private_lessons l WHERE l.org_id=$1 AND l.order_id=$2
    UNION ALL
    SELECT COALESCE(p.final_version,p.plan_version),p.closes_at,COALESCE(f.delivered_at,plan.published_at),p.accepted_at
    FROM marketplace_development_programs p
    LEFT JOIN marketplace_program_final_deliveries f ON (f.org_id,f.order_id,f.version)=(p.org_id,p.order_id,p.final_version)
    LEFT JOIN marketplace_program_plan_versions plan ON (plan.org_id,plan.order_id,plan.version)=(p.org_id,p.order_id,p.plan_version)
    WHERE p.org_id=$1 AND p.order_id=$2`, [order.org_id, order.id])).rows[0];
  return row ? { version: row.version, dueAt: row.due?.toISOString() ?? null,
    deliveredAt: row.delivered?.toISOString() ?? null, acceptedAt: row.accepted?.toISOString() ?? null } : null;
}

export async function readServiceCaseEvidenceTx(
  db: PoolClient, order: MarketplaceOrderRow, caseId: string,
): Promise<MarketplaceServiceCaseEvidence> {
  const row = (await db.query<MeetingRow & { client: 'held' | 'other_absent' | null; mentor: 'held' | 'other_absent' | null }>(`
    SELECT b.id,b.meeting_number,b.starts_at,b.ends_at,COALESCE(l.client_claim,m.client_claim) AS client,
      COALESCE(l.mentor_claim,m.mentor_claim) AS mentor
    FROM marketplace_service_case_facts fact
    JOIN marketplace_bookings b ON(b.org_id,b.order_id,b.meeting_number,b.id)
      =(fact.org_id,fact.order_id,fact.meeting_number,fact.booking_id)
    LEFT JOIN marketplace_private_lessons l ON(l.org_id,l.order_id,l.booking_id)=(b.org_id,b.order_id,b.id)
    LEFT JOIN marketplace_program_meetings m ON(m.org_id,m.order_id,m.meeting_number,m.booking_id)=(b.org_id,b.order_id,b.meeting_number,b.id)
    WHERE fact.org_id=$1 AND fact.order_id=$2 AND fact.case_id=$3 ORDER BY fact.observed_at DESC,fact.id LIMIT 1`,
  [order.org_id, order.id, caseId])).rows[0];
  return { booking: row ? meetingView(row) : null, attendance: row ? { client: row.client, mentor: row.mentor } : null,
    delivery: await readServiceCaseDeliveryTx(db, order) };
}
