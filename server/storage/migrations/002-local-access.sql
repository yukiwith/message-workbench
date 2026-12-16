ALTER TABLE users ADD COLUMN can_create_workspaces INTEGER NOT NULL DEFAULT 0 CHECK (can_create_workspaces IN (0, 1));
ALTER TABLE workbench_instance ADD COLUMN cursor_key TEXT NOT NULL DEFAULT '';
UPDATE workbench_instance SET cursor_key = lower(hex(randomblob(32)));

-- V1 assigned the same creation time to the instance and its first administrator.
WITH bootstrap_owner AS (
  SELECT u.id FROM users u JOIN workbench_instance i ON i.created_at = u.created_at
  WHERE u.status = 'active' AND EXISTS (
    SELECT 1 FROM memberships m WHERE m.user_id = u.id AND m.role = 'admin' AND m.status = 'active'
  )
)
UPDATE users SET can_create_workspaces = 1
WHERE id = (SELECT id FROM bootstrap_owner) AND (SELECT count(*) FROM bootstrap_owner) = 1;

CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY CHECK (length(token_hash) = 64),
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  idle_expires_at INTEGER NOT NULL,
  absolute_expires_at INTEGER NOT NULL,
  CHECK (created_at < idle_expires_at AND idle_expires_at <= absolute_expires_at)
) STRICT;

CREATE INDEX sessions_by_user ON sessions (user_id);
CREATE INDEX sessions_by_idle_expiry ON sessions (idle_expires_at);

CREATE TRIGGER revoke_sessions_after_account_change
AFTER UPDATE OF status, password_hash ON users
WHEN (OLD.status <> NEW.status AND NEW.status = 'disabled') OR OLD.password_hash <> NEW.password_hash
BEGIN
  DELETE FROM sessions WHERE user_id = NEW.id;
END;

CREATE TABLE login_attempts (
  id INTEGER PRIMARY KEY,
  account_key TEXT NOT NULL,
  attempted_at INTEGER NOT NULL,
  outcome TEXT NOT NULL DEFAULT 'pending' CHECK (outcome IN ('pending', 'failed', 'succeeded'))
) STRICT;

CREATE INDEX login_attempts_by_time ON login_attempts (attempted_at);
CREATE INDEX login_attempts_by_account ON login_attempts (account_key, attempted_at);
CREATE INDEX memberships_by_user ON memberships (user_id, status, workspace_id);

CREATE TABLE connections (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  channel TEXT NOT NULL CHECK (channel IN ('wecom', 'wechat')),
  label TEXT NOT NULL CHECK (length(label) BETWEEN 1 AND 40),
  status TEXT NOT NULL CHECK (status IN ('binding_pending', 'enabled', 'disabled', 'expired', 'revoking', 'revoked')),
  provider_account_id TEXT CHECK (length(provider_account_id) BETWEEN 1 AND 256),
  capabilities_json TEXT NOT NULL CHECK (json_valid(capabilities_json)),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  authorization_version INTEGER NOT NULL DEFAULT 1 CHECK (authorization_version > 0),
  revoke_operation_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (workspace_id, id)
) STRICT;

CREATE UNIQUE INDEX connections_live_account ON connections (channel, provider_account_id)
  WHERE provider_account_id IS NOT NULL AND status <> 'revoked';
CREATE INDEX connections_by_workspace ON connections (workspace_id, updated_at DESC, id DESC);

CREATE TABLE request_idempotency (
  user_id TEXT NOT NULL REFERENCES users(id),
  workspace_scope TEXT NOT NULL,
  operation TEXT NOT NULL,
  request_key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, workspace_scope, operation, request_key)
) STRICT;

CREATE INDEX request_idempotency_expiry ON request_idempotency (expires_at);

CREATE TABLE audit_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  workspace_id TEXT REFERENCES workspaces(id),
  actor_user_id TEXT REFERENCES users(id),
  action TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  details_json TEXT NOT NULL CHECK (json_valid(details_json)),
  created_at INTEGER NOT NULL
) STRICT;
