-- The pilot counts Monday to Friday in the appointment's frozen time zone.
CREATE FUNCTION marketplace_program_business_due(at_time TIMESTAMPTZ, time_zone TEXT, business_days INTEGER)
RETURNS TIMESTAMPTZ LANGUAGE SQL IMMUTABLE STRICT PARALLEL SAFE AS $$
  SELECT CASE WHEN business_days=0 THEN at_time ELSE (
    SELECT candidate.local_time AT TIME ZONE time_zone
    FROM generate_series(1,business_days+2*(business_days/5+2)) AS offset_days(n)
    CROSS JOIN LATERAL (SELECT (at_time AT TIME ZONE time_zone)+make_interval(days=>offset_days.n) AS local_time) candidate
    WHERE EXTRACT(ISODOW FROM candidate.local_time) BETWEEN 1 AND 5
    ORDER BY offset_days.n
    OFFSET GREATEST(0,business_days-1) LIMIT 1
  ) END;
$$;

CREATE TABLE marketplace_development_programs (
  org_id UUID NOT NULL, order_id UUID NOT NULL, client_id UUID NOT NULL, mentor_id UUID NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1 CHECK(revision>0),
  duration_weeks INTEGER NOT NULL CHECK(duration_weeks BETWEEN 1 AND 26),
  meeting_count INTEGER NOT NULL CHECK(meeting_count BETWEEN 1 AND 24),
  meeting_minutes INTEGER NOT NULL CHECK(meeting_minutes BETWEEN 15 AND 180),
  check_ins_per_week INTEGER NOT NULL CHECK(check_ins_per_week BETWEEN 1 AND 7),
  response_business_days INTEGER NOT NULL CHECK(response_business_days BETWEEN 1 AND 10),
  starts_at TIMESTAMPTZ NOT NULL, activity_ends_at TIMESTAMPTZ NOT NULL, closes_at TIMESTAMPTZ NOT NULL,
  time_zone TEXT NOT NULL CHECK(length(time_zone) BETWEEN 1 AND 80),
  activity_started_at TIMESTAMPTZ,
  plan_version INTEGER CHECK(plan_version>0), final_version INTEGER CHECK(final_version>0), accepted_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(), updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(org_id,order_id),
  UNIQUE(org_id,order_id,client_id,mentor_id), UNIQUE(org_id,order_id,client_id), UNIQUE(org_id,order_id,mentor_id),
  FOREIGN KEY(order_id,org_id,client_id,mentor_id) REFERENCES marketplace_orders(id,org_id,client_id,mentor_id),
  CHECK(activity_ends_at=starts_at+make_interval(hours=>duration_weeks*168)),
  -- Preserve the chosen deadline across future changes to time-zone rules.
  CHECK(closes_at>activity_ends_at),
  CHECK(activity_started_at IS NULL OR (activity_started_at>=created_at AND activity_started_at<closes_at)),
  CHECK(plan_version IS NULL OR activity_started_at IS NOT NULL),
  CHECK(final_version IS NULL OR plan_version IS NOT NULL),
  CHECK(accepted_at IS NULL OR final_version IS NOT NULL)
);

CREATE TABLE marketplace_program_meetings (
  org_id UUID NOT NULL, order_id UUID NOT NULL, meeting_number INTEGER NOT NULL CHECK(meeting_number BETWEEN 1 AND 24),
  booking_id UUID, revision INTEGER NOT NULL DEFAULT 1 CHECK(revision>0),
  venue JSONB CHECK(jsonb_typeof(venue)='object'),
  client_claim TEXT CHECK(client_claim IN('held','other_absent')), client_reported_at TIMESTAMPTZ,
  mentor_claim TEXT CHECK(mentor_claim IN('held','other_absent')), mentor_reported_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(), updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(org_id,order_id,meeting_number),
  FOREIGN KEY(org_id,order_id) REFERENCES marketplace_development_programs(org_id,order_id),
  FOREIGN KEY(booking_id,org_id,order_id,meeting_number) REFERENCES marketplace_bookings(id,org_id,order_id,meeting_number),
  CHECK((client_claim IS NULL)=(client_reported_at IS NULL)),
  CHECK((mentor_claim IS NULL)=(mentor_reported_at IS NULL)),
  CHECK(booking_id IS NOT NULL OR (venue IS NULL AND client_claim IS NULL AND mentor_claim IS NULL)),
  CHECK(meeting_number<>1 OR booking_id IS NOT NULL)
);

CREATE TABLE marketplace_program_plan_versions (
  org_id UUID NOT NULL, order_id UUID NOT NULL, version INTEGER NOT NULL CHECK(version>0),
  author_id UUID NOT NULL, author_label TEXT NOT NULL CHECK(length(btrim(author_label)) BETWEEN 1 AND 160),
  document JSONB NOT NULL CHECK(jsonb_typeof(document)='object'),
  published_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY(org_id,order_id,version),
  FOREIGN KEY(org_id,order_id,author_id) REFERENCES marketplace_development_programs(org_id,order_id,mentor_id)
);

CREATE TABLE marketplace_program_progress (
  org_id UUID NOT NULL, order_id UUID NOT NULL, item_id UUID NOT NULL, revision INTEGER NOT NULL CHECK(revision>0),
  plan_version INTEGER NOT NULL, client_id UUID NOT NULL, author_label TEXT NOT NULL CHECK(length(btrim(author_label)) BETWEEN 1 AND 160),
  status TEXT NOT NULL CHECK(status IN('planned','in_progress','completed')),
  response TEXT NOT NULL CHECK(length(response)<=2000), recorded_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY(org_id,order_id,item_id,revision),
  FOREIGN KEY(org_id,order_id,client_id) REFERENCES marketplace_development_programs(org_id,order_id,client_id),
  FOREIGN KEY(org_id,order_id,plan_version) REFERENCES marketplace_program_plan_versions(org_id,order_id,version)
);

CREATE TABLE marketplace_program_check_ins (
  id UUID NOT NULL DEFAULT gen_random_uuid(), org_id UUID NOT NULL, order_id UUID NOT NULL,
  week_number INTEGER NOT NULL CHECK(week_number BETWEEN 1 AND 26),
  sequence INTEGER NOT NULL CHECK(sequence BETWEEN 1 AND 7),
  client_id UUID NOT NULL, client_label TEXT NOT NULL CHECK(length(btrim(client_label)) BETWEEN 1 AND 160),
  message TEXT NOT NULL CHECK(length(btrim(message)) BETWEEN 1 AND 2000), grant_id UUID, had_evidence BOOLEAN NOT NULL DEFAULT false,
  submitted_at TIMESTAMPTZ NOT NULL, response_due_at TIMESTAMPTZ NOT NULL,
  reply TEXT CHECK(length(btrim(reply)) BETWEEN 1 AND 2000),
  reply_author_id UUID, reply_author_label TEXT CHECK(length(btrim(reply_author_label)) BETWEEN 1 AND 160),
  replied_at TIMESTAMPTZ,
  PRIMARY KEY(org_id,order_id,id), UNIQUE(org_id,order_id,week_number,sequence),
  FOREIGN KEY(org_id,order_id,client_id) REFERENCES marketplace_development_programs(org_id,order_id,client_id),
  FOREIGN KEY(grant_id,org_id,order_id) REFERENCES marketplace_material_grants(id,org_id,order_id) ON DELETE SET NULL (grant_id),
  FOREIGN KEY(org_id,order_id,reply_author_id) REFERENCES marketplace_development_programs(org_id,order_id,mentor_id),
  CHECK(grant_id IS NULL OR had_evidence), CHECK(response_due_at>submitted_at), CHECK(replied_at IS NULL OR replied_at>=submitted_at),
  CHECK(num_nonnulls(reply,reply_author_id,reply_author_label,replied_at) IN(0,4))
);

CREATE TABLE marketplace_program_final_deliveries (
  org_id UUID NOT NULL, order_id UUID NOT NULL, version INTEGER NOT NULL CHECK(version>0),
  plan_version INTEGER NOT NULL, author_id UUID NOT NULL,
  author_label TEXT NOT NULL CHECK(length(btrim(author_label)) BETWEEN 1 AND 160),
  summary TEXT NOT NULL CHECK(length(btrim(summary)) BETWEEN 1 AND 3000),
  next_step TEXT NOT NULL CHECK(length(btrim(next_step)) BETWEEN 1 AND 1000),
  delivered_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY(org_id,order_id,version),
  FOREIGN KEY(org_id,order_id,author_id) REFERENCES marketplace_development_programs(org_id,order_id,mentor_id),
  FOREIGN KEY(org_id,order_id,plan_version) REFERENCES marketplace_program_plan_versions(org_id,order_id,version)
);

ALTER TABLE marketplace_development_programs
  ADD FOREIGN KEY(org_id,order_id,plan_version) REFERENCES marketplace_program_plan_versions(org_id,order_id,version)
    DEFERRABLE INITIALLY DEFERRED,
  ADD FOREIGN KEY(org_id,order_id,final_version) REFERENCES marketplace_program_final_deliveries(org_id,order_id,version)
    DEFERRABLE INITIALLY DEFERRED;

CREATE TABLE marketplace_program_commands (
  org_id UUID NOT NULL, order_id UUID NOT NULL, actor_id UUID NOT NULL, client_key UUID NOT NULL,
  revision INTEGER NOT NULL CHECK(revision>0), fingerprint TEXT NOT NULL CHECK(fingerprint~'^[a-f0-9]{64}$'),
  kind TEXT NOT NULL CHECK(kind IN('plan','progress','check_in','check_in_reply','final','accept')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(org_id,order_id,actor_id,client_key), UNIQUE(org_id,order_id,revision),
  FOREIGN KEY(org_id,order_id) REFERENCES marketplace_development_programs(org_id,order_id),
  FOREIGN KEY(actor_id,org_id) REFERENCES users(id,org_id)
);

-- The case survives the pedagogical record's erasure and has no text or meeting destination.
CREATE TABLE marketplace_program_cases (
  org_id UUID NOT NULL, order_id UUID NOT NULL,
  reason TEXT NOT NULL CHECK(reason IN('absence_reported','attendance_disputed','material_unavailable','cancellation_requested','privacy_removed')),
  meeting_number INTEGER CHECK(meeting_number BETWEEN 1 AND 24),
  reported_by TEXT NOT NULL CHECK(reported_by IN('client','mentor','operator','system')),
  opened_at TIMESTAMPTZ NOT NULL, disputed_at TIMESTAMPTZ,
  cancellation_actor_org_id UUID, cancellation_actor_user_id UUID, cancellation_client_key UUID,
  cancellation_fingerprint TEXT CHECK(cancellation_fingerprint~'^[a-f0-9]{64}$'),
  PRIMARY KEY(org_id,order_id),
  FOREIGN KEY(org_id,order_id) REFERENCES marketplace_orders(org_id,id),
  FOREIGN KEY(cancellation_actor_user_id,cancellation_actor_org_id) REFERENCES users(id,org_id),
  CHECK((reason IN('absence_reported','attendance_disputed'))=(meeting_number IS NOT NULL)),
  CHECK(num_nonnulls(cancellation_actor_org_id,cancellation_actor_user_id,cancellation_client_key,cancellation_fingerprint) IN(0,4)),
  CHECK(disputed_at IS NULL OR (reason='absence_reported' AND disputed_at>=opened_at))
);

CREATE FUNCTION preserve_marketplace_program() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' THEN
    IF current_setting('matraca.privacy_maintenance',true)='on'
      AND current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID)) THEN RETURN OLD; END IF;
    RAISE EXCEPTION 'O programa exige manutenção de privacidade autorizada' USING ERRCODE='23514';
  END IF;
  IF (to_jsonb(NEW)-ARRAY['revision','updated_at','activity_started_at','plan_version','final_version','accepted_at'])
    IS DISTINCT FROM (to_jsonb(OLD)-ARRAY['revision','updated_at','activity_started_at','plan_version','final_version','accepted_at'])
    OR NEW.revision<>OLD.revision+1 OR OLD.accepted_at IS NOT NULL
    OR (OLD.activity_started_at IS NOT NULL AND NEW.activity_started_at IS DISTINCT FROM OLD.activity_started_at)
    OR (NEW.plan_version IS DISTINCT FROM OLD.plan_version AND
      (NEW.plan_version IS DISTINCT FROM COALESCE(OLD.plan_version,0)+1 OR OLD.final_version IS NOT NULL))
    OR (OLD.final_version IS NOT NULL AND NEW.final_version IS DISTINCT FROM OLD.final_version) THEN
    RAISE EXCEPTION 'Condições e histórico do programa protegidos' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION preserve_marketplace_program_meeting() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE contracted_count INTEGER;
BEGIN
  IF TG_OP='DELETE' THEN
    IF current_setting('matraca.privacy_maintenance',true)='on'
      AND current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID)) THEN RETURN OLD; END IF;
    RAISE EXCEPTION 'O encontro exige manutenção de privacidade autorizada' USING ERRCODE='23514';
  END IF;
  IF TG_OP='INSERT' THEN
    SELECT meeting_count INTO contracted_count FROM marketplace_development_programs WHERE (org_id,order_id)=(NEW.org_id,NEW.order_id);
    IF NEW.meeting_number>contracted_count THEN RAISE EXCEPTION 'Encontro fora do programa' USING ERRCODE='23514'; END IF;
    RETURN NEW;
  END IF;
  IF ROW(NEW.org_id,NEW.order_id,NEW.meeting_number,NEW.created_at) IS DISTINCT FROM
    ROW(OLD.org_id,OLD.order_id,OLD.meeting_number,OLD.created_at) OR NEW.revision<>OLD.revision+1
    OR (OLD.client_claim IS NOT NULL AND ROW(NEW.client_claim,NEW.client_reported_at) IS DISTINCT FROM ROW(OLD.client_claim,OLD.client_reported_at))
    OR (OLD.mentor_claim IS NOT NULL AND ROW(NEW.mentor_claim,NEW.mentor_reported_at) IS DISTINCT FROM ROW(OLD.mentor_claim,OLD.mentor_reported_at))
    OR (NEW.booking_id IS DISTINCT FROM OLD.booking_id AND
      (NEW.booking_id IS NULL OR NEW.venue IS NOT NULL OR OLD.client_claim IS NOT NULL OR OLD.mentor_claim IS NOT NULL)) THEN
    RAISE EXCEPTION 'Identidade, horário e declarações do encontro protegidos' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION preserve_marketplace_program_check_in() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' THEN
    IF current_setting('matraca.privacy_maintenance',true)='on'
      AND current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID)) THEN RETURN OLD; END IF;
    RAISE EXCEPTION 'O check-in exige manutenção de privacidade autorizada' USING ERRCODE='23514';
  END IF;
  IF TG_OP='INSERT' THEN
    IF NOT EXISTS(
      SELECT 1 FROM marketplace_development_programs p WHERE (p.org_id,p.order_id)=(NEW.org_id,NEW.order_id)
        AND NEW.submitted_at>=p.starts_at AND NEW.submitted_at<p.activity_ends_at
        AND NEW.week_number=floor(EXTRACT(EPOCH FROM (NEW.submitted_at-p.starts_at))/604800)+1
        AND NEW.sequence<=p.check_ins_per_week
        AND NEW.response_due_at=LEAST(p.closes_at,marketplace_program_business_due(NEW.submitted_at,p.time_zone,p.response_business_days))
    ) THEN RAISE EXCEPTION 'Check-in fora da cota ou do período contratado' USING ERRCODE='23514'; END IF;
    RETURN NEW;
  END IF;
  IF OLD.grant_id IS NOT NULL AND NEW.grant_id IS NULL
    AND (to_jsonb(NEW)-'grant_id') IS NOT DISTINCT FROM (to_jsonb(OLD)-'grant_id')
    AND current_setting('matraca.privacy_maintenance',true)='on'
    AND current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID)) THEN RETURN NEW; END IF;
  IF (to_jsonb(NEW)-ARRAY['reply','reply_author_id','reply_author_label','replied_at'])
    IS DISTINCT FROM (to_jsonb(OLD)-ARRAY['reply','reply_author_id','reply_author_label','replied_at'])
    OR OLD.replied_at IS NOT NULL OR NEW.replied_at IS NULL THEN
    RAISE EXCEPTION 'Autoria e resposta do check-in protegidas' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION validate_marketplace_program_progress_item() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS(
    SELECT 1 FROM marketplace_program_plan_versions p
    CROSS JOIN LATERAL jsonb_array_elements(p.document->'items') AS definition(item)
    WHERE (p.org_id,p.order_id,p.version)=(NEW.org_id,NEW.order_id,NEW.plan_version)
      AND definition.item->>'id'=NEW.item_id::text
  ) THEN RAISE EXCEPTION 'A tarefa não consta na revisão assinada do programa' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION preserve_marketplace_program_case() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' THEN
    RAISE EXCEPTION 'O encaminhamento mínimo do programa é preservado' USING ERRCODE='23514';
  END IF;
  IF (to_jsonb(NEW)-ARRAY['disputed_at','cancellation_actor_org_id','cancellation_actor_user_id','cancellation_client_key','cancellation_fingerprint'])
    IS DISTINCT FROM (to_jsonb(OLD)-ARRAY['disputed_at','cancellation_actor_org_id','cancellation_actor_user_id','cancellation_client_key','cancellation_fingerprint'])
    OR (NEW.disputed_at IS DISTINCT FROM OLD.disputed_at AND (OLD.reason<>'absence_reported' OR OLD.disputed_at IS NOT NULL OR NEW.disputed_at IS NULL))
    OR (OLD.cancellation_client_key IS NOT NULL AND
      ROW(NEW.cancellation_actor_org_id,NEW.cancellation_actor_user_id,NEW.cancellation_client_key,NEW.cancellation_fingerprint) IS DISTINCT FROM
      ROW(OLD.cancellation_actor_org_id,OLD.cancellation_actor_user_id,OLD.cancellation_client_key,OLD.cancellation_fingerprint)) THEN
    RAISE EXCEPTION 'Encaminhamento e intenção registrados do programa protegidos' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER marketplace_program_guard BEFORE UPDATE OR DELETE ON marketplace_development_programs
  FOR EACH ROW EXECUTE FUNCTION preserve_marketplace_program();
CREATE TRIGGER marketplace_program_meeting_guard BEFORE INSERT OR UPDATE OR DELETE ON marketplace_program_meetings
  FOR EACH ROW EXECUTE FUNCTION preserve_marketplace_program_meeting();
CREATE TRIGGER marketplace_program_plan_guard BEFORE UPDATE OR DELETE ON marketplace_program_plan_versions
  FOR EACH ROW EXECUTE FUNCTION preserve_marketplace_material_history();
CREATE TRIGGER marketplace_program_progress_guard BEFORE UPDATE OR DELETE ON marketplace_program_progress
  FOR EACH ROW EXECUTE FUNCTION preserve_marketplace_material_history();
CREATE TRIGGER marketplace_program_progress_item_guard BEFORE INSERT ON marketplace_program_progress
  FOR EACH ROW EXECUTE FUNCTION validate_marketplace_program_progress_item();
CREATE TRIGGER marketplace_program_check_in_guard BEFORE INSERT OR UPDATE OR DELETE ON marketplace_program_check_ins
  FOR EACH ROW EXECUTE FUNCTION preserve_marketplace_program_check_in();
CREATE TRIGGER marketplace_program_final_guard BEFORE UPDATE OR DELETE ON marketplace_program_final_deliveries
  FOR EACH ROW EXECUTE FUNCTION preserve_marketplace_material_history();
CREATE TRIGGER marketplace_program_command_guard BEFORE UPDATE OR DELETE ON marketplace_program_commands
  FOR EACH ROW EXECUTE FUNCTION preserve_marketplace_material_history();
CREATE TRIGGER marketplace_program_case_guard BEFORE UPDATE OR DELETE ON marketplace_program_cases
  FOR EACH ROW EXECUTE FUNCTION preserve_marketplace_program_case();
