CREATE TABLE mentor_assets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL,
  user_id UUID NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('avatar','proof')),
  object_key TEXT NOT NULL UNIQUE,
  content_type TEXT NOT NULL CHECK(content_type='image/webp'),
  width INTEGER NOT NULL CHECK(width BETWEEN 1 AND 2048),
  height INTEGER NOT NULL CHECK(height BETWEEN 1 AND 2048),
  byte_length BIGINT NOT NULL CHECK(byte_length BETWEEN 1 AND 2097152),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  expires_at TIMESTAMPTZ,
  retired_at TIMESTAMPTZ,
  removed_at TIMESTAMPTZ,
  UNIQUE(id,org_id,user_id),
  FOREIGN KEY(user_id,org_id) REFERENCES users(id,org_id),
  CHECK((kind='proof' AND expires_at IS NOT NULL AND expires_at>created_at)
    OR (kind='avatar' AND expires_at IS NULL AND width<=1024 AND height<=1024)),
  CHECK(removed_at IS NULL OR retired_at IS NOT NULL)
);
CREATE INDEX mentor_assets_owner ON mentor_assets(org_id,user_id,created_at,id);
CREATE INDEX mentor_assets_cleanup ON mentor_assets(created_at,id) WHERE removed_at IS NULL;

CREATE TABLE mentor_profiles (
  org_id UUID NOT NULL,
  user_id UUID NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1 CHECK(revision>0),
  review_status TEXT NOT NULL DEFAULT 'draft' CHECK(review_status IN ('draft','pending','approved','rejected')),
  draft JSONB NOT NULL DEFAULT '{}' CHECK(jsonb_typeof(draft)='object'),
  submitted_revision INTEGER,
  published JSONB CHECK(published IS NULL OR jsonb_typeof(published)='object'),
  published_revision INTEGER CHECK(published_revision>0),
  published_at TIMESTAMPTZ,
  avatar_asset_id UUID,
  published_avatar_asset_id UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(org_id,user_id),
  FOREIGN KEY(org_id,user_id) REFERENCES mentor_applications(org_id,user_id),
  FOREIGN KEY(avatar_asset_id,org_id,user_id) REFERENCES mentor_assets(id,org_id,user_id),
  FOREIGN KEY(published_avatar_asset_id,org_id,user_id) REFERENCES mentor_assets(id,org_id,user_id),
  CHECK((review_status='pending')=(submitted_revision IS NOT NULL)),
  CHECK(submitted_revision IS NULL OR submitted_revision=revision),
  CHECK((published IS NULL)=(published_revision IS NULL)),
  CHECK((published IS NULL)=(published_at IS NULL)),
  CHECK(published_avatar_asset_id IS NULL OR published IS NOT NULL),
  CHECK(published_revision IS NULL OR published_revision<=revision)
);
CREATE TABLE mentor_profile_proofs (
  org_id UUID NOT NULL,
  user_id UUID NOT NULL,
  asset_id UUID NOT NULL,
  position SMALLINT NOT NULL CHECK(position BETWEEN 0 AND 2),
  PRIMARY KEY(org_id,user_id,asset_id),
  UNIQUE(org_id,user_id,position),
  FOREIGN KEY(org_id,user_id) REFERENCES mentor_profiles(org_id,user_id),
  FOREIGN KEY(asset_id,org_id,user_id) REFERENCES mentor_assets(id,org_id,user_id)
);

CREATE TABLE mentor_profile_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL,
  user_id UUID NOT NULL,
  profile_revision INTEGER NOT NULL CHECK(profile_revision>=0),
  application_revision INTEGER NOT NULL CHECK(application_revision>0),
  action TEXT NOT NULL CHECK(action IN ('submit','withdraw','approve','reject','suspend','reopen')),
  reason TEXT CHECK(reason IS NULL OR length(btrim(reason)) BETWEEN 1 AND 1000),
  actor_org_id UUID NOT NULL,
  actor_user_id UUID NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY(user_id,org_id) REFERENCES users(id,org_id),
  FOREIGN KEY(actor_user_id,actor_org_id) REFERENCES users(id,org_id),
  CHECK(action IN ('submit','withdraw') OR reason IS NOT NULL)
);
CREATE INDEX mentor_profile_history ON mentor_profile_events(org_id,user_id,created_at DESC,id DESC);
CREATE TABLE mentor_asset_access_events (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  target_org_id UUID NOT NULL,
  target_user_id UUID NOT NULL,
  actor_org_id UUID NOT NULL,
  actor_user_id UUID NOT NULL,
  asset_id UUID,
  outcome TEXT NOT NULL CHECK(outcome IN ('allowed','denied','unavailable')),
  reason TEXT CHECK(reason IN ('scope_denied','not_found','retention')),
  bucket TIMESTAMPTZ NOT NULL,
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY(target_user_id,target_org_id) REFERENCES users(id,org_id),
  FOREIGN KEY(actor_user_id,actor_org_id) REFERENCES users(id,org_id),
  FOREIGN KEY(asset_id,target_org_id,target_user_id) REFERENCES mentor_assets(id,org_id,user_id),
  UNIQUE NULLS NOT DISTINCT(target_org_id,target_user_id,actor_org_id,actor_user_id,asset_id,outcome,reason,bucket)
);
CREATE INDEX mentor_asset_access_retention ON mentor_asset_access_events(occurred_at);

CREATE FUNCTION ensure_mentor_profile_identity() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM u.id FROM users u JOIN orgs o ON o.id=u.org_id
    WHERE u.id=NEW.user_id AND u.org_id=NEW.org_id AND 'mentor'=ANY(u.roles)
      AND u.status='active' AND u.archived_at IS NULL AND o.kind='matraca' AND o.status='active'
      AND u.privacy_erasure_started_at IS NULL AND o.privacy_erasure_started_at IS NULL
    FOR SHARE OF u,o;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'O perfil exige uma identidade profissional ativa' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER mentor_profile_identity BEFORE INSERT OR UPDATE ON mentor_profiles
  FOR EACH ROW EXECUTE FUNCTION ensure_mentor_profile_identity();
CREATE TRIGGER mentor_asset_identity BEFORE INSERT ON mentor_assets
  FOR EACH ROW EXECUTE FUNCTION ensure_mentor_profile_identity();
CREATE TRIGGER mentor_proof_identity BEFORE INSERT OR UPDATE ON mentor_profile_proofs
  FOR EACH ROW EXECUTE FUNCTION ensure_mentor_profile_identity();

CREATE FUNCTION preserve_mentor_asset() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF ROW(NEW.id,NEW.org_id,NEW.user_id,NEW.kind,NEW.object_key,NEW.content_type,NEW.width,NEW.height,NEW.byte_length,NEW.created_at,NEW.expires_at)
    IS DISTINCT FROM ROW(OLD.id,OLD.org_id,OLD.user_id,OLD.kind,OLD.object_key,OLD.content_type,OLD.width,OLD.height,OLD.byte_length,OLD.created_at,OLD.expires_at)
    OR (OLD.retired_at IS NOT NULL AND NEW.retired_at IS DISTINCT FROM OLD.retired_at)
    OR (OLD.removed_at IS NOT NULL AND NEW.removed_at IS DISTINCT FROM OLD.removed_at) THEN
    RAISE EXCEPTION 'O arquivo profissional é imutável e não pode ser reativado' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER mentor_asset_immutable BEFORE UPDATE ON mentor_assets
  FOR EACH ROW EXECUTE FUNCTION preserve_mentor_asset();

CREATE FUNCTION mentor_profile_event_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' AND current_setting('matraca.privacy_maintenance',true)='on'
    AND current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID)) THEN RETURN OLD; END IF;
  RAISE EXCEPTION 'O histórico profissional é append-only' USING ERRCODE='23514';
END;
$$;
CREATE TRIGGER mentor_profile_events_immutable BEFORE UPDATE OR DELETE ON mentor_profile_events
  FOR EACH ROW EXECUTE FUNCTION mentor_profile_event_immutable();

CREATE OR REPLACE VIEW stored_uploads AS
  SELECT object_key,org_id,student_id AS actor_id,byte_length AS bytes,created_at FROM recordings WHERE media_removed_at IS NULL
  UNION ALL SELECT object_key,org_id,created_by,byte_length,created_at FROM course_assets
  UNION ALL SELECT key,org_id,created_by,bytes,created_at FROM logo_assets
  UNION ALL SELECT object_key,org_id,user_id,byte_length,created_at FROM mentor_assets WHERE removed_at IS NULL;
