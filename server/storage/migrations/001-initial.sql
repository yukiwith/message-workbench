CREATE TABLE workbench_instance (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  id TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL
) STRICT;

CREATE TABLE users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE CHECK (length(username) BETWEEN 3 AND 64),
  password_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  created_at INTEGER NOT NULL
) STRICT;

CREATE TABLE workspaces (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 40),
  time_zone TEXT NOT NULL DEFAULT 'Asia/Shanghai',
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at INTEGER NOT NULL
) STRICT;

CREATE TABLE memberships (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  role TEXT NOT NULL CHECK (role IN ('admin', 'member')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  permissions_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(permissions_json)),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (workspace_id, user_id)
) STRICT;

CREATE TABLE raw_messages (
  id INTEGER PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  channel_id TEXT NOT NULL,
  connection_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  external_message_id TEXT NOT NULL,
  sender_id TEXT NOT NULL,
  occurred_at INTEGER,
  original_text TEXT NOT NULL,
  received_at INTEGER NOT NULL DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  UNIQUE (workspace_id, id),
  UNIQUE (workspace_id, channel_id, connection_id, conversation_id, external_message_id)
) STRICT;

CREATE INDEX raw_messages_by_workspace_time ON raw_messages (workspace_id, received_at DESC, id DESC);

CREATE TABLE extractions (
  raw_id INTEGER PRIMARY KEY REFERENCES raw_messages(id),
  content_json TEXT NOT NULL CHECK (json_valid(content_json))
) STRICT;

CREATE TABLE extraction_jobs (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  raw_id INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'queued' CHECK (state IN ('queued', 'running', 'completed', 'review_required', 'canceled')),
  available_at INTEGER NOT NULL,
  generation INTEGER NOT NULL DEFAULT 0 CHECK (generation >= 0),
  lease_token TEXT,
  lease_expires_at INTEGER,
  CHECK ((state = 'running' AND lease_token IS NOT NULL AND lease_expires_at IS NOT NULL)
    OR (state <> 'running' AND lease_token IS NULL AND lease_expires_at IS NULL)),
  FOREIGN KEY (workspace_id, raw_id) REFERENCES raw_messages(workspace_id, id)
) STRICT;

CREATE UNIQUE INDEX extraction_jobs_one_active_per_raw ON extraction_jobs (workspace_id, raw_id)
  WHERE state IN ('queued', 'running');
