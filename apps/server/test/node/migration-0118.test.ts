import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { closeDb } from "../../scripts/migration-seed.ts";

const directory = join(import.meta.dirname, "../../migrations");
const migration = (file: string) => readFileSync(join(directory, file), "utf8");
const ledger = "0118_recall_vectors.sql";

it.each([false, true])(
  "backfills recoverable IDs without depending on surviving sources (populated=%s)",
  (populated) => {
    const db = new DatabaseSync(":memory:");
    try {
      for (const file of readdirSync(directory)
        .filter((f) => /^\d{4}_.*\.sql$/.test(f) && f < ledger)
        .sort())
        db.exec(migration(file));
      if (populated)
        db.exec(`
      insert into users(id,email,name,role,created_at) values('u','u@example.org','User','member',1);
      insert into artifacts(id,owner_id,title,format,created_at,updated_at,deleted_at)
        values('page','u','Page','markdown',1,1,null),('trashed','u','Trash','markdown',1,1,1);
      insert into memory_meta(artifact_id,user_id) values('page','u'),('trashed','u');
      insert into user_words(artifact_id,thread_id,comment_id,kind,user_id,at,text,guest_text,eligible,keywords,guest_keywords)
        values('page','thread','comment','decision','u','2026-01-01T00:00:00.000Z','word','word',0,'[]','[]');
      insert into user_word_vectors(vector_id,artifact_id,comment_id,kind,user_id,at,model)
        values('w:known','page','comment','decision','u','2026-01-01T00:00:00.000Z','old'),
              ('w:gone','gone','gone','decision','u','2026-01-01T00:00:00.000Z','old');
      insert into user_word_vector_deletes(vector_id) values('w:pending');`);
      db.exec(migration(ledger));
      const queued = () =>
        db
          .prepare(
            "select vector_id from user_word_vector_deletes order by vector_id",
          )
          .all()
          .map((row) => (row as { vector_id: string }).vector_id);
      const tracked = () =>
        db
          .prepare("select vector_id from recall_vectors order by vector_id")
          .all()
          .map((row) => (row as { vector_id: string }).vector_id);
      const all = ["m:page", "m:trashed", "w:gone", "w:known", "w:pending"];
      expect(tracked()).toEqual(populated ? all : []);
      expect(queued()).toEqual(
        populated ? ["m:trashed", "w:gone", "w:pending"] : [],
      );
      db.exec("delete from artifacts; delete from user_word_vectors;");
      expect(tracked()).toEqual(populated ? all : []);
      expect(queued()).toEqual(populated ? all : []);
      expect(db.prepare("pragma foreign_key_check").all()).toEqual([]);
    } finally {
      closeDb(db);
    }
  },
);
