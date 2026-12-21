ALTER TABLE connections ADD COLUMN retain_local_configuration INTEGER NOT NULL DEFAULT 0
  CHECK (retain_local_configuration = 0 OR (
    retain_local_configuration = 1 AND channel = 'wecom' AND status IN ('revoking', 'revoked')
  ));

ALTER TABLE wecom_bindings ADD COLUMN identity_source_connection_id TEXT
  REFERENCES wecom_bindings(connection_id)
  CHECK (identity_source_connection_id IS NULL OR (
    identity_source_connection_id <> connection_id AND proof_message_digest IS NULL
  ));
