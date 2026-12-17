ALTER TABLE raw_messages ADD COLUMN attachment_state TEXT NOT NULL DEFAULT 'none'
  CHECK (attachment_state IN ('none', 'unavailable'));

ALTER TABLE connections ADD COLUMN gateway_state TEXT
  CHECK (gateway_state IN ('bound', 'online', 'offline', 'expired', 'revocation_confirmed'));
ALTER TABLE connections ADD COLUMN gateway_version TEXT;
ALTER TABLE connections ADD COLUMN gateway_plugin_version TEXT;
ALTER TABLE connections ADD COLUMN intake_authorized_at INTEGER;
ALTER TABLE connections ADD COLUMN revoke_started_at INTEGER;
ALTER TABLE connections ADD COLUMN revoke_requested_by TEXT REFERENCES users(id);
UPDATE connections SET revoke_started_at = updated_at WHERE revoke_operation_id IS NOT NULL;
CREATE UNIQUE INDEX connections_revoke_operation ON connections (revoke_operation_id)
  WHERE revoke_operation_id IS NOT NULL;

CREATE TABLE bridge_nonces (
  key_id TEXT NOT NULL,
  nonce TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (key_id, nonce)
) STRICT;
CREATE INDEX bridge_nonces_by_expiry ON bridge_nonces (expires_at);

CREATE TABLE bridge_events (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  connection_id TEXT NOT NULL,
  source_key TEXT NOT NULL CHECK (length(source_key) = 43),
  content_hash TEXT NOT NULL CHECK (length(content_hash) = 43),
  disposition TEXT NOT NULL CHECK (disposition IN ('stored', 'query_registered')),
  message_id TEXT,
  query_user_id TEXT,
  received_at INTEGER NOT NULL,
  CHECK ((disposition = 'stored' AND message_id IS NOT NULL AND query_user_id IS NULL)
      OR (disposition = 'query_registered' AND message_id IS NULL)),
  UNIQUE (workspace_id, connection_id, source_key),
  FOREIGN KEY (workspace_id, connection_id) REFERENCES connections(workspace_id, id)
) STRICT;
CREATE INDEX bridge_events_by_connection_time ON bridge_events (connection_id, received_at);
CREATE INDEX bridge_events_by_member_query ON bridge_events (workspace_id, query_user_id, received_at)
  WHERE query_user_id IS NOT NULL;

CREATE TABLE bridge_deliveries (
  id TEXT PRIMARY KEY,
  event_id TEXT NOT NULL UNIQUE REFERENCES bridge_events(id) ON DELETE CASCADE,
  authorization_version INTEGER NOT NULL CHECK (authorization_version > 0),
  conversation_id TEXT NOT NULL,
  sender_ref TEXT NOT NULL,
  member_user_id TEXT,
  purpose TEXT NOT NULL CHECK (purpose IN ('ack', 'today', 'upcoming')),
  reply_context_ref TEXT NOT NULL,
  reply_context_expires_at INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending'
    CHECK (state IN ('pending', 'in_flight', 'accepted', 'failed', 'unknown', 'cancelled')),
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0)
) STRICT;

CREATE TABLE bridge_delivery_attempts (
  delivery_id TEXT NOT NULL REFERENCES bridge_deliveries(id) ON DELETE CASCADE,
  attempt_id TEXT NOT NULL,
  sequence INTEGER NOT NULL CHECK (sequence > 0),
  issued_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL CHECK (expires_at > issued_at),
  state TEXT NOT NULL CHECK (state IN ('in_flight', 'accepted', 'failed', 'unknown')),
  receipt_json TEXT CHECK (json_valid(receipt_json)),
  unknown_receipt_json TEXT CHECK (json_valid(unknown_receipt_json)),
  PRIMARY KEY (delivery_id, attempt_id),
  UNIQUE (delivery_id, sequence)
) STRICT;

CREATE TRIGGER apply_bridge_authorization_change
AFTER UPDATE OF authorization_version ON connections
WHEN OLD.authorization_version <> NEW.authorization_version
BEGIN
  UPDATE connections SET intake_authorized_at = MAX(COALESCE(NEW.intake_authorized_at, NEW.updated_at), NEW.updated_at)
  WHERE id = NEW.id AND OLD.status = 'enabled' AND NEW.status = 'enabled';

  UPDATE bridge_deliveries SET state = 'cancelled'
  WHERE state = 'pending' AND event_id IN (
    SELECT id FROM bridge_events WHERE workspace_id = NEW.workspace_id AND connection_id = NEW.id
  );
END;

CREATE TABLE channel_incidents (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  connection_id TEXT NOT NULL,
  reason TEXT NOT NULL CHECK (reason IN ('SOURCE_UNVERIFIED', 'SOURCE_CONFLICT')),
  source_tag TEXT NOT NULL,
  first_message_id TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
  resolution TEXT,
  created_at INTEGER NOT NULL,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  CHECK ((status = 'open' AND resolution IS NULL) OR (status = 'resolved' AND resolution IS NOT NULL)),
  FOREIGN KEY (workspace_id, connection_id) REFERENCES connections(workspace_id, id)
) STRICT;
CREATE INDEX channel_incidents_by_workspace ON channel_incidents (workspace_id, created_at DESC, id DESC);
CREATE UNIQUE INDEX channel_incidents_open_source
  ON channel_incidents (workspace_id, connection_id, reason, source_tag) WHERE status = 'open';
