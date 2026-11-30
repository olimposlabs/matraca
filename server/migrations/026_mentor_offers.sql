CREATE TABLE mentor_offers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL,
  mentor_id UUID NOT NULL,
  service_type TEXT NOT NULL CHECK(service_type IN ('private_lesson','human_review','development_mentoring')),
  status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','published','paused','archived')),
  revision INTEGER NOT NULL DEFAULT 1 CHECK(revision>0),
  draft_revision INTEGER NOT NULL DEFAULT 1 CHECK(draft_revision>0 AND draft_revision<=revision),
  draft JSONB NOT NULL CHECK(jsonb_typeof(draft)='object' AND draft ? 'serviceType' AND draft->>'serviceType'=service_type),
  published_version INTEGER CHECK(published_version>0),
  client_key UUID NOT NULL,
  fingerprint TEXT NOT NULL CHECK(fingerprint ~ '^[a-f0-9]{64}$'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(id,org_id,mentor_id),
  UNIQUE(org_id,mentor_id,client_key),
  FOREIGN KEY(mentor_id,org_id) REFERENCES users(id,org_id),
  FOREIGN KEY(org_id,mentor_id) REFERENCES mentor_applications(org_id,user_id),
  CHECK((status='draft' AND published_version IS NULL) OR (status IN ('published','paused') AND published_version IS NOT NULL) OR status='archived')
);
CREATE INDEX mentor_offers_owner ON mentor_offers(org_id,mentor_id,status,updated_at DESC,id);
CREATE INDEX mentor_offers_catalog ON mentor_offers(org_id,status,updated_at DESC,id);

CREATE TABLE mentor_offer_versions (
  org_id UUID NOT NULL,
  offer_id UUID NOT NULL,
  mentor_id UUID NOT NULL,
  version INTEGER NOT NULL CHECK(version>0),
  source_draft_revision INTEGER NOT NULL CHECK(source_draft_revision>0),
  profile_published_revision INTEGER NOT NULL CHECK(profile_published_revision>0),
  title TEXT NOT NULL CHECK(length(btrim(title)) BETWEEN 2 AND 120),
  description TEXT NOT NULL CHECK(length(btrim(description)) BETWEEN 20 AND 3000),
  currency TEXT NOT NULL CHECK(currency='BRL'),
  price_cents INTEGER NOT NULL CHECK(price_cents BETWEEN 1 AND 100000000),
  language TEXT NOT NULL CHECK(length(btrim(language)) BETWEEN 1 AND 40),
  format TEXT NOT NULL CHECK(format IN ('online','in_person')),
  capacity INTEGER NOT NULL CHECK(capacity BETWEEN 1 AND 100),
  available_from DATE,
  data JSONB NOT NULL CHECK(jsonb_typeof(data)='object'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(org_id,offer_id,version),
  UNIQUE(offer_id,org_id,mentor_id,version),
  FOREIGN KEY(offer_id,org_id,mentor_id) REFERENCES mentor_offers(id,org_id,mentor_id)
);
ALTER TABLE mentor_offers ADD CONSTRAINT mentor_offer_published_version
  FOREIGN KEY(id,org_id,mentor_id,published_version) REFERENCES mentor_offer_versions(offer_id,org_id,mentor_id,version)
  DEFERRABLE INITIALLY DEFERRED;

CREATE FUNCTION preserve_mentor_offer() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' THEN
    IF current_setting('matraca.privacy_maintenance',true)='on'
      AND current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID)) THEN RETURN OLD; END IF;
    RAISE EXCEPTION 'Ofertas são arquivadas; remoção exige manutenção de privacidade' USING ERRCODE='23514';
  END IF;
  IF TG_OP='UPDATE' THEN
    IF ROW(NEW.id,NEW.org_id,NEW.mentor_id,NEW.service_type,NEW.client_key,NEW.fingerprint,NEW.created_at)
      IS DISTINCT FROM ROW(OLD.id,OLD.org_id,OLD.mentor_id,OLD.service_type,OLD.client_key,OLD.fingerprint,OLD.created_at)
      OR OLD.status='archived' OR NEW.revision<>OLD.revision+1
      OR NEW.draft_revision<>OLD.draft_revision+(CASE WHEN NEW.draft IS DISTINCT FROM OLD.draft THEN 1 ELSE 0 END)
      OR (OLD.published_version IS NOT NULL AND (NEW.published_version IS NULL OR NEW.published_version<OLD.published_version)) THEN
      RAISE EXCEPTION 'Identidade, revisão e arquivo da oferta são protegidos' USING ERRCODE='23514';
    END IF;
  END IF;
  PERFORM u.id FROM users u JOIN orgs o ON o.id=u.org_id
    WHERE u.id=NEW.mentor_id AND u.org_id=NEW.org_id AND 'mentor'=ANY(u.roles)
      AND u.status='active' AND u.archived_at IS NULL AND u.privacy_erasure_started_at IS NULL
      AND o.kind='matraca' AND o.status='active' AND o.privacy_erasure_started_at IS NULL FOR SHARE OF u,o;
  IF NOT FOUND THEN RAISE EXCEPTION 'A oferta exige identidade profissional ativa' USING ERRCODE='23514'; END IF;
  -- Pausing is also used by curators after suspension; publication has the stronger guard.
  IF NEW.status='published' THEN
    PERFORM a.user_id FROM mentor_applications a JOIN mentor_profiles p USING(org_id,user_id)
      WHERE a.org_id=NEW.org_id AND a.user_id=NEW.mentor_id AND a.status='approved' AND p.published IS NOT NULL FOR SHARE OF a,p;
    IF NOT FOUND THEN RAISE EXCEPTION 'A publicação exige perfil aprovado' USING ERRCODE='23514'; END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER mentor_offer_guard BEFORE INSERT OR UPDATE OR DELETE ON mentor_offers
  FOR EACH ROW EXECUTE FUNCTION preserve_mentor_offer();

CREATE FUNCTION preserve_mentor_offer_version() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' AND current_setting('matraca.privacy_maintenance',true)='on'
    AND current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID)) THEN RETURN OLD; END IF;
  RAISE EXCEPTION 'Versões de oferta são imutáveis' USING ERRCODE='23514';
END;
$$;
CREATE TRIGGER mentor_offer_version_immutable BEFORE UPDATE OR DELETE ON mentor_offer_versions
  FOR EACH ROW EXECUTE FUNCTION preserve_mentor_offer_version();
