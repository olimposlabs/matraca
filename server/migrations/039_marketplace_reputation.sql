ALTER TABLE marketplace_action_limits DROP CONSTRAINT marketplace_action_limits_action_check;
ALTER TABLE marketplace_action_limits ADD CONSTRAINT marketplace_action_limits_action_check
  CHECK(action IN('message_send','report_submit','block_change','reputation_edit','reputation_report'));

-- The acceptance authorization is created only by explicit service acceptance, independently of payout settlement.
CREATE FUNCTION marketplace_reputation_accepted(target_org UUID,target_order UUID) RETURNS BOOLEAN
LANGUAGE SQL STABLE AS $$
  SELECT EXISTS(SELECT 1 FROM marketplace_payout_authorizations proof
    WHERE (proof.org_id,proof.order_id,proof.source_id)=(target_org,target_order,target_order) AND proof.kind='acceptance')
    AND EXISTS(SELECT 1 FROM marketplace_money_entries capture
      WHERE (capture.org_id,capture.order_id)=(target_org,target_order) AND capture.kind='capture' AND capture.gross_delta_cents>0)
$$;

CREATE TABLE marketplace_reputations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(), org_id UUID NOT NULL, order_id UUID NOT NULL,
  client_id UUID NOT NULL, mentor_id UUID NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1 CHECK(revision>0),
  content_revision INTEGER NOT NULL DEFAULT 1 CHECK(content_revision BETWEEN 1 AND revision),
  hidden_by_report_id UUID, hidden_reply_by_report_id UUID, removed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(org_id,order_id), UNIQUE(id,org_id,order_id),
  FOREIGN KEY(order_id,org_id,client_id,mentor_id) REFERENCES marketplace_orders(id,org_id,client_id,mentor_id),
  CHECK(client_id<>mentor_id), CHECK(removed_at IS NULL OR num_nonnulls(hidden_by_report_id,hidden_reply_by_report_id)=0)
);
CREATE INDEX marketplace_reputation_public_by_mentor ON marketplace_reputations(org_id,mentor_id,created_at DESC,id)
  WHERE hidden_by_report_id IS NULL AND removed_at IS NULL;
CREATE INDEX marketplace_reputation_retention ON marketplace_reputations(order_id) WHERE removed_at IS NULL;

CREATE TABLE marketplace_reputation_versions (
  review_id UUID NOT NULL, org_id UUID NOT NULL, order_id UUID NOT NULL,
  revision INTEGER NOT NULL CHECK(revision>0), side TEXT NOT NULL CHECK(side IN('client','mentor')),
  rating SMALLINT CHECK(rating BETWEEN 1 AND 5),
  comment TEXT CHECK(length(btrim(comment)) BETWEEN 1 AND 1000),
  reply TEXT CHECK(length(btrim(reply)) BETWEEN 1 AND 1000),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(review_id,org_id,order_id,revision),
  FOREIGN KEY(review_id,org_id,order_id) REFERENCES marketplace_reputations(id,org_id,order_id),
  CHECK(rating IS NOT NULL OR (comment IS NULL AND reply IS NULL))
);
ALTER TABLE marketplace_reputations ADD CONSTRAINT marketplace_reputation_current_version
  FOREIGN KEY(id,org_id,order_id,content_revision)
  REFERENCES marketplace_reputation_versions(review_id,org_id,order_id,revision) DEFERRABLE INITIALLY DEFERRED;

CREATE TABLE marketplace_reputation_reports (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(), review_id UUID NOT NULL, org_id UUID NOT NULL, order_id UUID NOT NULL,
  content_revision INTEGER NOT NULL CHECK(content_revision>0), side TEXT NOT NULL CHECK(side IN('client','mentor')),
  category TEXT NOT NULL CHECK(category IN('spam','harassment','privacy','other')),
  description TEXT CHECK(length(btrim(description)) BETWEEN 1 AND 1000),
  revision INTEGER NOT NULL DEFAULT 1 CHECK(revision>0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(), closed_at TIMESTAMPTZ,
  UNIQUE(id,review_id,org_id,order_id), UNIQUE(review_id,content_revision,side),
  FOREIGN KEY(review_id,org_id,order_id,content_revision)
    REFERENCES marketplace_reputation_versions(review_id,org_id,order_id,revision)
);
CREATE INDEX marketplace_reputation_report_queue ON marketplace_reputation_reports((closed_at IS NULL),created_at,id);
ALTER TABLE marketplace_reputations ADD CONSTRAINT marketplace_reputation_reported_moderation
  FOREIGN KEY(hidden_by_report_id,id,org_id,order_id) REFERENCES marketplace_reputation_reports(id,review_id,org_id,order_id);
ALTER TABLE marketplace_reputations ADD CONSTRAINT marketplace_reputation_reported_reply_moderation
  FOREIGN KEY(hidden_reply_by_report_id,id,org_id,order_id) REFERENCES marketplace_reputation_reports(id,review_id,org_id,order_id);

CREATE TABLE marketplace_reputation_commands (
  review_id UUID NOT NULL, org_id UUID NOT NULL, order_id UUID NOT NULL,
  actor_org_id UUID NOT NULL, actor_user_id UUID NOT NULL, client_key UUID NOT NULL, review_revision INTEGER NOT NULL CHECK(review_revision>0),
  action TEXT NOT NULL CHECK(action IN('write','reply','report','keep','hide','restore')),
  report_id UUID, fingerprint TEXT CHECK(fingerprint~'^[a-f0-9]{64}$'),
  decision_reason TEXT CHECK(length(btrim(decision_reason)) BETWEEN 1 AND 1000),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(org_id,order_id,actor_org_id,actor_user_id,client_key),
  UNIQUE(review_id,review_revision),
  FOREIGN KEY(review_id,org_id,order_id) REFERENCES marketplace_reputations(id,org_id,order_id),
  FOREIGN KEY(report_id,review_id,org_id,order_id) REFERENCES marketplace_reputation_reports(id,review_id,org_id,order_id),
  FOREIGN KEY(actor_user_id,actor_org_id) REFERENCES users(id,org_id),
  CHECK((report_id IS NULL)=(action IN('write','reply'))),
  CHECK(decision_reason IS NULL OR action IN('keep','hide','restore'))
);
CREATE INDEX marketplace_reputation_report_history ON marketplace_reputation_commands(report_id,review_revision);

CREATE FUNCTION enforce_marketplace_reputation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='INSERT' THEN
    IF NEW.revision=1 AND NEW.content_revision=1 AND NEW.removed_at IS NULL
      AND num_nonnulls(NEW.hidden_by_report_id,NEW.hidden_reply_by_report_id)=0
      AND marketplace_reputation_accepted(NEW.org_id,NEW.order_id) THEN RETURN NEW; END IF;
    RAISE EXCEPTION 'Avaliação exige captura e aceite do comprador' USING ERRCODE='23514';
  END IF;
  IF TG_OP='DELETE' OR OLD.removed_at IS NOT NULL OR NEW.revision<>OLD.revision+1
    OR (NEW.id,NEW.org_id,NEW.order_id,NEW.client_id,NEW.mentor_id,NEW.created_at)
      IS DISTINCT FROM (OLD.id,OLD.org_id,OLD.order_id,OLD.client_id,OLD.mentor_id,OLD.created_at)
    OR NEW.content_revision NOT IN(OLD.content_revision,NEW.revision)
    OR (NEW.removed_at IS NOT NULL AND (
      current_setting('matraca.privacy_maintenance',true) IS DISTINCT FROM 'on'
      OR current_user<>pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID))
    )) THEN
    RAISE EXCEPTION 'Identidade, revisão e remoção de avaliação protegidas' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER marketplace_reputation_guard BEFORE INSERT OR UPDATE OR DELETE ON marketplace_reputations
  FOR EACH ROW EXECUTE FUNCTION enforce_marketplace_reputation();

CREATE FUNCTION preserve_marketplace_reputation_audit() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='UPDATE' AND current_setting('matraca.privacy_maintenance',true)='on'
    AND current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID))
    AND (to_jsonb(NEW)-TG_ARGV)=(to_jsonb(OLD)-TG_ARGV) AND NOT (jsonb_strip_nulls(to_jsonb(NEW)) ?| TG_ARGV) THEN RETURN NEW; END IF;
  RAISE EXCEPTION 'Trilha de avaliação imutável' USING ERRCODE='23514';
END;
$$;
CREATE TRIGGER marketplace_reputation_version_guard BEFORE UPDATE OR DELETE ON marketplace_reputation_versions
  FOR EACH ROW EXECUTE FUNCTION preserve_marketplace_reputation_audit('rating','comment','reply');
CREATE TRIGGER marketplace_reputation_command_guard BEFORE UPDATE OR DELETE ON marketplace_reputation_commands
  FOR EACH ROW EXECUTE FUNCTION preserve_marketplace_reputation_audit('fingerprint','decision_reason');

CREATE FUNCTION preserve_marketplace_reputation_report() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='UPDATE' AND NEW.revision=OLD.revision+1
    AND (to_jsonb(NEW)-ARRAY['description','revision','closed_at'])=(to_jsonb(OLD)-ARRAY['description','revision','closed_at'])
    AND ((OLD.description=NEW.description AND OLD.closed_at IS NULL AND NEW.closed_at IS NOT NULL)
      OR (NEW.description IS NULL AND NEW.closed_at IS NOT NULL AND current_setting('matraca.privacy_maintenance',true)='on'
        AND current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID)))) THEN RETURN NEW; END IF;
  RAISE EXCEPTION 'Denúncia e histórico de avaliação protegidos' USING ERRCODE='23514';
END;
$$;
CREATE TRIGGER marketplace_reputation_report_guard BEFORE UPDATE OR DELETE ON marketplace_reputation_reports
  FOR EACH ROW EXECUTE FUNCTION preserve_marketplace_reputation_report();

CREATE FUNCTION audit_marketplace_reputation_visibility() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE decision_action TEXT; decision_report UUID; reporter TEXT; prior_hidden UUID; next_hidden UUID;
BEGIN
  IF NEW.removed_at IS NOT NULL OR (NEW.hidden_by_report_id,NEW.hidden_reply_by_report_id)
    IS NOT DISTINCT FROM (OLD.hidden_by_report_id,OLD.hidden_reply_by_report_id) THEN RETURN NULL; END IF;
  SELECT command.action,report.id,report.side INTO decision_action,decision_report,reporter
  FROM marketplace_reputation_commands command JOIN marketplace_reputation_reports report ON report.id=command.report_id
  WHERE (command.review_id,command.org_id,command.order_id,command.review_revision)=(NEW.id,NEW.org_id,NEW.order_id,NEW.revision);
  IF reporter='mentor' AND NEW.hidden_reply_by_report_id IS NOT DISTINCT FROM OLD.hidden_reply_by_report_id THEN
    prior_hidden:=OLD.hidden_by_report_id; next_hidden:=NEW.hidden_by_report_id;
  ELSIF reporter='client' AND NEW.hidden_by_report_id IS NOT DISTINCT FROM OLD.hidden_by_report_id THEN
    prior_hidden:=OLD.hidden_reply_by_report_id; next_hidden:=NEW.hidden_reply_by_report_id;
  ELSE
    RAISE EXCEPTION 'Alteração de visibilidade exige moderação auditada' USING ERRCODE='23514';
  END IF;
  IF (decision_action='hide' AND next_hidden=decision_report)
    OR (decision_action='restore' AND next_hidden IS NULL AND prior_hidden=decision_report) THEN RETURN NULL; END IF;
  RAISE EXCEPTION 'Alteração de visibilidade exige moderação auditada' USING ERRCODE='23514';
END;
$$;
CREATE CONSTRAINT TRIGGER marketplace_reputation_visibility_audit AFTER UPDATE ON marketplace_reputations
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION audit_marketplace_reputation_visibility();
