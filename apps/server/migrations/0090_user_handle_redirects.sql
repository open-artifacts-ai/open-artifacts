-- #4296: keep /@<old-handle>/<slug> links working after a user changes their
-- @handle. Additive: a new table only. A live users.handle always wins over a
-- row here (claiming a handle deletes its redirect).
CREATE TABLE user_handle_redirects (
  old_handle TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX user_handle_redirects_user_idx ON user_handle_redirects(user_id);
