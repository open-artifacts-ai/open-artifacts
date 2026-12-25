-- #4730 Phase 1 Release 2 prep: backfill any remaining pre-v0.495.0 legacy rows
-- into ask_effects so server code no longer reads folder_move_confirms,
-- memory_always_on_proposals, or the 0109 compatibility views. The retired
-- tables and views can then be dropped cleanly in the following release.
INSERT OR IGNORE INTO ask_effects (
  id,
  ask_ref,
  kind,
  actor_id,
  ask_artifact_id,
  target_artifact_id,
  confirm_option_id,
  cancel_option_id,
  payload_json,
  status,
  expires_at,
  created_at,
  decided_at
)
SELECT
  l.id,
  'artifact:' || l.ask_artifact_id || ':' || l.thread_id || ':' || l.comment_id,
  l.kind,
  l.actor_id,
  l.ask_artifact_id,
  l.target_artifact_id,
  l.confirm_option_id,
  l.cancel_option_id,
  l.payload_json,
  l.status,
  l.expires_at,
  l.created_at,
  l.decided_at
FROM legacy_ask_effects l
WHERE l.ask_artifact_id IS NOT NULL
  AND l.thread_id IS NOT NULL
  AND l.comment_id IS NOT NULL
  AND EXISTS (SELECT 1 FROM users u WHERE u.id = l.actor_id)
  AND EXISTS (SELECT 1 FROM artifacts a WHERE a.id = l.ask_artifact_id)
  AND (
    l.target_artifact_id IS NULL
    OR EXISTS (SELECT 1 FROM artifacts a WHERE a.id = l.target_artifact_id)
  )
  AND NOT EXISTS (
    SELECT 1 FROM ask_effects e
     WHERE e.id = l.id
        OR e.ask_ref = 'artifact:' || l.ask_artifact_id || ':' || l.thread_id || ':' || l.comment_id
  );
