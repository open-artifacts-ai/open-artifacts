-- oa:additive-reviewed
-- oa:verify On a populated fixture, user_words_embed_queue holds one row per user_words row, the other two new tables are empty and no existing table changes. On an empty one all three are empty.
CREATE TABLE user_word_vectors (
  vector_id TEXT PRIMARY KEY,
  artifact_id TEXT NOT NULL, comment_id TEXT NOT NULL, user_id TEXT NOT NULL, kind TEXT NOT NULL,
  at TEXT NOT NULL,
  rev TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL,
  fa TEXT NOT NULL DEFAULT '', ga TEXT NOT NULL DEFAULT '',
  UNIQUE (artifact_id, comment_id, user_id, kind)
);
--> statement-breakpoint
CREATE TABLE user_word_vector_deletes (
  vector_id TEXT PRIMARY KEY
) WITHOUT ROWID;
--> statement-breakpoint
CREATE TABLE user_words_embed_queue (
  artifact_id TEXT NOT NULL, comment_id TEXT NOT NULL, user_id TEXT NOT NULL, kind TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (artifact_id, comment_id, user_id, kind)
) WITHOUT ROWID;
--> statement-breakpoint
CREATE TRIGGER user_words_embed_insert AFTER INSERT ON user_words BEGIN
  INSERT INTO user_words_embed_queue(artifact_id, comment_id, user_id, kind) SELECT new.artifact_id, new.comment_id, new.user_id, new.kind
  WHERE NOT EXISTS (SELECT 1 FROM user_words_embed_queue WHERE artifact_id=new.artifact_id AND comment_id=new.comment_id AND user_id=new.user_id AND kind=new.kind);
END;
--> statement-breakpoint
CREATE TRIGGER user_words_embed_delete AFTER DELETE ON user_words BEGIN
  INSERT INTO user_words_embed_queue(artifact_id, comment_id, user_id, kind) SELECT old.artifact_id, old.comment_id, old.user_id, old.kind
  WHERE NOT EXISTS (SELECT 1 FROM user_words_embed_queue WHERE artifact_id=old.artifact_id AND comment_id=old.comment_id AND user_id=old.user_id AND kind=old.kind);
END;
--> statement-breakpoint
INSERT INTO user_words_embed_queue(artifact_id, comment_id, user_id, kind) SELECT artifact_id, comment_id, user_id, kind FROM user_words;
