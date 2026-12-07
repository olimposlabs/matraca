ALTER TABLE recordings ADD COLUMN object_version_id text, ADD COLUMN object_checksum text,
  ADD CONSTRAINT recordings_object_version_checksum CHECK ((object_version_id IS NULL) = (object_checksum IS NULL));

ALTER TABLE recording_uploads
  ADD COLUMN multipart_id text,
  ADD COLUMN object_version_id text,
  ADD COLUMN object_checksum text,
  ADD COLUMN validation_context jsonb,
  ADD CONSTRAINT recording_uploads_object_version_checksum CHECK ((object_version_id IS NULL) = (object_checksum IS NULL)),
  ADD CONSTRAINT recording_uploads_validation_shape CHECK (
    validation_context IS NULL OR (multipart_id IS NOT NULL AND object_version_id IS NOT NULL AND jsonb_typeof(validation_context)='object')
  );
