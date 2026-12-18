-- #3827 reads both live and trashed pages by folder and page-id range.
-- Lead with space_id so folder listings can still use artifacts_folder_live.
CREATE INDEX artifacts_folder_range ON artifacts (space_id, folder_id, id)
  WHERE folder_id IS NOT NULL;
--> statement-breakpoint
-- Compare a single range without scanning the whole preview for each chunk.
CREATE INDEX confirm_effects_range ON confirm_effects (token_id, resource_kind, resource_id);
