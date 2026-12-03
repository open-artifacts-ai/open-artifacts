-- oa:non-additive
-- oa:verify Existing upload rows retain their keys and consumed states. New staging leases use bounded member-scoped unique cells, and incompatible writes to those leases abort.
ALTER TABLE uploads ADD COLUMN stage_cell integer CHECK (stage_cell >= 0 AND stage_cell < 2000);--> statement-breakpoint
ALTER TABLE uploads ADD COLUMN stage_revision integer NOT NULL DEFAULT 0;--> statement-breakpoint
ALTER TABLE uploads ADD COLUMN stage_phase text;--> statement-breakpoint
ALTER TABLE uploads ADD COLUMN stage_attempt text;--> statement-breakpoint
ALTER TABLE uploads ADD COLUMN stage_etag text;--> statement-breakpoint
ALTER TABLE uploads ADD COLUMN stage_charge integer NOT NULL DEFAULT 0 CHECK (stage_charge >= 0);--> statement-breakpoint
ALTER TABLE uploads ADD COLUMN durable_key text;--> statement-breakpoint
CREATE UNIQUE INDEX uploads_stage_cell_idx ON uploads(user_id, stage_cell) WHERE stage_cell IS NOT NULL;--> statement-breakpoint
CREATE INDEX uploads_stage_member_idx ON uploads(user_id, stage_charge) WHERE stage_cell IS NOT NULL;--> statement-breakpoint
CREATE INDEX uploads_stage_artifact_idx ON uploads(artifact_id) WHERE stage_cell IS NOT NULL;--> statement-breakpoint
CREATE INDEX uploads_stage_reclaim_idx ON uploads(id) WHERE stage_cell IS NOT NULL;--> statement-breakpoint
CREATE INDEX uploads_released_gc_idx ON uploads(id) WHERE stage_phase = 'released' AND consumed = 2 AND stage_cell IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX uploads_durable_key_idx ON uploads(durable_key) WHERE durable_key IS NOT NULL;--> statement-breakpoint
CREATE TABLE upload_legacy_gc (r2_key text PRIMARY KEY NOT NULL);--> statement-breakpoint
CREATE TABLE upload_purge_fences (artifact_id text PRIMARY KEY NOT NULL, purge_now integer NOT NULL DEFAULT 0 CHECK (purge_now IN (0, 1)));--> statement-breakpoint
CREATE TABLE upload_admission_rate (member_id text PRIMARY KEY NOT NULL, minute integer NOT NULL, starts integer NOT NULL);--> statement-breakpoint
CREATE TRIGGER uploads_staged_update_guard BEFORE UPDATE ON uploads
WHEN OLD.durable_key IS NOT NULL AND NEW.stage_revision <> OLD.stage_revision + 1
BEGIN
  SELECT RAISE(ABORT, 'upload protocol incompatible update');
END;--> statement-breakpoint
CREATE TRIGGER uploads_staged_delete_guard BEFORE DELETE ON uploads
WHEN OLD.durable_key IS NOT NULL AND OLD.stage_phase IS NOT 'released'
BEGIN
  SELECT RAISE(ABORT, 'upload protocol incompatible delete');
END;--> statement-breakpoint
CREATE TRIGGER uploads_legacy_insert_guard BEFORE INSERT ON uploads
WHEN NEW.durable_key IS NULL AND EXISTS (
  SELECT 1 FROM settings WHERE key = 'upload_protocol' AND value = '2'
)
BEGIN
  SELECT RAISE(ABORT, 'upload protocol incompatible insert');
END;--> statement-breakpoint
