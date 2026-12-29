CREATE TABLE data_confirmations (
  token_hash TEXT PRIMARY KEY CHECK (length(token_hash) = 64),
  session_hash TEXT NOT NULL REFERENCES sessions(token_hash) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  membership_version INTEGER NOT NULL,
  purpose TEXT NOT NULL CHECK (purpose IN ('data_export', 'data_purge')),
  expires_at INTEGER NOT NULL
) STRICT;

CREATE INDEX data_confirmations_by_session ON data_confirmations (session_hash);
CREATE INDEX data_confirmations_by_expiry ON data_confirmations (expires_at);

CREATE TABLE data_operations (
  sequence INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  actor_user_id TEXT NOT NULL REFERENCES users(id),
  type TEXT NOT NULL CHECK (type IN ('data_export', 'data_purge')),
  state TEXT NOT NULL DEFAULT 'queued' CHECK (state IN ('queued', 'succeeded', 'failed', 'blocked')),
  membership_version INTEGER NOT NULL,
  workspace_version INTEGER NOT NULL,
  session_hash TEXT NOT NULL CHECK (length(session_hash) = 64),
  confirmation_hash TEXT NOT NULL CHECK (length(confirmation_hash) = 64),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  result_json TEXT CHECK (json_valid(result_json)),
  failure_code TEXT
) STRICT;

CREATE INDEX data_operations_queue ON data_operations (sequence) WHERE state = 'queued';
CREATE INDEX data_operations_by_workspace ON data_operations (workspace_id, actor_user_id, id);
CREATE INDEX data_operations_by_time ON data_operations (created_at);
CREATE INDEX data_operations_by_actor ON data_operations (actor_user_id);

CREATE TABLE data_exports (
  operation_id TEXT PRIMARY KEY REFERENCES data_operations(id) ON DELETE CASCADE,
  payload TEXT NOT NULL CHECK (json_valid(payload)),
  expires_at INTEGER NOT NULL
) STRICT;

CREATE INDEX data_exports_by_expiry ON data_exports (expires_at);

CREATE TABLE cleared_sources (
  source_hash TEXT PRIMARY KEY CHECK (length(source_hash) = 43),
  expires_at INTEGER NOT NULL
) STRICT;

CREATE INDEX cleared_sources_by_expiry ON cleared_sources (expires_at);
CREATE INDEX audit_events_by_time ON audit_events (created_at);
CREATE INDEX bridge_events_by_message ON bridge_events (workspace_id, message_id);

CREATE TRIGGER discard_exports_after_membership_change
AFTER UPDATE OF version ON memberships
WHEN OLD.version <> NEW.version
BEGIN
  DELETE FROM data_exports WHERE operation_id IN (
    SELECT id FROM data_operations WHERE workspace_id = NEW.workspace_id AND actor_user_id = NEW.user_id
  );
END;

CREATE TRIGGER discard_data_authorization_after_account_change
AFTER UPDATE OF status, password_hash ON users
WHEN (OLD.status <> NEW.status AND NEW.status = 'disabled') OR OLD.password_hash <> NEW.password_hash
BEGIN
  DELETE FROM data_exports WHERE operation_id IN (
    SELECT id FROM data_operations WHERE actor_user_id = NEW.id
  );
  UPDATE data_operations SET state = 'blocked', failure_code = 'AUTHORIZATION_CHANGED',
    updated_at = MAX(updated_at, CAST(unixepoch('subsec') * 1000 AS INTEGER))
  WHERE actor_user_id = NEW.id AND state = 'queued';
END;

CREATE TRIGGER discard_exports_after_message_visibility_change
AFTER UPDATE OF visibility ON messages
WHEN OLD.visibility <> NEW.visibility
BEGIN
  DELETE FROM data_exports WHERE operation_id IN (
    SELECT id FROM data_operations WHERE workspace_id = NEW.workspace_id AND actor_user_id <> NEW.owner_user_id
  );
END;
