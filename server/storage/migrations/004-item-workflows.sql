CREATE TABLE conversation_access (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  connection_id TEXT NOT NULL,
  provider_conversation_id TEXT NOT NULL CHECK (length(provider_conversation_id) BETWEEN 1 AND 256),
  type TEXT NOT NULL CHECK (type IN ('direct', 'group')),
  label TEXT NOT NULL,
  verified_at INTEGER NOT NULL,
  allow_intake INTEGER NOT NULL DEFAULT 0 CHECK (allow_intake IN (0, 1)),
  allow_query INTEGER NOT NULL DEFAULT 0 CHECK (allow_query IN (0, 1) AND allow_query <= allow_reply),
  allow_reply INTEGER NOT NULL DEFAULT 0 CHECK (allow_reply IN (0, 1)),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  UNIQUE (workspace_id, id),
  UNIQUE (workspace_id, connection_id, provider_conversation_id),
  FOREIGN KEY (workspace_id, connection_id) REFERENCES connections(workspace_id, id) ON DELETE CASCADE
) STRICT;

CREATE TABLE sender_mappings (
  sender_ref TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  connection_id TEXT NOT NULL,
  provider_sender_id TEXT NOT NULL CHECK (length(provider_sender_id) BETWEEN 1 AND 256),
  display_label TEXT NOT NULL,
  verified_at INTEGER NOT NULL,
  member_user_id TEXT,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  UNIQUE (workspace_id, connection_id, provider_sender_id),
  FOREIGN KEY (workspace_id, connection_id) REFERENCES connections(workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, member_user_id) REFERENCES memberships(workspace_id, user_id)
) STRICT;

CREATE TABLE item_disclosures (
  workspace_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('approved', 'revoked')),
  content_version INTEGER NOT NULL CHECK (content_version > 0),
  summary TEXT NOT NULL CHECK (length(summary) BETWEEN 1 AND 200),
  approved_by TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (workspace_id, item_id, conversation_id),
  FOREIGN KEY (workspace_id, item_id) REFERENCES items(workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, conversation_id) REFERENCES conversation_access(workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, approved_by) REFERENCES memberships(workspace_id, user_id)
) STRICT;

CREATE TABLE item_candidates (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  item_json TEXT CHECK (json_valid(item_json) AND json_type(item_json) = 'object'),
  evidence_json TEXT NOT NULL CHECK (json_valid(evidence_json) AND json_type(evidence_json) = 'array'),
  reasons_json TEXT NOT NULL CHECK (json_valid(reasons_json) AND json_type(reasons_json) = 'array'),
  base_content_version INTEGER CHECK (base_content_version > 0),
  UNIQUE (workspace_id, message_id),
  FOREIGN KEY (workspace_id, message_id) REFERENCES messages(workspace_id, id) ON DELETE CASCADE
) STRICT;

ALTER TABLE message_history RENAME TO message_history_v3;

CREATE TABLE message_history (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  actor_user_id TEXT,
  private_user_id TEXT,
  action TEXT NOT NULL,
  changed_fields_json TEXT NOT NULL CHECK (json_valid(changed_fields_json) AND json_type(changed_fields_json) = 'array'),
  version INTEGER NOT NULL CHECK (version > 0),
  at INTEGER NOT NULL,
  CHECK (private_user_id IS NULL OR (actor_user_id IS NOT NULL AND private_user_id = actor_user_id)),
  FOREIGN KEY (workspace_id, message_id) REFERENCES messages(workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, actor_user_id) REFERENCES memberships(workspace_id, user_id),
  FOREIGN KEY (workspace_id, private_user_id) REFERENCES memberships(workspace_id, user_id)
) STRICT;

INSERT INTO message_history SELECT * FROM message_history_v3;
DROP TABLE message_history_v3;
CREATE INDEX message_history_by_message ON message_history (workspace_id, message_id, at DESC, id DESC);

CREATE INDEX items_by_workspace_due ON items (workspace_id, due_at, id) WHERE kind = 'todo';
CREATE INDEX items_by_workspace_start ON items (workspace_id, start_at, id) WHERE kind = 'schedule';
