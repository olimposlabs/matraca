-- Applied once by the checksum-protected migration runner. Keep identities,
-- credentials and business history; access issued before the cutover must end.
UPDATE auth_tokens SET used_at=clock_timestamp() WHERE used_at IS NULL;
UPDATE sessions SET revoked_at=clock_timestamp() WHERE revoked_at IS NULL;
