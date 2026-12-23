-- oa:additive-reviewed
-- oa:verify Three new private tables, one index on recall_vectors and two insert-only triggers for semantic Library search (#5705). All three tables start empty and stay empty until the search.semantic_library flag is on. No existing row changes.
-- One row per page the Library index tracks. source_seq moves with every change
-- the indexer takes from library_search_changes. The page's vector may be served
-- only while indexed_seq = source_seq and no change waits, so an edited page is
-- never matched on old text.
-- recall_vectors (0118) stays the durable record of every physical vector ID.
CREATE TABLE library_search_state (
  artifact_id TEXT PRIMARY KEY NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
  source_seq INTEGER NOT NULL DEFAULT 1,
  indexed_seq INTEGER NOT NULL DEFAULT 0,
  projection_hash TEXT,
  active_id TEXT UNIQUE,
  -- 0: a person's or an agent's edit. 1: imports and backfill, which wait.
  priority INTEGER NOT NULL DEFAULT 0 CHECK (priority IN (0, 1)),
  due_at INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;
--> statement-breakpoint
CREATE INDEX library_search_due ON library_search_state(priority, due_at) WHERE indexed_seq < source_seq;
--> statement-breakpoint
-- Pages that changed since the indexer last looked, once each. The triggers
-- below only insert here; the indexer moves the rows into the state table.
CREATE TABLE library_search_changes (
  artifact_id TEXT PRIMARY KEY NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE
) WITHOUT ROWID;
--> statement-breakpoint
-- A page of fused results after the first: ordered page IDs only, never the
-- query, its text or a score. Every later page checks access again.
CREATE TABLE library_search_cursors (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  digest TEXT NOT NULL,
  results TEXT NOT NULL CHECK (json_valid(results)),
  expires_at INTEGER NOT NULL
) WITHOUT ROWID;
--> statement-breakpoint
CREATE INDEX library_search_cursors_expiry ON library_search_cursors(expires_at);
--> statement-breakpoint
CREATE INDEX library_search_cursors_user ON library_search_cursors(user_id);
--> statement-breakpoint
CREATE INDEX recall_vectors_library ON recall_vectors(vector_id) WHERE kind = 'lib';
--> statement-breakpoint
-- Extracted text landed, or was reset by an edit that keeps the version number.
-- The settings row is written by the first indexing run, so an install that
-- never turned the flag on pays two key lookups and writes nothing.
CREATE TRIGGER library_text_changed AFTER UPDATE OF text_indexed ON versions
WHEN EXISTS (SELECT 1 FROM settings WHERE key = 'library:index')
  OR EXISTS (SELECT 1 FROM library_search_state WHERE artifact_id = new.artifact_id)
BEGIN
  INSERT INTO library_search_changes(artifact_id)
  SELECT a.id FROM artifacts a
  WHERE a.id = new.artifact_id AND a.current_version = new.version
    AND NOT EXISTS (SELECT 1 FROM library_search_changes c WHERE c.artifact_id = a.id);
END;
--> statement-breakpoint
-- Any change to what the vector was made from, or to whether the page may have
-- one. A page that leaves the Library or changes owner loses its vector in the
-- same transaction. A restored page gets a new random ID, so a removal that is
-- still running can never hit it.
CREATE TRIGGER library_page_changed AFTER UPDATE OF title, description, format, native_design, current_version, owner_id, folder_id, archived, attachment_only, deleted_at ON artifacts
WHEN EXISTS (SELECT 1 FROM library_search_state WHERE artifact_id = new.id)
  AND (new.title IS NOT old.title OR new.description IS NOT old.description
    OR new.format IS NOT old.format OR new.native_design IS NOT old.native_design
    OR new.current_version IS NOT old.current_version OR new.owner_id IS NOT old.owner_id
    OR new.folder_id IS NOT old.folder_id OR new.archived IS NOT old.archived
    OR new.attachment_only IS NOT old.attachment_only OR new.deleted_at IS NOT old.deleted_at)
BEGIN
  INSERT INTO user_word_vector_deletes(vector_id)
  SELECT r.vector_id FROM recall_vectors r
  WHERE r.artifact_id = new.id AND r.kind = 'lib'
    AND (new.deleted_at IS NOT NULL OR new.archived <> 0 OR new.attachment_only <> 0
      OR new.owner_id IS NOT old.owner_id
      OR EXISTS (SELECT 1 FROM folders f WHERE f.id = new.folder_id AND f.kind = 'sealed'))
    AND NOT EXISTS (SELECT 1 FROM user_word_vector_deletes d WHERE d.vector_id = r.vector_id);
  INSERT INTO library_search_changes(artifact_id)
  SELECT new.id WHERE NOT EXISTS (SELECT 1 FROM library_search_changes c WHERE c.artifact_id = new.id);
END;
