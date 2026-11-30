CREATE TABLE practice_goals (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL,
  user_id UUID NOT NULL,
  client_key UUID NOT NULL,
  fingerprint TEXT NOT NULL CHECK(fingerprint ~ '^[0-9a-f]{64}$'),
  revision INTEGER NOT NULL DEFAULT 1 CHECK(revision>0),
  objective TEXT CHECK(objective IS NULL OR length(btrim(objective)) BETWEEN 1 AND 2000),
  situation TEXT CHECK(situation IS NULL OR length(btrim(situation)) BETWEEN 1 AND 120),
  audience TEXT CHECK(audience IS NULL OR length(btrim(audience)) BETWEEN 1 AND 300),
  message TEXT CHECK(message IS NULL OR length(btrim(message)) BETWEEN 1 AND 1000),
  desired_outcome TEXT CHECK(desired_outcome IS NULL OR length(btrim(desired_outcome)) BETWEEN 1 AND 1000),
  target_date DATE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(id,org_id,user_id),
  UNIQUE(org_id,user_id,client_key),
  FOREIGN KEY(user_id,org_id) REFERENCES users(id,org_id)
);
CREATE INDEX practice_goals_owner ON practice_goals(org_id,user_id,created_at DESC,id);

CREATE TABLE client_onboarding (
  org_id UUID NOT NULL,
  user_id UUID NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1 CHECK(revision>0),
  intent TEXT CHECK(intent IN ('prepare_speech','build_habit','find_mentor')),
  experience TEXT CHECK(experience IN ('beginner','intermediate','advanced')),
  available_minutes INTEGER CHECK(available_minutes BETWEEN 5 AND 120),
  preferred_media TEXT CHECK(preferred_media IN ('audio','video')),
  current_goal_id UUID,
  completed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(org_id,user_id),
  FOREIGN KEY(user_id,org_id) REFERENCES users(id,org_id),
  FOREIGN KEY(current_goal_id,org_id,user_id) REFERENCES practice_goals(id,org_id,user_id)
);

CREATE FUNCTION ensure_client_journey_identity() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM u.id FROM orgs o JOIN users u ON u.org_id=o.id
    WHERE o.id=NEW.org_id AND u.id=NEW.user_id AND o.kind='matraca'
      AND o.status='active' AND u.status='active' AND 'student'=ANY(u.roles)
      AND u.archived_at IS NULL AND u.privacy_erasure_started_at IS NULL
      AND o.privacy_erasure_started_at IS NULL FOR SHARE OF o,u;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'A jornada avulsa exige uma identidade de cliente ativa' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER practice_goal_identity BEFORE INSERT OR UPDATE ON practice_goals
  FOR EACH ROW EXECUTE FUNCTION ensure_client_journey_identity();
CREATE TRIGGER client_onboarding_identity BEFORE INSERT OR UPDATE ON client_onboarding
  FOR EACH ROW EXECUTE FUNCTION ensure_client_journey_identity();

CREATE FUNCTION preserve_client_journey_organization() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.kind<>'matraca' AND (EXISTS(SELECT 1 FROM practice_goals WHERE org_id=NEW.id)
      OR EXISTS(SELECT 1 FROM client_onboarding WHERE org_id=NEW.id)) THEN
    RAISE EXCEPTION 'A organização possui uma jornada avulsa' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER preserve_client_journey_organization BEFORE UPDATE OF kind ON orgs
  FOR EACH ROW EXECUTE FUNCTION preserve_client_journey_organization();

ALTER TABLE recordings ADD COLUMN goal_id UUID;
ALTER TABLE recordings ADD COLUMN goal_revision INTEGER;
ALTER TABLE recordings ADD CONSTRAINT recordings_goal_pair CHECK((goal_id IS NULL)=(goal_revision IS NULL));
ALTER TABLE recordings ADD CONSTRAINT recordings_goal_revision CHECK(goal_revision IS NULL OR goal_revision>0);
ALTER TABLE recordings ADD CONSTRAINT recordings_goal_purpose CHECK(goal_id IS NULL OR purpose IN ('free','diagnostic'));
ALTER TABLE recordings ADD CONSTRAINT recordings_goal_owner
  FOREIGN KEY(goal_id,org_id,student_id) REFERENCES practice_goals(id,org_id,user_id);
CREATE INDEX recordings_goal ON recordings(org_id,student_id,goal_id,created_at DESC) WHERE goal_id IS NOT NULL;
