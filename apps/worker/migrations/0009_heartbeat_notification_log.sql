-- What the owner of a heartbeat was told, and the cooldown of the next message. A table of its own, because every row of
-- notification_log must belong to a monitor.
CREATE TABLE IF NOT EXISTS heartbeat_notification_log (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  heartbeat_id TEXT NOT NULL REFERENCES heartbeat_monitors(id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  sent_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_heartbeat_notification_log ON heartbeat_notification_log(heartbeat_id, sent_at);
