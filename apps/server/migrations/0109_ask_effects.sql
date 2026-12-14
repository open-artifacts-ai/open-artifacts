-- #4730 Phase 1. The old binding tables stay readable through the transition.
CREATE TABLE ask_effects (
  id TEXT PRIMARY KEY NOT NULL,
  ask_ref TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL,
  actor_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  confirm_option_id TEXT NOT NULL,
  cancel_option_id TEXT,
  require_unedited INTEGER NOT NULL DEFAULT 1 CHECK (require_unedited IN (0,1)),
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','committed','cancelled','expired')),
  result_json TEXT CHECK (result_json IS NULL OR json_valid(result_json)),
  expires_at INTEGER,
  created_at INTEGER NOT NULL,
  decided_at INTEGER
);
--> statement-breakpoint
CREATE INDEX ask_effects_expiry ON ask_effects(expires_at) WHERE expires_at IS NOT NULL;
--> statement-breakpoint
CREATE INDEX ask_effects_actor ON ask_effects(actor_id,kind,status);
--> statement-breakpoint
CREATE INDEX ask_effects_memory ON ask_effects(json_extract(payload_json,'$.artifactId'),status)
  WHERE kind = 'memory_always_on';
--> statement-breakpoint
CREATE INDEX ask_effects_card ON ask_effects(json_extract(payload_json,'$.commentId'));
--> statement-breakpoint
-- Preserve the old artifact FK lifecycle, including owner-only preview text.
CREATE TRIGGER ask_effects_artifact_delete AFTER DELETE ON artifacts BEGIN
  DELETE FROM ask_effects WHERE ask_ref GLOB 'artifact:' || OLD.id || ':*'
    OR (kind='memory_always_on' AND json_extract(payload_json,'$.artifactId')=OLD.id);
END;
--> statement-breakpoint
-- Normalize pre-upgrade cards. Filter on the original indexed coordinates
-- before adoption. Never issue an ordinary pick for a retired binding.
CREATE VIEW legacy_ask_effects AS
SELECT id, ask_artifact_id, thread_id, comment_id, actor_id, 'folder_move' kind,
       'confirm_folder_move_' || id confirm_option_id, 'cancel_folder_move' cancel_option_id,
       json_object('askArtifactId',ask_artifact_id,'threadId',thread_id,'commentId',comment_id,
         'action',action,'itemId',item_id,'destinationId',destination_id,'confirmToken',confirm_token,
         'previewBody',preview_body,'previewQuestion',preview_question) payload_json,
       CASE status WHEN 'confirmed' THEN 'committed' ELSE status END status,
       expires_at, created_at, NULL decided_at
FROM folder_move_confirms
UNION ALL
SELECT id, ask_artifact_id, thread_id, comment_id, user_id, 'memory_always_on',
       'confirm_memory_always_on_' || id, 'reject_memory_always_on_' || id,
       json_object('askArtifactId',ask_artifact_id,'threadId',thread_id,'commentId',comment_id,
         'artifactId',artifact_id,'version',version,'title',title,'proposedSummary',proposed_summary,
         'priorSummary',prior_summary,'discardedArtifact',discarded_artifact,'revertedVersion',reverted_version,
         'discard',status='discarded'),
       CASE status WHEN 'confirmed' THEN 'committed' WHEN 'pending' THEN 'pending' ELSE 'cancelled' END,
       NULL, created_at, decided_at
FROM memory_always_on_proposals
UNION ALL
SELECT r.id,r.artifact_id,json_extract(e.metadata_json,'$.threadId'),e.id,r.owner_id,
       'signing_send_invites','send_signing_invites_' || r.id,'keep_unsent',
       json_object('requestId',r.id),'pending',NULL,e.created_at,NULL
FROM signature_events e JOIN signature_requests r ON r.id=e.request_id
WHERE e.event_type='request.confirmation_requested';
--> statement-breakpoint
-- Keep preview hydration and the atomic memory budget queries relational.
-- A migrated binding always wins over the immutable legacy copy.
CREATE VIEW folder_move_asks AS
SELECT id, json_extract(payload_json,'$.commentId') comment_id,
       json_extract(payload_json,'$.askArtifactId') ask_artifact_id,
       json_extract(payload_json,'$.threadId') thread_id, actor_id,
       json_extract(payload_json,'$.action') action, json_extract(payload_json,'$.itemId') item_id,
       json_extract(payload_json,'$.destinationId') destination_id,
       json_extract(payload_json,'$.confirmToken') confirm_token,
       json_extract(payload_json,'$.previewBody') preview_body,
       json_extract(payload_json,'$.previewQuestion') preview_question,
       CASE status WHEN 'committed' THEN 'confirmed' ELSE status END status, created_at, expires_at
FROM ask_effects WHERE kind='folder_move'
UNION ALL
SELECT * FROM folder_move_confirms f WHERE NOT EXISTS (SELECT 1 FROM ask_effects WHERE id=f.id);
--> statement-breakpoint
CREATE VIEW memory_ask_proposals AS
SELECT id, actor_id user_id, json_extract(payload_json,'$.artifactId') artifact_id,
       json_extract(payload_json,'$.version') version, json_extract(payload_json,'$.title') title,
       json_extract(payload_json,'$.proposedSummary') proposed_summary,
       json_extract(payload_json,'$.priorSummary') prior_summary,
       json_extract(payload_json,'$.askArtifactId') ask_artifact_id,
       json_extract(payload_json,'$.threadId') thread_id, json_extract(payload_json,'$.commentId') comment_id,
       CASE WHEN status='pending' THEN 'pending' WHEN status='committed' THEN 'confirmed'
            WHEN json_extract(payload_json,'$.discard')=1 THEN 'discarded' ELSE 'rejected' END status,
       json_extract(payload_json,'$.discardedArtifact') discarded_artifact,
       json_extract(payload_json,'$.revertedVersion') reverted_version, created_at, decided_at
FROM ask_effects WHERE kind='memory_always_on'
UNION ALL
SELECT * FROM memory_always_on_proposals p WHERE NOT EXISTS (SELECT 1 FROM ask_effects WHERE id=p.id);
--> statement-breakpoint
-- Supersession, deletion and rejection can precede the first pick of a
-- pre-upgrade card. Adopt it in the same statement as the guarded update.
CREATE TRIGGER memory_ask_update INSTEAD OF UPDATE ON memory_ask_proposals BEGIN
  INSERT INTO ask_effects (id,ask_ref,kind,actor_id,confirm_option_id,cancel_option_id,
                           payload_json,status,created_at,decided_at)
  SELECT id,'artifact:' || ask_artifact_id || ':' || thread_id || ':' || comment_id,
         kind,actor_id,confirm_option_id,cancel_option_id,payload_json,status,created_at,decided_at
  FROM legacy_ask_effects WHERE kind='memory_always_on' AND id=OLD.id
    AND NOT EXISTS (SELECT 1 FROM ask_effects WHERE id=OLD.id);
  UPDATE ask_effects
     SET status=CASE NEW.status WHEN 'confirmed' THEN 'committed' ELSE 'cancelled' END,
         decided_at=NEW.decided_at,
         payload_json=json_set(payload_json,'$.discard',NEW.status='discarded',
                               '$.discardedArtifact',NEW.discarded_artifact,'$.revertedVersion',NEW.reverted_version)
   WHERE id=OLD.id AND kind='memory_always_on';
END;
