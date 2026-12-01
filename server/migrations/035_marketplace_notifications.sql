CREATE TABLE marketplace_notification_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL,
  recipient_id UUID NOT NULL,
  recipient_side TEXT NOT NULL CHECK(recipient_side IN ('client','mentor')),
  kind TEXT NOT NULL CHECK(kind IN (
    'message_received','proposal_received','proposal_selected','order_activated','order_cancelled',
    'human_review_delivered','human_review_clarification_requested','human_review_accepted',
    'lesson_reminder','lesson_summary_delivered','lesson_summary_accepted','program_meeting_reminder',
    'program_plan_published','program_check_in','program_check_in_reply','program_final_published','program_final_accepted'
  )),
  source_key TEXT NOT NULL CHECK(length(source_key) BETWEEN 1 AND 120),
  order_id UUID,
  proposal_id UUID REFERENCES marketplace_proposals(id),
  booking_id UUID,
  due_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  invalidated_at TIMESTAMPTZ,
  read_at TIMESTAMPTZ,
  UNIQUE(org_id,id),
  UNIQUE(org_id,recipient_id,kind,source_key),
  FOREIGN KEY(recipient_id,org_id) REFERENCES users(id,org_id),
  FOREIGN KEY(order_id,org_id) REFERENCES marketplace_orders(id,org_id),
  FOREIGN KEY(booking_id,org_id,order_id) REFERENCES marketplace_bookings(id,org_id,order_id),
  CHECK(num_nonnulls(order_id,proposal_id)=1),
  CHECK((booking_id IS NOT NULL)=(kind IN ('lesson_reminder','program_meeting_reminder')))
);
CREATE INDEX marketplace_notification_inbox ON marketplace_notification_events(org_id,recipient_id,recipient_side,due_at DESC,id DESC);
CREATE INDEX marketplace_notification_order ON marketplace_notification_events(order_id) WHERE order_id IS NOT NULL;
CREATE INDEX marketplace_notification_proposal ON marketplace_notification_events(proposal_id) WHERE proposal_id IS NOT NULL;
CREATE INDEX marketplace_notification_booking ON marketplace_notification_events(booking_id) WHERE booking_id IS NOT NULL;

-- The event is the in-app copy. Its one mailbox delivery uses the same stable identifier.
CREATE TABLE marketplace_notification_deliveries (
  org_id UUID NOT NULL,
  event_id UUID NOT NULL,
  state TEXT NOT NULL DEFAULT 'queued' CHECK(state IN ('queued','leased','delivered','discarded','failed','retired')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts BETWEEN 0 AND 4),
  available_at TIMESTAMPTZ NOT NULL,
  lease_token UUID,
  lease_until TIMESTAMPTZ,
  PRIMARY KEY(org_id,event_id),
  FOREIGN KEY(org_id,event_id) REFERENCES marketplace_notification_events(org_id,id) ON DELETE CASCADE,
  CHECK(num_nonnulls(lease_token,lease_until)=CASE WHEN state='leased' THEN 2 ELSE 0 END)
);
CREATE INDEX marketplace_notification_dispatch ON marketplace_notification_deliveries(available_at,event_id)
  WHERE state IN ('queued','leased');
CREATE INDEX marketplace_notification_retirement ON marketplace_notification_deliveries(available_at,event_id)
  WHERE state='delivered';

CREATE TABLE marketplace_notification_preferences (
  org_id UUID NOT NULL,
  user_id UUID NOT NULL,
  optional_reminders BOOLEAN NOT NULL,
  PRIMARY KEY(org_id,user_id),
  FOREIGN KEY(user_id,org_id) REFERENCES users(id,org_id)
);

CREATE FUNCTION marketplace_publish_notification(
  target_org UUID, recipient UUID, side TEXT, event_kind TEXT, event_key TEXT,
  target_order UUID, target_proposal UUID, target_booking UUID, occurred_at TIMESTAMPTZ, scheduled_at TIMESTAMPTZ
) RETURNS VOID LANGUAGE SQL AS $$
  WITH inserted AS (
    INSERT INTO marketplace_notification_events
      (org_id,recipient_id,recipient_side,kind,source_key,order_id,proposal_id,booking_id,created_at,due_at)
    SELECT target_org,recipient,side,event_kind,event_key,target_order,target_proposal,target_booking,occurred_at,scheduled_at
    WHERE EXISTS (
      SELECT 1 FROM marketplace_orders o WHERE o.org_id=target_org AND o.id=target_order
        AND recipient=CASE side WHEN 'client' THEN o.client_id ELSE o.mentor_id END
      UNION ALL
      SELECT 1 FROM marketplace_proposals p WHERE p.org_id=target_org AND p.id=target_proposal
        AND recipient=CASE side WHEN 'client' THEN p.client_id ELSE p.mentor_id END
    )
    ON CONFLICT (org_id,recipient_id,kind,source_key) DO NOTHING
    RETURNING org_id,id,due_at
  )
  INSERT INTO marketplace_notification_deliveries(org_id,event_id,available_at)
  SELECT org_id,id,due_at FROM inserted
$$;

-- Scope is derived from the exact order or proposal, never from a pair search.
-- The same authorization and deadline feed in-app reads and final mailbox delivery.
CREATE VIEW marketplace_notification_context AS
SELECT n.*, participants.client_id, participants.mentor_id,
  CASE WHEN n.booking_id IS NOT NULL THEN LEAST(o.content_expires_at,b.starts_at)
    ELSE COALESCE(o.content_expires_at,r.created_at+interval '365 days') END AS expires_at,
  n.invalidated_at IS NULL AND g.kind='matraca' AND g.status='active' AND g.privacy_erasure_started_at IS NULL
    AND customer.status='active' AND customer.archived_at IS NULL AND customer.privacy_erasure_started_at IS NULL
    AND 'student'=ANY(customer.roles) AND mentor.status='active' AND mentor.archived_at IS NULL
    AND mentor.privacy_erasure_started_at IS NULL AND 'mentor'=ANY(mentor.roles)
    AND application.status='approved' AND profile.published IS NOT NULL
    AND n.recipient_id=CASE n.recipient_side WHEN 'client' THEN customer.id ELSE mentor.id END
    AND (o.id IS NULL OR o.source_removed_at IS NULL)
    AND (n.booking_id IS NULL OR (b.status='confirmed' AND o.status='awaiting_inputs'
      AND NOT EXISTS (SELECT 1 FROM marketplace_program_cases c WHERE (c.org_id,c.order_id)=(n.org_id,n.order_id))))
    AND NOT EXISTS (
      SELECT 1 FROM marketplace_blocks block WHERE block.org_id=n.org_id AND block.active
        AND ((block.blocker_id,block.blocked_id)=(customer.id,mentor.id)
          OR (block.blocker_id,block.blocked_id)=(mentor.id,customer.id))
    ) AS eligible
FROM marketplace_notification_events n
LEFT JOIN marketplace_orders o ON (o.org_id,o.id)=(n.org_id,n.order_id)
LEFT JOIN marketplace_proposals p ON (p.org_id,p.id)=(n.org_id,n.proposal_id)
LEFT JOIN marketplace_requests r ON (r.org_id,r.id)=(p.org_id,p.request_id)
LEFT JOIN marketplace_bookings b ON (b.org_id,b.order_id,b.id)=(n.org_id,n.order_id,n.booking_id)
CROSS JOIN LATERAL (
  SELECT COALESCE(o.client_id,p.client_id) AS client_id,COALESCE(o.mentor_id,p.mentor_id) AS mentor_id
) participants
JOIN orgs g ON g.id=n.org_id
JOIN users customer ON (customer.org_id,customer.id)=(n.org_id,participants.client_id)
JOIN users mentor ON (mentor.org_id,mentor.id)=(n.org_id,participants.mentor_id)
LEFT JOIN mentor_applications application ON (application.org_id,application.user_id)=(n.org_id,mentor.id)
LEFT JOIN mentor_profiles profile ON (profile.org_id,profile.user_id)=(n.org_id,mentor.id);

-- Reuse AV11 and AV12 facts without storing the original documents or messages.
CREATE FUNCTION marketplace_notification_from_service_outbox() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE p marketplace_orders%ROWTYPE; notice_kind TEXT; notice_booking UUID; due TIMESTAMPTZ;
BEGIN
  IF TG_OP='UPDATE' THEN
    UPDATE marketplace_notification_events SET invalidated_at=NEW.invalidated_at
    WHERE org_id=NEW.org_id AND kind='lesson_reminder' AND source_key=NEW.id::TEXT AND invalidated_at IS NULL;
    RETURN NEW;
  END IF;
  SELECT * INTO p FROM marketplace_orders WHERE (org_id,id)=(NEW.org_id,NEW.order_id);
  IF TG_TABLE_NAME='marketplace_human_review_outbox' THEN
    notice_kind := 'human_review_' || NEW.kind;
    due := NEW.created_at;
  ELSE
    notice_kind := 'lesson_' || NEW.kind;
    IF NEW.kind='reminder' THEN notice_booking := NEW.booking_id; END IF;
    due := NEW.due_at;
  END IF;
  PERFORM marketplace_publish_notification(NEW.org_id,NEW.recipient_id,
    CASE WHEN NEW.recipient_id=p.client_id THEN 'client' ELSE 'mentor' END,
    notice_kind,NEW.id::TEXT,NEW.order_id,NULL,notice_booking,NEW.created_at,due);
  RETURN NEW;
END;
$$;
CREATE TRIGGER marketplace_notify_human_review AFTER INSERT ON marketplace_human_review_outbox
  FOR EACH ROW EXECUTE FUNCTION marketplace_notification_from_service_outbox();
CREATE TRIGGER marketplace_notify_lesson AFTER INSERT ON marketplace_private_lesson_outbox
  FOR EACH ROW EXECUTE FUNCTION marketplace_notification_from_service_outbox();
CREATE TRIGGER marketplace_notify_lesson_invalidated AFTER UPDATE OF invalidated_at ON marketplace_private_lesson_outbox
  FOR EACH ROW WHEN(OLD.invalidated_at IS NULL AND NEW.invalidated_at IS NOT NULL)
  EXECUTE FUNCTION marketplace_notification_from_service_outbox();

CREATE FUNCTION marketplace_notification_from_program() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE p marketplace_development_programs%ROWTYPE; notice_kind TEXT; side TEXT; ref TEXT; occurred TIMESTAMPTZ;
BEGIN
  SELECT * INTO p FROM marketplace_development_programs WHERE (org_id,order_id)=(NEW.org_id,NEW.order_id);
  CASE TG_TABLE_NAME
    WHEN 'marketplace_program_plan_versions' THEN
      notice_kind := 'program_plan_published'; side := 'client'; ref := NEW.version; occurred := NEW.published_at;
    WHEN 'marketplace_program_check_ins' THEN
      ref := NEW.id;
      IF TG_OP='INSERT' THEN
        notice_kind := 'program_check_in'; side := 'mentor'; occurred := NEW.submitted_at;
      ELSE
        notice_kind := 'program_check_in_reply'; side := 'client'; occurred := NEW.replied_at;
      END IF;
    WHEN 'marketplace_program_final_deliveries' THEN
      notice_kind := 'program_final_published'; side := 'client'; ref := NEW.version; occurred := NEW.delivered_at;
    WHEN 'marketplace_development_programs' THEN
      notice_kind := 'program_final_accepted'; side := 'mentor'; ref := NEW.final_version; occurred := NEW.accepted_at;
  END CASE;
  PERFORM marketplace_publish_notification(NEW.org_id,CASE side WHEN 'client' THEN p.client_id ELSE p.mentor_id END,
    side,notice_kind,NEW.order_id || ':' || ref,NEW.order_id,NULL,NULL,occurred,occurred);
  RETURN NEW;
END;
$$;
CREATE TRIGGER marketplace_notify_program_plan AFTER INSERT ON marketplace_program_plan_versions
  FOR EACH ROW EXECUTE FUNCTION marketplace_notification_from_program();
CREATE TRIGGER marketplace_notify_program_check_in AFTER INSERT ON marketplace_program_check_ins
  FOR EACH ROW EXECUTE FUNCTION marketplace_notification_from_program();
CREATE TRIGGER marketplace_notify_program_reply AFTER UPDATE OF replied_at ON marketplace_program_check_ins
  FOR EACH ROW WHEN(OLD.replied_at IS NULL AND NEW.replied_at IS NOT NULL)
  EXECUTE FUNCTION marketplace_notification_from_program();
CREATE TRIGGER marketplace_notify_program_final AFTER INSERT ON marketplace_program_final_deliveries
  FOR EACH ROW EXECUTE FUNCTION marketplace_notification_from_program();
CREATE TRIGGER marketplace_notify_program_acceptance AFTER UPDATE OF accepted_at ON marketplace_development_programs
  FOR EACH ROW WHEN(OLD.accepted_at IS NULL AND NEW.accepted_at IS NOT NULL)
  EXECUTE FUNCTION marketplace_notification_from_program();

CREATE FUNCTION marketplace_notification_from_booking() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE due TIMESTAMPTZ;
BEGIN
  IF NEW.status='confirmed' THEN
    IF EXISTS (SELECT 1 FROM marketplace_orders WHERE (org_id,id)=(NEW.org_id,NEW.order_id)
      AND service_type='development_mentoring') THEN
      due := GREATEST(NEW.confirmed_at,NEW.starts_at-interval '24 hours');
      PERFORM marketplace_publish_notification(NEW.org_id,NEW.client_id,'client','program_meeting_reminder',
        NEW.id::TEXT,NEW.order_id,NULL,NEW.id,NEW.confirmed_at,due);
      PERFORM marketplace_publish_notification(NEW.org_id,NEW.mentor_id,'mentor','program_meeting_reminder',
        NEW.id::TEXT,NEW.order_id,NULL,NEW.id,NEW.confirmed_at,due);
    END IF;
  ELSIF TG_OP='UPDATE' AND OLD.status='confirmed' THEN
    UPDATE marketplace_notification_events SET invalidated_at=NEW.ended_at
    WHERE org_id=NEW.org_id AND booking_id=NEW.id AND invalidated_at IS NULL;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER marketplace_notify_booking_insert AFTER INSERT ON marketplace_bookings
  FOR EACH ROW WHEN(NEW.status='confirmed') EXECUTE FUNCTION marketplace_notification_from_booking();
CREATE TRIGGER marketplace_notify_booking_transition AFTER UPDATE OF status ON marketplace_bookings
  FOR EACH ROW WHEN(OLD.status IS DISTINCT FROM NEW.status) EXECUTE FUNCTION marketplace_notification_from_booking();

CREATE FUNCTION marketplace_notification_from_commerce() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE p marketplace_orders%ROWTYPE; notice_kind TEXT; other_id UUID; other_side TEXT;
BEGIN
  CASE TG_TABLE_NAME
    WHEN 'marketplace_proposal_versions' THEN
      PERFORM marketplace_publish_notification(NEW.org_id,NEW.client_id,'client','proposal_received',
        NEW.proposal_id || ':' || NEW.version, NULL,NEW.proposal_id,NULL,NEW.created_at,NEW.created_at);
    WHEN 'marketplace_selections' THEN
      IF NEW.status='reserved' THEN
        PERFORM marketplace_publish_notification(NEW.org_id,NEW.mentor_id,'mentor','proposal_selected',
          NEW.id::TEXT,NULL,NEW.proposal_id,NULL,NEW.created_at,NEW.created_at);
      END IF;
    WHEN 'marketplace_messages' THEN
      IF TG_OP='UPDATE' THEN
        UPDATE marketplace_notification_events SET invalidated_at=COALESCE(NEW.hidden_at,NEW.body_removed_at)
        WHERE org_id=NEW.org_id AND kind='message_received' AND source_key=NEW.id::TEXT AND invalidated_at IS NULL;
      ELSE
        other_side := CASE WHEN NEW.sender_id=NEW.mentor_id THEN 'client' ELSE 'mentor' END;
        other_id := CASE other_side WHEN 'client' THEN NEW.client_id ELSE NEW.mentor_id END;
        PERFORM marketplace_publish_notification(NEW.org_id,other_id,other_side,'message_received',
          NEW.id::TEXT,NULL,NEW.proposal_id,NULL,NEW.created_at,NEW.created_at);
      END IF;
    WHEN 'marketplace_order_events' THEN
      SELECT * INTO p FROM marketplace_orders WHERE (org_id,id)=(NEW.org_id,NEW.order_id);
      notice_kind := 'order_' || NEW.kind;
      PERFORM marketplace_publish_notification(NEW.org_id,p.client_id,'client',notice_kind,
        NEW.id::TEXT,NEW.order_id,NULL,NULL,NEW.created_at,NEW.created_at);
      IF p.contracted_at IS NOT NULL THEN
        PERFORM marketplace_publish_notification(NEW.org_id,p.mentor_id,'mentor',notice_kind,
          NEW.id::TEXT,NEW.order_id,NULL,NULL,NEW.created_at,NEW.created_at);
      END IF;
  END CASE;
  RETURN NEW;
END;
$$;
CREATE TRIGGER marketplace_notify_proposal AFTER INSERT ON marketplace_proposal_versions
  FOR EACH ROW EXECUTE FUNCTION marketplace_notification_from_commerce();
CREATE TRIGGER marketplace_notify_selection AFTER INSERT ON marketplace_selections
  FOR EACH ROW EXECUTE FUNCTION marketplace_notification_from_commerce();
CREATE TRIGGER marketplace_notify_proposal_message AFTER INSERT ON marketplace_messages
  FOR EACH ROW EXECUTE FUNCTION marketplace_notification_from_commerce();
CREATE TRIGGER marketplace_notify_proposal_message_hidden AFTER UPDATE OF hidden_at,body_removed_at ON marketplace_messages
  FOR EACH ROW WHEN(NEW.hidden_at IS NOT NULL OR NEW.body_removed_at IS NOT NULL)
  EXECUTE FUNCTION marketplace_notification_from_commerce();
CREATE TRIGGER marketplace_notify_order AFTER INSERT ON marketplace_order_events
  FOR EACH ROW WHEN(NEW.kind IN ('activated','cancelled') AND NEW.reason_code IS DISTINCT FROM 'privacy_removed')
  EXECUTE FUNCTION marketplace_notification_from_commerce();

DO $$
BEGIN
  PERFORM marketplace_publish_notification(outbox.org_id,outbox.recipient_id,
    CASE WHEN outbox.recipient_id=o.client_id THEN 'client' ELSE 'mentor' END,'human_review_' || outbox.kind,
    outbox.id::TEXT,outbox.order_id,NULL,NULL,outbox.created_at,outbox.created_at)
  FROM marketplace_human_review_outbox outbox JOIN marketplace_orders o ON (o.org_id,o.id)=(outbox.org_id,outbox.order_id)
  WHERE o.source_removed_at IS NULL AND o.content_expires_at>clock_timestamp();

  PERFORM marketplace_publish_notification(outbox.org_id,outbox.recipient_id,
    CASE WHEN outbox.recipient_id=o.client_id THEN 'client' ELSE 'mentor' END,'lesson_' || outbox.kind,
    outbox.id::TEXT,outbox.order_id,NULL,CASE WHEN outbox.kind='reminder' THEN outbox.booking_id END,
    outbox.created_at,outbox.due_at)
  FROM marketplace_private_lesson_outbox outbox JOIN marketplace_orders o ON (o.org_id,o.id)=(outbox.org_id,outbox.order_id)
  JOIN marketplace_bookings b ON (b.org_id,b.order_id,b.id)=(outbox.org_id,outbox.order_id,outbox.booking_id)
  WHERE o.source_removed_at IS NULL AND o.content_expires_at>clock_timestamp()
    AND (outbox.kind<>'reminder' OR (outbox.invalidated_at IS NULL AND b.status='confirmed' AND b.starts_at>clock_timestamp()));

  PERFORM marketplace_publish_notification(b.org_id,recipient.id,recipient.side,'program_meeting_reminder',
    b.id::TEXT,b.order_id,NULL,b.id,b.confirmed_at,GREATEST(b.confirmed_at,b.starts_at-interval '24 hours'))
  FROM marketplace_bookings b JOIN marketplace_orders o ON (o.org_id,o.id)=(b.org_id,b.order_id)
  CROSS JOIN LATERAL (VALUES (b.client_id,'client'),(b.mentor_id,'mentor')) recipient(id,side)
  WHERE o.service_type='development_mentoring' AND o.source_removed_at IS NULL AND o.content_expires_at>clock_timestamp()
    AND b.status='confirmed' AND b.starts_at>clock_timestamp();
END;
$$;
