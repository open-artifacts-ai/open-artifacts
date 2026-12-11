-- #3929 Slice 1: per-user Library pins. Additive: a new table and its indexes.
-- A pin is one person's own bookmark on a page they can read; it never
-- grants or widens access (every read joins the guarded list predicate).
-- The pin keys on the page, not its folder, so moving a page carries its pin
-- to the top of the new folder. Created_at is epoch ms (most recent first).
-- Both sides cascade on a hard delete; member erase deletes the rows
-- explicitly (the users row stays, so its cascade never fires).
CREATE TABLE user_artifact_pins (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, artifact_id)
) WITHOUT ROWID;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_user_artifact_pins_user_created ON user_artifact_pins (user_id, created_at DESC);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_user_artifact_pins_artifact ON user_artifact_pins (artifact_id);
