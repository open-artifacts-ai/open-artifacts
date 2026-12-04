-- oa:additive-reviewed
-- oa:verify On populated and empty fixtures, compare artifact and existing setting rows before and after. Only the populated fixture gains the backfill marker. After backfill, search a typed entry, edit it and delete it; confirm the old keywords disappear.
CREATE TABLE user_words_copy_origins (
  artifact_id TEXT PRIMARY KEY NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
  imported_through INTEGER
);
--> statement-breakpoint
INSERT INTO user_words_copy_origins(artifact_id)
SELECT id FROM artifacts WHERE copied_from_id IS NOT NULL;
--> statement-breakpoint
CREATE TABLE user_words (
  id INTEGER PRIMARY KEY,
  artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
  thread_id TEXT NOT NULL, comment_id TEXT NOT NULL, kind TEXT NOT NULL,
  user_id TEXT NOT NULL, at TEXT NOT NULL, question TEXT, text TEXT NOT NULL,
  guest_question TEXT, guest_text TEXT NOT NULL, filter_agent TEXT, guest_agent TEXT, option_id TEXT, asker TEXT, eligible INTEGER NOT NULL, signoff TEXT,
  option_label TEXT, guest_option_label TEXT,
  keywords TEXT NOT NULL, guest_keywords TEXT NOT NULL,
  UNIQUE (artifact_id, comment_id, user_id, kind)
);
--> statement-breakpoint
CREATE INDEX user_words_recent ON user_words(user_id, at DESC, artifact_id DESC, comment_id DESC, kind DESC);
--> statement-breakpoint
CREATE TABLE user_words_search (
  entry_id INTEGER NOT NULL REFERENCES user_words(id) ON DELETE CASCADE,
  guest INTEGER NOT NULL, term TEXT NOT NULL,
  PRIMARY KEY (entry_id, guest, term)
) WITHOUT ROWID;
--> statement-breakpoint
CREATE TRIGGER user_words_insert AFTER INSERT ON user_words BEGIN
  INSERT INTO user_words_search(entry_id, guest, term)
  SELECT new.id, 0, value FROM json_each(new.keywords)
  UNION ALL SELECT new.id, 1, value FROM json_each(new.guest_keywords);
END;
--> statement-breakpoint
INSERT INTO settings(key,value)
SELECT 'user_words_backfill', '{"artifactId":"","after":0}' WHERE EXISTS (SELECT 1 FROM artifacts);
