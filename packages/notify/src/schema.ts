/** Idempotent schema statements; mirrored in migrations/0001_notify.sql. */
export const schema: readonly string[] = [
	`CREATE TABLE IF NOT EXISTS notify_notifications (
  id TEXT PRIMARY KEY,
  recipient TEXT NOT NULL,
  category TEXT NOT NULL,
  key TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT,
  uri TEXT,
  subject TEXT,
  actors TEXT,
  created_at INTEGER NOT NULL,
  send_at INTEGER NOT NULL,
  read_at INTEGER,
  dispatched_at INTEGER,
  UNIQUE (recipient, key)
)`,
	`CREATE INDEX IF NOT EXISTS notify_notifications_inbox
  ON notify_notifications (recipient, send_at DESC, id DESC)`,
	`CREATE INDEX IF NOT EXISTS notify_notifications_due
  ON notify_notifications (send_at) WHERE dispatched_at IS NULL`,
	`CREATE TABLE IF NOT EXISTS notify_targets (
  id TEXT PRIMARY KEY,
  did TEXT NOT NULL,
  channel TEXT NOT NULL,
  ref TEXT NOT NULL,
  label TEXT,
  config TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL,
  UNIQUE (channel, ref)
)`,
	`CREATE INDEX IF NOT EXISTS notify_targets_did ON notify_targets (did)`,
	`CREATE TABLE IF NOT EXISTS notify_deliveries (
  notification_id TEXT NOT NULL,
  target_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL,
  claim TEXT,
  claimed_until INTEGER,
  error TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (notification_id, target_id)
)`,
	`CREATE INDEX IF NOT EXISTS notify_deliveries_due
  ON notify_deliveries (next_attempt_at) WHERE status = 'pending'`,
	`CREATE INDEX IF NOT EXISTS notify_deliveries_claim ON notify_deliveries (claim)`,
	`CREATE TABLE IF NOT EXISTS notify_preferences (
  did TEXT NOT NULL,
  category TEXT NOT NULL,
  channels TEXT NOT NULL,
  PRIMARY KEY (did, category)
)`,
	`CREATE TABLE IF NOT EXISTS notify_users (
  did TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL
)`,
	`CREATE TABLE IF NOT EXISTS notify_state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
)`
];
