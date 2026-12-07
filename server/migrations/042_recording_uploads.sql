CREATE TABLE recording_uploads (
  id uuid PRIMARY KEY,
  org_id uuid NOT NULL,
  student_id uuid NOT NULL,
  client_key uuid NOT NULL,
  object_key text NOT NULL UNIQUE,
  fingerprint text NOT NULL CHECK (fingerprint ~ '^[0-9a-f]{64}$'),
  byte_length integer NOT NULL CHECK (byte_length BETWEEN 1 AND 104857600),
  part_hashes text[] NOT NULL CHECK (cardinality(part_hashes) BETWEEN 1 AND 13),
  received_parts integer[] NOT NULL DEFAULT '{}',
  status text NOT NULL DEFAULT 'uploading' CHECK (status IN ('uploading','validating','complete','cancelled','failed')),
  expires_at timestamptz NOT NULL,
  parts_removed_at timestamptz,
  UNIQUE (org_id, student_id, client_key),
  FOREIGN KEY (student_id, org_id) REFERENCES users(id, org_id) ON DELETE CASCADE
);

CREATE INDEX recording_uploads_expiry_idx ON recording_uploads(expires_at);
CREATE INDEX recording_uploads_completed_parts_idx ON recording_uploads(expires_at)
  WHERE status='complete' AND parts_removed_at IS NULL;
