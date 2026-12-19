import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { closeDb } from "../../scripts/migration-seed.ts";

const directory = join(import.meta.dirname, "../../migrations");
const migration = (file: string) => readFileSync(join(directory, file), "utf8");
const target = "0122_user_words_held_owners.sql";

it.each([false, true])(
  "adds nullable held_owners without modifying existing user_words rows (populated=%s)",
  (populated) => {
    const db = new DatabaseSync(":memory:");
    try {
      for (const file of readdirSync(directory)
        .filter((f) => /^\d{4}_.*\.sql$/.test(f) && f < target)
        .sort())
        db.exec(migration(file));
      if (populated) {
        db.exec(`
          insert into users(id,email,name,role,created_at) values('u','u@example.org','User','member',1);
          insert into artifacts(id,owner_id,title,format,created_at,updated_at)
            values('page','u','Page','markdown',1,1);
          insert into user_words(id,artifact_id,thread_id,comment_id,kind,user_id,at,text,guest_text,eligible,keywords,guest_keywords)
            values(1,'page','t1','c1','typed_comment','u','2026-12-19T00:00:00.000Z','hello','hello',0,'["hello"]','["hello"]');
        `);
      }
      const before = db.prepare("select * from user_words order by id").all();
      db.exec(migration(target));
      const after = db
        .prepare("select * from user_words order by id")
        .all() as Record<string, unknown>[];
      expect(after).toEqual(
        (before as Record<string, unknown>[]).map((row) => ({
          ...row,
          held_owners: null,
        })),
      );
      expect(
        db
          .prepare(
            "select value from settings where key='user_words_held_owners_backfill'",
          )
          .get(),
      ).toEqual(populated ? { value: "" } : undefined);
      expect(db.prepare("pragma integrity_check").all()).toEqual([
        { integrity_check: "ok" },
      ]);
    } finally {
      closeDb(db);
    }
  },
);
