import type { PoolClient } from 'pg';
import type { MarketplaceService } from './marketplace-access.js';
import { marketplaceOrderCurationAllowsSql } from './marketplace-curation-state.js';
import { MARKETPLACE_CLARIFICATION_HOURS, MARKETPLACE_RESPONSE_HOURS } from './marketplace-material-contract.js';
import type { MarketplaceOrderAction, MarketplaceOrderAttention, MarketplaceQueueDeadline, MarketplaceQueueFocus } from './marketplace-order-attention-contract.js';

interface QueueRow {
  id: string;
  service_type: MarketplaceService;
  action: MarketplaceOrderAction | null;
  state: MarketplaceOrderAttention['state'] | null;
  due_at: Date | null;
  overdue: boolean;
}

/** Queue views contain only an action and deadline. Private details remain on the scoped order routes. */
export async function readMarketplaceOrderQueueTx(
  db: PoolClient,
  input: { orgId: string; userId: string; side: 'client' | 'mentor'; focus: MarketplaceQueueFocus;
    deadline: MarketplaceQueueDeadline; limit: number; offset: number; now: Date;
    enabledServices: MarketplaceService[]; scheduledServices: MarketplaceService[]; includeIssues?: boolean },
) {
  const owner = input.side === 'client' ? 'client_id' : 'mentor_id';
  const { rows } = await db.query<QueueRow>(`
    SELECT o.id,o.service_type,attention.action,attention.state,attention.due_at,
      COALESCE(attention.due_at<$4,false) AS overdue
    FROM marketplace_orders o
    JOIN orgs tenant ON tenant.id=o.org_id
    JOIN users customer ON (customer.org_id,customer.id)=(o.org_id,o.client_id)
    JOIN users mentor ON (mentor.org_id,mentor.id)=(o.org_id,o.mentor_id)
    JOIN marketplace_payments payment ON (payment.org_id,payment.order_id)=(o.org_id,o.id)
    LEFT JOIN marketplace_order_documents doc ON (doc.org_id,doc.order_id)=(o.org_id,o.id)
    LEFT JOIN mentor_applications approval ON (approval.org_id,approval.user_id)=(o.org_id,o.mentor_id)
    LEFT JOIN mentor_profiles profile ON (profile.org_id,profile.user_id)=(o.org_id,o.mentor_id)
    LEFT JOIN marketplace_selections selection ON (selection.org_id,selection.id)=(o.org_id,o.selection_id)
    LEFT JOIN marketplace_requests request ON (request.org_id,request.id)=(o.org_id,o.request_id)
    LEFT JOIN marketplace_proposal_versions proposal_version
      ON (proposal_version.org_id,proposal_version.proposal_id,proposal_version.version)=(o.org_id,o.proposal_id,o.proposal_version)
    LEFT JOIN marketplace_human_reviews review ON (review.org_id,review.order_id)=(o.org_id,o.id)
    LEFT JOIN marketplace_private_lessons lesson ON (lesson.org_id,lesson.order_id)=(o.org_id,o.id)
    LEFT JOIN marketplace_private_lesson_cases lesson_case ON (lesson_case.org_id,lesson_case.order_id)=(o.org_id,o.id)
    LEFT JOIN marketplace_development_programs program ON (program.org_id,program.order_id)=(o.org_id,o.id)
    LEFT JOIN marketplace_program_cases program_case ON (program_case.org_id,program_case.order_id)=(o.org_id,o.id)
    LEFT JOIN marketplace_service_cases active_case
      ON (active_case.org_id,active_case.order_id)=(o.org_id,o.id) AND active_case.status='open'
    LEFT JOIN marketplace_program_plan_versions plan
      ON (plan.org_id,plan.order_id,plan.version)=(program.org_id,program.order_id,program.plan_version)
    CROSS JOIN LATERAL (
      SELECT tenant.kind='matraca' AND tenant.status='active' AND tenant.privacy_erasure_started_at IS NULL
        AND CASE WHEN $3='client' THEN 'student'=ANY(customer.roles) AND customer.privacy_erasure_started_at IS NULL
          ELSE 'mentor'=ANY(mentor.roles) AND mentor.privacy_erasure_started_at IS NULL END AS own_role,
        o.source_removed_at IS NULL AND o.content_expires_at>$4 AND doc.document IS NOT NULL
        AND customer.privacy_erasure_started_at IS NULL AND mentor.privacy_erasure_started_at IS NULL AS retained,
        o.source_removed_at IS NULL AND o.content_expires_at>$4 AND doc.document IS NOT NULL
        AND customer.status='active' AND 'student'=ANY(customer.roles) AND customer.archived_at IS NULL
        AND customer.privacy_erasure_started_at IS NULL
        AND mentor.status='active' AND 'mentor'=ANY(mentor.roles) AND mentor.archived_at IS NULL
        AND mentor.privacy_erasure_started_at IS NULL AND approval.status='approved' AND profile.published IS NOT NULL
        AND NOT EXISTS(SELECT 1 FROM marketplace_blocks blocked WHERE blocked.org_id=o.org_id AND blocked.active
          AND ((blocked.blocker_id,blocked.blocked_id)=(o.client_id,o.mentor_id)
            OR (blocked.blocker_id,blocked.blocked_id)=(o.mentor_id,o.client_id))) AS content_scope
    ) access
    CROSS JOIN LATERAL (
      SELECT profile.published->'serviceCapabilities' ? o.service_type
        AND profile.published->'formats' ? (doc.document->>'format')
        AND EXISTS (
          SELECT 1 FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(profile.published->'languages')='array'
            THEN profile.published->'languages' ELSE '[]'::jsonb END) AS language(value)
          WHERE lower(normalize(btrim(language.value)))=lower(normalize(btrim(doc.document->>'language')))
        ) AS compatible
    ) publication
    LEFT JOIN LATERAL (
      SELECT CASE WHEN o.source_kind='selection' THEN
          COALESCE(selection.expires_at<=$4 OR request.expires_at<=$4 OR proposal_version.valid_until<=$4,false)
        ELSE false END OR o.checkout_expires_at<=$4 AS expired,
        access.content_scope AND o.service_type=ANY($9::text[])
        AND (o.source_kind='offer' OR selection.status IS NOT DISTINCT FROM 'reserved')
        AND ${marketplaceOrderCurationAllowsSql}
        AND NOT EXISTS(SELECT 1 FROM marketplace_blocks blocked WHERE blocked.org_id=o.org_id
          AND blocked.updated_at>=o.created_at
          AND ((blocked.blocker_id,blocked.blocked_id)=(o.client_id,o.mentor_id)
            OR (blocked.blocker_id,blocked.blocked_id)=(o.mentor_id,o.client_id)))
        AND NOT EXISTS(SELECT 1 FROM mentor_profile_events event WHERE (event.org_id,event.user_id)=(o.org_id,o.mentor_id)
          AND event.action='suspend' AND event.created_at>=o.created_at)
        AND publication.compatible
        AND (NOT (o.service_type=ANY($10::text[])) OR EXISTS (
          SELECT 1 FROM marketplace_bookings hold WHERE (hold.org_id,hold.order_id)=(o.org_id,o.id) AND hold.status='held'
            AND hold.replaces_booking_id IS NULL AND hold.hold_expires_at>$4 AND hold.starts_at>$4
        )) AS eligible
      WHERE o.status='awaiting_payment'
    ) checkout ON true
    CROSS JOIN LATERAL (
      SELECT o.status='awaiting_inputs' AND payment.status='approved' AND access.content_scope AS active,
        active_case.id IS NOT NULL OR o.human_review_cancellation_pending_at IS NOT NULL
          OR lesson_case.order_id IS NOT NULL OR program_case.order_id IS NOT NULL AS has_case
    ) workflow
    CROSS JOIN LATERAL (
      SELECT workflow.active AND NOT workflow.has_case AS live,
        o.service_type=ANY($9::text[]) AND publication.compatible AS review_allowed
    ) commands
    LEFT JOIN LATERAL (
      SELECT least(grant_row.expires_at,recording.created_at+interval '720 hours') AS expires_at
      FROM marketplace_material_grants grant_row JOIN recordings recording
        ON (recording.org_id,recording.id)=(grant_row.org_id,grant_row.recording_id)
      WHERE (grant_row.org_id,grant_row.order_id)=(o.org_id,o.id)
        AND grant_row.resource_type='recording' AND grant_row.revoked_at IS NULL
        AND (review.recording_grant_id IS NULL OR grant_row.id=review.recording_grant_id)
        AND recording.media_removed_at IS NULL AND recording.media_retired_at IS NULL
        AND NOT EXISTS(SELECT 1 FROM marketplace_blocks blocked WHERE blocked.org_id=o.org_id
          AND (blocked.active OR blocked.updated_at>=grant_row.granted_at)
          AND ((blocked.blocker_id,blocked.blocked_id)=(o.client_id,o.mentor_id)
            OR (blocked.blocker_id,blocked.blocked_id)=(o.mentor_id,o.client_id)))
        AND NOT EXISTS(SELECT 1 FROM mentor_profile_events event WHERE (event.org_id,event.user_id)=(o.org_id,o.mentor_id)
          AND event.action='suspend' AND event.created_at>=grant_row.granted_at)
      LIMIT 1
    ) media ON o.service_type='human_review'
    LEFT JOIN LATERAL (
      SELECT b.id,b.meeting_number,b.starts_at,b.ends_at,
        CASE WHEN o.service_type='private_lesson' THEN lesson.venue ELSE meeting.venue END AS venue,
        CASE WHEN o.service_type='private_lesson' THEN lesson.client_claim ELSE meeting.client_claim END AS client_claim,
        CASE WHEN o.service_type='private_lesson' THEN lesson.mentor_claim ELSE meeting.mentor_claim END AS mentor_claim
      FROM marketplace_bookings b
      LEFT JOIN marketplace_program_meetings meeting
        ON (meeting.org_id,meeting.order_id,meeting.booking_id)=(b.org_id,b.order_id,b.id)
      WHERE (b.org_id,b.order_id)=(o.org_id,o.id) AND b.status='confirmed'
        AND ((o.service_type='private_lesson' AND b.id=lesson.booking_id)
          OR (o.service_type='development_mentoring' AND meeting.booking_id IS NOT NULL
            AND program.accepted_at IS NULL AND program.final_version IS NULL AND program.closes_at>$4
            AND (program_case.order_id IS NULL OR (program_case.reason='absence_reported'
              AND program_case.meeting_number=b.meeting_number
              AND (CASE WHEN $3='client' THEN meeting.mentor_claim ELSE meeting.client_claim END)='other_absent'))))
        AND (b.ends_at>$4 OR CASE WHEN $3='client' THEN
          CASE WHEN o.service_type='private_lesson' THEN lesson.client_claim ELSE meeting.client_claim END
          ELSE CASE WHEN o.service_type='private_lesson' THEN lesson.mentor_claim ELSE meeting.mentor_claim END END IS NULL)
      ORDER BY (b.ends_at>$4),b.starts_at,b.id LIMIT 1
    ) appointment ON true
    LEFT JOIN LATERAL (
      SELECT min(b.hold_expires_at) AS expires_at
      FROM marketplace_bookings b
      JOIN marketplace_bookings original ON (original.org_id,original.order_id,original.id)=(b.org_id,b.order_id,b.replaces_booking_id)
      WHERE (b.org_id,b.order_id)=(o.org_id,o.id) AND original.status='confirmed'
        AND b.status='held' AND b.hold_expires_at>$4 AND b.proposed_by<>$3
    ) reschedule ON true
    LEFT JOIN LATERAL (
      SELECT min(check_in.response_due_at) AS due_at
      FROM marketplace_program_check_ins check_in WHERE (check_in.org_id,check_in.order_id)=(o.org_id,o.id) AND check_in.replied_at IS NULL
    ) reply ON true
    LEFT JOIN LATERAL (
      SELECT count(*) AS open_items,count(*) FILTER(WHERE item->>'required'='true') AS unfinished,
        min(CASE WHEN pg_input_is_valid(item->>'dueOn','date')
          THEN ((item->>'dueOn')::date+1)::timestamp AT TIME ZONE program.time_zone END) AS due_at
      FROM jsonb_array_elements(CASE WHEN jsonb_typeof(plan.document->'items')='array'
        THEN plan.document->'items' ELSE '[]'::jsonb END) item
      WHERE (SELECT progress.status FROM marketplace_program_progress progress
        WHERE (progress.org_id,progress.order_id)=(o.org_id,o.id) AND progress.item_id::text=item->>'id'
        ORDER BY progress.revision DESC LIMIT 1) IS DISTINCT FROM 'completed'
    ) practice ON true
    LEFT JOIN LATERAL (
      SELECT count(*) FILTER(WHERE client_claim='held' AND mentor_claim='held') AS held,
        count(*) FILTER(WHERE booking_id IS NULL) AS unscheduled
      FROM marketplace_program_meetings meeting WHERE (meeting.org_id,meeting.order_id)=(o.org_id,o.id)
    ) meetings ON true
    LEFT JOIN LATERAL (
      SELECT choices.action,choices.due_at,
        CASE WHEN choices.owner='operation' THEN 'operation'
          WHEN choices.owner IN ($3,'both') THEN 'action' ELSE 'waiting' END AS state
      FROM (VALUES
        (0,'operation','operation',NULL::timestamptz,active_case.id IS NOT NULL OR workflow.has_case AND o.status<>'cancelled'),
        (5,'unavailable','other',NULL::timestamptz,NOT access.content_scope AND NOT workflow.has_case AND o.status='awaiting_inputs'),
        (10,'checkout_expired','other',o.checkout_expires_at,checkout.expired),
        (10,'payment','client',o.checkout_expires_at,payment.status='pending' AND checkout.eligible AND NOT checkout.expired),
        (10,'unavailable','other',NULL::timestamptz,checkout.eligible IS FALSE AND NOT checkout.expired),
        (20,'share_recording','client',NULL,commands.live AND commands.review_allowed AND o.service_type='human_review'
          AND o.human_review_work_started_at IS NULL AND review.order_id IS NULL
          AND (media.expires_at IS NULL OR media.expires_at<$4+make_interval(hours=>$12))),
        (21,'start_review','mentor',NULL,commands.live AND commands.review_allowed AND o.service_type='human_review'
          AND o.human_review_work_started_at IS NULL AND review.order_id IS NULL
          AND media.expires_at>=$4+make_interval(hours=>$12)),
        (20,'deliver_review','mentor',review.delivery_due_at,commands.live AND commands.review_allowed
          AND review.status='in_progress' AND media.expires_at>=$4+make_interval(hours=>$12)),
        (20,'reply_to_clarification','mentor',review.clarification_due_at,commands.live AND commands.review_allowed
          AND review.status='in_revision' AND media.expires_at>$4),
        (18,'unavailable','other',COALESCE(review.clarification_due_at,review.delivery_due_at),commands.live
          AND (review.status='in_progress' AND (media.expires_at IS NULL OR media.expires_at<$4+make_interval(hours=>$12))
            OR review.status='in_revision' AND (media.expires_at IS NULL OR media.expires_at<=$4)
            OR review.status IN ('in_progress','in_revision') AND NOT commands.review_allowed)),
        (20,'open_review','client',NULL,access.retained AND ($3='client' OR access.content_scope)
          AND o.status='awaiting_inputs' AND review.status='delivered'),
        (20,'respond_to_reschedule','both',reschedule.expires_at,commands.live AND reschedule.expires_at IS NOT NULL),
        (CASE WHEN workflow.has_case THEN -1 ELSE 20 END,'report_attendance','both',appointment.ends_at,workflow.active
          AND (NOT workflow.has_case OR lesson_case.reason='absence_reported' OR program_case.reason='absence_reported'
            OR active_case.reason='absence_reported' AND lesson_case.order_id IS NULL AND program_case.order_id IS NULL)
          AND (o.service_type='private_lesson' OR o.service_type=ANY($9::text[])) AND appointment.ends_at<=$4
          AND (CASE WHEN $3='client' THEN appointment.client_claim ELSE appointment.mentor_claim END) IS NULL),
        (26,'add_meeting_location','mentor',CASE WHEN appointment.starts_at>$4 THEN appointment.starts_at ELSE appointment.ends_at END,
          commands.live AND appointment.ends_at>$4 AND appointment.venue IS NULL),
        (31,'upcoming_meeting','both',CASE WHEN appointment.starts_at>$4 THEN appointment.starts_at ELSE appointment.ends_at END,
          commands.live AND appointment.ends_at>$4),
        (22,'publish_lesson_summary','mentor',NULL,commands.live AND lesson.client_claim='held' AND lesson.mentor_claim='held' AND lesson.delivered_at IS NULL),
        (22,'accept_lesson_summary','client',NULL,commands.live AND lesson.delivered_at IS NOT NULL AND lesson.accepted_at IS NULL),
        (19,'reply_to_check_in','mentor',reply.due_at,commands.live AND reply.due_at IS NOT NULL AND program.closes_at>$4),
        (23,'accept_program_final','client',NULL,commands.live AND program.final_version IS NOT NULL AND program.accepted_at IS NULL),
        (24,'publish_program_final','mentor',program.closes_at,commands.live AND program.final_version IS NULL
          AND program.activity_ends_at<=$4 AND program.closes_at>$4 AND plan.version IS NOT NULL
          AND practice.unfinished=0 AND meetings.held=program.meeting_count AND reply.due_at IS NULL),
        (30,'publish_program_plan','mentor',program.activity_ends_at,commands.live AND program.plan_version IS NULL AND program.activity_ends_at>$4),
        (30,'update_program_progress','client',practice.due_at,commands.live AND plan.version IS NOT NULL
          AND practice.open_items>0 AND program.activity_ends_at>$4),
        (33,'schedule_program_meeting','client',program.activity_ends_at,commands.live AND meetings.unscheduled>0 AND program.activity_ends_at>$4),
        (35,'program_ended','other',program.closes_at,commands.live AND program.final_version IS NULL AND program.closes_at<=$4)
      ) choices(priority,action,owner,due_at,admissible)
      WHERE access.own_role AND choices.admissible
      ORDER BY (choices.owner NOT IN ($3,'both','operation')),choices.priority,choices.due_at NULLS LAST,choices.action LIMIT 1
    ) attention ON true
    WHERE o.org_id=$1 AND o.${owner}=$2
      AND ($5='all' OR attention.state=$5 OR $11::boolean AND (
        attention.state='operation' OR attention.state='waiting' AND attention.due_at<$4
          AND attention.action NOT IN ('checkout_expired','program_ended')
      ))
      AND ($6='all' OR $6='undated' AND attention.action IS NOT NULL AND attention.due_at IS NULL
        OR $6='overdue' AND attention.due_at<$4
        OR $6='week' AND attention.due_at>=$4 AND attention.due_at<$4+interval '168 hours')
    ORDER BY ($11::boolean AND COALESCE(attention.state='operation',false)) DESC,
      CASE WHEN $5<>'all' OR $6<>'all' THEN attention.due_at END ASC NULLS LAST,o.created_at DESC,o.id
    LIMIT $7 OFFSET $8`, [
    input.orgId, input.userId, input.side, input.now, input.focus, input.deadline, input.limit, input.offset,
    input.enabledServices, input.scheduledServices, input.includeIssues ?? false,
    MARKETPLACE_CLARIFICATION_HOURS + MARKETPLACE_RESPONSE_HOURS,
  ]);
  return rows.map(row => ({
    orderId: row.id, serviceType: row.service_type,
    attention: row.action && row.state ? { action: row.action, state: row.state,
      dueAt: row.due_at?.toISOString() ?? null, overdue: row.overdue } : null,
  }));
}
