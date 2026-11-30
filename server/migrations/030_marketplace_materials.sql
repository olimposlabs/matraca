CREATE TABLE marketplace_order_materials (
 org_id UUID NOT NULL,order_id UUID NOT NULL,client_id UUID NOT NULL,mentor_id UUID NOT NULL,
 revision INTEGER NOT NULL CHECK(revision>0),created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(org_id,order_id),FOREIGN KEY(order_id,org_id,client_id,mentor_id) REFERENCES marketplace_orders(id,org_id,client_id,mentor_id)
);
CREATE TABLE marketplace_material_grants (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(),org_id UUID NOT NULL,order_id UUID NOT NULL,client_id UUID NOT NULL,mentor_id UUID NOT NULL,
 resource_type TEXT NOT NULL CHECK(resource_type IN('recording','evaluation_report')),recording_id UUID NOT NULL,evaluation_id UUID,parent_grant_id UUID,
 purpose TEXT NOT NULL CHECK(purpose IN('private_lesson','human_review','development_mentoring')),notice_version TEXT NOT NULL CHECK(length(notice_version) BETWEEN 1 AND 100),
 materials_revision INTEGER NOT NULL CHECK(materials_revision>0),granted_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
 resource_expires_at TIMESTAMPTZ NOT NULL,expires_at TIMESTAMPTZ NOT NULL,revoked_at TIMESTAMPTZ,
 revocation_reason TEXT CHECK(revocation_reason IN('client_revoked','replaced','parent_revoked','expired','resource_unavailable','order_unavailable','mentor_ineligible','pair_blocked','privacy_removed')),
 UNIQUE(id,org_id,order_id),UNIQUE(id,org_id,order_id,recording_id),UNIQUE(id,org_id,order_id,client_id,mentor_id,recording_id),
 FOREIGN KEY(org_id,order_id) REFERENCES marketplace_order_materials(org_id,order_id),
 FOREIGN KEY(order_id,org_id,client_id,mentor_id) REFERENCES marketplace_orders(id,org_id,client_id,mentor_id),
 FOREIGN KEY(recording_id,org_id,client_id) REFERENCES recordings(id,org_id,student_id),
 FOREIGN KEY(evaluation_id,org_id,client_id,recording_id) REFERENCES evaluation_requests(id,org_id,student_id,recording_id),
 FOREIGN KEY(parent_grant_id,org_id,order_id,client_id,mentor_id,recording_id) REFERENCES marketplace_material_grants(id,org_id,order_id,client_id,mentor_id,recording_id),
 CHECK((resource_type='recording' AND evaluation_id IS NULL AND parent_grant_id IS NULL) OR(resource_type='evaluation_report' AND evaluation_id IS NOT NULL AND parent_grant_id IS NOT NULL)),
 CHECK(parent_grant_id<>id),CHECK(granted_at<expires_at AND expires_at<=resource_expires_at),CHECK((revoked_at IS NULL)=(revocation_reason IS NULL))
);
CREATE UNIQUE INDEX marketplace_material_slot ON marketplace_material_grants(org_id,order_id,resource_type) WHERE revoked_at IS NULL;
CREATE INDEX marketplace_material_resource ON marketplace_material_grants(org_id,recording_id);
CREATE INDEX marketplace_material_expiry ON marketplace_material_grants(expires_at);
CREATE TABLE marketplace_material_commands (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(),org_id UUID NOT NULL,order_id UUID NOT NULL,actor_id UUID NOT NULL,client_key UUID NOT NULL,
 fingerprint TEXT NOT NULL CHECK(fingerprint~'^[a-f0-9]{64}$'),kind TEXT NOT NULL CHECK(kind IN('grant','revoke')),
 materials_revision INTEGER NOT NULL CHECK(materials_revision>0),grant_id UUID NOT NULL,created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
 UNIQUE(org_id,order_id,actor_id,client_key),UNIQUE(org_id,order_id,materials_revision),
 FOREIGN KEY(grant_id,org_id,order_id) REFERENCES marketplace_material_grants(id,org_id,order_id),FOREIGN KEY(actor_id,org_id) REFERENCES users(id,org_id)
);
CREATE TABLE marketplace_material_read_leases (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(),org_id UUID NOT NULL,order_id UUID NOT NULL,grant_id UUID NOT NULL,recording_id UUID NOT NULL,
 actor_org_id UUID NOT NULL,actor_user_id UUID NOT NULL,started_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),hard_expires_at TIMESTAMPTZ NOT NULL,
 lease_until TIMESTAMPTZ NOT NULL,renewed_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),closed_at TIMESTAMPTZ,cancelled_at TIMESTAMPTZ,
 FOREIGN KEY(grant_id,org_id,order_id,recording_id) REFERENCES marketplace_material_grants(id,org_id,order_id,recording_id),
 FOREIGN KEY(order_id,org_id) REFERENCES marketplace_orders(id,org_id),FOREIGN KEY(actor_user_id,actor_org_id) REFERENCES users(id,org_id),
 CHECK(started_at<lease_until AND lease_until<=hard_expires_at),
 CHECK(lease_until<=renewed_at+interval '5 seconds'),CHECK(hard_expires_at<=started_at+interval '10 minutes')
);
CREATE INDEX marketplace_material_reader_resource ON marketplace_material_read_leases(recording_id,lease_until) WHERE closed_at IS NULL AND cancelled_at IS NULL;
CREATE INDEX marketplace_material_reader_grant ON marketplace_material_read_leases(grant_id,lease_until) WHERE closed_at IS NULL AND cancelled_at IS NULL;
CREATE INDEX marketplace_material_reader_cleanup ON marketplace_material_read_leases(lease_until);
CREATE TABLE marketplace_material_access_events (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(),org_id UUID NOT NULL,actor_org_id UUID NOT NULL,actor_user_id UUID NOT NULL,order_id UUID,grant_id UUID,
 action TEXT NOT NULL CHECK(action IN('metadata','media','report','download','export')),outcome TEXT NOT NULL CHECK(outcome IN('allowed','denied','unavailable')),
 reason TEXT CHECK(reason IN('scope_denied','not_found','consent_revoked','grant_expired','resource_expired','resource_unavailable','order_unavailable','mentor_ineligible','pair_blocked','privacy_removed')),
 bucket TIMESTAMPTZ NOT NULL,created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
 FOREIGN KEY(actor_user_id,actor_org_id) REFERENCES users(id,org_id),FOREIGN KEY(order_id,org_id) REFERENCES marketplace_orders(id,org_id),
 FOREIGN KEY(grant_id,org_id,order_id) REFERENCES marketplace_material_grants(id,org_id,order_id),
 CHECK(grant_id IS NULL OR order_id IS NOT NULL),CHECK(outcome<>'allowed' OR(order_id IS NOT NULL AND grant_id IS NOT NULL)),
 UNIQUE NULLS NOT DISTINCT(org_id,actor_org_id,actor_user_id,order_id,grant_id,action,outcome,reason,bucket)
);
CREATE INDEX marketplace_material_access_retention ON marketplace_material_access_events(created_at);

CREATE FUNCTION preserve_marketplace_materials() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='DELETE' THEN
  IF current_setting('matraca.privacy_maintenance',true)='on' AND current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID)) THEN RETURN OLD; END IF;
  RAISE EXCEPTION 'Materiais exigem manutenção autorizada' USING ERRCODE='23514';
 END IF;
 IF (to_jsonb(NEW)-ARRAY['revision','updated_at']) IS DISTINCT FROM(to_jsonb(OLD)-ARRAY['revision','updated_at']) OR NEW.revision<>OLD.revision+1 THEN
  RAISE EXCEPTION 'Revisão dos materiais protegida' USING ERRCODE='23514';
 END IF; RETURN NEW;
END; $$;
CREATE TRIGGER marketplace_materials_guard BEFORE UPDATE OR DELETE ON marketplace_order_materials FOR EACH ROW EXECUTE FUNCTION preserve_marketplace_materials();

CREATE FUNCTION preserve_marketplace_material_grant() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE parent marketplace_material_grants; target marketplace_orders;
BEGIN
 IF TG_OP='DELETE' THEN
  IF current_setting('matraca.privacy_maintenance',true)='on' AND current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID)) THEN RETURN OLD; END IF;
  RAISE EXCEPTION 'Concessão exige revogação' USING ERRCODE='23514';
 END IF;
 IF TG_OP='UPDATE' THEN
  IF (to_jsonb(NEW)-ARRAY['revoked_at','revocation_reason']) IS DISTINCT FROM(to_jsonb(OLD)-ARRAY['revoked_at','revocation_reason'])
    OR OLD.revoked_at IS NOT NULL OR NEW.revoked_at IS NULL THEN RAISE EXCEPTION 'Concessão imutável e revogação terminal' USING ERRCODE='23514'; END IF;
  RETURN NEW;
 END IF;
 SELECT * INTO target FROM marketplace_orders WHERE id=NEW.order_id AND org_id=NEW.org_id;
 IF NEW.purpose<>target.service_type OR NEW.expires_at>target.content_expires_at THEN RAISE EXCEPTION 'Concessão fora da finalidade ou prazo do pedido' USING ERRCODE='23514'; END IF;
 IF NEW.parent_grant_id IS NOT NULL THEN
  SELECT * INTO parent FROM marketplace_material_grants WHERE id=NEW.parent_grant_id;
  IF parent.resource_type IS DISTINCT FROM 'recording' OR parent.revoked_at IS NOT NULL OR parent.expires_at<=clock_timestamp()
    OR NEW.expires_at>parent.expires_at THEN RAISE EXCEPTION 'Concessão principal indisponível' USING ERRCODE='23514'; END IF;
 END IF; RETURN NEW;
END; $$;
CREATE TRIGGER marketplace_material_grant_guard BEFORE INSERT OR UPDATE OR DELETE ON marketplace_material_grants FOR EACH ROW EXECUTE FUNCTION preserve_marketplace_material_grant();

CREATE FUNCTION preserve_marketplace_material_history() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='DELETE' AND current_setting('matraca.privacy_maintenance',true)='on' AND current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID)) THEN RETURN OLD; END IF;
 RAISE EXCEPTION 'Trilha de materiais imutável' USING ERRCODE='23514';
END; $$;
CREATE TRIGGER marketplace_material_command_guard BEFORE UPDATE OR DELETE ON marketplace_material_commands FOR EACH ROW EXECUTE FUNCTION preserve_marketplace_material_history();
CREATE TRIGGER marketplace_material_access_guard BEFORE UPDATE OR DELETE ON marketplace_material_access_events FOR EACH ROW EXECUTE FUNCTION preserve_marketplace_material_history();

CREATE FUNCTION preserve_marketplace_material_reader() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='DELETE' THEN
  IF current_setting('matraca.privacy_maintenance',true)='on' AND current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID)) THEN RETURN OLD; END IF;
  RAISE EXCEPTION 'Leitor exige fechamento' USING ERRCODE='23514';
 END IF;
 IF (to_jsonb(NEW)-ARRAY['lease_until','renewed_at','closed_at','cancelled_at']) IS DISTINCT FROM(to_jsonb(OLD)-ARRAY['lease_until','renewed_at','closed_at','cancelled_at'])
   OR(OLD.closed_at IS NOT NULL AND NEW.closed_at IS DISTINCT FROM OLD.closed_at)
   OR(OLD.cancelled_at IS NOT NULL AND NEW.cancelled_at IS DISTINCT FROM OLD.cancelled_at)
   OR(NEW.lease_until IS DISTINCT FROM OLD.lease_until AND(OLD.closed_at IS NOT NULL OR OLD.cancelled_at IS NOT NULL OR OLD.lease_until<=clock_timestamp() OR NEW.lease_until<OLD.lease_until)) THEN
  RAISE EXCEPTION 'Lease encerrada não pode reviver' USING ERRCODE='23514';
 END IF; RETURN NEW;
END; $$;
CREATE TRIGGER marketplace_material_reader_guard BEFORE UPDATE OR DELETE ON marketplace_material_read_leases FOR EACH ROW EXECUTE FUNCTION preserve_marketplace_material_reader();
