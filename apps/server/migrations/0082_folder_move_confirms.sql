-- #1499: Server-side binding between an MCP folder/page move Ask confirmation
-- card and its signed confirmToken (confirm_effects). Only the requesting
-- user's interactive browser session answering the original, unedited Ask card
-- can execute the bound move.
CREATE TABLE folder_move_confirms (
  id TEXT PRIMARY KEY NOT NULL,
  comment_id TEXT NOT NULL UNIQUE,
  ask_artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
  thread_id TEXT NOT NULL,
  actor_id TEXT NOT NULL REFERENCES users(id),
  action TEXT NOT NULL CHECK (action IN ('artifact.move_folder', 'folder.move')),
  item_id TEXT NOT NULL,
  destination_id TEXT,
  confirm_token TEXT NOT NULL,
  preview_body TEXT NOT NULL,
  preview_question TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'confirmed', 'cancelled')),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX folder_move_confirms_expires ON folder_move_confirms (expires_at);
--> statement-breakpoint
CREATE INDEX folder_move_confirms_actor_artifact ON folder_move_confirms (ask_artifact_id, actor_id);
