-- Extend identities without creating accounts, wallets or school relationships.
ALTER TABLE users DROP CONSTRAINT users_roles_check;
ALTER TABLE users ADD CONSTRAINT users_roles_check CHECK (
  cardinality(roles)>0 AND array_position(roles,NULL) IS NULL
  AND roles <@ ARRAY['student','mentor','teacher','school','org_admin','operator']::text[]
);

CREATE FUNCTION ensure_mentor_organization() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF 'mentor'=ANY(NEW.roles) THEN
    PERFORM id FROM orgs WHERE id=NEW.org_id AND kind='matraca' FOR SHARE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Mentores avulsos pertencem à organização Matraca' USING ERRCODE='23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER mentor_organization BEFORE INSERT OR UPDATE OF org_id,roles ON users
  FOR EACH ROW EXECUTE FUNCTION ensure_mentor_organization();

CREATE FUNCTION preserve_mentor_organization() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.kind<>'matraca' AND EXISTS (
    SELECT 1 FROM users WHERE org_id=NEW.id AND 'mentor'=ANY(roles)
  ) THEN
    RAISE EXCEPTION 'A organização possui identidades de mentor avulso' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER preserve_mentor_organization BEFORE UPDATE OF kind ON orgs
  FOR EACH ROW EXECUTE FUNCTION preserve_mentor_organization();

-- Only candidacy state belongs to AV01. Public/private profile content comes later.
CREATE TABLE mentor_applications (
  org_id UUID NOT NULL,
  user_id UUID NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft'
    CHECK(status IN ('draft','pending','approved','rejected','suspended')),
  revision INTEGER NOT NULL DEFAULT 1 CHECK(revision>0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(org_id,user_id),
  FOREIGN KEY(user_id,org_id) REFERENCES users(id,org_id)
);
CREATE INDEX mentor_applications_status ON mentor_applications(org_id,status,user_id);

CREATE FUNCTION ensure_mentor_application_identity() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- Closure remains possible after role removal or erasure; it grants no access.
  IF TG_OP='UPDATE' AND NEW.status='suspended'
     AND NEW.org_id=OLD.org_id AND NEW.user_id=OLD.user_id THEN
    RETURN NEW;
  END IF;
  PERFORM u.id FROM users u JOIN orgs o ON o.id=u.org_id
    WHERE u.id=NEW.user_id AND u.org_id=NEW.org_id AND 'mentor'=ANY(u.roles)
      AND o.kind='matraca' AND u.privacy_erasure_started_at IS NULL
      AND o.privacy_erasure_started_at IS NULL
    FOR SHARE OF u,o;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'A candidatura exige uma identidade de mentor avulso elegível' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER mentor_application_identity BEFORE INSERT OR UPDATE ON mentor_applications
  FOR EACH ROW EXECUTE FUNCTION ensure_mentor_application_identity();
