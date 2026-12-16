CREATE TABLE messages (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  raw_id INTEGER NOT NULL,
  owner_user_id TEXT NOT NULL,
  parse_time_zone TEXT NOT NULL,
  visibility TEXT NOT NULL DEFAULT 'private' CHECK (visibility IN ('private', 'workspace')),
  processing_state TEXT NOT NULL DEFAULT 'review_required'
    CHECK (processing_state IN ('queued', 'extracting', 'review_required', 'settled')),
  review_reason TEXT DEFAULT 'MODEL_DISABLED',
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  UNIQUE (workspace_id, id),
  UNIQUE (workspace_id, raw_id),
  FOREIGN KEY (workspace_id, raw_id) REFERENCES raw_messages(workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, owner_user_id) REFERENCES memberships(workspace_id, user_id)
) STRICT;

CREATE INDEX messages_by_owner ON messages (workspace_id, owner_user_id, raw_id);

CREATE TABLE ingress_receipts (
  workspace_id TEXT NOT NULL,
  owner_user_id TEXT NOT NULL,
  submission_id TEXT NOT NULL,
  request_hash TEXT NOT NULL CHECK (length(request_hash) = 64),
  message_id TEXT NOT NULL,
  PRIMARY KEY (workspace_id, owner_user_id, submission_id),
  FOREIGN KEY (workspace_id, owner_user_id) REFERENCES memberships(workspace_id, user_id),
  FOREIGN KEY (workspace_id, message_id) REFERENCES messages(workspace_id, id) ON DELETE CASCADE
) STRICT;

CREATE INDEX ingress_receipts_by_message ON ingress_receipts (workspace_id, message_id);

CREATE TABLE items (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('todo', 'notification', 'schedule')),
  title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 120),
  fields_json TEXT NOT NULL CHECK (json_valid(fields_json) AND json_type(fields_json) = 'object'),
  evidence_json TEXT NOT NULL CHECK (json_valid(evidence_json) AND json_type(evidence_json) = 'array'),
  due_at INTEGER,
  start_at INTEGER,
  end_at INTEGER,
  completion_state TEXT,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  content_version INTEGER NOT NULL DEFAULT 1 CHECK (content_version > 0 AND content_version <= version),
  confirmed_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CHECK ((kind = 'todo' AND completion_state IS NOT NULL AND completion_state IN ('open', 'done'))
      OR (kind <> 'todo' AND completion_state IS NULL)),
  CHECK (kind = 'todo' OR due_at IS NULL),
  CHECK ((kind = 'schedule' AND start_at IS NOT NULL AND (end_at IS NULL OR end_at >= start_at))
      OR (kind <> 'schedule' AND start_at IS NULL AND end_at IS NULL)),
  UNIQUE (workspace_id, id),
  UNIQUE (workspace_id, message_id),
  FOREIGN KEY (workspace_id, message_id) REFERENCES messages(workspace_id, id) ON DELETE CASCADE
) STRICT;

CREATE TABLE item_user_states (
  workspace_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  read_at INTEGER NOT NULL,
  PRIMARY KEY (workspace_id, item_id, user_id),
  FOREIGN KEY (workspace_id, item_id) REFERENCES items(workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, user_id) REFERENCES memberships(workspace_id, user_id)
) STRICT;

CREATE TABLE message_history (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  actor_user_id TEXT NOT NULL,
  private_user_id TEXT,
  action TEXT NOT NULL,
  changed_fields_json TEXT NOT NULL CHECK (json_valid(changed_fields_json) AND json_type(changed_fields_json) = 'array'),
  version INTEGER NOT NULL CHECK (version > 0),
  at INTEGER NOT NULL,
  FOREIGN KEY (workspace_id, message_id) REFERENCES messages(workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, actor_user_id) REFERENCES memberships(workspace_id, user_id),
  FOREIGN KEY (workspace_id, private_user_id) REFERENCES memberships(workspace_id, user_id)
) STRICT;

CREATE INDEX message_history_by_message ON message_history (workspace_id, message_id, at DESC, id DESC);
