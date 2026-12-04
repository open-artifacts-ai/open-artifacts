-- #1218: one project key = one sealed folder under the person's Memory root.
-- Additive: one new table and one index, no backfill, no write to an existing row.
CREATE TABLE memory_projects (
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  key        TEXT NOT NULL CHECK (length(key) BETWEEN 1 AND 200),
  folder_id  TEXT NOT NULL REFERENCES folders(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, key)
) WITHOUT ROWID;
--> statement-breakpoint
CREATE UNIQUE INDEX memory_projects_folder ON memory_projects(folder_id);
