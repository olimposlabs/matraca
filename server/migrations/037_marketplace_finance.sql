ALTER TABLE marketplace_payment_events DROP CONSTRAINT marketplace_payment_events_action_check;
ALTER TABLE marketplace_payment_events DROP CONSTRAINT marketplace_payment_events_check1;
ALTER TABLE marketplace_payment_events
  ADD COLUMN case_id UUID,
  ADD COLUMN refund_remaining_gross_cents INTEGER CHECK(refund_remaining_gross_cents>=0),
  ADD CONSTRAINT marketplace_payment_action_shape CHECK(
    (action='simulate' AND outcome IS NOT NULL AND case_id IS NULL AND refund_remaining_gross_cents IS NULL)
    OR (action='cancel_order' AND outcome IS NULL AND case_id IS NULL AND refund_remaining_gross_cents IS NULL)
    OR (action='case_refund' AND outcome IS NULL AND case_id IS NOT NULL AND refund_remaining_gross_cents IS NOT NULL
      AND disposition='applied' AND actor_user_id IS NOT NULL
      AND ((refund_remaining_gross_cents=0 AND result_payment_status='refunded')
        OR (refund_remaining_gross_cents>0 AND result_payment_status='approved')))
  );

ALTER TABLE marketplace_money_entries DROP CONSTRAINT marketplace_money_entries_org_id_order_id_kind_key;
ALTER TABLE marketplace_money_entries DROP CONSTRAINT marketplace_money_entries_kind_check;
ALTER TABLE marketplace_money_entries DROP CONSTRAINT marketplace_money_entries_check1;
ALTER TABLE marketplace_money_entries
  ADD CONSTRAINT marketplace_money_entry_operation UNIQUE(org_id,order_id,event_id,kind),
  ADD CONSTRAINT marketplace_money_entry_kind_shape CHECK(
    (kind='capture' AND gross_delta_cents>0 AND commission_delta_cents>=0 AND mentor_delta_cents>=0 AND reverses_entry_id IS NULL)
    OR (kind IN ('partial_refund','full_refund') AND gross_delta_cents<0 AND commission_delta_cents<=0
      AND mentor_delta_cents<=0 AND reverses_entry_id IS NOT NULL)
  );
CREATE UNIQUE INDEX marketplace_one_money_capture ON marketplace_money_entries(org_id,order_id) WHERE kind='capture';
CREATE UNIQUE INDEX marketplace_one_money_full_refund ON marketplace_money_entries(org_id,order_id) WHERE kind='full_refund';

CREATE OR REPLACE FUNCTION check_marketplace_money_entry() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  target marketplace_orders%ROWTYPE;
  original marketplace_money_entries%ROWTYPE;
  refunded_gross BIGINT;
  refunded_commission BIGINT;
  next_gross BIGINT;
  next_commission INTEGER;
BEGIN
  IF NEW.kind='capture' THEN
    SELECT * INTO target FROM marketplace_orders WHERE (org_id,id)=(NEW.org_id,NEW.order_id);
    IF ROW(NEW.gross_delta_cents,NEW.commission_delta_cents,NEW.mentor_delta_cents,NEW.currency)
      IS DISTINCT FROM ROW(target.gross_cents,target.commission_cents,target.mentor_cents,target.currency) THEN
      RAISE EXCEPTION 'Captura deve reproduzir valores congelados' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
  END IF;

  PERFORM 1 FROM marketplace_payments WHERE (org_id,order_id)=(NEW.org_id,NEW.order_id) FOR UPDATE;
  SELECT * INTO original FROM marketplace_money_entries
  WHERE (org_id,order_id,id)=(NEW.org_id,NEW.order_id,NEW.reverses_entry_id) AND kind='capture';
  IF NOT FOUND OR NEW.currency IS DISTINCT FROM original.currency THEN
    RAISE EXCEPTION 'Estorno exige a captura original' USING ERRCODE='23514';
  END IF;
  SELECT COALESCE(-SUM(gross_delta_cents),0),COALESCE(-SUM(commission_delta_cents),0)
  INTO refunded_gross,refunded_commission FROM marketplace_money_entries
  WHERE (org_id,order_id)=(NEW.org_id,NEW.order_id) AND kind IN ('partial_refund','full_refund');
  next_gross := refunded_gross-NEW.gross_delta_cents;
  IF next_gross>original.gross_delta_cents OR next_gross<=refunded_gross
    OR ((NEW.kind='full_refund') IS DISTINCT FROM (next_gross=original.gross_delta_cents)) THEN
    RAISE EXCEPTION 'Estorno deve respeitar o saldo e a comissão acumulada da captura' USING ERRCODE='23514';
  END IF;
  next_commission := round(original.commission_delta_cents::NUMERIC*next_gross/original.gross_delta_cents);
  IF NEW.commission_delta_cents IS DISTINCT FROM refunded_commission-next_commission THEN
    RAISE EXCEPTION 'Estorno deve respeitar o saldo e a comissão acumulada da captura' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TABLE marketplace_payout_authorizations (
  org_id UUID NOT NULL,order_id UUID NOT NULL,kind TEXT NOT NULL CHECK(kind IN ('acceptance','decision')),
  source_id UUID NOT NULL,authorized_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY(org_id,order_id,kind,source_id),
  FOREIGN KEY(order_id,org_id) REFERENCES marketplace_orders(id,org_id),
  CHECK(kind<>'acceptance' OR source_id=order_id)
);
CREATE TRIGGER marketplace_payout_authorization_guard
  BEFORE UPDATE OR DELETE ON marketplace_payout_authorizations
  FOR EACH ROW EXECUTE FUNCTION preserve_marketplace_financial_fact();

CREATE TABLE marketplace_payout_jobs (
  org_id UUID NOT NULL,order_id UUID NOT NULL,
  state TEXT NOT NULL DEFAULT 'queued' CHECK(state IN ('queued','leased','held','settled','closed','failed')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts BETWEEN 0 AND 4),
  generation INTEGER NOT NULL DEFAULT 1 CHECK(generation>0),
  available_at TIMESTAMPTZ NOT NULL,lease_token UUID,lease_until TIMESTAMPTZ,
  failed_at TIMESTAMPTZ,
  PRIMARY KEY(org_id,order_id),
  FOREIGN KEY(order_id,org_id) REFERENCES marketplace_orders(id,org_id),
  CHECK(num_nonnulls(lease_token,lease_until)=CASE WHEN state='leased' THEN 2 ELSE 0 END),
  CHECK((state='failed')=(failed_at IS NOT NULL)),
  CHECK(state<>'failed' OR attempts=4)
);
CREATE INDEX marketplace_payout_job_dispatch ON marketplace_payout_jobs(available_at,order_id)
  WHERE state IN ('queued','leased','held');
CREATE INDEX marketplace_payout_job_failures ON marketplace_payout_jobs(failed_at DESC,order_id)
  WHERE state='failed';

CREATE TABLE marketplace_payout_retries (
  org_id UUID NOT NULL,order_id UUID NOT NULL,
  actor_org_id UUID NOT NULL,actor_user_id UUID NOT NULL,client_key UUID NOT NULL,
  previous_generation INTEGER NOT NULL CHECK(previous_generation>0),generation INTEGER NOT NULL,
  requested_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(actor_org_id,actor_user_id,client_key),
  UNIQUE(org_id,order_id,generation),
  FOREIGN KEY(org_id,order_id) REFERENCES marketplace_payout_jobs(org_id,order_id),
  FOREIGN KEY(actor_user_id,actor_org_id) REFERENCES users(id,org_id),
  CHECK(generation=previous_generation+1)
);
CREATE TRIGGER marketplace_payout_retry_guard BEFORE UPDATE OR DELETE ON marketplace_payout_retries
  FOR EACH ROW EXECUTE FUNCTION preserve_marketplace_financial_fact();

CREATE TABLE marketplace_payout_entries (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL,order_id UUID NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('settlement','compensation')),
  payout_delta_cents INTEGER NOT NULL,currency TEXT NOT NULL CHECK(currency='BRL'),
  source_money_entry_id UUID NOT NULL,reverses_payout_entry_id UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(id,org_id,order_id),UNIQUE(org_id,order_id,kind,source_money_entry_id),
  FOREIGN KEY(order_id,org_id) REFERENCES marketplace_orders(id,org_id),
  FOREIGN KEY(source_money_entry_id,org_id,order_id) REFERENCES marketplace_money_entries(id,org_id,order_id),
  FOREIGN KEY(reverses_payout_entry_id,org_id,order_id) REFERENCES marketplace_payout_entries(id,org_id,order_id),
  CHECK((kind='settlement' AND payout_delta_cents>0 AND reverses_payout_entry_id IS NULL)
    OR (kind='compensation' AND payout_delta_cents<0 AND reverses_payout_entry_id IS NOT NULL))
);
CREATE UNIQUE INDEX marketplace_one_payout_settlement ON marketplace_payout_entries(org_id,order_id) WHERE kind='settlement';
CREATE TRIGGER marketplace_payout_entry_guard BEFORE UPDATE OR DELETE ON marketplace_payout_entries
  FOR EACH ROW EXECUTE FUNCTION preserve_marketplace_financial_fact();

CREATE FUNCTION check_marketplace_payout_entry() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE source marketplace_money_entries%ROWTYPE; mentor_net BIGINT; payout_net BIGINT;
BEGIN
  PERFORM 1 FROM marketplace_payments WHERE (org_id,order_id)=(NEW.org_id,NEW.order_id) FOR UPDATE;
  SELECT * INTO source FROM marketplace_money_entries
  WHERE (org_id,order_id,id)=(NEW.org_id,NEW.order_id,NEW.source_money_entry_id);
  SELECT COALESCE(SUM(mentor_delta_cents),0) INTO mentor_net FROM marketplace_money_entries
  WHERE (org_id,order_id)=(NEW.org_id,NEW.order_id);
  IF NEW.currency IS DISTINCT FROM source.currency THEN
    RAISE EXCEPTION 'Repasse exige lançamento da mesma captura e moeda' USING ERRCODE='23514';
  END IF;
  IF NEW.kind='settlement' THEN
    IF source.kind<>'capture' OR NEW.payout_delta_cents<>mentor_net THEN
      RAISE EXCEPTION 'Liquidação deve reproduzir o líquido remanescente' USING ERRCODE='23514';
    END IF;
  ELSE
    SELECT COALESCE(SUM(payout_delta_cents),0) INTO payout_net FROM marketplace_payout_entries
    WHERE (org_id,order_id)=(NEW.org_id,NEW.order_id);
    IF source.kind NOT IN ('partial_refund','full_refund')
      OR NOT EXISTS (SELECT 1 FROM marketplace_payout_entries
        WHERE (org_id,order_id,id)=(NEW.org_id,NEW.order_id,NEW.reverses_payout_entry_id) AND kind='settlement')
      OR NEW.payout_delta_cents<>mentor_net-payout_net OR NEW.payout_delta_cents<source.mentor_delta_cents THEN
      RAISE EXCEPTION 'Compensação deve corrigir o excesso líquido atribuível ao estorno' USING ERRCODE='23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER marketplace_payout_entry_amounts BEFORE INSERT ON marketplace_payout_entries
  FOR EACH ROW EXECUTE FUNCTION check_marketplace_payout_entry();

CREATE FUNCTION queue_marketplace_payout(
  target_org UUID,target_order UUID,authorization_kind TEXT,authorization_id UUID,occurred_at TIMESTAMPTZ
) RETURNS VOID LANGUAGE SQL AS $$
  WITH proof AS (
    INSERT INTO marketplace_payout_authorizations(org_id,order_id,kind,source_id,authorized_at)
    SELECT target_org,target_order,authorization_kind,authorization_id,occurred_at
    WHERE EXISTS (SELECT 1 FROM marketplace_money_entries m
      WHERE (m.org_id,m.order_id)=(target_org,target_order) AND m.kind='capture')
    ON CONFLICT DO NOTHING RETURNING org_id,order_id,authorized_at
  )
  INSERT INTO marketplace_payout_jobs(org_id,order_id,available_at)
  SELECT org_id,order_id,authorized_at FROM proof
  ON CONFLICT (org_id,order_id) DO UPDATE
    SET state='queued',attempts=0,available_at=LEAST(marketplace_payout_jobs.available_at,EXCLUDED.available_at)
    WHERE marketplace_payout_jobs.state='held'
$$;

CREATE FUNCTION marketplace_payout_from_service_acceptance() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE accepted TIMESTAMPTZ;
BEGIN
  IF TG_TABLE_NAME='marketplace_human_reviews' THEN accepted := NEW.completed_at;
  ELSE accepted := NEW.accepted_at;
  END IF;
  PERFORM queue_marketplace_payout(NEW.org_id,NEW.order_id,'acceptance',NEW.order_id,accepted);
  RETURN NEW;
END;
$$;
CREATE TRIGGER marketplace_payout_human_acceptance AFTER UPDATE OF completed_at ON marketplace_human_reviews
  FOR EACH ROW WHEN(OLD.completed_at IS NULL AND NEW.completed_at IS NOT NULL AND NEW.status='completed')
  EXECUTE FUNCTION marketplace_payout_from_service_acceptance();
CREATE TRIGGER marketplace_payout_lesson_acceptance AFTER UPDATE OF accepted_at ON marketplace_private_lessons
  FOR EACH ROW WHEN(OLD.accepted_at IS NULL AND NEW.accepted_at IS NOT NULL)
  EXECUTE FUNCTION marketplace_payout_from_service_acceptance();
CREATE TRIGGER marketplace_payout_program_acceptance AFTER UPDATE OF accepted_at ON marketplace_development_programs
  FOR EACH ROW WHEN(OLD.accepted_at IS NULL AND NEW.accepted_at IS NOT NULL)
  EXECUTE FUNCTION marketplace_payout_from_service_acceptance();

DO $$
BEGIN
  PERFORM queue_marketplace_payout(p.org_id,p.order_id,'acceptance',p.order_id,p.accepted_at)
  FROM (
    SELECT org_id,order_id,completed_at AS accepted_at FROM marketplace_human_reviews WHERE status='completed'
    UNION ALL SELECT org_id,order_id,accepted_at FROM marketplace_private_lessons WHERE accepted_at IS NOT NULL
    UNION ALL SELECT org_id,order_id,accepted_at FROM marketplace_development_programs WHERE accepted_at IS NOT NULL
  ) p;
END;
$$;
