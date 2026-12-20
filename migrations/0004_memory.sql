-- Additive, opt-in memory. Private and group scopes never overlap.
CREATE TABLE IF NOT EXISTS memory_notes (
  chat_id TEXT PRIMARY KEY NOT NULL,
  note TEXT NOT NULL CHECK(length(note) BETWEEN 1 AND 1000),
  updated_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_memory_notes_expiry ON memory_notes(expires_at);

-- No names, identifiers of individual members or message content.
CREATE TABLE IF NOT EXISTS memory_daily (
  chat_id TEXT NOT NULL,
  day TEXT NOT NULL,
  sample_count INTEGER NOT NULL CHECK(sample_count BETWEEN 1 AND 500),
  recorded_at INTEGER NOT NULL,
  topics_json TEXT NOT NULL DEFAULT '{}' CHECK(length(topics_json)<=512),
  PRIMARY KEY(chat_id,day)
);
CREATE INDEX IF NOT EXISTS idx_memory_daily_recorded ON memory_daily(recorded_at);
