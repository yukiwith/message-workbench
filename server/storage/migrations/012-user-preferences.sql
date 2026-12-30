CREATE TABLE user_preferences (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  appearance_json TEXT CHECK (appearance_json IS NULL OR (
    json_valid(appearance_json) AND json_type(appearance_json) = 'object'
  )),
  workspace_id TEXT REFERENCES workspaces(id) ON DELETE SET NULL
) STRICT;
