-- #3997 Slice 2: optional human-readable slugged artifact URLs (/@<handle>/<slug>)
-- and permanent 308 rename redirects.
ALTER TABLE artifacts ADD COLUMN slug TEXT;

CREATE UNIQUE INDEX artifacts_owner_slug_live_idx
  ON artifacts(owner_id, slug)
  WHERE slug IS NOT NULL AND deleted_at IS NULL;

CREATE TABLE artifact_slug_redirects (
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  old_slug TEXT NOT NULL,
  artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (owner_id, old_slug)
);

CREATE INDEX artifact_slug_redirects_artifact_idx
  ON artifact_slug_redirects(artifact_id);
