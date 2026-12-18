-- #5062. Decision-only follows never join the ordinary page roster. A
-- subscriber is an immutable role or session id in the member's own hub.
CREATE TABLE ask_follows (
  id INTEGER PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  subscriber TEXT NOT NULL,
  artifact_id TEXT REFERENCES artifacts(id) ON DELETE CASCADE,
  folder_id TEXT REFERENCES folders(id) ON DELETE CASCADE,
  space_id TEXT REFERENCES spaces(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  CONSTRAINT ask_follows_scope CHECK (
    (artifact_id IS NOT NULL) + (folder_id IS NOT NULL) + (space_id IS NOT NULL) = 1
  )
);
--> statement-breakpoint
CREATE INDEX ask_follows_subscriber ON ask_follows(user_id, subscriber);
--> statement-breakpoint
CREATE UNIQUE INDEX ask_follows_artifact ON ask_follows(artifact_id, user_id, subscriber) WHERE artifact_id IS NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX ask_follows_folder ON ask_follows(folder_id, user_id, subscriber) WHERE folder_id IS NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX ask_follows_space ON ask_follows(space_id, user_id, subscriber) WHERE space_id IS NOT NULL;
--> statement-breakpoint
-- Match ordinary follows on trash. A restore must not silently resubscribe
-- a coordinator. The partial indexes above also cover these cleanup paths.
CREATE TRIGGER ask_follows_trash_page AFTER UPDATE OF deleted_at ON artifacts
WHEN new.deleted_at IS NOT NULL AND old.deleted_at IS NULL BEGIN
  DELETE FROM ask_follows WHERE artifact_id = new.id;
END;
--> statement-breakpoint
CREATE TRIGGER ask_follows_trash_folder AFTER UPDATE OF deleted_at ON folders
WHEN new.deleted_at IS NOT NULL AND old.deleted_at IS NULL BEGIN
  DELETE FROM ask_follows WHERE folder_id = new.id;
END;
--> statement-breakpoint
CREATE TRIGGER ask_follows_trash_space AFTER UPDATE OF deleted_at ON spaces
WHEN new.deleted_at IS NOT NULL AND old.deleted_at IS NULL BEGIN
  DELETE FROM ask_follows WHERE space_id = new.id;
END;
