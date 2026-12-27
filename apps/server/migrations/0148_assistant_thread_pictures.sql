-- oa:additive-reviewed
-- oa:verify Adds two private tables for images attached to Library @Assistant thread messages (#6022). Both start empty; no existing table, row, or setting changes.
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
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'uploading', 'received', 'claiming', 'attached', 'deleting')),
  claim_token TEXT,
  claimed_at INTEGER,
  entry_id TEXT,
  position INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  received_at INTEGER
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS assistant_thread_pictures_user_idx ON assistant_thread_pictures(user_id, status, created_at);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS assistant_thread_pictures_entry_idx ON assistant_thread_pictures(user_id, entry_id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS assistant_thread_pictures_status_idx ON assistant_thread_pictures(status, created_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS assistant_thread_message_pictures (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  entry_id TEXT NOT NULL,
  picture_id TEXT NOT NULL REFERENCES assistant_thread_pictures(id) ON DELETE CASCADE,
  position INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, entry_id, picture_id)
) WITHOUT ROWID;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS assistant_thread_message_pictures_pic_idx ON assistant_thread_message_pictures(picture_id);
