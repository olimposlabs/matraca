ALTER TABLE client_onboarding ADD COLUMN marketplace_suggestions BOOLEAN NOT NULL DEFAULT true;

CREATE TABLE avulso_funnel_events (
  org_id UUID NOT NULL REFERENCES orgs(id),
  stage TEXT NOT NULL CHECK(stage IN (
    'onboarding_completed','recording_saved','task_completed','evaluation_requested','evaluation_completed','openai_call',
    'request_published','proposal_selected','checkout_started','checkout_paid','meeting_confirmed','service_delivered','service_accepted',
    'simulated_capture','simulated_refund','simulated_payout','simulated_compensation'
  )),
  event_key BYTEA NOT NULL CHECK(octet_length(event_key)=32),
  occurred_at TIMESTAMPTZ NOT NULL,
  origin TEXT NOT NULL CHECK(origin IN ('synthetic','observed','unknown')),
  provider TEXT CHECK(provider IN ('mock','openai')),
  service_type TEXT CHECK(service_type IN ('human_review','private_lesson','development_mentoring')),
  acquisition TEXT CHECK(acquisition IN ('offer','selection')),
  amount_cents INTEGER,
  PRIMARY KEY(org_id,stage,event_key),
  CHECK((stage IN ('evaluation_requested','evaluation_completed','openai_call'))=(provider IS NOT NULL)),
  CHECK(stage<>'openai_call' OR provider='openai'),
  CHECK((stage IN ('simulated_capture','simulated_refund','simulated_payout','simulated_compensation'))=(amount_cents IS NOT NULL)),
  CHECK(amount_cents IS NULL OR ((amount_cents>0)=(stage IN ('simulated_capture','simulated_payout')) AND amount_cents<>0))
);
CREATE INDEX avulso_funnel_period ON avulso_funnel_events(org_id,occurred_at);

CREATE FUNCTION preserve_avulso_funnel_event() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'O evento do funil é imutável' USING ERRCODE='23514';
END;
$$;
CREATE TRIGGER avulso_funnel_event_guard BEFORE UPDATE OR DELETE ON avulso_funnel_events
  FOR EACH ROW EXECUTE FUNCTION preserve_avulso_funnel_event();

CREATE FUNCTION avulso_funnel_key(source TEXT) RETURNS BYTEA LANGUAGE SQL IMMUTABLE STRICT AS $$
  SELECT sha256(convert_to(source,'UTF8'))
$$;

CREATE FUNCTION avulso_funnel_origin() RETURNS TEXT LANGUAGE SQL STABLE AS $$
  SELECT CASE current_setting('matraca.avulso_origin',true)
    WHEN 'observed' THEN 'observed' WHEN 'synthetic' THEN 'synthetic' ELSE 'unknown' END
$$;

-- Business triggers store a key and categorical dimensions. No body, person ID or recording is copied.
CREATE FUNCTION capture_avulso_funnel_event(
  tenant UUID, milestone TEXT, source TEXT, happened TIMESTAMPTZ, data_origin TEXT DEFAULT NULL,
  engine TEXT DEFAULT NULL, service TEXT DEFAULT NULL, path TEXT DEFAULT NULL, cents INTEGER DEFAULT NULL
) RETURNS VOID LANGUAGE SQL AS $$
  INSERT INTO avulso_funnel_events (org_id,stage,event_key,occurred_at,origin,provider,service_type,acquisition,amount_cents)
  SELECT tenant,milestone,avulso_funnel_key(source),happened,COALESCE(data_origin,avulso_funnel_origin()),engine,service,path,cents
  FROM orgs WHERE id=tenant AND kind='matraca'
  ON CONFLICT (org_id,stage,event_key) DO NOTHING
$$;

CREATE FUNCTION capture_avulso_onboarding() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM capture_avulso_funnel_event(NEW.org_id,'onboarding_completed',NEW.user_id::text,NEW.completed_at);
  RETURN NEW;
END
$$;
CREATE TRIGGER avulso_funnel_onboarding AFTER INSERT OR UPDATE OF completed_at ON client_onboarding
  FOR EACH ROW WHEN(NEW.completed_at IS NOT NULL) EXECUTE FUNCTION capture_avulso_onboarding();

CREATE FUNCTION capture_avulso_recording() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM capture_avulso_funnel_event(NEW.org_id,'recording_saved',NEW.id::text,NEW.created_at);
  RETURN NEW;
END
$$;
CREATE TRIGGER avulso_funnel_recording AFTER INSERT ON recordings
  FOR EACH ROW WHEN(NEW.purpose IN ('free','diagnostic')) EXECUTE FUNCTION capture_avulso_recording();

CREATE FUNCTION capture_avulso_task() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM capture_avulso_funnel_event(NEW.org_id,'task_completed',NEW.task_id::text,NEW.occurred_at);
  RETURN NEW;
END
$$;
CREATE TRIGGER avulso_funnel_task AFTER INSERT ON practice_task_events
  FOR EACH ROW WHEN(NEW.status='completed' AND NEW.previous_status IS DISTINCT FROM 'completed') EXECUTE FUNCTION capture_avulso_task();

CREATE FUNCTION capture_avulso_evaluation() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE data_origin TEXT;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM recordings r
    WHERE (r.id,r.org_id,r.student_id)=(NEW.recording_id,NEW.org_id,NEW.student_id) AND r.purpose IN ('free','diagnostic')) THEN
    RETURN NEW;
  END IF;
  IF TG_OP='INSERT' THEN
    PERFORM capture_avulso_funnel_event(NEW.org_id,'evaluation_requested',NEW.id::text,NEW.created_at,NULL,NEW.provider);
  END IF;
  IF NEW.status='completed' THEN
    SELECT origin INTO data_origin FROM avulso_funnel_events
      WHERE org_id=NEW.org_id AND stage='evaluation_requested' AND event_key=avulso_funnel_key(NEW.id::text);
    PERFORM capture_avulso_funnel_event(NEW.org_id,'evaluation_completed',NEW.id::text,NEW.completed_at,
      COALESCE(data_origin,'unknown'),NEW.provider);
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER avulso_funnel_evaluation AFTER INSERT OR UPDATE OF status ON evaluation_requests
  FOR EACH ROW EXECUTE FUNCTION capture_avulso_evaluation();

CREATE FUNCTION capture_avulso_provider_call() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM capture_avulso_funnel_event(e.org_id,'openai_call',NEW.id::text,NEW.created_at,COALESCE(f.origin,'unknown'),'openai')
  FROM evaluation_requests e JOIN recordings r ON (r.id,r.org_id,r.student_id)=(e.recording_id,e.org_id,e.student_id)
  LEFT JOIN avulso_funnel_events f ON f.org_id=e.org_id AND f.stage='evaluation_requested' AND f.event_key=avulso_funnel_key(e.id::text)
  WHERE e.id=NEW.request_id AND e.provider='openai' AND r.purpose IN ('free','diagnostic');
  RETURN NEW;
END
$$;
CREATE TRIGGER avulso_funnel_provider_call AFTER INSERT ON evaluation_provider_calls
  FOR EACH ROW EXECUTE FUNCTION capture_avulso_provider_call();

CREATE FUNCTION capture_avulso_marketplace_request() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE service TEXT;
BEGIN
  SELECT service_type INTO service FROM marketplace_requests WHERE (id,org_id)=(NEW.request_id,NEW.org_id);
  IF TG_TABLE_NAME='marketplace_request_versions' THEN
    PERFORM capture_avulso_funnel_event(NEW.org_id,'request_published',NEW.request_id::text,NEW.created_at,NULL,NULL,service,'selection');
  ELSE
    PERFORM capture_avulso_funnel_event(NEW.org_id,'proposal_selected',NEW.id::text,NEW.created_at,NULL,NULL,service,'selection');
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER avulso_funnel_request_version AFTER INSERT ON marketplace_request_versions
  FOR EACH ROW EXECUTE FUNCTION capture_avulso_marketplace_request();
CREATE TRIGGER avulso_funnel_selection AFTER INSERT ON marketplace_selections
  FOR EACH ROW WHEN(NEW.status='reserved') EXECUTE FUNCTION capture_avulso_marketplace_request();

-- Later milestones inherit the checkout origin even when a worker runs under another configuration.
CREATE FUNCTION capture_avulso_order_event(
  tenant UUID, purchase UUID, milestone TEXT, source TEXT, happened TIMESTAMPTZ, cents INTEGER DEFAULT NULL
) RETURNS VOID LANGUAGE SQL AS $$
  SELECT capture_avulso_funnel_event(tenant,milestone,source,happened,
    CASE WHEN milestone='checkout_started' THEN avulso_funnel_origin() ELSE COALESCE(started.origin,'unknown') END,
    NULL,o.service_type,o.source_kind,cents)
  FROM marketplace_orders o LEFT JOIN avulso_funnel_events started
    ON started.org_id=o.org_id AND started.stage='checkout_started' AND started.event_key=avulso_funnel_key(purchase::text)
  WHERE (o.org_id,o.id)=(tenant,purchase)
$$;

CREATE FUNCTION capture_avulso_checkout() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM capture_avulso_order_event(NEW.org_id,NEW.order_id,
    CASE NEW.kind WHEN 'created' THEN 'checkout_started' ELSE 'checkout_paid' END,NEW.order_id::text,NEW.created_at);
  RETURN NEW;
END
$$;
CREATE TRIGGER avulso_funnel_checkout AFTER INSERT ON marketplace_order_events
  FOR EACH ROW WHEN(NEW.kind IN ('created','activated')) EXECUTE FUNCTION capture_avulso_checkout();

CREATE FUNCTION capture_avulso_booking() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM capture_avulso_order_event(NEW.org_id,NEW.order_id,'meeting_confirmed',NEW.order_id::text||':'||NEW.meeting_number,NEW.confirmed_at);
  RETURN NEW;
END
$$;
CREATE TRIGGER avulso_funnel_booking AFTER INSERT OR UPDATE OF confirmed_at ON marketplace_bookings
  FOR EACH ROW WHEN(NEW.status='confirmed' AND NEW.confirmed_at IS NOT NULL) EXECUTE FUNCTION capture_avulso_booking();

CREATE FUNCTION capture_avulso_delivery() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE happened TIMESTAMPTZ;
BEGIN
  IF TG_TABLE_NAME='marketplace_human_review_deliveries' THEN happened:=NEW.created_at;
  ELSE happened:=NEW.delivered_at;
  END IF;
  PERFORM capture_avulso_order_event(NEW.org_id,NEW.order_id,'service_delivered',NEW.order_id::text,happened);
  RETURN NEW;
END
$$;
CREATE TRIGGER avulso_funnel_review_delivery AFTER INSERT ON marketplace_human_review_deliveries
  FOR EACH ROW EXECUTE FUNCTION capture_avulso_delivery();
CREATE TRIGGER avulso_funnel_lesson_delivery AFTER UPDATE OF delivered_at ON marketplace_private_lessons
  FOR EACH ROW WHEN(OLD.delivered_at IS NULL AND NEW.delivered_at IS NOT NULL) EXECUTE FUNCTION capture_avulso_delivery();
CREATE TRIGGER avulso_funnel_program_delivery AFTER INSERT ON marketplace_program_final_deliveries
  FOR EACH ROW EXECUTE FUNCTION capture_avulso_delivery();

CREATE FUNCTION capture_avulso_acceptance() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM capture_avulso_order_event(NEW.org_id,NEW.order_id,'service_accepted',NEW.order_id::text,NEW.authorized_at);
  RETURN NEW;
END
$$;
CREATE TRIGGER avulso_funnel_acceptance AFTER INSERT ON marketplace_payout_authorizations
  FOR EACH ROW WHEN(NEW.kind='acceptance') EXECUTE FUNCTION capture_avulso_acceptance();

CREATE FUNCTION capture_avulso_finance() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE milestone TEXT; cents INTEGER;
BEGIN
  IF TG_TABLE_NAME='marketplace_money_entries' THEN
    milestone:=CASE NEW.kind WHEN 'capture' THEN 'simulated_capture' ELSE 'simulated_refund' END;
    cents:=NEW.gross_delta_cents;
  ELSE
    milestone:=CASE NEW.kind WHEN 'settlement' THEN 'simulated_payout' ELSE 'simulated_compensation' END;
    cents:=NEW.payout_delta_cents;
  END IF;
  PERFORM capture_avulso_order_event(NEW.org_id,NEW.order_id,milestone,NEW.id::text,NEW.created_at,cents);
  RETURN NEW;
END
$$;
CREATE TRIGGER avulso_funnel_money AFTER INSERT ON marketplace_money_entries
  FOR EACH ROW EXECUTE FUNCTION capture_avulso_finance();
CREATE TRIGGER avulso_funnel_payout AFTER INSERT ON marketplace_payout_entries
  FOR EACH ROW EXECUTE FUNCTION capture_avulso_finance();
