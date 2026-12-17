-- oa:additive-reviewed
-- oa:verify On an upgrade, existing inbox rows are unchanged. Only threads with
-- agent updates are queued. After backfill only all-agent threads remain.
-- #4935: NULL means the page runtime has not checked this pre-upgrade thread
-- yet. No row, or a pending one, leaves the thread visible.
CREATE TABLE inbox_agent_threads (
  artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
  thread_id TEXT NOT NULL,
  people TEXT,
  PRIMARY KEY (artifact_id, thread_id)
);
--> statement-breakpoint
CREATE INDEX inbox_agent_threads_pending ON inbox_agent_threads(artifact_id, thread_id) WHERE people IS NULL;
--> statement-breakpoint
INSERT INTO inbox_agent_threads(artifact_id, thread_id)
SELECT DISTINCT artifact_id, thread_id FROM inbox_items
WHERE thread_id IS NOT NULL AND kind IN ('comment', 'mention', 'reply')
  AND json_valid(actor) AND json_type(actor, '$.agent') = 'object';
--> statement-breakpoint
INSERT INTO settings (key, value)
SELECT 'inbox_threads_backfill', '' WHERE EXISTS (SELECT 1 FROM inbox_agent_threads);
