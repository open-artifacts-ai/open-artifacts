-- oa:additive-reviewed
-- oa:verify On a populated fixture, recall_vectors contains every known word, pending removal and possible legacy note ID. A cascade leaves the IDs queued. On a fresh install it is empty.
-- No foreign keys: these rows must outlive the content, its owner and the
-- word projection. Only a confirmed Vectorize deletion retires a record.
-- Legacy rows acquire the physical ID from the trusted binding on first use.
CREATE TABLE recall_vectors (
  vector_id TEXT PRIMARY KEY,
  physical_id TEXT,
  artifact_id TEXT,
  user_id TEXT,
  comment_id TEXT,
  kind TEXT,
  lease TEXT,
  lease_until INTEGER,
  write_mutation TEXT,
  write_at INTEGER,
  delete_mutation TEXT,
  delete_at INTEGER,
  checked_at INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;
--> statement-breakpoint
CREATE INDEX recall_vectors_page ON recall_vectors(artifact_id, comment_id, user_id, kind);
--> statement-breakpoint
CREATE INDEX recall_vectors_member ON recall_vectors(user_id);
--> statement-breakpoint
CREATE INDEX recall_vectors_token ON recall_vectors(lease) WHERE lease IS NOT NULL;
--> statement-breakpoint
CREATE INDEX recall_vectors_leases ON recall_vectors(lease_until) WHERE lease_until IS NOT NULL;
--> statement-breakpoint
CREATE INDEX recall_expiry ON memory_meta(expires_at) WHERE expires_at IS NOT NULL;
--> statement-breakpoint
INSERT INTO recall_vectors(vector_id,artifact_id,user_id,comment_id,kind)
SELECT vector_id,artifact_id,user_id,comment_id,kind FROM user_word_vectors;
--> statement-breakpoint
INSERT INTO recall_vectors(vector_id,artifact_id,user_id)
SELECT 'm:' || artifact_id,artifact_id,user_id FROM memory_meta;
--> statement-breakpoint
INSERT INTO recall_vectors(vector_id)
SELECT d.vector_id FROM user_word_vector_deletes d
WHERE NOT EXISTS (SELECT 1 FROM recall_vectors r WHERE r.vector_id=d.vector_id);
--> statement-breakpoint
-- Preserve old pending IDs and removals written by an overlapping older drain.
CREATE TRIGGER recall_pending AFTER INSERT ON user_word_vector_deletes BEGIN
  INSERT INTO recall_vectors(vector_id) SELECT new.vector_id
  WHERE NOT EXISTS (SELECT 1 FROM recall_vectors WHERE vector_id=new.vector_id);
END;
--> statement-breakpoint
CREATE TRIGGER recall_word AFTER INSERT ON user_word_vectors BEGIN
  INSERT INTO recall_vectors(vector_id,artifact_id,user_id,comment_id,kind)
  SELECT new.vector_id,new.artifact_id,new.user_id,new.comment_id,new.kind
  WHERE NOT EXISTS (SELECT 1 FROM recall_vectors WHERE vector_id=new.vector_id);
END;
--> statement-breakpoint
-- Folder trash updates every page in one batch. Skip the queue write entirely
-- for pages without vectors, using the leading key of recall_vectors_page.
CREATE TRIGGER recall_forget AFTER UPDATE OF deleted_at ON artifacts
WHEN new.deleted_at IS NOT NULL AND EXISTS (SELECT 1 FROM recall_vectors WHERE artifact_id=new.id) BEGIN
  INSERT INTO user_word_vector_deletes(vector_id)
  SELECT r.vector_id FROM recall_vectors r WHERE artifact_id=new.id
    AND NOT EXISTS (SELECT 1 FROM user_word_vector_deletes d WHERE d.vector_id=r.vector_id);
END;
--> statement-breakpoint
CREATE TRIGGER recall_purge AFTER DELETE ON artifacts BEGIN
  INSERT INTO user_word_vector_deletes(vector_id)
  SELECT r.vector_id FROM recall_vectors r WHERE artifact_id=old.id
    AND NOT EXISTS (SELECT 1 FROM user_word_vector_deletes d WHERE d.vector_id=r.vector_id);
END;
--> statement-breakpoint
CREATE TRIGGER recall_remove_note AFTER DELETE ON memory_meta BEGIN
  INSERT INTO user_word_vector_deletes(vector_id)
  SELECT r.vector_id FROM recall_vectors r WHERE artifact_id=old.artifact_id
    AND NOT EXISTS (SELECT 1 FROM user_word_vector_deletes d WHERE d.vector_id=r.vector_id);
END;
--> statement-breakpoint
CREATE TRIGGER recall_remove_word AFTER DELETE ON user_words BEGIN
  INSERT INTO user_word_vector_deletes(vector_id)
  SELECT r.vector_id FROM recall_vectors r WHERE artifact_id=old.artifact_id AND comment_id=old.comment_id
    AND user_id=old.user_id AND kind=old.kind
    AND NOT EXISTS (SELECT 1 FROM user_word_vector_deletes d WHERE d.vector_id=r.vector_id);
END;
--> statement-breakpoint
CREATE TRIGGER recall_erase AFTER UPDATE OF erased_at ON users WHEN new.erased_at IS NOT NULL BEGIN
  INSERT INTO user_word_vector_deletes(vector_id)
  SELECT r.vector_id FROM recall_vectors r WHERE user_id=new.id
    AND NOT EXISTS (SELECT 1 FROM user_word_vector_deletes d WHERE d.vector_id=r.vector_id);
END;
--> statement-breakpoint
-- Include sources removed before the upgrade, while a mapping still exists.
INSERT INTO user_word_vector_deletes(vector_id)
SELECT r.vector_id FROM recall_vectors r
LEFT JOIN artifacts a ON a.id=r.artifact_id
LEFT JOIN users u ON u.id=r.user_id
WHERE NOT EXISTS (SELECT 1 FROM user_word_vector_deletes d WHERE d.vector_id=r.vector_id)
 AND (a.id IS NULL OR a.deleted_at IS NOT NULL OR u.id IS NULL OR u.erased_at IS NOT NULL
 OR (r.comment_id IS NOT NULL AND NOT EXISTS (
   SELECT 1 FROM user_words w WHERE w.artifact_id=r.artifact_id AND w.comment_id=r.comment_id
    AND w.user_id=r.user_id AND w.kind=r.kind)));
