CREATE TABLE user_words (
  artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
  thread_id TEXT NOT NULL, comment_id TEXT NOT NULL, kind TEXT NOT NULL,
  user_id TEXT NOT NULL, at TEXT NOT NULL, question TEXT, text TEXT NOT NULL,
  guest_question TEXT, guest_text TEXT NOT NULL, filter_agent TEXT, guest_agent TEXT, option_id TEXT, asker TEXT, eligible INTEGER NOT NULL, signoff TEXT,
  PRIMARY KEY (artifact_id, comment_id, user_id, kind)
);
--> statement-breakpoint
CREATE INDEX user_words_recent ON user_words(user_id, at DESC, artifact_id DESC, comment_id DESC, kind DESC);
--> statement-breakpoint
CREATE VIRTUAL TABLE user_words_search USING fts5(question, text, guest_question, guest_text);
--> statement-breakpoint
CREATE TRIGGER user_words_insert AFTER INSERT ON user_words BEGIN
  INSERT INTO user_words_search(rowid, question, text, guest_question, guest_text) VALUES (new.rowid, new.question, new.text, new.guest_question, new.guest_text);
END;
--> statement-breakpoint
CREATE TRIGGER user_words_delete AFTER DELETE ON user_words BEGIN
  DELETE FROM user_words_search WHERE rowid = old.rowid;
END;
--> statement-breakpoint
INSERT INTO settings(key,value)
SELECT 'user_words_backfill', '{"artifactId":"","after":0}' WHERE EXISTS (SELECT 1 FROM artifacts);
