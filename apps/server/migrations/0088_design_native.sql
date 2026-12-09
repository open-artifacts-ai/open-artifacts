-- oa:non-additive
-- oa:verify Check default flags, existing rowids, FTS, ACL and historical versions, and Design kind enforcement for new writes.
ALTER TABLE artifacts ADD COLUMN native_design INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE versions ADD COLUMN native_design INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
CREATE TRIGGER artifacts_native_design_insert
BEFORE INSERT ON artifacts
WHEN (NEW.native_design IS NOT 0 AND NEW.native_design IS NOT 1)
  OR (NEW.native_design = 1 AND (NEW.format IS NOT 'html' OR NEW.doc IS NOT 0 OR NEW.slides IS NOT 0))
BEGIN
  SELECT RAISE(ABORT, 'CHECK constraint failed: invalid native Design artifact');
END;
--> statement-breakpoint
CREATE TRIGGER artifacts_native_design_update
BEFORE UPDATE OF native_design, format, doc, slides ON artifacts
WHEN NEW.native_design IS NOT OLD.native_design
  OR (NEW.native_design = 1 AND (NEW.format IS NOT 'html' OR NEW.doc IS NOT 0 OR NEW.slides IS NOT 0))
BEGIN
  SELECT RAISE(ABORT, 'CHECK constraint failed: invalid native Design artifact update');
END;
--> statement-breakpoint
CREATE TRIGGER versions_native_design_insert
BEFORE INSERT ON versions
WHEN (NEW.native_design IS NOT 0 AND NEW.native_design IS NOT 1)
  OR (NEW.native_design = 1 AND (NEW.format IS NOT 'html' OR NEW.slides IS NOT 0))
  OR NEW.native_design IS NOT (SELECT native_design FROM artifacts WHERE id = NEW.artifact_id)
BEGIN
  SELECT RAISE(ABORT, 'CHECK constraint failed: invalid native Design version');
END;
--> statement-breakpoint
CREATE TRIGGER versions_native_design_update
BEFORE UPDATE OF native_design, format, slides, artifact_id ON versions
WHEN NEW.native_design IS NOT OLD.native_design
  OR (NEW.native_design = 1 AND (NEW.format IS NOT 'html' OR NEW.slides IS NOT 0))
  OR NEW.native_design IS NOT (SELECT native_design FROM artifacts WHERE id = NEW.artifact_id)
BEGIN
  SELECT RAISE(ABORT, 'CHECK constraint failed: invalid native Design version update');
END;
--> statement-breakpoint
CREATE TABLE design_requests (
  artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
  actor TEXT NOT NULL,
  request_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  fingerprint TEXT NOT NULL,
  inverse TEXT NOT NULL,
  PRIMARY KEY (artifact_id, actor, request_id)
);
--> statement-breakpoint
CREATE UNIQUE INDEX design_requests_version ON design_requests(artifact_id, version);
