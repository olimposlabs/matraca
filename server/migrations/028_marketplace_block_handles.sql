-- A directional block has its own opaque handle; public user identities are never used for its management URL.
ALTER TABLE marketplace_blocks ADD COLUMN id UUID NOT NULL DEFAULT gen_random_uuid();
ALTER TABLE marketplace_blocks ADD CONSTRAINT marketplace_block_handle UNIQUE(id);
CREATE OR REPLACE FUNCTION preserve_marketplace_block() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF ROW(NEW.id,NEW.org_id,NEW.blocker_id,NEW.blocked_id,NEW.created_at)
   IS DISTINCT FROM ROW(OLD.id,OLD.org_id,OLD.blocker_id,OLD.blocked_id,OLD.created_at)
   OR NEW.revision<>OLD.revision+1 THEN
   RAISE EXCEPTION 'Identidade e revisão do bloqueio protegidas' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END; $$;
