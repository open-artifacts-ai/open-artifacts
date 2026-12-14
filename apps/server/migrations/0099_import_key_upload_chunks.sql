-- #4263 Slice 2. Additive: one nullable column, a partial unique index and a
-- new table. artifacts.import_key is the optional publish_artifact importKey,
-- unique per (owner, importKey); NULL for every existing row.
ALTER TABLE artifacts ADD COLUMN import_key TEXT;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS idx_artifacts_owner_import_key ON artifacts (owner_id, import_key) WHERE import_key IS NOT NULL;
--> statement-breakpoint
-- Chunks of a shell-less MCP upload (append_upload_chunk). One row per chunk,
-- keyed by its position, so a duplicate index is refused by the primary key.
-- The parts are R2 objects, joined into the upload's own object on the last
-- chunk and then deleted. Rows go with their upload.
CREATE TABLE upload_chunks (
  upload_id TEXT NOT NULL REFERENCES uploads(id) ON DELETE CASCADE,
  idx INTEGER NOT NULL,
  r2_key TEXT NOT NULL,
  size INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (upload_id, idx)
);
