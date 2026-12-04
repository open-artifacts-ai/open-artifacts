-- oa:additive-reviewed
-- oa:verify On a populated fixture, user_words_embed_queue holds one row per user_words row and no existing table changes. On an empty one both new tables are empty.
CREATE TABLE user_word_vectors (
  vector_id TEXT PRIMARY KEY,
  artifact_id TEXT NOT NULL, comment_id TEXT NOT NULL, user_id TEXT NOT NULL, kind TEXT NOT NULL,
  at TEXT NOT NULL,
  model TEXT NOT NULL,
  UNIQUE (artifact_id, comment_id, user_id, kind)
);
--> statement-breakpoint
CREATE TABLE user_words_embed_queue (
  artifact_id TEXT NOT NULL, comment_id TEXT NOT NULL, user_id TEXT NOT NULL, kind TEXT NOT NULL,
  PRIMARY KEY (artifact_id, comment_id, user_id, kind)
) WITHOUT ROWID;
--> statement-breakpoint
CREATE TRIGGER user_words_embed_insert AFTER INSERT ON user_words BEGIN
  INSERT OR IGNORE INTO user_words_embed_queue VALUES (new.artifact_id, new.comment_id, new.user_id, new.kind);
END;
--> statement-breakpoint
CREATE TRIGGER user_words_embed_delete AFTER DELETE ON user_words BEGIN
  INSERT OR IGNORE INTO user_words_embed_queue VALUES (old.artifact_id, old.comment_id, old.user_id, old.kind);
END;
--> statement-breakpoint
INSERT OR IGNORE INTO user_words_embed_queue SELECT artifact_id, comment_id, user_id, kind FROM user_words;
