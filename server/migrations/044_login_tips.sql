CREATE TABLE login_tip_catalog (
  singleton BOOLEAN PRIMARY KEY DEFAULT true CHECK (singleton),
  revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
  tips JSONB,
  CHECK ((revision = 0) = (tips IS NULL)),
  CHECK (tips IS NULL OR (jsonb_typeof(tips) = 'array' AND jsonb_array_length(tips) <= 30))
);

INSERT INTO login_tip_catalog DEFAULT VALUES;
