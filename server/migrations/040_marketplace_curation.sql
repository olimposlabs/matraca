CREATE TABLE marketplace_curation_events (
  org_id UUID NOT NULL,
  target_kind TEXT NOT NULL CHECK (target_kind IN ('profile','offer','request')),
  target_id UUID NOT NULL,
  owner_id UUID NOT NULL,
  revision INTEGER NOT NULL CHECK (revision>0),
  publication_version INTEGER NOT NULL CHECK (publication_version>0),
  action TEXT NOT NULL,
  reason_code TEXT NOT NULL,
  actor_org_id UUID NOT NULL,
  actor_id UUID NOT NULL,
  client_key UUID NOT NULL,
  decided_at TIMESTAMPTZ NOT NULL,
  last_hidden_at TIMESTAMPTZ NOT NULL,
  profile_id UUID GENERATED ALWAYS AS (CASE WHEN target_kind='profile' THEN target_id END) STORED,
  offer_id UUID GENERATED ALWAYS AS (CASE WHEN target_kind='offer' THEN target_id END) STORED,
  request_id UUID GENERATED ALWAYS AS (CASE WHEN target_kind='request' THEN target_id END) STORED,
  PRIMARY KEY (org_id,target_kind,target_id,revision),
  UNIQUE (org_id,target_kind,target_id,client_key),
  FOREIGN KEY (actor_id,actor_org_id) REFERENCES users(id,org_id),
  FOREIGN KEY (org_id,profile_id) REFERENCES mentor_profiles(org_id,user_id) ON DELETE CASCADE,
  FOREIGN KEY (offer_id,org_id,owner_id) REFERENCES mentor_offers(id,org_id,mentor_id) ON DELETE CASCADE,
  FOREIGN KEY (request_id,org_id,owner_id) REFERENCES marketplace_requests(id,org_id,client_id) ON DELETE CASCADE,
  CHECK (target_kind<>'profile' OR owner_id=target_id),
  CHECK ((action='hide' AND reason_code IN ('policy_violation','inaccurate_information','temporary_review'))
    OR (action='restore' AND reason_code IN ('review_completed','correction_verified')))
);

CREATE INDEX marketplace_curation_profile_fk ON marketplace_curation_events(org_id,profile_id)
  WHERE profile_id IS NOT NULL;
CREATE INDEX marketplace_curation_offer_fk ON marketplace_curation_events(offer_id,org_id,owner_id)
  WHERE offer_id IS NOT NULL;
CREATE INDEX marketplace_curation_request_fk ON marketplace_curation_events(request_id,org_id,owner_id)
  WHERE request_id IS NOT NULL;
CREATE INDEX marketplace_curation_owner ON marketplace_curation_events(org_id,owner_id);

CREATE FUNCTION guard_marketplace_curation_event() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  prior marketplace_curation_events%ROWTYPE;
BEGIN
  IF TG_OP='DELETE' AND current_setting('matraca.privacy_maintenance',true)='on'
    AND current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID)) THEN RETURN OLD; END IF;
  IF TG_OP<>'INSERT' THEN
    RAISE EXCEPTION 'marketplace curation history is immutable' USING ERRCODE='23514';
  END IF;
  PERFORM 1 FROM users actor JOIN orgs bo ON bo.id=actor.org_id
    JOIN orgs target ON target.id=NEW.org_id
    WHERE actor.id=NEW.actor_id AND actor.org_id=NEW.actor_org_id AND actor.roles=ARRAY['operator']::text[]
      AND actor.status='active' AND actor.archived_at IS NULL AND actor.privacy_erasure_started_at IS NULL
      AND bo.kind='backoffice' AND bo.status='active' AND bo.privacy_erasure_started_at IS NULL
      AND target.kind='matraca' AND target.status='active' AND target.privacy_erasure_started_at IS NULL
    FOR SHARE OF actor,bo,target;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'marketplace curation requires a backoffice operator' USING ERRCODE='23514';
  END IF;
  SELECT * INTO prior FROM marketplace_curation_events
    WHERE (org_id,target_kind,target_id)=(NEW.org_id,NEW.target_kind,NEW.target_id)
    ORDER BY revision DESC LIMIT 1;
  IF NEW.revision<>COALESCE(prior.revision+1,1) OR NEW.action=COALESCE(prior.action,'restore') THEN
    RAISE EXCEPTION 'marketplace curation decision is stale' USING ERRCODE='23514';
  END IF;
  NEW.decided_at:=clock_timestamp();
  NEW.last_hidden_at:=CASE WHEN NEW.action='hide' THEN NEW.decided_at ELSE prior.last_hidden_at END;
  RETURN NEW;
END;
$$;

CREATE TRIGGER marketplace_curation_event_guard
  BEFORE INSERT OR UPDATE OR DELETE ON marketplace_curation_events
  FOR EACH ROW EXECUTE FUNCTION guard_marketplace_curation_event();
