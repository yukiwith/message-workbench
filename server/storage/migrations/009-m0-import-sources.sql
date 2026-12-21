CREATE TABLE m0_import_sources (
  legacy_workspace_id TEXT NOT NULL,
  legacy_channel_id TEXT NOT NULL,
  legacy_connection_id TEXT NOT NULL,
  legacy_conversation_id TEXT NOT NULL,
  legacy_external_message_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  imported_at INTEGER NOT NULL,
  PRIMARY KEY (legacy_workspace_id, legacy_channel_id, legacy_connection_id,
               legacy_conversation_id, legacy_external_message_id),
  FOREIGN KEY (workspace_id, message_id) REFERENCES messages(workspace_id, id) ON DELETE CASCADE
) STRICT;

CREATE INDEX m0_import_sources_by_message ON m0_import_sources (workspace_id, message_id);
