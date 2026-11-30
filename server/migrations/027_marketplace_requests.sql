CREATE TABLE marketplace_requests (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(), org_id UUID NOT NULL, client_id UUID NOT NULL,
 service_type TEXT NOT NULL CHECK(service_type IN('private_lesson','human_review','development_mentoring')),
 status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN('draft','open','paused','selection_reserved','expired','cancelled')),
 revision INTEGER NOT NULL DEFAULT 1 CHECK(revision>0), draft_revision INTEGER NOT NULL DEFAULT 1 CHECK(draft_revision>0 AND draft_revision<=revision),
 draft JSONB NOT NULL CHECK(jsonb_typeof(draft)='object' AND draft->>'serviceType'=service_type),
 published_version INTEGER CHECK(published_version>0), expires_at TIMESTAMPTZ,
 client_key UUID NOT NULL,fingerprint TEXT NOT NULL CHECK(fingerprint ~ '^[a-f0-9]{64}$'),
 created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
 UNIQUE(id,org_id,client_id),UNIQUE(org_id,client_id,client_key),FOREIGN KEY(client_id,org_id) REFERENCES users(id,org_id),
 CHECK((status='draft' AND published_version IS NULL AND expires_at IS NULL) OR
   (status IN('open','paused','selection_reserved','expired') AND published_version IS NOT NULL AND expires_at IS NOT NULL) OR status='cancelled'),
 CHECK(expires_at IS NULL OR expires_at<=created_at+interval '365 days')
);
CREATE INDEX marketplace_requests_owner ON marketplace_requests(org_id,client_id,updated_at DESC,id);
CREATE INDEX marketplace_requests_board ON marketplace_requests(org_id,status,expires_at,id);
CREATE TABLE marketplace_request_versions (
 org_id UUID NOT NULL,request_id UUID NOT NULL,client_id UUID NOT NULL,version INTEGER NOT NULL CHECK(version>0),
 source_draft_revision INTEGER NOT NULL CHECK(source_draft_revision>0),summary JSONB NOT NULL
   CHECK(jsonb_typeof(summary)='object' AND NOT summary ?| ARRAY['privateNotes','publicationDays','clientId','userId','email','recordingId']),
 publication_days INTEGER NOT NULL CHECK(publication_days BETWEEN 1 AND 30),created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(org_id,request_id,version),UNIQUE(request_id,org_id,client_id,version),
 FOREIGN KEY(request_id,org_id,client_id) REFERENCES marketplace_requests(id,org_id,client_id)
);
ALTER TABLE marketplace_requests ADD CONSTRAINT marketplace_request_published_version
 FOREIGN KEY(id,org_id,client_id,published_version) REFERENCES marketplace_request_versions(request_id,org_id,client_id,version) DEFERRABLE INITIALLY DEFERRED;
CREATE TABLE marketplace_proposals (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(),org_id UUID NOT NULL,request_id UUID NOT NULL,client_id UUID NOT NULL,mentor_id UUID NOT NULL,
 status TEXT NOT NULL DEFAULT 'submitted' CHECK(status IN('submitted','withdrawn')),revision INTEGER NOT NULL DEFAULT 1 CHECK(revision>0),
 current_version INTEGER NOT NULL CHECK(current_version>0),client_key UUID NOT NULL,fingerprint TEXT NOT NULL CHECK(fingerprint ~ '^[a-f0-9]{64}$'),
 created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
 UNIQUE(request_id,org_id,mentor_id),UNIQUE(id,org_id,request_id,client_id,mentor_id),UNIQUE(org_id,mentor_id,client_key),CHECK(client_id<>mentor_id),
 FOREIGN KEY(request_id,org_id,client_id) REFERENCES marketplace_requests(id,org_id,client_id),
 FOREIGN KEY(mentor_id,org_id) REFERENCES users(id,org_id),FOREIGN KEY(org_id,mentor_id) REFERENCES mentor_applications(org_id,user_id)
);
CREATE INDEX marketplace_proposals_mentor ON marketplace_proposals(org_id,mentor_id,updated_at DESC,id);
CREATE TABLE marketplace_proposal_versions (
 org_id UUID NOT NULL,proposal_id UUID NOT NULL,request_id UUID NOT NULL,client_id UUID NOT NULL,mentor_id UUID NOT NULL,
 version INTEGER NOT NULL CHECK(version>0),request_version INTEGER NOT NULL CHECK(request_version>0),
 document JSONB NOT NULL CHECK(jsonb_typeof(document)='object'),valid_until TIMESTAMPTZ NOT NULL,created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(org_id,proposal_id,version),UNIQUE(org_id,proposal_id,version,request_version),
 UNIQUE(proposal_id,org_id,request_id,client_id,mentor_id,version),
 FOREIGN KEY(proposal_id,org_id,request_id,client_id,mentor_id) REFERENCES marketplace_proposals(id,org_id,request_id,client_id,mentor_id),
 FOREIGN KEY(request_id,org_id,client_id,request_version) REFERENCES marketplace_request_versions(request_id,org_id,client_id,version)
);
ALTER TABLE marketplace_proposals ADD CONSTRAINT marketplace_proposal_current_version
 FOREIGN KEY(id,org_id,request_id,client_id,mentor_id,current_version)
 REFERENCES marketplace_proposal_versions(proposal_id,org_id,request_id,client_id,mentor_id,version) DEFERRABLE INITIALLY DEFERRED;
CREATE TABLE marketplace_selections (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(),org_id UUID NOT NULL,request_id UUID NOT NULL,client_id UUID NOT NULL,mentor_id UUID NOT NULL,
 proposal_id UUID NOT NULL,proposal_version INTEGER NOT NULL,request_version INTEGER NOT NULL,
 client_key UUID NOT NULL,fingerprint TEXT NOT NULL CHECK(fingerprint ~ '^[a-f0-9]{64}$'),
 status TEXT NOT NULL DEFAULT 'reserved' CHECK(status IN('reserved','released','expired')),
 created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),expires_at TIMESTAMPTZ NOT NULL,ended_at TIMESTAMPTZ,
 ended_reason TEXT CHECK(ended_reason IN('manual','expired','blocked','ineligible')),
 UNIQUE(org_id,request_id,client_key),
 FOREIGN KEY(proposal_id,org_id,request_id,client_id,mentor_id) REFERENCES marketplace_proposals(id,org_id,request_id,client_id,mentor_id),
 FOREIGN KEY(org_id,proposal_id,proposal_version,request_version) REFERENCES marketplace_proposal_versions(org_id,proposal_id,version,request_version),
 CHECK((status='reserved' AND ended_at IS NULL AND ended_reason IS NULL) OR(status<>'reserved' AND ended_at IS NOT NULL AND ended_reason IS NOT NULL)),
 CHECK(expires_at<=created_at+interval '15 minutes')
);
CREATE UNIQUE INDEX marketplace_one_selection ON marketplace_selections(org_id,request_id) WHERE status='reserved';
CREATE INDEX marketplace_selections_pair ON marketplace_selections(org_id,client_id,mentor_id,status,request_id);
CREATE TABLE marketplace_messages (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(),org_id UUID NOT NULL,request_id UUID NOT NULL,proposal_id UUID NOT NULL,
 client_id UUID NOT NULL,mentor_id UUID NOT NULL,sender_id UUID NOT NULL,proposal_version INTEGER NOT NULL,
 body TEXT,body_removed_at TIMESTAMPTZ,hidden_at TIMESTAMPTZ,client_key UUID NOT NULL,fingerprint TEXT,
 created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),UNIQUE(org_id,proposal_id,sender_id,client_key),UNIQUE(id,org_id,proposal_id,client_id,mentor_id),
 FOREIGN KEY(proposal_id,org_id,request_id,client_id,mentor_id,proposal_version) REFERENCES marketplace_proposal_versions(proposal_id,org_id,request_id,client_id,mentor_id,version),
 FOREIGN KEY(sender_id,org_id) REFERENCES users(id,org_id),CHECK(sender_id IN(client_id,mentor_id)),
 CHECK((body_removed_at IS NULL AND body IS NOT NULL AND length(btrim(body)) BETWEEN 1 AND 2000 AND fingerprint IS NOT NULL AND fingerprint ~ '^[a-f0-9]{64}$')
   OR(body_removed_at IS NOT NULL AND body IS NULL AND fingerprint IS NULL))
);
CREATE INDEX marketplace_messages_page ON marketplace_messages(org_id,proposal_id,created_at,id);
CREATE TABLE marketplace_blocks (
 org_id UUID NOT NULL,blocker_id UUID NOT NULL,blocked_id UUID NOT NULL,active BOOLEAN NOT NULL,
 revision INTEGER NOT NULL DEFAULT 1 CHECK(revision>0),created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(org_id,blocker_id,blocked_id),CHECK(blocker_id<>blocked_id),
 FOREIGN KEY(blocker_id,org_id) REFERENCES users(id,org_id),FOREIGN KEY(blocked_id,org_id) REFERENCES users(id,org_id)
);
CREATE INDEX marketplace_blocks_reverse ON marketplace_blocks(org_id,blocked_id,blocker_id) WHERE active;
CREATE TABLE marketplace_reports (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(),org_id UUID NOT NULL,request_id UUID NOT NULL,proposal_id UUID NOT NULL,
 client_id UUID NOT NULL,mentor_id UUID NOT NULL,reporter_id UUID NOT NULL,proposal_version INTEGER NOT NULL,message_id UUID,
 category TEXT NOT NULL CHECK(category IN('spam','harassment','privacy','other')),description TEXT,content_removed_at TIMESTAMPTZ,
 status TEXT NOT NULL DEFAULT 'open' CHECK(status IN('open','resolved','dismissed')),revision INTEGER NOT NULL DEFAULT 1 CHECK(revision>0),
 client_key UUID NOT NULL,fingerprint TEXT,created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),closed_at TIMESTAMPTZ,
 UNIQUE(org_id,reporter_id,client_key),UNIQUE(id,org_id),CHECK(reporter_id IN(client_id,mentor_id)),
 FOREIGN KEY(proposal_id,org_id,request_id,client_id,mentor_id,proposal_version) REFERENCES marketplace_proposal_versions(proposal_id,org_id,request_id,client_id,mentor_id,version),
 FOREIGN KEY(message_id,org_id,proposal_id,client_id,mentor_id) REFERENCES marketplace_messages(id,org_id,proposal_id,client_id,mentor_id),
 FOREIGN KEY(reporter_id,org_id) REFERENCES users(id,org_id),
 CHECK((status='open' AND closed_at IS NULL) OR(status<>'open' AND closed_at IS NOT NULL)),
 CHECK((content_removed_at IS NULL AND description IS NOT NULL AND length(btrim(description)) BETWEEN 1 AND 1000 AND fingerprint IS NOT NULL AND fingerprint ~ '^[a-f0-9]{64}$')
   OR(content_removed_at IS NOT NULL AND description IS NULL AND fingerprint IS NULL))
);
CREATE UNIQUE INDEX marketplace_one_open_report ON marketplace_reports(org_id,proposal_id,reporter_id,message_id) NULLS NOT DISTINCT WHERE status='open';
CREATE INDEX marketplace_reports_queue ON marketplace_reports(status,created_at,id);
CREATE TABLE marketplace_report_decisions (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(),org_id UUID NOT NULL,report_id UUID NOT NULL,report_revision INTEGER NOT NULL CHECK(report_revision>0),
 action TEXT NOT NULL CHECK(action IN('resolve','dismiss')),hide_message BOOLEAN NOT NULL DEFAULT false,reason TEXT,content_removed_at TIMESTAMPTZ,
 actor_org_id UUID NOT NULL,actor_user_id UUID NOT NULL,created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
 UNIQUE(org_id,report_id,report_revision),FOREIGN KEY(report_id,org_id) REFERENCES marketplace_reports(id,org_id),
 FOREIGN KEY(actor_user_id,actor_org_id) REFERENCES users(id,org_id),CHECK(NOT hide_message OR action='resolve'),
 CHECK((content_removed_at IS NULL AND reason IS NOT NULL AND length(btrim(reason)) BETWEEN 1 AND 1000) OR(content_removed_at IS NOT NULL AND reason IS NULL))
);
CREATE TABLE marketplace_moderation_access_events (
 id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,target_org_id UUID NOT NULL,report_id UUID NOT NULL,actor_org_id UUID NOT NULL,actor_user_id UUID NOT NULL,
 outcome TEXT NOT NULL CHECK(outcome IN('allowed','unavailable')),reason_code TEXT NOT NULL CHECK(reason_code IN('reported_context','content_removed','case_closed')),
 bucket TIMESTAMPTZ NOT NULL,occurred_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
 FOREIGN KEY(report_id,target_org_id) REFERENCES marketplace_reports(id,org_id),FOREIGN KEY(actor_user_id,actor_org_id) REFERENCES users(id,org_id),
 UNIQUE(target_org_id,report_id,actor_org_id,actor_user_id,outcome,reason_code,bucket)
);
CREATE INDEX marketplace_moderation_access_expiry ON marketplace_moderation_access_events(occurred_at);
CREATE TABLE marketplace_action_limits (
 org_id UUID NOT NULL,actor_id UUID NOT NULL,action TEXT NOT NULL CHECK(action IN('message_send','report_submit','block_change')),
 scope_key TEXT NOT NULL CHECK(scope_key='account' OR scope_key ~ '^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$'),
 quantity INTEGER NOT NULL CHECK(quantity>0),window_started_at TIMESTAMPTZ NOT NULL,window_seconds INTEGER NOT NULL CHECK(window_seconds IN(900,86400)),
 PRIMARY KEY(org_id,actor_id,action,scope_key),FOREIGN KEY(actor_id,org_id) REFERENCES users(id,org_id)
);
CREATE INDEX marketplace_action_limits_expiry ON marketplace_action_limits(window_started_at);

-- Only the table owner in explicit privacy maintenance may remove immutable lineage.
CREATE FUNCTION preserve_marketplace_version() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='DELETE' AND current_setting('matraca.privacy_maintenance',true)='on'
   AND current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID)) THEN RETURN OLD; END IF;
 RAISE EXCEPTION 'Histórico comercial imutável' USING ERRCODE='23514';
END; $$;
CREATE TRIGGER marketplace_request_version_guard BEFORE UPDATE OR DELETE ON marketplace_request_versions FOR EACH ROW EXECUTE FUNCTION preserve_marketplace_version();
CREATE TRIGGER marketplace_proposal_version_guard BEFORE UPDATE OR DELETE ON marketplace_proposal_versions FOR EACH ROW EXECUTE FUNCTION preserve_marketplace_version();
CREATE FUNCTION preserve_marketplace_request() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='DELETE' THEN
   IF current_setting('matraca.privacy_maintenance',true)='on' AND current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID)) THEN RETURN OLD; END IF;
   RAISE EXCEPTION 'Pedido exige cancelamento ou manutenção de privacidade' USING ERRCODE='23514';
 END IF;
 IF ROW(NEW.id,NEW.org_id,NEW.client_id,NEW.service_type,NEW.client_key,NEW.fingerprint,NEW.created_at)
   IS DISTINCT FROM ROW(OLD.id,OLD.org_id,OLD.client_id,OLD.service_type,OLD.client_key,OLD.fingerprint,OLD.created_at)
   OR OLD.status='cancelled' OR NEW.revision<>OLD.revision+1
   OR NEW.draft_revision<>OLD.draft_revision+(CASE WHEN NEW.draft IS DISTINCT FROM OLD.draft THEN 1 ELSE 0 END)
   OR (OLD.published_version IS NOT NULL AND (NEW.published_version IS NULL OR NEW.published_version<OLD.published_version)) THEN
   RAISE EXCEPTION 'Identidade e revisão do pedido protegidas' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END; $$;
CREATE TRIGGER marketplace_request_guard BEFORE UPDATE OR DELETE ON marketplace_requests FOR EACH ROW EXECUTE FUNCTION preserve_marketplace_request();
CREATE FUNCTION preserve_marketplace_proposal() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='DELETE' THEN
   IF current_setting('matraca.privacy_maintenance',true)='on' AND current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID)) THEN RETURN OLD; END IF;
   RAISE EXCEPTION 'Proposta exige retirada ou manutenção de privacidade' USING ERRCODE='23514';
 END IF;
 IF ROW(NEW.id,NEW.org_id,NEW.request_id,NEW.client_id,NEW.mentor_id,NEW.client_key,NEW.fingerprint,NEW.created_at)
   IS DISTINCT FROM ROW(OLD.id,OLD.org_id,OLD.request_id,OLD.client_id,OLD.mentor_id,OLD.client_key,OLD.fingerprint,OLD.created_at)
   OR NEW.revision<>OLD.revision+1 OR NEW.current_version<OLD.current_version THEN
   RAISE EXCEPTION 'Identidade e revisão da proposta protegidas' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END; $$;
CREATE TRIGGER marketplace_proposal_guard BEFORE UPDATE OR DELETE ON marketplace_proposals FOR EACH ROW EXECUTE FUNCTION preserve_marketplace_proposal();
CREATE FUNCTION preserve_marketplace_selection() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='DELETE' THEN
   IF current_setting('matraca.privacy_maintenance',true)='on' AND current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID)) THEN RETURN OLD; END IF;
   RAISE EXCEPTION 'Seleção exige manutenção de privacidade para remoção' USING ERRCODE='23514';
 END IF;
 IF (to_jsonb(NEW)-ARRAY['status','ended_at','ended_reason']) IS DISTINCT FROM (to_jsonb(OLD)-ARRAY['status','ended_at','ended_reason'])
   OR OLD.status<>'reserved' OR NEW.status='reserved' THEN RAISE EXCEPTION 'Seleção e prazo imutáveis' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END; $$;
CREATE TRIGGER marketplace_selection_guard BEFORE UPDATE OR DELETE ON marketplace_selections FOR EACH ROW EXECUTE FUNCTION preserve_marketplace_selection();
CREATE FUNCTION preserve_marketplace_message() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF current_setting('matraca.privacy_maintenance',true)='on' AND current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID)) THEN
   IF TG_OP='DELETE' THEN RETURN OLD; END IF;
   IF (to_jsonb(NEW)-ARRAY['body','body_removed_at','fingerprint'])=(to_jsonb(OLD)-ARRAY['body','body_removed_at','fingerprint'])
     AND NEW.body IS NULL AND NEW.fingerprint IS NULL AND NEW.body_removed_at IS NOT NULL THEN RETURN NEW; END IF;
 END IF;
 IF TG_OP='DELETE' THEN RAISE EXCEPTION 'Mensagem exige manutenção de privacidade para remoção' USING ERRCODE='23514'; END IF;
 IF (to_jsonb(NEW)-'hidden_at') IS DISTINCT FROM (to_jsonb(OLD)-'hidden_at') OR OLD.hidden_at IS NOT NULL OR NEW.hidden_at IS NULL THEN
   RAISE EXCEPTION 'Corpo e autoria da mensagem são imutáveis' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END; $$;
CREATE TRIGGER marketplace_message_guard BEFORE UPDATE OR DELETE ON marketplace_messages FOR EACH ROW EXECUTE FUNCTION preserve_marketplace_message();
CREATE FUNCTION preserve_marketplace_block() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF ROW(NEW.org_id,NEW.blocker_id,NEW.blocked_id,NEW.created_at) IS DISTINCT FROM ROW(OLD.org_id,OLD.blocker_id,OLD.blocked_id,OLD.created_at)
   OR NEW.revision<>OLD.revision+1 THEN RAISE EXCEPTION 'Identidade e revisão do bloqueio protegidas' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END; $$;
CREATE TRIGGER marketplace_block_guard BEFORE UPDATE ON marketplace_blocks FOR EACH ROW EXECUTE FUNCTION preserve_marketplace_block();
CREATE FUNCTION preserve_marketplace_report() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF current_setting('matraca.privacy_maintenance',true)='on' AND current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID)) THEN
   IF TG_OP='DELETE' THEN RETURN OLD; END IF;
   IF (to_jsonb(NEW)-ARRAY['description','content_removed_at','fingerprint'])=(to_jsonb(OLD)-ARRAY['description','content_removed_at','fingerprint'])
     AND NEW.description IS NULL AND NEW.fingerprint IS NULL AND NEW.content_removed_at IS NOT NULL THEN RETURN NEW; END IF;
 END IF;
 IF TG_OP='DELETE' THEN RAISE EXCEPTION 'Denúncia exige manutenção de privacidade' USING ERRCODE='23514'; END IF;
 IF (to_jsonb(NEW)-ARRAY['status','revision','closed_at']) IS DISTINCT FROM (to_jsonb(OLD)-ARRAY['status','revision','closed_at'])
   OR OLD.status<>'open' OR NEW.status='open' OR NEW.revision<>OLD.revision+1 THEN
   RAISE EXCEPTION 'Denúncia só pode receber uma decisão' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END; $$;
CREATE TRIGGER marketplace_report_guard BEFORE UPDATE OR DELETE ON marketplace_reports FOR EACH ROW EXECUTE FUNCTION preserve_marketplace_report();
CREATE FUNCTION preserve_marketplace_report_decision() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF current_setting('matraca.privacy_maintenance',true)='on' AND current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID)) THEN
   IF TG_OP='DELETE' THEN RETURN OLD; END IF;
   IF (to_jsonb(NEW)-ARRAY['reason','content_removed_at'])=(to_jsonb(OLD)-ARRAY['reason','content_removed_at'])
     AND NEW.reason IS NULL AND NEW.content_removed_at IS NOT NULL THEN RETURN NEW; END IF;
 END IF;
 RAISE EXCEPTION 'Decisão de moderação imutável' USING ERRCODE='23514';
END; $$;
CREATE TRIGGER marketplace_report_decision_guard BEFORE UPDATE OR DELETE ON marketplace_report_decisions FOR EACH ROW EXECUTE FUNCTION preserve_marketplace_report_decision();
