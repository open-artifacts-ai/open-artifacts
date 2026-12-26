-- oa:additive-reviewed
-- oa:verify Three new private tables for the lasting Library @Assistant conversation (#5948). All start empty; no existing table, row, or setting changes.
CREATE TABLE IF NOT EXISTS assistant_threads (
  user_id TEXT PRIMARY KEY NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  run_id TEXT,
  run_seq INTEGER,
  run_started_at INTEGER,
  steps_json TEXT CHECK (steps_json IS NULL OR json_valid(steps_json)),
  summary TEXT,
  summary_through INTEGER NOT NULL DEFAULT 0,
  draft_json TEXT CHECK (draft_json IS NULL OR json_valid(draft_json)),
  read_seq INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
) WITHOUT ROWID;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS assistant_thread_messages (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  id TEXT NOT NULL,
  author TEXT NOT NULL CHECK (author IN ('user','assistant','agent')),
  body TEXT NOT NULL,
  status TEXT CHECK (status IS NULL OR status IN ('queued','delivered','working','answered','stopped','failed','sent')),
  meta_json TEXT CHECK (meta_json IS NULL OR json_valid(meta_json)),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, seq)
) WITHOUT ROWID;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS assistant_thread_messages_id ON assistant_thread_messages(user_id, id);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS assistant_thread_sends (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  chain_id TEXT NOT NULL,
  message_seq INTEGER NOT NULL,
  agent TEXT NOT NULL,
  state TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  answered_at INTEGER,
  PRIMARY KEY (user_id, chain_id)
) WITHOUT ROWID;
