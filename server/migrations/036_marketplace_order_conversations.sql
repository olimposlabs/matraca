CREATE TABLE marketplace_order_messages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL, order_id UUID NOT NULL, client_id UUID NOT NULL, mentor_id UUID NOT NULL, sender_id UUID NOT NULL,
  revision INTEGER NOT NULL CHECK(revision>0),
  body TEXT, body_removed_at TIMESTAMPTZ, hidden_at TIMESTAMPTZ,
  grant_id UUID, had_grant BOOLEAN NOT NULL DEFAULT false,
  client_key UUID NOT NULL, fingerprint TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(org_id,order_id,sender_id,client_key), UNIQUE(org_id,order_id,revision), UNIQUE(id,org_id,order_id),
  FOREIGN KEY(order_id,org_id,client_id,mentor_id) REFERENCES marketplace_orders(id,org_id,client_id,mentor_id),
  FOREIGN KEY(grant_id,org_id,order_id) REFERENCES marketplace_material_grants(id,org_id,order_id) ON DELETE SET NULL (grant_id),
  FOREIGN KEY(sender_id,org_id) REFERENCES users(id,org_id),
  CHECK(sender_id IN(client_id,mentor_id)), CHECK(grant_id IS NULL OR had_grant),
  CHECK((body_removed_at IS NULL AND body IS NOT NULL AND length(btrim(body)) BETWEEN 1 AND 2000 AND fingerprint IS NOT NULL AND fingerprint~'^[a-f0-9]{64}$')
    OR (body_removed_at IS NOT NULL AND body IS NULL AND fingerprint IS NULL AND grant_id IS NULL))
);

CREATE TABLE marketplace_order_conversation_reads (
  org_id UUID NOT NULL, order_id UUID NOT NULL, client_id UUID NOT NULL, mentor_id UUID NOT NULL, reader_id UUID NOT NULL,
  last_read_revision INTEGER NOT NULL CHECK(last_read_revision>=0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(org_id,order_id,reader_id),
  FOREIGN KEY(order_id,org_id,client_id,mentor_id) REFERENCES marketplace_orders(id,org_id,client_id,mentor_id),
  FOREIGN KEY(reader_id,org_id) REFERENCES users(id,org_id),
  CHECK(reader_id IN(client_id,mentor_id))
);

-- The same moderation repository records either a proposal case or a paid order case.
ALTER TABLE marketplace_reports ALTER COLUMN request_id DROP NOT NULL;
ALTER TABLE marketplace_reports ALTER COLUMN proposal_id DROP NOT NULL;
ALTER TABLE marketplace_reports ALTER COLUMN proposal_version DROP NOT NULL;
ALTER TABLE marketplace_reports
  ADD COLUMN order_id UUID, ADD COLUMN order_message_id UUID,
  ADD FOREIGN KEY(order_id,org_id,client_id,mentor_id) REFERENCES marketplace_orders(id,org_id,client_id,mentor_id),
  ADD FOREIGN KEY(order_message_id,org_id,order_id) REFERENCES marketplace_order_messages(id,org_id,order_id),
  ADD CONSTRAINT marketplace_report_exact_scope CHECK(
    (order_id IS NULL AND request_id IS NOT NULL AND proposal_id IS NOT NULL AND proposal_version IS NOT NULL AND order_message_id IS NULL)
    OR (order_id IS NOT NULL AND request_id IS NULL AND proposal_id IS NULL AND proposal_version IS NULL AND message_id IS NULL)
  );
DROP INDEX marketplace_one_open_report;
CREATE UNIQUE INDEX marketplace_one_open_report ON marketplace_reports(org_id,proposal_id,reporter_id,message_id)
  NULLS NOT DISTINCT WHERE status='open' AND order_id IS NULL;
CREATE UNIQUE INDEX marketplace_one_open_order_report ON marketplace_reports(org_id,order_id,reporter_id,order_message_id)
  NULLS NOT DISTINCT WHERE status='open' AND order_id IS NOT NULL;
CREATE INDEX marketplace_order_reports_thread ON marketplace_reports(org_id,order_id,reporter_id,created_at DESC,id)
  WHERE order_id IS NOT NULL;

CREATE FUNCTION preserve_marketplace_order_message() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF current_setting('matraca.privacy_maintenance',true)='on'
     AND current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID)) THEN
    IF TG_OP='DELETE' THEN RETURN OLD; END IF;
    IF NEW.grant_id IS NULL AND
      (to_jsonb(NEW)-'grant_id') IS NOT DISTINCT FROM (to_jsonb(OLD)-'grant_id') THEN RETURN NEW; END IF;
    IF NEW.body IS NULL AND NEW.fingerprint IS NULL AND NEW.body_removed_at IS NOT NULL AND NEW.grant_id IS NULL
      AND (to_jsonb(NEW)-ARRAY['body','body_removed_at','fingerprint','grant_id'])
        IS NOT DISTINCT FROM (to_jsonb(OLD)-ARRAY['body','body_removed_at','fingerprint','grant_id']) THEN RETURN NEW; END IF;
  END IF;
  IF TG_OP='DELETE' THEN RAISE EXCEPTION 'Mensagem exige manutenção de privacidade' USING ERRCODE='23514'; END IF;
  IF (to_jsonb(NEW)-'hidden_at') IS DISTINCT FROM (to_jsonb(OLD)-'hidden_at')
    OR OLD.hidden_at IS NOT NULL OR NEW.hidden_at IS NULL THEN
    RAISE EXCEPTION 'Corpo, autoria e revisão da mensagem são imutáveis' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER marketplace_order_message_guard BEFORE UPDATE OR DELETE ON marketplace_order_messages
  FOR EACH ROW EXECUTE FUNCTION preserve_marketplace_order_message();

CREATE FUNCTION preserve_marketplace_order_conversation_read() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' THEN
    IF current_setting('matraca.privacy_maintenance',true)='on'
       AND current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID)) THEN RETURN OLD; END IF;
    RAISE EXCEPTION 'Leitura exige manutenção de privacidade' USING ERRCODE='23514';
  END IF;
  IF (to_jsonb(NEW)-ARRAY['last_read_revision','updated_at']) IS DISTINCT FROM
     (to_jsonb(OLD)-ARRAY['last_read_revision','updated_at'])
     OR NEW.last_read_revision<OLD.last_read_revision THEN
    RAISE EXCEPTION 'Escopo e histórico da leitura protegidos' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER marketplace_order_conversation_read_guard BEFORE UPDATE OR DELETE ON marketplace_order_conversation_reads
  FOR EACH ROW EXECUTE FUNCTION preserve_marketplace_order_conversation_read();
