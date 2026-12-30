CREATE TABLE managed_backup_names (
  snapshot_id TEXT PRIMARY KEY NOT NULL,
  sha256 TEXT NOT NULL CHECK (length(sha256) = 64),
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 80)
) STRICT;

CREATE INDEX data_operations_latest_by_actor ON data_operations (
  workspace_id, actor_user_id, membership_version, type, sequence DESC
);
