CREATE TABLE marketplace_service_cases (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(), org_id UUID NOT NULL, order_id UUID NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK(status IN('open','resolved')),
  revision INTEGER NOT NULL DEFAULT 1 CHECK(revision>0),
  reason TEXT NOT NULL CHECK(reason IN('cancellation_requested','quality_disputed','absence_reported','late_delivery',
    'attendance_disputed','material_unavailable','mentor_suspended','privacy_removed')),
  opened_at TIMESTAMPTZ NOT NULL, resolved_at TIMESTAMPTZ, full_refund_protected BOOLEAN NOT NULL DEFAULT false,
  UNIQUE(id,org_id,order_id), FOREIGN KEY(order_id,org_id) REFERENCES marketplace_orders(id,org_id),
  CHECK((status='open' AND resolved_at IS NULL) OR (status='resolved' AND resolved_at IS NOT NULL AND resolved_at>=opened_at))
);
CREATE UNIQUE INDEX marketplace_one_open_service_case ON marketplace_service_cases(org_id,order_id) WHERE status='open';
CREATE INDEX marketplace_service_cases_queue ON marketplace_service_cases(status,opened_at,id);
CREATE INDEX marketplace_service_cases_history ON marketplace_service_cases(org_id,order_id,opened_at DESC,id);

CREATE TABLE marketplace_service_case_facts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(), org_id UUID NOT NULL, order_id UUID NOT NULL, case_id UUID NOT NULL,
  reason TEXT NOT NULL CHECK(reason IN('cancellation_requested','quality_disputed','absence_reported','late_delivery',
    'attendance_disputed','material_unavailable','mentor_suspended','privacy_removed')),
  source_key TEXT NOT NULL CHECK(length(source_key) BETWEEN 1 AND 160),
  side TEXT NOT NULL CHECK(side IN('client','mentor','operator','system')),
  meeting_number INTEGER CHECK(meeting_number BETWEEN 1 AND 24), booking_id UUID,
  observed_at TIMESTAMPTZ NOT NULL,
  UNIQUE(org_id,order_id,source_key),
  FOREIGN KEY(case_id,org_id,order_id) REFERENCES marketplace_service_cases(id,org_id,order_id),
  CHECK(booking_id IS NULL OR meeting_number IS NOT NULL)
);
CREATE INDEX marketplace_service_case_facts_history ON marketplace_service_case_facts(org_id,order_id,case_id,observed_at,id);

CREATE TABLE marketplace_service_case_narratives (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(), org_id UUID NOT NULL, order_id UUID NOT NULL, case_id UUID NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN('opening','response','decision')),
  side TEXT NOT NULL CHECK(side IN('client','mentor','operator')),
  text TEXT NOT NULL CHECK(length(btrim(text)) BETWEEN 1 AND 2000),
  created_at TIMESTAMPTZ NOT NULL,
  FOREIGN KEY(case_id,org_id,order_id) REFERENCES marketplace_service_cases(id,org_id,order_id),
  CHECK((kind='decision')=(side='operator'))
);
CREATE INDEX marketplace_service_case_narratives_history ON marketplace_service_case_narratives(org_id,order_id,case_id,created_at,id);

CREATE TABLE marketplace_service_case_decisions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(), org_id UUID NOT NULL, order_id UUID NOT NULL, case_id UUID NOT NULL UNIQUE,
  action TEXT NOT NULL CHECK(action IN('close_without_refund','refund')),
  reason_code TEXT NOT NULL DEFAULT 'service_records' CHECK(reason_code IN('service_records','participant_agreement','retained_receipt')),
  actor_side TEXT NOT NULL DEFAULT 'operator' CHECK(actor_side IN('operator','client')),
  release_payout BOOLEAN NOT NULL, policy_version TEXT NOT NULL CHECK(length(policy_version) BETWEEN 1 AND 100),
  requested_gross_cents INTEGER CHECK(requested_gross_cents BETWEEN 1 AND 100000000), refund_remaining BOOLEAN NOT NULL,
  balance_before_cents INTEGER NOT NULL CHECK(balance_before_cents>=0),
  actor_org_id UUID NOT NULL, actor_user_id UUID NOT NULL, decided_at TIMESTAMPTZ NOT NULL,
  UNIQUE(id,case_id,org_id,order_id),
  FOREIGN KEY(case_id,org_id,order_id) REFERENCES marketplace_service_cases(id,org_id,order_id),
  FOREIGN KEY(actor_user_id,actor_org_id) REFERENCES users(id,org_id),
  CHECK((action='close_without_refund' AND requested_gross_cents IS NULL AND NOT refund_remaining)
    OR (action='refund' AND (requested_gross_cents IS NOT NULL)<>refund_remaining)),
  CHECK(NOT refund_remaining OR NOT release_payout),
  CHECK(actor_side='operator' OR (action='refund' AND refund_remaining))
);

ALTER TABLE marketplace_payment_events ADD CONSTRAINT marketplace_payment_case_decision
  FOREIGN KEY(event_id,case_id,org_id,order_id) REFERENCES marketplace_service_case_decisions(id,case_id,org_id,order_id)
  DEFERRABLE INITIALLY DEFERRED;

CREATE TABLE marketplace_service_case_commands (
  org_id UUID NOT NULL, order_id UUID NOT NULL, case_id UUID NOT NULL,
  actor_org_id UUID NOT NULL, actor_user_id UUID NOT NULL, client_key UUID NOT NULL,
  action TEXT NOT NULL CHECK(action IN('open','respond','decide')),
  fingerprint TEXT NOT NULL CHECK(fingerprint~'^[a-f0-9]{64}$'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(org_id,order_id,actor_org_id,actor_user_id,client_key),
  FOREIGN KEY(case_id,org_id,order_id) REFERENCES marketplace_service_cases(id,org_id,order_id),
  FOREIGN KEY(actor_user_id,actor_org_id) REFERENCES users(id,org_id)
);

CREATE TABLE marketplace_service_case_access_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(), org_id UUID NOT NULL, order_id UUID NOT NULL, case_id UUID NOT NULL,
  actor_org_id UUID NOT NULL, actor_user_id UUID NOT NULL, bucket TIMESTAMPTZ NOT NULL,
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(case_id,actor_org_id,actor_user_id,bucket),
  FOREIGN KEY(case_id,org_id,order_id) REFERENCES marketplace_service_cases(id,org_id,order_id),
  FOREIGN KEY(actor_user_id,actor_org_id) REFERENCES users(id,org_id)
);
CREATE INDEX marketplace_service_case_access_expiry ON marketplace_service_case_access_events(occurred_at);

CREATE FUNCTION preserve_marketplace_service_case() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' THEN RAISE EXCEPTION 'Caso financeiro preservado' USING ERRCODE='23514'; END IF;
  IF (NEW.id,NEW.org_id,NEW.order_id,NEW.opened_at) IS DISTINCT FROM (OLD.id,OLD.org_id,OLD.order_id,OLD.opened_at)
    OR OLD.status<>'open' OR NEW.revision<>OLD.revision+1 OR (OLD.full_refund_protected AND NOT NEW.full_refund_protected)
    OR (NEW.reason<>OLD.reason AND NOT(OLD.reason='absence_reported' AND NEW.reason='attendance_disputed' AND NEW.status='open')) THEN
    RAISE EXCEPTION 'Identidade e revisão do caso protegidas' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER marketplace_service_case_guard BEFORE UPDATE OR DELETE ON marketplace_service_cases
  FOR EACH ROW EXECUTE FUNCTION preserve_marketplace_service_case();
CREATE TRIGGER marketplace_service_case_fact_guard BEFORE UPDATE OR DELETE ON marketplace_service_case_facts
  FOR EACH ROW EXECUTE FUNCTION preserve_marketplace_financial_fact();
CREATE TRIGGER marketplace_service_case_decision_guard BEFORE UPDATE OR DELETE ON marketplace_service_case_decisions
  FOR EACH ROW EXECUTE FUNCTION preserve_marketplace_financial_fact();
CREATE TRIGGER marketplace_service_case_command_guard BEFORE UPDATE OR DELETE ON marketplace_service_case_commands
  FOR EACH ROW EXECUTE FUNCTION preserve_marketplace_financial_fact();
CREATE TRIGGER marketplace_service_case_narrative_guard BEFORE UPDATE OR DELETE ON marketplace_service_case_narratives
  FOR EACH ROW EXECUTE FUNCTION preserve_marketplace_material_history();
CREATE TRIGGER marketplace_service_case_access_guard BEFORE UPDATE OR DELETE ON marketplace_service_case_access_events
  FOR EACH ROW EXECUTE FUNCTION preserve_marketplace_material_history();

-- Financial effects and the corresponding adjudication become visible together.
CREATE FUNCTION validate_marketplace_service_case_decision() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE target UUID; current_status TEXT; decision UUID; decision_action TEXT;
BEGIN
  IF TG_TABLE_NAME='marketplace_service_cases' THEN target:=NEW.id; ELSE target:=NEW.case_id; END IF;
  SELECT c.status,d.id,d.action INTO current_status,decision,decision_action
  FROM marketplace_service_cases c LEFT JOIN marketplace_service_case_decisions d
    ON (d.org_id,d.order_id,d.case_id)=(c.org_id,c.order_id,c.id)
  WHERE (c.org_id,c.order_id,c.id)=(NEW.org_id,NEW.order_id,target);
  IF (current_status='resolved') IS DISTINCT FROM (decision IS NOT NULL)
    OR (decision_action='refund' AND NOT EXISTS(SELECT 1 FROM marketplace_payment_events e
      WHERE (e.org_id,e.order_id,e.case_id,e.event_id)=(NEW.org_id,NEW.order_id,target,decision) AND e.action='case_refund')) THEN
    RAISE EXCEPTION 'A decisão e seu efeito financeiro devem acompanhar o encerramento do caso' USING ERRCODE='23514';
  END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER marketplace_service_case_resolution_fact AFTER INSERT OR UPDATE ON marketplace_service_cases
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION validate_marketplace_service_case_decision();
CREATE CONSTRAINT TRIGGER marketplace_service_case_decision_fact AFTER INSERT ON marketplace_service_case_decisions
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION validate_marketplace_service_case_decision();

-- The exact order serializes case openings, financial adjudication and payout.
CREATE FUNCTION marketplace_observe_service_case(
  target_org UUID,target_order UUID,reason_code TEXT,source TEXT,actor_side TEXT,at_time TIMESTAMPTZ,
  meeting INTEGER DEFAULT NULL,booking UUID DEFAULT NULL,refund_protected BOOLEAN DEFAULT false
) RETURNS UUID LANGUAGE plpgsql AS $$
DECLARE active_case UUID;
BEGIN
  PERFORM 1 FROM marketplace_orders WHERE org_id=target_org AND id=target_order AND contracted_at IS NOT NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT case_id INTO active_case FROM marketplace_service_case_facts
    WHERE org_id=target_org AND order_id=target_order AND source_key=source;
  IF FOUND THEN RETURN active_case; END IF;
  SELECT id INTO active_case FROM marketplace_service_cases WHERE org_id=target_org AND order_id=target_order AND status='open';
  IF NOT FOUND THEN
    INSERT INTO marketplace_service_cases(org_id,order_id,reason,opened_at,full_refund_protected)
      VALUES(target_org,target_order,reason_code,at_time,refund_protected) RETURNING id INTO active_case;
  ELSE
    UPDATE marketplace_service_cases SET revision=revision+1,full_refund_protected=full_refund_protected OR refund_protected,
      reason=CASE WHEN reason='absence_reported' AND reason_code='attendance_disputed' THEN reason_code ELSE reason END
      WHERE id=active_case AND org_id=target_org AND order_id=target_order;
  END IF;
  INSERT INTO marketplace_service_case_facts(org_id,order_id,case_id,reason,source_key,side,meeting_number,booking_id,observed_at)
    VALUES(target_org,target_order,active_case,reason_code,source,actor_side,meeting,booking,at_time);
  RETURN active_case;
END;
$$;

-- Existing service markers remain the provenance for past intent and attendance, including after privacy erasure.
CREATE FUNCTION mirror_marketplace_review_case() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE actor_side TEXT;
BEGIN
  IF NEW.kind<>'cancellation_requested' THEN RETURN NEW; END IF;
  SELECT CASE WHEN NEW.actor_user_id IS NULL THEN 'system' WHEN NEW.actor_user_id=o.client_id THEN 'client'
    WHEN NEW.actor_user_id=o.mentor_id THEN 'mentor' ELSE 'operator' END INTO actor_side
    FROM marketplace_orders o WHERE o.org_id=NEW.org_id AND o.id=NEW.order_id;
  PERFORM marketplace_observe_service_case(NEW.org_id,NEW.order_id,
    CASE WHEN NEW.reason_code IN('material_unavailable','privacy_removed') THEN NEW.reason_code ELSE 'cancellation_requested' END,
    'review_handoff',actor_side,NEW.created_at);
  RETURN NEW;
END;
$$;
CREATE TRIGGER marketplace_review_service_case AFTER INSERT ON marketplace_order_events FOR EACH ROW EXECUTE FUNCTION mirror_marketplace_review_case();

CREATE FUNCTION mirror_marketplace_meeting_case() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE source TEXT; reason_code TEXT; actor_side TEXT; at_time TIMESTAMPTZ; meeting INTEGER; booking UUID;
BEGIN
  source:=CASE WHEN TG_TABLE_NAME='marketplace_private_lesson_cases' THEN 'lesson_handoff' ELSE 'program_handoff' END;
  actor_side:=NEW.reported_by;
  IF TG_OP='UPDATE' THEN
    IF OLD.disputed_at IS NOT NULL OR NEW.disputed_at IS NULL THEN RETURN NEW; END IF;
    reason_code:='attendance_disputed'; at_time:=NEW.disputed_at; source:=source||':disputed';
    actor_side:=CASE NEW.reported_by WHEN 'client' THEN 'mentor' WHEN 'mentor' THEN 'client' ELSE NEW.reported_by END;
  ELSE
    reason_code:=CASE WHEN NEW.reason='late_cancellation' THEN 'cancellation_requested' ELSE NEW.reason END;
    at_time:=NEW.opened_at;
  END IF;
  IF TG_TABLE_NAME='marketplace_private_lesson_cases' THEN
    meeting:=1;
    SELECT booking_id INTO booking FROM marketplace_private_lessons WHERE org_id=NEW.org_id AND order_id=NEW.order_id;
  ELSE
    meeting:=NEW.meeting_number;
    SELECT booking_id INTO booking FROM marketplace_program_meetings
      WHERE org_id=NEW.org_id AND order_id=NEW.order_id AND meeting_number=meeting;
  END IF;
  PERFORM marketplace_observe_service_case(NEW.org_id,NEW.order_id,reason_code,source,actor_side,at_time,meeting,booking);
  RETURN NEW;
END;
$$;
CREATE TRIGGER marketplace_lesson_service_case AFTER INSERT OR UPDATE ON marketplace_private_lesson_cases
  FOR EACH ROW EXECUTE FUNCTION mirror_marketplace_meeting_case();
CREATE TRIGGER marketplace_program_service_case AFTER INSERT OR UPDATE ON marketplace_program_cases
  FOR EACH ROW EXECUTE FUNCTION mirror_marketplace_meeting_case();

SELECT marketplace_observe_service_case(o.org_id,o.id,
  CASE WHEN o.human_review_cancellation_reason IN('privacy_removed','material_unavailable')
    THEN o.human_review_cancellation_reason ELSE 'cancellation_requested' END,
  'review_handoff',CASE WHEN e.actor_user_id=o.client_id THEN 'client' WHEN e.actor_user_id=o.mentor_id THEN 'mentor'
    WHEN e.actor_user_id IS NULL THEN 'system' ELSE 'operator' END, o.human_review_cancellation_pending_at)
FROM marketplace_orders o LEFT JOIN LATERAL (
  SELECT actor_user_id FROM marketplace_order_events
  WHERE org_id=o.org_id AND order_id=o.id AND kind='cancellation_requested' ORDER BY order_revision LIMIT 1
) e ON true
WHERE o.status='awaiting_inputs' AND o.human_review_cancellation_pending_at IS NOT NULL;

SELECT marketplace_observe_service_case(c.org_id,c.order_id,
  CASE WHEN c.reason='late_cancellation' THEN 'cancellation_requested' ELSE c.reason END,
  'lesson_handoff',c.reported_by,c.opened_at,1,lesson.booking_id)
FROM marketplace_private_lesson_cases c JOIN marketplace_orders o ON (o.org_id,o.id)=(c.org_id,c.order_id)
LEFT JOIN marketplace_private_lessons lesson ON(lesson.org_id,lesson.order_id)=(c.org_id,c.order_id)
WHERE o.status='awaiting_inputs';
SELECT marketplace_observe_service_case(c.org_id,c.order_id,'attendance_disputed',
  'lesson_handoff:disputed',CASE c.reported_by WHEN 'client' THEN 'mentor' WHEN 'mentor' THEN 'client' ELSE c.reported_by END,
  c.disputed_at,1,lesson.booking_id)
FROM marketplace_private_lesson_cases c JOIN marketplace_orders o ON (o.org_id,o.id)=(c.org_id,c.order_id)
LEFT JOIN marketplace_private_lessons lesson ON(lesson.org_id,lesson.order_id)=(c.org_id,c.order_id)
WHERE o.status='awaiting_inputs' AND c.disputed_at IS NOT NULL;

SELECT marketplace_observe_service_case(c.org_id,c.order_id,c.reason,'program_handoff',c.reported_by,c.opened_at,
  c.meeting_number,meeting.booking_id)
FROM marketplace_program_cases c JOIN marketplace_orders o ON (o.org_id,o.id)=(c.org_id,c.order_id)
LEFT JOIN marketplace_program_meetings meeting ON(meeting.org_id,meeting.order_id,meeting.meeting_number)=(c.org_id,c.order_id,c.meeting_number)
WHERE o.status='awaiting_inputs';
SELECT marketplace_observe_service_case(c.org_id,c.order_id,'attendance_disputed','program_handoff:disputed',
  CASE c.reported_by WHEN 'client' THEN 'mentor' WHEN 'mentor' THEN 'client' ELSE c.reported_by END,
  c.disputed_at,c.meeting_number,meeting.booking_id)
FROM marketplace_program_cases c JOIN marketplace_orders o ON (o.org_id,o.id)=(c.org_id,c.order_id)
LEFT JOIN marketplace_program_meetings meeting ON(meeting.org_id,meeting.order_id,meeting.meeting_number)=(c.org_id,c.order_id,c.meeting_number)
WHERE o.status='awaiting_inputs' AND c.disputed_at IS NOT NULL;
