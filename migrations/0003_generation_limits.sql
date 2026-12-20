-- Additive, no modification of existing history or update claims.
CREATE TABLE IF NOT EXISTS generation_limits (
  scope TEXT PRIMARY KEY NOT NULL,
  expires_at INTEGER NOT NULL,
  used INTEGER NOT NULL CHECK(used >= 1)
);
CREATE INDEX IF NOT EXISTS idx_generation_limits_expiry ON generation_limits(expires_at);
