ALTER TABLE users ADD COLUMN can_configure_local_wecom INTEGER NOT NULL DEFAULT 0
  CHECK (can_configure_local_wecom IN (0, 1));

WITH bootstrap_admin AS (
  SELECT u.id FROM users u JOIN workbench_instance i ON i.created_at = u.created_at
  WHERE i.singleton = 1 AND u.can_create_workspaces = 1
)
UPDATE users SET can_configure_local_wecom = 1
WHERE id = (SELECT id FROM bootstrap_admin) AND (SELECT count(*) FROM bootstrap_admin) = 1;

CREATE TRIGGER assign_local_wecom_configuration_owner
AFTER INSERT ON workbench_instance
WHEN NEW.singleton = 1
BEGIN
  UPDATE users SET can_configure_local_wecom = 1
  WHERE created_at = NEW.created_at AND can_create_workspaces = 1
    AND (SELECT count(*) FROM users
      WHERE created_at = NEW.created_at AND can_create_workspaces = 1) = 1;
END;
