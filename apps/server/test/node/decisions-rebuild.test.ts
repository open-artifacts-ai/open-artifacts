import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";

it("restores Decisions and copy boundaries after dropping and rebuilding artifacts", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`pragma foreign_keys=on;
      create table artifacts(id text primary key, copied_from_id text);
      create table settings(key text primary key, value text);
      insert into artifacts values ('page', 'original');`);
  for (const migration of ["0070_user_words", "0071_user_word_vectors"]) {
    db.exec(
      readFileSync(
        new URL(`../../migrations/${migration}.sql`, import.meta.url),
        "utf8",
      ),
    );
  }
  db.exec(`update user_words_copy_origins set imported_through=123;
      update artifacts set copied_from_id=null;
      insert into user_words(id,artifact_id,thread_id,comment_id,kind,user_id,at,text,guest_text,eligible,keywords,guest_keywords)
      values(42,'page','thread','comment','typed_comment','user','now','private','masked',0,'["private"]','["masked"]');`);

  const snapshot = () => ({
    words: db.prepare("select * from user_words").all(),
    terms: db
      .prepare("select * from user_words_search order by entry_id, guest, term")
      .all(),
    origins: db.prepare("select * from user_words_copy_origins").all(),
  });
  const before = snapshot();
  expect(before.terms).toEqual([
    { entry_id: 42, guest: 0, term: "private" },
    { entry_id: 42, guest: 1, term: "masked" },
  ]);
  db.exec(`begin;
      create table saved_words as select * from user_words;
      create table saved_origins as select * from user_words_copy_origins;
      create table artifacts_new(id text primary key, copied_from_id text);
      insert into artifacts_new select * from artifacts;
      drop table artifacts;`);
  expect(snapshot()).toEqual({ words: [], terms: [], origins: [] });
  db.exec(`alter table artifacts_new rename to artifacts;
      insert into user_words_copy_origins select * from saved_origins;
      insert into user_words select * from saved_words;
      drop table saved_words;
      drop table saved_origins;
      commit;`);
  expect(snapshot()).toEqual(before);
  expect(db.prepare("pragma foreign_key_check").all()).toEqual([]);
});
