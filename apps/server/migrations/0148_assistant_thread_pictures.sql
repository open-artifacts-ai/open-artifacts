-- oa:additive-reviewed
-- oa:verify Adds one private table for images attached to Library @Assistant thread messages (#6022). Starts empty; no existing table, row, or setting changes.
CREATE TABLE IF NOT EXISTS assistant_thread_pictures (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  r2_key TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  w INTEGER NOT NULL DEFAULT 0,
  h INTEGER NOT NULL DEFAULT 0,
  expected_sha256 TEXT,
  alt TEXT,
  message_id TEXT,
  position INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  received_at INTEGER
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS assistant_thread_pictures_user_idx ON assistant_thread_pictures(user_id, created_at);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS assistant_thread_pictures_msg_idx ON assistant_thread_pictures(user_id, message_id);
