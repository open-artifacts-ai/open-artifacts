import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { closeDb } from "../../scripts/migration-seed.ts";

it("keeps decision follows unique per user, subscriber and scope, and purges them with that scope", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`pragma foreign_keys = on;
      create table users(id text primary key);
      create table artifacts(id text primary key);
      create table folders(id text primary key);
      create table spaces(id text primary key);
      create table follows(user_id text, artifact_id text);
      insert into users values ('a'), ('b');
      insert into artifacts values ('page');
      insert into folders values ('folder');
      insert into spaces values ('space');
      insert into follows values ('a', 'page');`);
    db.exec(
      readFileSync(
        join(import.meta.dirname, "../../migrations/0119_ask_follows.sql"),
        "utf8",
      ),
    );
    expect(db.prepare("select * from follows").all()).toEqual([
      { user_id: "a", artifact_id: "page" },
    ]);
    const insert = db.prepare(`insert into ask_follows
      (user_id,subscriber,artifact_id,folder_id,space_id,created_at)
      values (?,?,?,?,?,1)`);
    const count = db.prepare("select count(*) as n from ask_follows");
    expect(count.get()).toEqual({ n: 0 });
    expect(() => insert.run("a", "role:r", null, null, null)).toThrow(/check/i);
    expect(() => insert.run("a", "role:r", "page", "folder", null)).toThrow(
      /check/i,
    );
    expect(() => insert.run("a", "role:r", "missing", null, null)).toThrow(
      /foreign key/i,
    );
    for (const scope of [
      ["page", null, null],
      [null, "folder", null],
      [null, null, "space"],
    ]) {
      insert.run("a", "role:r", ...scope);
      expect(() => insert.run("a", "role:r", ...scope)).toThrow(/unique/i);
      insert.run("a", "agent:x", ...scope);
      insert.run("b", "role:r", ...scope);
    }
    expect(count.get()).toEqual({ n: 9 });
    db.exec("delete from users where id='b'");
    expect(count.get()).toEqual({ n: 6 });
    db.exec("delete from artifacts where id='page'");
    expect(count.get()).toEqual({ n: 4 });
    db.exec("delete from folders where id='folder'");
    expect(count.get()).toEqual({ n: 2 });
    db.exec("delete from spaces where id='space'");
    expect(count.get()).toEqual({ n: 0 });
  } finally {
    closeDb(db);
  }
});
