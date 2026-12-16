-- #3827: Walk each folder's page-id range including Trash. The existing
-- live-only and trash-only indexes cannot serve this combined lookup.
CREATE INDEX artifacts_folder_range ON artifacts (folder_id, space_id, id) WHERE folder_id IS NOT NULL;
--> statement-breakpoint
-- Compare a single range without scanning the whole preview for each chunk.
CREATE INDEX confirm_effects_range ON confirm_effects (token_id, resource_kind, resource_id);
