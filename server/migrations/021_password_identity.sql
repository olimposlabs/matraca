CREATE TABLE password_credentials (
  org_id UUID NOT NULL,
  user_id UUID NOT NULL,
  password_hash TEXT NOT NULL CHECK(length(password_hash) BETWEEN 40 AND 512),
  revision INTEGER NOT NULL DEFAULT 1 CHECK(revision>0),
  email_verified_at TIMESTAMPTZ NOT NULL,
  changed_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(org_id,user_id),
  FOREIGN KEY(user_id,org_id) REFERENCES users(id,org_id)
);

CREATE TABLE identity_challenges (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL,
  hostname TEXT NOT NULL,
  user_id UUID,
  purpose TEXT NOT NULL CHECK(purpose IN ('registration','invitation','password_reset')),
  recipient TEXT NOT NULL CHECK(recipient=lower(btrim(recipient)) AND length(recipient) BETWEEN 3 AND 254),
  secret_hash TEXT NOT NULL UNIQUE CHECK(secret_hash ~ '^[a-f0-9]{64}$'),
  intent_hash TEXT CHECK(intent_hash ~ '^[a-f0-9]{64}$'),
  credential_revision INTEGER CHECK(credential_revision>0),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts BETWEEN 0 AND 5),
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  registration_name TEXT CHECK(length(registration_name) BETWEEN 1 AND 120),
  registration_role TEXT CHECK(registration_role IN ('student','mentor')),
  pending_password_hash TEXT CHECK(length(pending_password_hash) BETWEEN 40 AND 512),
  FOREIGN KEY(hostname,org_id) REFERENCES domains(hostname,org_id),
  FOREIGN KEY(user_id,org_id) REFERENCES users(id,org_id),
  CHECK(expires_at>created_at),
  CHECK(consumed_at IS NULL OR revoked_at IS NULL),
  CHECK(
    (purpose='registration' AND intent_hash IS NOT NULL AND registration_name IS NOT NULL
      AND registration_role IS NOT NULL AND credential_revision IS NULL
      AND (consumed_at IS NOT NULL OR revoked_at IS NOT NULL OR (user_id IS NULL AND pending_password_hash IS NOT NULL)))
    OR (purpose='invitation' AND user_id IS NOT NULL AND intent_hash IS NOT NULL
      AND registration_name IS NULL AND registration_role IS NULL AND pending_password_hash IS NULL)
    OR (purpose='password_reset' AND user_id IS NOT NULL AND intent_hash IS NULL
      AND registration_name IS NULL AND registration_role IS NULL AND pending_password_hash IS NULL)
  )
);
CREATE INDEX identity_challenges_expiry ON identity_challenges(expires_at);
CREATE INDEX identity_challenges_recipient ON identity_challenges(org_id,recipient,purpose,created_at);
CREATE INDEX identity_challenges_user ON identity_challenges(org_id,user_id) WHERE user_id IS NOT NULL;

CREATE FUNCTION guard_password_credential() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM u.id FROM users u JOIN orgs o ON o.id=u.org_id
    WHERE u.id=NEW.user_id AND u.org_id=NEW.org_id AND u.status IN ('active','invited')
      AND u.archived_at IS NULL AND u.privacy_erasure_started_at IS NULL
      AND o.status='active' AND o.privacy_erasure_started_at IS NULL FOR SHARE OF o,u;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'A identidade não admite credenciais' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER password_credential_identity BEFORE INSERT OR UPDATE ON password_credentials
  FOR EACH ROW EXECUTE FUNCTION guard_password_credential();

CREATE FUNCTION revoke_password_user_challenges() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status='suspended' OR NEW.archived_at IS NOT NULL OR NEW.privacy_erasure_started_at IS NOT NULL
     OR NEW.email IS DISTINCT FROM OLD.email THEN
    UPDATE identity_challenges SET revoked_at=clock_timestamp(),pending_password_hash=NULL
      WHERE org_id=NEW.org_id AND (user_id=NEW.id OR recipient=OLD.email)
        AND consumed_at IS NULL AND revoked_at IS NULL;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER password_user_challenges_revoked AFTER UPDATE OF status,archived_at,privacy_erasure_started_at,email ON users
  FOR EACH ROW EXECUTE FUNCTION revoke_password_user_challenges();

CREATE FUNCTION revoke_password_organization_challenges() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status='suspended' OR NEW.privacy_erasure_started_at IS NOT NULL THEN
    UPDATE identity_challenges SET revoked_at=clock_timestamp(),pending_password_hash=NULL
      WHERE org_id=NEW.id AND consumed_at IS NULL AND revoked_at IS NULL;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER password_organization_challenges_revoked AFTER UPDATE OF status,privacy_erasure_started_at ON orgs
  FOR EACH ROW EXECUTE FUNCTION revoke_password_organization_challenges();
