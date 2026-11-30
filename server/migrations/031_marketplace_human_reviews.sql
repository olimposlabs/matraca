ALTER TABLE marketplace_orders ADD COLUMN human_review_work_started_at TIMESTAMPTZ;
ALTER TABLE marketplace_orders ADD COLUMN human_review_cancellation_pending_at TIMESTAMPTZ;
ALTER TABLE marketplace_orders ADD COLUMN human_review_cancellation_reason TEXT CHECK(human_review_cancellation_reason IN('client_requested','mentor_requested','operator_requested','material_unavailable','privacy_removed'));
ALTER TABLE marketplace_orders ADD CHECK(human_review_work_started_at IS NULL OR(service_type='human_review' AND contracted_at IS NOT NULL));
ALTER TABLE marketplace_orders ADD CHECK((human_review_cancellation_pending_at IS NULL)=(human_review_cancellation_reason IS NULL));
ALTER TABLE marketplace_orders ADD CHECK(human_review_cancellation_pending_at IS NULL OR human_review_work_started_at IS NOT NULL);
ALTER TABLE marketplace_orders DROP CONSTRAINT marketplace_orders_cancellation_reason_check;
ALTER TABLE marketplace_orders ADD CHECK(cancellation_reason IN('client_cancelled','mentor_cancelled','operator_cancelled','payment_declined','payment_cancelled','checkout_expired','selection_unavailable','mentor_ineligible','pair_blocked','service_unavailable','privacy_removed','material_unavailable'));
ALTER TABLE marketplace_order_events DROP CONSTRAINT marketplace_order_events_kind_check;
ALTER TABLE marketplace_order_events ADD CHECK(kind IN('created','activated','cancelled','work_started','cancellation_requested'));
ALTER TABLE marketplace_order_events DROP CONSTRAINT marketplace_order_events_reason_code_check;
ALTER TABLE marketplace_order_events ADD CHECK(reason_code IN('client_cancelled','mentor_cancelled','operator_cancelled','payment_declined','payment_cancelled','checkout_expired','selection_unavailable','mentor_ineligible','pair_blocked','service_unavailable','privacy_removed','material_unavailable','client_requested','mentor_requested','operator_requested'));
CREATE OR REPLACE FUNCTION preserve_marketplace_order() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='DELETE' THEN RAISE EXCEPTION 'Fatos mínimos do pedido são preservados' USING ERRCODE='23514'; END IF;
 IF current_setting('matraca.privacy_maintenance',true)='on' AND current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID))
   AND (to_jsonb(NEW)-ARRAY['offer_id','offer_version','request_id','request_version','proposal_id','proposal_version','selection_id','source_removed_at'])
    =(to_jsonb(OLD)-ARRAY['offer_id','offer_version','request_id','request_version','proposal_id','proposal_version','selection_id','source_removed_at'])
   AND NEW.source_removed_at IS NOT NULL AND num_nonnulls(NEW.offer_id,NEW.offer_version,NEW.request_id,NEW.request_version,NEW.proposal_id,NEW.proposal_version,NEW.selection_id)=0 THEN RETURN NEW; END IF;
 IF OLD.service_type='human_review' AND OLD.status='awaiting_inputs' AND NEW.revision=OLD.revision+1 AND
   (to_jsonb(NEW)-ARRAY['revision','updated_at','human_review_work_started_at','human_review_cancellation_pending_at','human_review_cancellation_reason'])=
   (to_jsonb(OLD)-ARRAY['revision','updated_at','human_review_work_started_at','human_review_cancellation_pending_at','human_review_cancellation_reason']) THEN
   IF OLD.human_review_work_started_at IS NULL AND NEW.human_review_work_started_at IS NOT NULL
     AND NEW.human_review_cancellation_pending_at IS NULL AND NEW.human_review_cancellation_reason IS NULL THEN RETURN NEW; END IF;
   IF OLD.human_review_work_started_at IS NOT NULL AND NEW.human_review_work_started_at=OLD.human_review_work_started_at
     AND OLD.human_review_cancellation_pending_at IS NULL AND NEW.human_review_cancellation_pending_at IS NOT NULL AND NEW.human_review_cancellation_reason IS NOT NULL THEN RETURN NEW; END IF;
 END IF;
 IF (to_jsonb(NEW)-ARRAY['status','revision','updated_at','contracted_at','cancelled_at','cancellation_reason'])
   IS DISTINCT FROM(to_jsonb(OLD)-ARRAY['status','revision','updated_at','contracted_at','cancelled_at','cancellation_reason'])
   OR NEW.revision<>OLD.revision+1 OR OLD.status='cancelled' OR NEW.status=OLD.status
   OR(OLD.status='awaiting_inputs' AND NEW.status<>'cancelled')
   OR(OLD.contracted_at IS NOT NULL AND NEW.contracted_at IS DISTINCT FROM OLD.contracted_at) THEN
   RAISE EXCEPTION 'Pedido e condições financeiras são protegidos' USING ERRCODE='23514';
 END IF; RETURN NEW;
END; $$;

CREATE TABLE marketplace_human_reviews (
 org_id UUID NOT NULL,order_id UUID NOT NULL,client_id UUID NOT NULL,mentor_id UUID NOT NULL,recording_id UUID NOT NULL,recording_grant_id UUID NOT NULL,
 revision INTEGER NOT NULL DEFAULT 1 CHECK(revision>0),status TEXT NOT NULL CHECK(status IN('in_progress','delivered','in_revision','completed')),
 context JSONB NOT NULL CHECK(jsonb_typeof(context)='object'),draft JSONB NOT NULL CHECK(jsonb_typeof(draft)='object'),
 inputs_accepted_at TIMESTAMPTZ NOT NULL,work_started_at TIMESTAMPTZ NOT NULL,delivery_due_at TIMESTAMPTZ NOT NULL,
 published_version INTEGER CHECK(published_version>0),delivered_at TIMESTAMPTZ,clarification_until TIMESTAMPTZ,
 clarification TEXT CHECK(length(clarification) BETWEEN 1 AND 2000),clarification_requested_at TIMESTAMPTZ,clarification_due_at TIMESTAMPTZ,completed_at TIMESTAMPTZ,
 created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(org_id,order_id),UNIQUE(org_id,order_id,mentor_id),FOREIGN KEY(order_id,org_id,client_id,mentor_id) REFERENCES marketplace_orders(id,org_id,client_id,mentor_id),
 FOREIGN KEY(recording_grant_id,org_id,order_id,recording_id) REFERENCES marketplace_material_grants(id,org_id,order_id,recording_id),
 CHECK(inputs_accepted_at<=work_started_at AND delivery_due_at>=inputs_accepted_at),CHECK((published_version IS NULL)=(delivered_at IS NULL)),
 CHECK((clarification IS NULL)=(clarification_requested_at IS NULL)),CHECK((clarification IS NULL)=(clarification_due_at IS NULL)),
 CHECK((status='in_progress' AND published_version IS NULL) OR(status='delivered' AND published_version IS NOT NULL) OR(status='in_revision' AND clarification IS NOT NULL AND published_version IS NOT NULL) OR(status='completed' AND published_version IS NOT NULL AND completed_at IS NOT NULL))
);
CREATE TABLE marketplace_human_review_deliveries (
 org_id UUID NOT NULL,order_id UUID NOT NULL,version INTEGER NOT NULL CHECK(version BETWEEN 1 AND 2),author_id UUID NOT NULL,
 document JSONB NOT NULL CHECK(jsonb_typeof(document)='object'),created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(org_id,order_id,version),FOREIGN KEY(org_id,order_id,author_id) REFERENCES marketplace_human_reviews(org_id,order_id,mentor_id),FOREIGN KEY(author_id,org_id) REFERENCES users(id,org_id)
);
ALTER TABLE marketplace_human_reviews ADD FOREIGN KEY(org_id,order_id,published_version) REFERENCES marketplace_human_review_deliveries(org_id,order_id,version) DEFERRABLE INITIALLY DEFERRED;
CREATE TABLE marketplace_human_review_commands (
 org_id UUID NOT NULL,order_id UUID NOT NULL,actor_id UUID NOT NULL,client_key UUID NOT NULL,fingerprint TEXT NOT NULL CHECK(fingerprint~'^[a-f0-9]{64}$'),
 kind TEXT NOT NULL CHECK(kind IN('start','draft','submit','clarification','accept')),revision INTEGER NOT NULL CHECK(revision>0),created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(org_id,order_id,actor_id,client_key),UNIQUE(org_id,order_id,revision),FOREIGN KEY(org_id,order_id) REFERENCES marketplace_human_reviews(org_id,order_id),FOREIGN KEY(actor_id,org_id) REFERENCES users(id,org_id)
);
CREATE TABLE marketplace_human_review_outbox (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(),org_id UUID NOT NULL,order_id UUID NOT NULL,recipient_id UUID NOT NULL,event_key TEXT NOT NULL,
 kind TEXT NOT NULL CHECK(kind IN('delivered','clarification_requested','accepted')),version INTEGER NOT NULL CHECK(version BETWEEN 1 AND 2),
 created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),UNIQUE(org_id,event_key),
 FOREIGN KEY(org_id,order_id,version) REFERENCES marketplace_human_review_deliveries(org_id,order_id,version),FOREIGN KEY(recipient_id,org_id) REFERENCES users(id,org_id)
);
CREATE FUNCTION preserve_marketplace_human_review() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='DELETE' THEN
  IF current_setting('matraca.privacy_maintenance',true)='on' AND current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID)) THEN RETURN OLD; END IF;
  RAISE EXCEPTION 'Avaliação humana exige manutenção autorizada' USING ERRCODE='23514';
 END IF;
 IF (to_jsonb(NEW)-ARRAY['revision','status','draft','published_version','delivered_at','clarification_until','clarification','clarification_requested_at','clarification_due_at','completed_at','updated_at'])
   IS DISTINCT FROM(to_jsonb(OLD)-ARRAY['revision','status','draft','published_version','delivered_at','clarification_until','clarification','clarification_requested_at','clarification_due_at','completed_at','updated_at'])
   OR NEW.revision<>OLD.revision+1 OR OLD.status='completed' OR(OLD.clarification IS NOT NULL AND ROW(NEW.clarification,NEW.clarification_requested_at,NEW.clarification_due_at) IS DISTINCT FROM ROW(OLD.clarification,OLD.clarification_requested_at,OLD.clarification_due_at))
   OR(OLD.published_version IS NOT NULL AND(NEW.published_version IS NULL OR NEW.published_version<OLD.published_version)) THEN
   RAISE EXCEPTION 'Contexto e histórico humano protegidos' USING ERRCODE='23514';
 END IF; RETURN NEW;
END; $$;
CREATE TRIGGER marketplace_human_review_guard BEFORE UPDATE OR DELETE ON marketplace_human_reviews FOR EACH ROW EXECUTE FUNCTION preserve_marketplace_human_review();
CREATE TRIGGER marketplace_human_delivery_guard BEFORE UPDATE OR DELETE ON marketplace_human_review_deliveries FOR EACH ROW EXECUTE FUNCTION preserve_marketplace_material_history();
CREATE TRIGGER marketplace_human_command_guard BEFORE UPDATE OR DELETE ON marketplace_human_review_commands FOR EACH ROW EXECUTE FUNCTION preserve_marketplace_material_history();
CREATE TRIGGER marketplace_human_outbox_guard BEFORE UPDATE OR DELETE ON marketplace_human_review_outbox FOR EACH ROW EXECUTE FUNCTION preserve_marketplace_material_history();
