-- Additive migration. Existing KV keys are not deleted.
CREATE TABLE IF NOT EXISTS group_history_state (
  chat_id TEXT PRIMARY KEY NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_group_history_expiry ON group_history_state(expires_at);
CREATE TABLE IF NOT EXISTS group_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id TEXT NOT NULL,
  entry_key TEXT NOT NULL,
  name TEXT NOT NULL,
  text TEXT NOT NULL,
  date TEXT NOT NULL,
  timestamp INTEGER NOT NULL,
  UNIQUE(chat_id, entry_key)
);
CREATE INDEX IF NOT EXISTS idx_group_history_chat_order ON group_history(chat_id, id);

-- No ready row on installation. Only an independently verified snapshot
-- may enable D1 history. This does not authorize a production deployment.
CREATE TABLE IF NOT EXISTS group_history_control (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  snapshot_id TEXT NOT NULL,
  ready INTEGER NOT NULL CHECK (ready IN (0,1)),
  generation INTEGER NOT NULL DEFAULT 0 CHECK (generation >= 0)
);

-- No message text, chat ID or user ID. No automatic expiry: uncertain
-- operations must be reconciled before a migration can proceed.
CREATE TABLE IF NOT EXISTS group_history_operations (
  operation_id TEXT PRIMARY KEY NOT NULL,
  generation INTEGER NOT NULL CHECK (generation >= 0),
  kind TEXT NOT NULL CHECK (kind IN ('webhook','cron')),
  started_at INTEGER NOT NULL,
  uncertain INTEGER NOT NULL DEFAULT 0 CHECK (uncertain IN (0,1))
);

-- At-most-once evening attempt per Moscow day and group. Keep D1 claims
-- across compatible Worker rollbacks; do not restore an old database over them.
CREATE TABLE IF NOT EXISTS daily_vesti_attempts (
  day TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  attempted_at INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('claimed','sent','skipped','failed')),
  PRIMARY KEY(day,chat_id)
);
