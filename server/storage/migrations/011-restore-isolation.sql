CREATE TABLE restore_isolation (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  snapshot_id TEXT NOT NULL,
  audit_through INTEGER NOT NULL CHECK (audit_through >= 0),
  restored_at INTEGER NOT NULL
) STRICT;
