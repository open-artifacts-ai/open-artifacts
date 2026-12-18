-- #4363 Slice 1: document attachments on artifacts. Additive: a new table,
-- its indexes and three nullable or defaulted columns.
-- A link row ties a parent page to an attached page; detaching deletes the
-- row only, never the attached page. Both pages cascade on a hard delete.
-- attached_by is the member who made the link (null after their erase).
-- created_at is ISO text, as the API returns it.
CREATE TABLE artifact_attachments (
  id TEXT PRIMARY KEY,
  parent_artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
  attached_artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
  label TEXT,
  position INTEGER NOT NULL DEFAULT 0,
  attached_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  CHECK (parent_artifact_id <> attached_artifact_id),
  UNIQUE (parent_artifact_id, attached_artifact_id)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_artifact_attachments_parent ON artifact_attachments (parent_artifact_id, position, created_at);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_artifact_attachments_attached ON artifact_attachments (attached_artifact_id);
--> statement-breakpoint
-- 1: uploaded as an attachment, kept out of the Library and folder grids
-- until promoted (0). Readers of a live parent read it (read-only).
ALTER TABLE artifacts ADD COLUMN attachment_only INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
-- An upload reserved with attachTo: the page it becomes is attached to
-- attach_to at publish (re-checked then), with attach_label.
ALTER TABLE reserved_artifacts ADD COLUMN attach_to TEXT;
--> statement-breakpoint
ALTER TABLE reserved_artifacts ADD COLUMN attach_label TEXT;
