-- oa:non-additive
-- oa:verify The checker cannot tell that the trigger bodies UPDATE only the new memory_scopes table. On a populated fixture, no existing table or row changes: the new tables are empty and the triggers fire only for pages in sealed folders.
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
-- The scope byte total (25,600) enforced at commit, on every write path: one
-- row per sealed folder that holds memory. The triggers below recompute
-- `bytes` from the folder's live rows whenever a page in a sealed folder is
-- created, trashed, restored, retitled, moved or gets a new version, in the
-- same statement or batch as that write. The CHECK then aborts the whole
-- statement (batch) when two writes together would pass the cap, so save,
-- undelete, restore version and any version write share the one limit.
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
--> statement-breakpoint
CREATE TRIGGER memory_scope_artifact_insert AFTER INSERT ON artifacts WHEN NEW.folder_id IS NOT NULL AND EXISTS (SELECT 1 FROM folders WHERE id = NEW.folder_id AND kind = 'sealed') BEGIN
  INSERT OR IGNORE INTO memory_scopes (folder_id, bytes) VALUES (NEW.folder_id, 0);
  UPDATE memory_scopes SET bytes = coalesce((
    SELECT sum(length(cast(a.title AS blob)) + length(cast(coalesce(a.description, '') AS blob))
      + coalesce((SELECT sum(json_extract(e.value, '$.size')) FROM json_each(v.manifest) e
                   WHERE json_extract(e.value, '$.path') = 'memory.md'), 0))
      FROM artifacts a JOIN versions v ON v.artifact_id = a.id AND v.version = a.current_version
     WHERE a.folder_id = NEW.folder_id AND a.deleted_at IS NULL), 0)
   WHERE folder_id = NEW.folder_id;
END;
--> statement-breakpoint
CREATE TRIGGER memory_scope_artifact_update AFTER UPDATE OF deleted_at, current_version, title, description, folder_id ON artifacts
WHEN NEW.folder_id IS NOT NULL AND EXISTS (SELECT 1 FROM folders WHERE id = NEW.folder_id AND kind = 'sealed') BEGIN
  INSERT OR IGNORE INTO memory_scopes (folder_id, bytes) VALUES (NEW.folder_id, 0);
  UPDATE memory_scopes SET bytes = coalesce((
    SELECT sum(length(cast(a.title AS blob)) + length(cast(coalesce(a.description, '') AS blob))
      + coalesce((SELECT sum(json_extract(e.value, '$.size')) FROM json_each(v.manifest) e
                   WHERE json_extract(e.value, '$.path') = 'memory.md'), 0))
      FROM artifacts a JOIN versions v ON v.artifact_id = a.id AND v.version = a.current_version
     WHERE a.folder_id = NEW.folder_id AND a.deleted_at IS NULL), 0)
   WHERE folder_id = NEW.folder_id;
END;
--> statement-breakpoint
CREATE TRIGGER memory_scope_artifact_left AFTER UPDATE OF folder_id ON artifacts
WHEN OLD.folder_id IS NOT NULL AND OLD.folder_id IS NOT NEW.folder_id AND EXISTS (SELECT 1 FROM folders WHERE id = OLD.folder_id AND kind = 'sealed') BEGIN
  INSERT OR IGNORE INTO memory_scopes (folder_id, bytes) VALUES (OLD.folder_id, 0);
  UPDATE memory_scopes SET bytes = coalesce((
    SELECT sum(length(cast(a.title AS blob)) + length(cast(coalesce(a.description, '') AS blob))
      + coalesce((SELECT sum(json_extract(e.value, '$.size')) FROM json_each(v.manifest) e
                   WHERE json_extract(e.value, '$.path') = 'memory.md'), 0))
      FROM artifacts a JOIN versions v ON v.artifact_id = a.id AND v.version = a.current_version
     WHERE a.folder_id = OLD.folder_id AND a.deleted_at IS NULL), 0)
   WHERE folder_id = OLD.folder_id;
END;
--> statement-breakpoint
CREATE TRIGGER memory_scope_version_insert AFTER INSERT ON versions
WHEN EXISTS (SELECT 1 FROM artifacts a JOIN folders f ON f.id = a.folder_id
              WHERE a.id = NEW.artifact_id AND a.current_version = NEW.version AND f.kind = 'sealed')
BEGIN
  INSERT OR IGNORE INTO memory_scopes (folder_id, bytes) VALUES ((SELECT folder_id FROM artifacts WHERE id = NEW.artifact_id), 0);
  UPDATE memory_scopes SET bytes = coalesce((
    SELECT sum(length(cast(a.title AS blob)) + length(cast(coalesce(a.description, '') AS blob))
      + coalesce((SELECT sum(json_extract(e.value, '$.size')) FROM json_each(v.manifest) e
                   WHERE json_extract(e.value, '$.path') = 'memory.md'), 0))
      FROM artifacts a JOIN versions v ON v.artifact_id = a.id AND v.version = a.current_version
     WHERE a.folder_id = (SELECT folder_id FROM artifacts WHERE id = NEW.artifact_id) AND a.deleted_at IS NULL), 0)
   WHERE folder_id = (SELECT folder_id FROM artifacts WHERE id = NEW.artifact_id);
END;
