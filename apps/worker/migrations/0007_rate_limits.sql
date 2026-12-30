-- Migration 0007: request and mail counters, one row per key and window (the key ends with the window's number)

CREATE TABLE IF NOT EXISTS rate_limits (
  key TEXT PRIMARY KEY,
  count INTEGER NOT NULL,
  expires_at INTEGER NOT NULL -- unix seconds, the end of the window
);
