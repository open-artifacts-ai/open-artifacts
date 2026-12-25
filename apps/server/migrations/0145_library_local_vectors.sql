-- oa:additive-reviewed
-- oa:verify Three nullable columns on library_search_state and one partial index (#5706). No existing row changes; every new column starts null.
-- A copy of the page's vector next to its state, so a search ranks the pages a
-- reader can open here instead of asking the shared index. vector is unit
-- length float32, vector_model the encoder generation it came from.
ALTER TABLE library_search_state ADD COLUMN vector BLOB;
--> statement-breakpoint
ALTER TABLE library_search_state ADD COLUMN vector_model TEXT;
--> statement-breakpoint
ALTER TABLE library_search_state ADD COLUMN vector_dims INTEGER;
--> statement-breakpoint
CREATE INDEX library_search_unbackfilled ON library_search_state(artifact_id) WHERE vector IS NULL AND active_id IS NOT NULL;
