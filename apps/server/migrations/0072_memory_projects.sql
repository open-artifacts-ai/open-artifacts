-- #1218: one project key = one sealed folder under the person's Memory root, the scope cap row, and the forget note.
-- Additive: new tables and indexes only, no backfill, no write to an existing row.
CREATE TABLE memory_projects (
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  key        TEXT NOT NULL CHECK (length(key) BETWEEN 1 AND 200),
  folder_id  TEXT NOT NULL REFERENCES folders(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, key)
) WITHOUT ROWID;
--> statement-breakpoint
CREATE UNIQUE INDEX memory_projects_folder ON memory_projects(folder_id);
--> statement-breakpoint
-- The scope byte total (25,600) enforced at commit: one row per sealed folder
-- that holds memory. A save recomputes `bytes` from the folder's live rows in
-- the same batch as its page write, so the CHECK aborts the whole batch when
-- two saves together would pass the cap.
CREATE TABLE memory_scopes (
  folder_id TEXT NOT NULL PRIMARY KEY REFERENCES folders(id) ON DELETE CASCADE,
  bytes     INTEGER NOT NULL,
  CONSTRAINT memory_scope_cap CHECK (bytes >= 0 AND bytes <= 25600)
) WITHOUT ROWID;
--> statement-breakpoint
-- The member's own reason for forgetting an item (#1218). Kept here, never in
-- the org-visible audit log. No foreign key to the artifact, so a purge of the
-- page leaves the note; it goes with the member's erasure.
CREATE TABLE memory_forgets (
  artifact_id TEXT NOT NULL,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  reason      TEXT NOT NULL CHECK (length(reason) <= 200),
  at          INTEGER NOT NULL,
  PRIMARY KEY (artifact_id, at)
) WITHOUT ROWID;
--> statement-breakpoint
CREATE INDEX memory_forgets_user ON memory_forgets(user_id);
