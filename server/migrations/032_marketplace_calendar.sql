ALTER TABLE marketplace_orders DROP CONSTRAINT marketplace_orders_cancellation_reason_check;
ALTER TABLE marketplace_orders ADD CHECK(cancellation_reason IN(
  'client_cancelled','mentor_cancelled','operator_cancelled','payment_declined','payment_cancelled',
  'checkout_expired','selection_unavailable','mentor_ineligible','pair_blocked','service_unavailable',
  'privacy_removed','material_unavailable','booking_unavailable'));
ALTER TABLE marketplace_order_events DROP CONSTRAINT marketplace_order_events_reason_code_check;
ALTER TABLE marketplace_order_events ADD CHECK(reason_code IN(
  'client_cancelled','mentor_cancelled','operator_cancelled','payment_declined','payment_cancelled',
  'checkout_expired','selection_unavailable','mentor_ineligible','pair_blocked','service_unavailable',
  'privacy_removed','material_unavailable','booking_unavailable','client_requested','mentor_requested','operator_requested'));

CREATE TABLE marketplace_mentor_calendars (
  org_id UUID NOT NULL,
  mentor_id UUID NOT NULL,
  revision INTEGER NOT NULL CHECK(revision>0),
  time_zone TEXT NOT NULL CHECK(length(time_zone) BETWEEN 1 AND 80),
  weekly JSONB NOT NULL CHECK(jsonb_typeof(weekly)='array'),
  exceptions JSONB NOT NULL CHECK(jsonb_typeof(exceptions)='array'),
  min_notice_minutes INTEGER NOT NULL CHECK(min_notice_minutes BETWEEN 0 AND 525600),
  buffer_before_minutes INTEGER NOT NULL CHECK(buffer_before_minutes BETWEEN 0 AND 1440),
  buffer_after_minutes INTEGER NOT NULL CHECK(buffer_after_minutes BETWEEN 0 AND 1440),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(org_id,mentor_id),
  FOREIGN KEY(mentor_id,org_id) REFERENCES users(id,org_id)
);

CREATE TABLE marketplace_bookings (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL,
  order_id UUID NOT NULL,
  client_id UUID NOT NULL,
  mentor_id UUID NOT NULL,
  meeting_number INTEGER NOT NULL DEFAULT 1 CHECK(meeting_number BETWEEN 1 AND 24),
  revision INTEGER NOT NULL DEFAULT 1 CHECK(revision>0),
  calendar_revision INTEGER NOT NULL CHECK(calendar_revision>0),
  status TEXT NOT NULL DEFAULT 'held' CHECK(status IN('held','confirmed','released','superseded')),
  time_zone TEXT NOT NULL CHECK(length(time_zone) BETWEEN 1 AND 80),
  starts_at TIMESTAMPTZ NOT NULL,
  ends_at TIMESTAMPTZ NOT NULL,
  busy_starts_at TIMESTAMPTZ NOT NULL,
  busy_ends_at TIMESTAMPTZ NOT NULL,
  hold_expires_at TIMESTAMPTZ NOT NULL,
  replaces_booking_id UUID,
  proposed_by TEXT CHECK(proposed_by IN('client','mentor')),
  confirmed_at TIMESTAMPTZ,
  ended_at TIMESTAMPTZ,
  end_reason TEXT CHECK(end_reason IN('order_cancelled','rescheduled','reschedule_declined','reschedule_expired','privacy_removed')),
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  UNIQUE(id,org_id,order_id),
  UNIQUE(id,org_id,order_id,meeting_number),
  FOREIGN KEY(order_id,org_id,client_id,mentor_id) REFERENCES marketplace_orders(id,org_id,client_id,mentor_id),
  FOREIGN KEY(replaces_booking_id,org_id,order_id,meeting_number) REFERENCES marketplace_bookings(id,org_id,order_id,meeting_number),
  CHECK(replaces_booking_id IS DISTINCT FROM id),
  CHECK((replaces_booking_id IS NULL)=(proposed_by IS NULL)),
  CHECK(busy_starts_at<=starts_at AND starts_at<ends_at AND ends_at<=busy_ends_at),
  CHECK(created_at<hold_expires_at AND hold_expires_at<=starts_at AND hold_expires_at<=created_at+interval '15 minutes'),
  CHECK(confirmed_at IS NULL OR (confirmed_at>=created_at AND confirmed_at<hold_expires_at)),
  CHECK((ended_at IS NULL)=(end_reason IS NULL)),
  CHECK(
    (status='held' AND confirmed_at IS NULL AND ended_at IS NULL)
    OR (status='confirmed' AND confirmed_at IS NOT NULL AND ended_at IS NULL)
    OR (status='released' AND ended_at IS NOT NULL AND end_reason<>'rescheduled')
    OR (status='superseded' AND confirmed_at IS NOT NULL AND ended_at IS NOT NULL AND end_reason='rescheduled')
  )
);
CREATE UNIQUE INDEX marketplace_booking_initial ON marketplace_bookings(org_id,order_id,meeting_number)
  WHERE replaces_booking_id IS NULL;
CREATE UNIQUE INDEX marketplace_booking_confirmed ON marketplace_bookings(org_id,order_id,meeting_number)
  WHERE status='confirmed';
CREATE UNIQUE INDEX marketplace_booking_rematch ON marketplace_bookings(org_id,order_id,meeting_number)
  WHERE status='held' AND replaces_booking_id IS NOT NULL;
CREATE INDEX marketplace_booking_occupancy ON marketplace_bookings(org_id,mentor_id,busy_starts_at)
  WHERE status IN('held','confirmed');
CREATE INDEX marketplace_booking_order_history ON marketplace_bookings(org_id,order_id,meeting_number,created_at DESC,id);

CREATE TABLE marketplace_booking_commands (
  org_id UUID NOT NULL,
  order_id UUID NOT NULL,
  actor_id UUID NOT NULL,
  client_key UUID NOT NULL,
  booking_id UUID NOT NULL,
  fingerprint TEXT NOT NULL CHECK(fingerprint ~ '^[a-f0-9]{64}$'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(org_id,order_id,actor_id,client_key),
  FOREIGN KEY(booking_id,org_id,order_id) REFERENCES marketplace_bookings(id,org_id,order_id),
  FOREIGN KEY(actor_id,org_id) REFERENCES users(id,org_id)
);

CREATE FUNCTION preserve_marketplace_booking() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' THEN
    IF current_setting('matraca.privacy_maintenance',true)='on'
      AND current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID)) THEN RETURN OLD; END IF;
    RAISE EXCEPTION 'Reserva exige manutenção autorizada' USING ERRCODE='23514';
  END IF;
  IF (to_jsonb(NEW)-ARRAY['status','revision','confirmed_at','ended_at','end_reason','updated_at'])
      IS DISTINCT FROM (to_jsonb(OLD)-ARRAY['status','revision','confirmed_at','ended_at','end_reason','updated_at'])
    OR NEW.revision<>OLD.revision+1
    OR (OLD.status='held' AND NEW.status NOT IN('confirmed','released'))
    OR (OLD.status='confirmed' AND NEW.status NOT IN('released','superseded'))
    OR (OLD.status='confirmed' AND NEW.confirmed_at IS DISTINCT FROM OLD.confirmed_at)
    OR (OLD.status='held' AND NEW.status='released' AND NEW.confirmed_at IS NOT NULL)
    OR OLD.status IN('released','superseded') THEN
    RAISE EXCEPTION 'Identidade e transição da reserva são protegidas' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END; $$;
CREATE TRIGGER marketplace_booking_guard BEFORE UPDATE OR DELETE ON marketplace_bookings
  FOR EACH ROW EXECUTE FUNCTION preserve_marketplace_booking();
CREATE TRIGGER marketplace_booking_command_guard BEFORE UPDATE OR DELETE ON marketplace_booking_commands
  FOR EACH ROW EXECUTE FUNCTION preserve_marketplace_material_history();
