-- oa:additive-reviewed
-- oa:verify Existing pages, comments and grants are unchanged. Only verified
-- comment references enter the new index, with no text or display names.
-- A populated install gains one marker for the existing batched replay.
-- Replies need not generate inbox items. Keep the projected ids in the same
-- retryable batch as the comment index, including on deletion.
CREATE TABLE agent_comment_activity (
  artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
  thread_id TEXT NOT NULL,
  comment_id TEXT NOT NULL,
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  identity_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (artifact_id, comment_id)
);
--> statement-breakpoint
CREATE INDEX agent_comment_recent ON agent_comment_activity(owner_id, identity_id, created_at);
--> statement-breakpoint
CREATE INDEX agent_version_recent ON versions(created_by, json_extract(agent_identity, '$.identityId'), created_at)
  WHERE json_valid(agent_identity);
--> statement-breakpoint
-- An earlier pass may already be in progress. Start at the beginning once it
-- has finished, on a worker that knows how to populate the new projection.
INSERT INTO settings (key, value)
SELECT 'agent_comment_backfill', '' WHERE EXISTS (SELECT 1 FROM artifacts);
