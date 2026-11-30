CREATE TABLE practice_routines (
  org_id UUID NOT NULL,
  user_id UUID NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1 CHECK(revision>0),
  sessions_per_week INTEGER NOT NULL CHECK(sessions_per_week BETWEEN 1 AND 7),
  minutes_per_session INTEGER NOT NULL CHECK(minutes_per_session BETWEEN 5 AND 120),
  status TEXT NOT NULL CHECK(status IN ('active','paused')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(org_id,user_id),
  FOREIGN KEY(user_id,org_id) REFERENCES users(id,org_id)
);

ALTER TABLE evaluation_requests ADD CONSTRAINT evaluation_request_recording_owner
  UNIQUE(id,recording_id,org_id,student_id);

CREATE TABLE practice_tasks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL,
  user_id UUID NOT NULL,
  client_key UUID NOT NULL,
  fingerprint TEXT NOT NULL CHECK(fingerprint ~ '^[0-9a-f]{64}$'),
  revision INTEGER NOT NULL DEFAULT 1 CHECK(revision>0),
  goal_id UUID,
  title TEXT NOT NULL CHECK(length(btrim(title)) BETWEEN 1 AND 200),
  instructions TEXT CHECK(instructions IS NULL OR length(btrim(instructions)) BETWEEN 1 AND 2000),
  self_reflection TEXT CHECK(self_reflection IS NULL OR length(btrim(self_reflection)) BETWEEN 1 AND 2000),
  due_on DATE,
  status TEXT NOT NULL DEFAULT 'planned' CHECK(status IN ('planned','in_progress','completed','cancelled')),
  completed_at TIMESTAMPTZ,
  template_key TEXT CHECK(template_key ~ '^[a-z][a-z0-9_]{0,79}$'),
  template_version INTEGER CHECK(template_version>0),
  source_recording_id UUID,
  source_evaluation_id UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(id,org_id,user_id),
  UNIQUE(org_id,user_id,client_key),
  FOREIGN KEY(user_id,org_id) REFERENCES users(id,org_id),
  FOREIGN KEY(goal_id,org_id,user_id) REFERENCES practice_goals(id,org_id,user_id),
  FOREIGN KEY(source_recording_id,org_id,user_id) REFERENCES recordings(id,org_id,student_id),
  FOREIGN KEY(source_evaluation_id,source_recording_id,org_id,user_id)
    REFERENCES evaluation_requests(id,recording_id,org_id,student_id),
  CHECK((status='completed')=(completed_at IS NOT NULL)),
  CHECK((template_key IS NULL)=(template_version IS NULL)),
  CHECK(source_evaluation_id IS NULL OR source_recording_id IS NOT NULL)
);
CREATE INDEX practice_tasks_owner ON practice_tasks(org_id,user_id,due_on,created_at,id);

CREATE TABLE practice_task_events (
  task_id UUID NOT NULL,
  org_id UUID NOT NULL,
  user_id UUID NOT NULL,
  revision INTEGER NOT NULL CHECK(revision>0),
  client_key UUID NOT NULL,
  fingerprint TEXT NOT NULL CHECK(fingerprint ~ '^[0-9a-f]{64}$'),
  changed_fields TEXT[] NOT NULL CHECK(cardinality(changed_fields)>0 AND
    changed_fields <@ ARRAY['created','title','instructions','selfReflection','dueOn','status','unchanged']::text[]),
  previous_status TEXT CHECK(previous_status IN ('planned','in_progress','completed','cancelled')),
  status TEXT NOT NULL CHECK(status IN ('planned','in_progress','completed','cancelled')),
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(task_id,revision),
  UNIQUE(org_id,user_id,client_key),
  FOREIGN KEY(task_id,org_id,user_id) REFERENCES practice_tasks(id,org_id,user_id)
);
CREATE INDEX practice_task_events_week ON practice_task_events(org_id,user_id,occurred_at,task_id);

CREATE TRIGGER practice_routine_identity BEFORE INSERT OR UPDATE ON practice_routines
  FOR EACH ROW EXECUTE FUNCTION ensure_client_journey_identity();
CREATE TRIGGER practice_task_identity BEFORE INSERT OR UPDATE ON practice_tasks
  FOR EACH ROW EXECUTE FUNCTION ensure_client_journey_identity();
CREATE TRIGGER practice_task_event_identity BEFORE INSERT ON practice_task_events
  FOR EACH ROW EXECUTE FUNCTION ensure_client_journey_identity();

CREATE FUNCTION preserve_practice_task_origin() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF ROW(NEW.id,NEW.org_id,NEW.user_id,NEW.client_key,NEW.fingerprint,NEW.goal_id,
      NEW.template_key,NEW.template_version,NEW.source_recording_id,NEW.source_evaluation_id)
    IS DISTINCT FROM ROW(OLD.id,OLD.org_id,OLD.user_id,OLD.client_key,OLD.fingerprint,OLD.goal_id,
      OLD.template_key,OLD.template_version,OLD.source_recording_id,OLD.source_evaluation_id) THEN
    RAISE EXCEPTION 'Personal practice origin is immutable' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER practice_task_origin BEFORE UPDATE ON practice_tasks
  FOR EACH ROW EXECUTE FUNCTION preserve_practice_task_origin();

CREATE FUNCTION practice_task_event_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' AND current_setting('matraca.privacy_maintenance',true)='on'
      AND current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID)) THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'Personal practice events are append-only' USING ERRCODE='23514';
END;
$$;
CREATE TRIGGER practice_task_events_append_only BEFORE UPDATE OR DELETE ON practice_task_events
  FOR EACH ROW EXECUTE FUNCTION practice_task_event_immutable();

CREATE OR REPLACE FUNCTION preserve_client_journey_organization() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.kind<>'matraca' AND (EXISTS(SELECT 1 FROM practice_goals WHERE org_id=NEW.id)
      OR EXISTS(SELECT 1 FROM client_onboarding WHERE org_id=NEW.id)
      OR EXISTS(SELECT 1 FROM practice_routines WHERE org_id=NEW.id)
      OR EXISTS(SELECT 1 FROM practice_tasks WHERE org_id=NEW.id)) THEN
    RAISE EXCEPTION 'A organização possui uma jornada avulsa' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;

ALTER TABLE recordings ADD COLUMN previous_recording_id UUID;
ALTER TABLE recordings ADD COLUMN practice_task_id UUID;
ALTER TABLE recordings ADD COLUMN practice_task_revision INTEGER;
ALTER TABLE recordings ADD CONSTRAINT recordings_practice_task_pair
  CHECK((practice_task_id IS NULL)=(practice_task_revision IS NULL));
ALTER TABLE recordings ADD CONSTRAINT recordings_practice_task_revision
  CHECK(practice_task_revision IS NULL OR practice_task_revision>0);
ALTER TABLE recordings ADD CONSTRAINT recordings_personal_practice_purpose
  CHECK((previous_recording_id IS NULL AND practice_task_id IS NULL) OR purpose IN ('free','diagnostic'));
ALTER TABLE recordings ADD CONSTRAINT recordings_previous_not_self CHECK(previous_recording_id<>id);
ALTER TABLE recordings ADD CONSTRAINT recordings_previous_owner
  FOREIGN KEY(previous_recording_id,org_id,student_id) REFERENCES recordings(id,org_id,student_id);
ALTER TABLE recordings ADD CONSTRAINT recordings_practice_task_owner
  FOREIGN KEY(practice_task_id,org_id,student_id) REFERENCES practice_tasks(id,org_id,user_id);
CREATE INDEX recordings_practice_task ON recordings(org_id,student_id,practice_task_id,created_at DESC)
  WHERE practice_task_id IS NOT NULL;
