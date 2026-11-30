CREATE TABLE marketplace_private_lessons (
 org_id UUID NOT NULL, order_id UUID NOT NULL, client_id UUID NOT NULL, mentor_id UUID NOT NULL,
 booking_id UUID NOT NULL, revision INTEGER NOT NULL DEFAULT 1 CHECK(revision>0),
 venue JSONB CHECK(jsonb_typeof(venue)='object'),
 client_claim TEXT CHECK(client_claim IN('held','other_absent')), client_reported_at TIMESTAMPTZ,
 mentor_claim TEXT CHECK(mentor_claim IN('held','other_absent')), mentor_reported_at TIMESTAMPTZ,
 summary TEXT CHECK(length(trim(summary)) BETWEEN 1 AND 3000),
 next_step TEXT CHECK(length(trim(next_step)) BETWEEN 1 AND 1000),
 summary_author_id UUID, summary_author_label TEXT CHECK(length(trim(summary_author_label)) BETWEEN 1 AND 160),
 delivered_at TIMESTAMPTZ, accepted_at TIMESTAMPTZ,
 created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(), updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(org_id,order_id),
 FOREIGN KEY(order_id,org_id,client_id,mentor_id) REFERENCES marketplace_orders(id,org_id,client_id,mentor_id),
 FOREIGN KEY(booking_id,org_id,order_id) REFERENCES marketplace_bookings(id,org_id,order_id),
 CHECK((client_claim IS NULL)=(client_reported_at IS NULL)),
 CHECK((mentor_claim IS NULL)=(mentor_reported_at IS NULL)),
 CHECK((summary IS NULL)=(next_step IS NULL) AND (summary IS NULL)=(summary_author_id IS NULL)
   AND (summary IS NULL)=(summary_author_label IS NULL) AND (summary IS NULL)=(delivered_at IS NULL)),
 CHECK(summary IS NULL OR(summary_author_id=mentor_id AND client_claim IS NOT DISTINCT FROM 'held'
   AND mentor_claim IS NOT DISTINCT FROM 'held' AND delivered_at>=GREATEST(client_reported_at,mentor_reported_at))),
 CHECK(accepted_at IS NULL OR(delivered_at IS NOT NULL AND accepted_at>=delivered_at))
);

CREATE TABLE marketplace_private_lesson_commands (
 org_id UUID NOT NULL, order_id UUID NOT NULL, actor_id UUID NOT NULL, client_key UUID NOT NULL,
 fingerprint TEXT NOT NULL CHECK(fingerprint~'^[a-f0-9]{64}$'),
 kind TEXT NOT NULL CHECK(kind IN('venue','attendance','summary','accept')),
 revision INTEGER NOT NULL CHECK(revision>0), created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(org_id,order_id,actor_id,client_key),
 UNIQUE(org_id,order_id,revision),
 FOREIGN KEY(org_id,order_id) REFERENCES marketplace_private_lessons(org_id,order_id),
 FOREIGN KEY(actor_id,org_id) REFERENCES users(id,org_id)
);

CREATE TABLE marketplace_private_lesson_outbox (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(), org_id UUID NOT NULL, order_id UUID NOT NULL,
 booking_id UUID NOT NULL, recipient_id UUID NOT NULL,
 kind TEXT NOT NULL CHECK(kind IN('reminder','summary_delivered','summary_accepted')),
 due_at TIMESTAMPTZ NOT NULL, invalidated_at TIMESTAMPTZ,
 created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
 UNIQUE(org_id,order_id,booking_id,recipient_id,kind),
 FOREIGN KEY(org_id,order_id) REFERENCES marketplace_private_lessons(org_id,order_id),
 FOREIGN KEY(booking_id,org_id,order_id) REFERENCES marketplace_bookings(id,org_id,order_id),
 FOREIGN KEY(recipient_id,org_id) REFERENCES users(id,org_id),
 CHECK(invalidated_at IS NULL OR kind='reminder')
);
CREATE INDEX marketplace_private_lesson_pending_reminders ON marketplace_private_lesson_outbox(due_at,id)
 WHERE kind='reminder' AND invalidated_at IS NULL;

-- The operational marker contains no meeting destination, text or participant identity beyond the receipt reference.
CREATE TABLE marketplace_private_lesson_cases (
 org_id UUID NOT NULL, order_id UUID NOT NULL,
 reason TEXT NOT NULL CHECK(reason IN('absence_reported','attendance_disputed','late_cancellation','privacy_removed')),
 reported_by TEXT NOT NULL CHECK(reported_by IN('client','mentor','operator','system')),
 opened_at TIMESTAMPTZ NOT NULL, disputed_at TIMESTAMPTZ,
 cancellation_actor_org_id UUID, cancellation_actor_user_id UUID, cancellation_client_key UUID,
 cancellation_fingerprint TEXT CHECK(cancellation_fingerprint~'^[a-f0-9]{64}$'),
 PRIMARY KEY(org_id,order_id),
 FOREIGN KEY(order_id,org_id) REFERENCES marketplace_orders(id,org_id),
 FOREIGN KEY(cancellation_actor_user_id,cancellation_actor_org_id) REFERENCES users(id,org_id),
 CHECK(num_nonnulls(cancellation_actor_org_id,cancellation_actor_user_id,cancellation_client_key,cancellation_fingerprint) IN(0,4)),
 CHECK(disputed_at IS NULL OR(reason='absence_reported' AND disputed_at>=opened_at))
);

CREATE FUNCTION preserve_marketplace_private_lesson() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='DELETE' THEN
   IF current_setting('matraca.privacy_maintenance',true)='on'
     AND current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID)) THEN RETURN OLD; END IF;
   RAISE EXCEPTION 'A aula exige manutenção de privacidade autorizada' USING ERRCODE='23514';
 END IF;
 IF ROW(NEW.org_id,NEW.order_id,NEW.client_id,NEW.mentor_id,NEW.created_at) IS DISTINCT FROM
     ROW(OLD.org_id,OLD.order_id,OLD.client_id,OLD.mentor_id,OLD.created_at)
   OR NEW.revision<>OLD.revision+1
   OR (OLD.client_claim IS NOT NULL AND ROW(NEW.client_claim,NEW.client_reported_at) IS DISTINCT FROM ROW(OLD.client_claim,OLD.client_reported_at))
   OR (OLD.mentor_claim IS NOT NULL AND ROW(NEW.mentor_claim,NEW.mentor_reported_at) IS DISTINCT FROM ROW(OLD.mentor_claim,OLD.mentor_reported_at))
   OR (OLD.delivered_at IS NOT NULL AND ROW(NEW.summary,NEW.next_step,NEW.summary_author_id,NEW.summary_author_label,NEW.delivered_at)
     IS DISTINCT FROM ROW(OLD.summary,OLD.next_step,OLD.summary_author_id,OLD.summary_author_label,OLD.delivered_at))
   OR OLD.accepted_at IS NOT NULL
   OR (NEW.booking_id<>OLD.booking_id AND (OLD.client_claim IS NOT NULL OR OLD.mentor_claim IS NOT NULL OR NEW.venue IS NOT NULL)) THEN
   RAISE EXCEPTION 'Identidade, presença e entrega da aula protegidas' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END; $$;
CREATE TRIGGER marketplace_private_lesson_guard BEFORE UPDATE OR DELETE ON marketplace_private_lessons
 FOR EACH ROW EXECUTE FUNCTION preserve_marketplace_private_lesson();
CREATE TRIGGER marketplace_private_lesson_command_guard BEFORE UPDATE OR DELETE ON marketplace_private_lesson_commands
 FOR EACH ROW EXECUTE FUNCTION preserve_marketplace_material_history();

CREATE FUNCTION preserve_marketplace_private_lesson_outbox() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='DELETE' THEN
   IF current_setting('matraca.privacy_maintenance',true)='on'
     AND current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID)) THEN RETURN OLD; END IF;
   RAISE EXCEPTION 'A notificação exige manutenção de privacidade autorizada' USING ERRCODE='23514';
 END IF;
 IF OLD.kind<>'reminder' OR OLD.invalidated_at IS NOT NULL OR NEW.invalidated_at IS NULL
   OR (to_jsonb(NEW)-'invalidated_at') IS DISTINCT FROM (to_jsonb(OLD)-'invalidated_at') THEN
   RAISE EXCEPTION 'Notificação imutável fora da invalidação do lembrete' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END; $$;
CREATE TRIGGER marketplace_private_lesson_outbox_guard BEFORE UPDATE OR DELETE ON marketplace_private_lesson_outbox
 FOR EACH ROW EXECUTE FUNCTION preserve_marketplace_private_lesson_outbox();

CREATE FUNCTION preserve_marketplace_private_lesson_case() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='DELETE' THEN
   RAISE EXCEPTION 'O encaminhamento mínimo da aula é preservado' USING ERRCODE='23514';
 END IF;
 IF (to_jsonb(NEW)-ARRAY['disputed_at','cancellation_actor_org_id','cancellation_actor_user_id','cancellation_client_key','cancellation_fingerprint'])
   IS DISTINCT FROM (to_jsonb(OLD)-ARRAY['disputed_at','cancellation_actor_org_id','cancellation_actor_user_id','cancellation_client_key','cancellation_fingerprint'])
   OR (NEW.disputed_at IS DISTINCT FROM OLD.disputed_at AND (OLD.reason<>'absence_reported' OR OLD.disputed_at IS NOT NULL
     OR NEW.disputed_at IS NULL))
   OR (OLD.cancellation_client_key IS NOT NULL AND
     ROW(NEW.cancellation_actor_org_id,NEW.cancellation_actor_user_id,NEW.cancellation_client_key,NEW.cancellation_fingerprint)
     IS DISTINCT FROM
     ROW(OLD.cancellation_actor_org_id,OLD.cancellation_actor_user_id,OLD.cancellation_client_key,OLD.cancellation_fingerprint)) THEN
   RAISE EXCEPTION 'Encaminhamento e intenção registrada da aula são protegidos' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END; $$;
CREATE TRIGGER marketplace_private_lesson_case_guard BEFORE UPDATE OR DELETE ON marketplace_private_lesson_cases
 FOR EACH ROW EXECUTE FUNCTION preserve_marketplace_private_lesson_case();
