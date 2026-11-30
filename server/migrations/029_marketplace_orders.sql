ALTER TABLE marketplace_requests DROP CONSTRAINT marketplace_requests_status_check;
ALTER TABLE marketplace_requests ADD CONSTRAINT marketplace_requests_status_check CHECK(status IN('draft','open','paused','selection_reserved','expired','cancelled','contracted'));
ALTER TABLE marketplace_requests DROP CONSTRAINT marketplace_requests_check2;
ALTER TABLE marketplace_requests ADD CONSTRAINT marketplace_request_publication_state CHECK((status='draft' AND published_version IS NULL AND expires_at IS NULL) OR
 (status IN('open','paused','selection_reserved','expired','contracted') AND published_version IS NOT NULL AND expires_at IS NOT NULL) OR status='cancelled');
CREATE OR REPLACE FUNCTION preserve_marketplace_request() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='DELETE' THEN
   IF current_setting('matraca.privacy_maintenance',true)='on' AND current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID)) THEN RETURN OLD; END IF;
   RAISE EXCEPTION 'Pedido exige cancelamento ou manutenção de privacidade' USING ERRCODE='23514';
 END IF;
 IF ROW(NEW.id,NEW.org_id,NEW.client_id,NEW.service_type,NEW.client_key,NEW.fingerprint,NEW.created_at)
   IS DISTINCT FROM ROW(OLD.id,OLD.org_id,OLD.client_id,OLD.service_type,OLD.client_key,OLD.fingerprint,OLD.created_at)
   OR OLD.status IN('cancelled','contracted') OR NEW.revision<>OLD.revision+1
   OR NEW.draft_revision<>OLD.draft_revision+(CASE WHEN NEW.draft IS DISTINCT FROM OLD.draft THEN 1 ELSE 0 END)
   OR (OLD.published_version IS NOT NULL AND (NEW.published_version IS NULL OR NEW.published_version<OLD.published_version)) THEN
   RAISE EXCEPTION 'Identidade e revisão do pedido protegidas' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END; $$;
ALTER TABLE marketplace_selections DROP CONSTRAINT marketplace_selections_status_check;
ALTER TABLE marketplace_selections ADD CHECK(status IN('reserved','released','expired','converted'));
ALTER TABLE marketplace_selections DROP CONSTRAINT marketplace_selections_ended_reason_check;
ALTER TABLE marketplace_selections ADD CHECK(ended_reason IN('manual','expired','blocked','ineligible','contracted'));
ALTER TABLE marketplace_selections ADD CHECK((status='converted')=(ended_reason='contracted') OR ended_reason IS NULL);
ALTER TABLE marketplace_selections ADD UNIQUE(id,org_id,request_id,client_id,mentor_id,proposal_id,proposal_version,request_version);

CREATE TABLE marketplace_orders (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(),org_id UUID NOT NULL,client_id UUID NOT NULL,mentor_id UUID NOT NULL,
 service_type TEXT NOT NULL CHECK(service_type IN('private_lesson','human_review','development_mentoring')),
 source_kind TEXT NOT NULL CHECK(source_kind IN('offer','selection')),
 offer_id UUID,offer_version INTEGER,request_id UUID,request_version INTEGER,proposal_id UUID,proposal_version INTEGER,selection_id UUID,
 source_removed_at TIMESTAMPTZ,
 status TEXT NOT NULL DEFAULT 'awaiting_payment' CHECK(status IN('awaiting_payment','awaiting_inputs','cancelled')),
 revision INTEGER NOT NULL DEFAULT 1 CHECK(revision>0),
 currency TEXT NOT NULL CHECK(currency='BRL'),gross_cents INTEGER NOT NULL CHECK(gross_cents BETWEEN 1 AND 100000000),
 commission_bps INTEGER NOT NULL CHECK(commission_bps BETWEEN 0 AND 10000),commission_cents INTEGER NOT NULL CHECK(commission_cents>=0),
 mentor_cents INTEGER NOT NULL CHECK(mentor_cents>=0),policy_version TEXT NOT NULL CHECK(length(policy_version) BETWEEN 1 AND 100),
 client_key UUID NOT NULL,fingerprint TEXT NOT NULL CHECK(fingerprint ~ '^[a-f0-9]{64}$'),
 checkout_expires_at TIMESTAMPTZ NOT NULL,content_expires_at TIMESTAMPTZ NOT NULL,
 created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
 contracted_at TIMESTAMPTZ,cancelled_at TIMESTAMPTZ,cancellation_reason TEXT CHECK(cancellation_reason IN(
 'client_cancelled','mentor_cancelled','operator_cancelled','payment_declined','payment_cancelled','checkout_expired','selection_unavailable','mentor_ineligible','pair_blocked','service_unavailable','privacy_removed')),
 UNIQUE(id,org_id),UNIQUE(id,org_id,client_id,mentor_id),UNIQUE(org_id,client_id,client_key),UNIQUE(selection_id),
 FOREIGN KEY(client_id,org_id) REFERENCES users(id,org_id),FOREIGN KEY(mentor_id,org_id) REFERENCES users(id,org_id),
 FOREIGN KEY(offer_id,org_id,mentor_id,offer_version) REFERENCES mentor_offer_versions(offer_id,org_id,mentor_id,version),
 FOREIGN KEY(request_id,org_id,client_id,request_version) REFERENCES marketplace_request_versions(request_id,org_id,client_id,version),
 FOREIGN KEY(proposal_id,org_id,request_id,client_id,mentor_id,proposal_version)
   REFERENCES marketplace_proposal_versions(proposal_id,org_id,request_id,client_id,mentor_id,version),
 FOREIGN KEY(selection_id,org_id,request_id,client_id,mentor_id,proposal_id,proposal_version,request_version)
   REFERENCES marketplace_selections(id,org_id,request_id,client_id,mentor_id,proposal_id,proposal_version,request_version),
 CHECK(client_id<>mentor_id),CHECK(gross_cents=commission_cents+mentor_cents),
 CHECK(checkout_expires_at<=created_at+interval '15 minutes'),CHECK(content_expires_at<=created_at+interval '365 days'),
 CHECK((status='awaiting_payment' AND contracted_at IS NULL AND cancelled_at IS NULL AND cancellation_reason IS NULL)
   OR(status='awaiting_inputs' AND contracted_at IS NOT NULL AND cancelled_at IS NULL AND cancellation_reason IS NULL)
   OR(status='cancelled' AND cancelled_at IS NOT NULL AND cancellation_reason IS NOT NULL)),
 CHECK((source_removed_at IS NOT NULL AND num_nonnulls(offer_id,offer_version,request_id,request_version,proposal_id,proposal_version,selection_id)=0)
   OR(source_removed_at IS NULL AND ((source_kind='offer' AND offer_id IS NOT NULL AND offer_version IS NOT NULL AND offer_version>0
     AND num_nonnulls(request_id,request_version,proposal_id,proposal_version,selection_id)=0)
   OR(source_kind='selection' AND offer_id IS NULL AND offer_version IS NULL AND request_id IS NOT NULL AND request_version IS NOT NULL AND request_version>0
     AND proposal_id IS NOT NULL AND proposal_version IS NOT NULL AND proposal_version>0 AND selection_id IS NOT NULL))))
);
CREATE UNIQUE INDEX marketplace_one_active_order_request ON marketplace_orders(org_id,request_id)
 WHERE status IN('awaiting_payment','awaiting_inputs') AND request_id IS NOT NULL;
CREATE INDEX marketplace_orders_client ON marketplace_orders(org_id,client_id,created_at DESC,id);
CREATE INDEX marketplace_orders_mentor ON marketplace_orders(org_id,mentor_id,created_at DESC,id);
CREATE INDEX marketplace_orders_expiry ON marketplace_orders(content_expires_at);
CREATE TABLE marketplace_order_documents (
 org_id UUID NOT NULL,order_id UUID NOT NULL,document JSONB,content_removed_at TIMESTAMPTZ,
 created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),PRIMARY KEY(org_id,order_id),
 FOREIGN KEY(order_id,org_id) REFERENCES marketplace_orders(id,org_id),
 CHECK((content_removed_at IS NULL AND document IS NOT NULL AND jsonb_typeof(document)='object') OR(content_removed_at IS NOT NULL AND document IS NULL))
);
CREATE TABLE marketplace_payments (
 org_id UUID NOT NULL,order_id UUID NOT NULL,status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN('pending','approved','declined','cancelled','refunded')),
 revision INTEGER NOT NULL DEFAULT 1 CHECK(revision>0),created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
 approved_at TIMESTAMPTZ,refunded_at TIMESTAMPTZ,declined_at TIMESTAMPTZ,cancelled_at TIMESTAMPTZ,
 PRIMARY KEY(org_id,order_id),FOREIGN KEY(order_id,org_id) REFERENCES marketplace_orders(id,org_id)
);
CREATE TABLE marketplace_payment_events (
 org_id UUID NOT NULL,event_id UUID NOT NULL,order_id UUID NOT NULL,action TEXT NOT NULL CHECK(action IN('simulate','cancel_order')),
 intent_fingerprint TEXT NOT NULL CHECK(intent_fingerprint ~ '^[a-f0-9]{64}$'),
 outcome TEXT CHECK(outcome IN('pending','approved','declined','cancelled')),
 disposition TEXT NOT NULL CHECK(disposition IN('applied','ignored_regression','ignored_terminal','compensated_late_approval')),
 result_payment_status TEXT NOT NULL CHECK(result_payment_status IN('pending','approved','declined','cancelled','refunded')),
 actor_org_id UUID,actor_user_id UUID,created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(org_id,event_id),UNIQUE(org_id,order_id,event_id),FOREIGN KEY(order_id,org_id) REFERENCES marketplace_orders(id,org_id),
 FOREIGN KEY(actor_user_id,actor_org_id) REFERENCES users(id,org_id),CHECK((actor_user_id IS NULL)=(actor_org_id IS NULL)),
 CHECK((action='simulate' AND outcome IS NOT NULL) OR(action='cancel_order' AND outcome IS NULL))
);
CREATE TABLE marketplace_money_entries (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(),org_id UUID NOT NULL,order_id UUID NOT NULL,event_id UUID NOT NULL,
 kind TEXT NOT NULL CHECK(kind IN('capture','full_refund')),gross_delta_cents INTEGER NOT NULL,
 commission_delta_cents INTEGER NOT NULL,mentor_delta_cents INTEGER NOT NULL,currency TEXT NOT NULL CHECK(currency='BRL'),
 reverses_entry_id UUID,created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),UNIQUE(org_id,order_id,kind),UNIQUE(id,org_id,order_id),
 FOREIGN KEY(org_id,order_id,event_id) REFERENCES marketplace_payment_events(org_id,order_id,event_id) DEFERRABLE INITIALLY DEFERRED,
 FOREIGN KEY(reverses_entry_id,org_id,order_id) REFERENCES marketplace_money_entries(id,org_id,order_id),
 CHECK(gross_delta_cents=commission_delta_cents+mentor_delta_cents),
 CHECK((kind='capture' AND gross_delta_cents>0 AND commission_delta_cents>=0 AND mentor_delta_cents>=0 AND reverses_entry_id IS NULL)
   OR(kind='full_refund' AND gross_delta_cents<0 AND commission_delta_cents<=0 AND mentor_delta_cents<=0 AND reverses_entry_id IS NOT NULL))
);
CREATE TABLE marketplace_order_events (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(),org_id UUID NOT NULL,order_id UUID NOT NULL,order_revision INTEGER NOT NULL CHECK(order_revision>0),
 kind TEXT NOT NULL CHECK(kind IN('created','activated','cancelled')),previous_status TEXT CHECK(previous_status IN('awaiting_payment','awaiting_inputs')),
 status TEXT NOT NULL CHECK(status IN('awaiting_payment','awaiting_inputs','cancelled')),actor_org_id UUID,actor_user_id UUID,
 client_key UUID,fingerprint TEXT CHECK(fingerprint ~ '^[a-f0-9]{64}$'),reason_code TEXT CHECK(reason_code IN(
 'client_cancelled','mentor_cancelled','operator_cancelled','payment_declined','payment_cancelled','checkout_expired','selection_unavailable','mentor_ineligible','pair_blocked','service_unavailable','privacy_removed')),
 created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),UNIQUE(org_id,order_id,order_revision),
 FOREIGN KEY(order_id,org_id) REFERENCES marketplace_orders(id,org_id),FOREIGN KEY(actor_user_id,actor_org_id) REFERENCES users(id,org_id),
 CHECK((actor_org_id IS NULL)=(actor_user_id IS NULL)),CHECK((client_key IS NULL)=(fingerprint IS NULL))
);
CREATE UNIQUE INDEX marketplace_order_event_key ON marketplace_order_events(org_id,order_id,actor_user_id,client_key) WHERE client_key IS NOT NULL;

CREATE FUNCTION preserve_marketplace_order() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='DELETE' THEN RAISE EXCEPTION 'Fatos mínimos do pedido são preservados' USING ERRCODE='23514'; END IF;
 IF current_setting('matraca.privacy_maintenance',true)='on' AND current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID))
   AND (to_jsonb(NEW)-ARRAY['offer_id','offer_version','request_id','request_version','proposal_id','proposal_version','selection_id','source_removed_at'])
     =(to_jsonb(OLD)-ARRAY['offer_id','offer_version','request_id','request_version','proposal_id','proposal_version','selection_id','source_removed_at'])
   AND NEW.source_removed_at IS NOT NULL AND num_nonnulls(NEW.offer_id,NEW.offer_version,NEW.request_id,NEW.request_version,NEW.proposal_id,NEW.proposal_version,NEW.selection_id)=0 THEN RETURN NEW; END IF;
 IF (to_jsonb(NEW)-ARRAY['status','revision','updated_at','contracted_at','cancelled_at','cancellation_reason'])
     IS DISTINCT FROM (to_jsonb(OLD)-ARRAY['status','revision','updated_at','contracted_at','cancelled_at','cancellation_reason'])
   OR NEW.revision<>OLD.revision+1 OR OLD.status='cancelled' OR NEW.status=OLD.status
   OR (OLD.status='awaiting_inputs' AND NEW.status<>'cancelled')
   OR (OLD.contracted_at IS NOT NULL AND NEW.contracted_at IS DISTINCT FROM OLD.contracted_at) THEN
   RAISE EXCEPTION 'Pedido e condições financeiras são protegidos' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END; $$;
CREATE TRIGGER marketplace_order_guard BEFORE UPDATE OR DELETE ON marketplace_orders FOR EACH ROW EXECUTE FUNCTION preserve_marketplace_order();
CREATE FUNCTION preserve_marketplace_order_document() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF current_setting('matraca.privacy_maintenance',true)='on' AND current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID)) THEN
   IF TG_OP='DELETE' THEN RETURN OLD; END IF;
   IF (to_jsonb(NEW)-ARRAY['document','content_removed_at'])=(to_jsonb(OLD)-ARRAY['document','content_removed_at'])
     AND NEW.document IS NULL AND NEW.content_removed_at IS NOT NULL THEN RETURN NEW; END IF;
 END IF;
 RAISE EXCEPTION 'Documento comercial imutável' USING ERRCODE='23514';
END; $$;
CREATE TRIGGER marketplace_order_document_guard BEFORE UPDATE OR DELETE ON marketplace_order_documents FOR EACH ROW EXECUTE FUNCTION preserve_marketplace_order_document();
CREATE FUNCTION preserve_marketplace_payment() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='DELETE' THEN RAISE EXCEPTION 'Pagamento preservado' USING ERRCODE='23514'; END IF;
 IF (to_jsonb(NEW)-ARRAY['status','revision','updated_at','approved_at','refunded_at','declined_at','cancelled_at'])
   IS DISTINCT FROM (to_jsonb(OLD)-ARRAY['status','revision','updated_at','approved_at','refunded_at','declined_at','cancelled_at'])
   OR NEW.revision<>OLD.revision+1 OR NEW.status=OLD.status OR (OLD.status='refunded')
   OR (OLD.status='approved' AND NEW.status<>'refunded')
   OR (OLD.status IN('declined','cancelled') AND NEW.status<>'refunded') THEN
   RAISE EXCEPTION 'Identidade e transição de pagamento protegidas' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END; $$;
CREATE TRIGGER marketplace_payment_guard BEFORE UPDATE OR DELETE ON marketplace_payments FOR EACH ROW EXECUTE FUNCTION preserve_marketplace_payment();
CREATE FUNCTION preserve_marketplace_financial_fact() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'Fato financeiro imutável' USING ERRCODE='23514'; END; $$;
CREATE TRIGGER marketplace_payment_event_guard BEFORE UPDATE OR DELETE ON marketplace_payment_events FOR EACH ROW EXECUTE FUNCTION preserve_marketplace_financial_fact();
CREATE TRIGGER marketplace_money_entry_guard BEFORE UPDATE OR DELETE ON marketplace_money_entries FOR EACH ROW EXECUTE FUNCTION preserve_marketplace_financial_fact();
CREATE TRIGGER marketplace_order_event_guard BEFORE UPDATE OR DELETE ON marketplace_order_events FOR EACH ROW EXECUTE FUNCTION preserve_marketplace_financial_fact();
CREATE FUNCTION check_marketplace_money_entry() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE target marketplace_orders; original marketplace_money_entries;
BEGIN
 SELECT * INTO target FROM marketplace_orders WHERE org_id=NEW.org_id AND id=NEW.order_id;
 IF NEW.kind='capture' THEN
   IF ROW(NEW.gross_delta_cents,NEW.commission_delta_cents,NEW.mentor_delta_cents,NEW.currency)
     IS DISTINCT FROM ROW(target.gross_cents,target.commission_cents,target.mentor_cents,target.currency) THEN
     RAISE EXCEPTION 'Captura deve reproduzir valores congelados' USING ERRCODE='23514'; END IF;
 ELSE
   SELECT * INTO original FROM marketplace_money_entries WHERE id=NEW.reverses_entry_id AND org_id=NEW.org_id AND order_id=NEW.order_id AND kind='capture';
   IF NOT FOUND OR ROW(NEW.gross_delta_cents,NEW.commission_delta_cents,NEW.mentor_delta_cents,NEW.currency)
     IS DISTINCT FROM ROW(-original.gross_delta_cents,-original.commission_delta_cents,-original.mentor_delta_cents,original.currency) THEN
     RAISE EXCEPTION 'Estorno deve reverter a captura integral' USING ERRCODE='23514'; END IF;
 END IF;
 RETURN NEW;
END; $$;
CREATE TRIGGER marketplace_money_entry_amounts BEFORE INSERT ON marketplace_money_entries FOR EACH ROW EXECUTE FUNCTION check_marketplace_money_entry();
