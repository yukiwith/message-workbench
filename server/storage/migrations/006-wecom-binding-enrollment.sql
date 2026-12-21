ALTER TABLE connections ADD COLUMN gateway_observed_at INTEGER;
ALTER TABLE connections ADD COLUMN gateway_reported_authorization_version INTEGER;

CREATE TABLE wecom_bindings (
  connection_id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  anchor_connection_id TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision > 0),
  requested_by TEXT NOT NULL,
  phase TEXT NOT NULL CHECK (phase IN (
    'awaiting_bridge', 'awaiting_credentials', 'provider_conflict', 'connecting',
    'awaiting_challenge', 'ready', 'authorized'
  )),
  challenge_seed TEXT,
  challenge_expires_at INTEGER,
  online_at INTEGER,
  online_authorization_version INTEGER,
  gateway_version TEXT,
  plugin_version TEXT,
  provider_account_id TEXT,
  verified_sender_id TEXT,
  verified_conversation_id TEXT,
  proof_message_digest TEXT CHECK (proof_message_digest IS NULL OR length(proof_message_digest) = 43),
  proof_verified_at INTEGER,
  confirmed_by TEXT,
  confirmed_at INTEGER,
  confirmed_authorization_version INTEGER,
  confirmed_connection_version INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (anchor_connection_id, revision),
  FOREIGN KEY (workspace_id, connection_id) REFERENCES connections(workspace_id, id),
  FOREIGN KEY (workspace_id, anchor_connection_id) REFERENCES connections(workspace_id, id),
  FOREIGN KEY (workspace_id, requested_by) REFERENCES memberships(workspace_id, user_id),
  FOREIGN KEY (workspace_id, confirmed_by) REFERENCES memberships(workspace_id, user_id),
  CHECK ((challenge_seed IS NULL AND challenge_expires_at IS NULL)
      OR (challenge_seed IS NOT NULL AND challenge_expires_at IS NOT NULL)),
  CHECK ((online_at IS NULL AND online_authorization_version IS NULL)
      OR (online_at IS NOT NULL AND online_authorization_version IS NOT NULL)),
  CHECK ((verified_sender_id IS NULL AND verified_conversation_id IS NULL
          AND proof_message_digest IS NULL AND proof_verified_at IS NULL)
      OR (verified_sender_id IS NOT NULL AND verified_conversation_id IS NOT NULL
          AND proof_message_digest IS NOT NULL AND proof_verified_at IS NOT NULL)),
  CHECK ((confirmed_by IS NULL AND confirmed_at IS NULL
          AND confirmed_authorization_version IS NULL AND confirmed_connection_version IS NULL)
      OR (confirmed_by IS NOT NULL AND confirmed_at IS NOT NULL
          AND confirmed_authorization_version IS NOT NULL AND confirmed_connection_version IS NOT NULL))
) STRICT;

CREATE UNIQUE INDEX wecom_bindings_by_proof_digest
  ON wecom_bindings (proof_message_digest) WHERE proof_message_digest IS NOT NULL;
