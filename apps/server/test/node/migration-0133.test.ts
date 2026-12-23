import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { closeDb } from "../../scripts/migration-seed.ts";
import {
  applyMigration,
  D1_MIGRATIONS,
  seedRelease,
} from "../../scripts/migration-timing.ts";

const directory = join(import.meta.dirname, "../../migrations");
const target = "0133_library_search.sql";

function migrated(seed: number) {
  const db = new DatabaseSync(":memory:");
  db.exec(D1_MIGRATIONS);
  for (const file of readdirSync(directory)
    .filter((f) => /^\d{4}_.*\.sql$/.test(f) && f < target)
    .sort())
    applyMigration(db, file, readFileSync(join(directory, file), "utf8"));
  db.exec("pragma foreign_keys = on");
  if (seed) seedRelease(db, seed);
  const rows = (sql: string) =>
    db.prepare(sql).all() as Record<string, unknown>[];
  const apply = () =>
    applyMigration(db, target, readFileSync(join(directory, target), "utf8"));
  return { db, rows, apply };
}

it.each([0, 0.002])(
  "starts empty and changes no existing row or definition (seed=%s)",
  (seed) => {
    const { db, rows, apply } = migrated(seed);
    const before = () =>
      rows(
        "select type,name,sql from sqlite_master where name not like '%library%' and tbl_name not like 'library%' order by type,name",
      ).map((s) => [
        s.sql,
        s.type === "table" && s.name !== "d1_migrations"
          ? rows(`select count(*) as n from "${s.name}"`)
          : null,
      ]);
    try {
      const was = before();
      apply();
      expect(before()).toEqual(was);
      expect(rows("select * from library_search_state")).toEqual([]);
      expect(rows("select * from library_search_cursors")).toEqual([]);
      expect(rows("pragma foreign_key_check")).toEqual([]);
    } finally {
      closeDb(db);
    }
  },
);

it("notes changes only once indexing ran, and queues a vector on every way out", () => {
  const { db, rows, apply } = migrated(0);
  const list = (sql: string) => rows(sql).map((r) => Object.values(r)[0]);
  const noted = () => list("select artifact_id from library_search_changes");
  const queued = () => list("select vector_id from user_word_vector_deletes");
  const taken = () => db.exec("delete from library_search_changes");
  try {
    apply();
    db.exec(`insert into users(id,email,name,role,created_at) values('u','u@example.org','U','member',1),('v','v@example.org','V','member',1);
      insert into folders(id,space_id,name,kind,depth,created_by,created_at,updated_at) values('f','u','Memory','sealed',1,'u',1,1);`);
    const text = (id: string) =>
      db.exec(`update versions set text_indexed=1 where artifact_id='${id}'`);
    const add = (id: string) => {
      db.prepare(
        "insert into artifacts(id,owner_id,title,format,current_version,created_at,updated_at) values(?,'u','Page','markdown',1,1,1)",
      ).run(id);
      db.prepare(
        "insert into versions(artifact_id,version,entry,manifest,created_by,created_at) values(?,1,'index.md','[]','u',1)",
      ).run(id);
      text(id);
    };
    add("before");
    expect(noted()).toEqual([]);
    db.exec("insert into settings(key,value) values('library:index','1')");
    for (const [id, change] of Object.entries({
      trash: "deleted_at=1",
      archive: "archived=1",
      attach: "attachment_only=1",
      owner: "owner_id='v'",
      seal: "folder_id='f'",
    })) {
      add(id);
      text(id);
      expect(noted()).toEqual([id]);
      taken();
      db.exec(`insert into recall_vectors(vector_id,artifact_id,user_id,kind) values('l:${id}','${id}','u','lib'),('m:${id}','${id}','u','page');
        insert into library_search_state(artifact_id,active_id,indexed_seq) values('${id}','l:${id}',1);`);
      // A change to neither text nor access keeps the vector current.
      db.exec(
        `update artifacts set updated_at=2, title=title where id='${id}'`,
      );
      expect(noted()).toEqual([]);
      db.exec(`update artifacts set title='New' where id='${id}'`);
      expect(noted()).toEqual([id]);
      expect(queued()).not.toContain(`l:${id}`);
      db.exec(`update artifacts set ${change} where id='${id}'`);
      expect(queued(), id).toContain(`l:${id}`);
      taken();
    }
  } finally {
    closeDb(db);
  }
});
