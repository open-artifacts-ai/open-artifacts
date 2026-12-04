import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { RULES } from "../../scripts/migration-seed.ts";

// #1218: migration NNNN_memory_projects (found by suffix, never by number).
const DIR = join(import.meta.dirname, "../../migrations");
const files = readdirSync(DIR)
  .filter((f) => f.endsWith(".sql"))
  .sort();
const at = files.findIndex((f) => f.endsWith("_memory_projects.sql"));
const sql = (f: string) => readFileSync(join(DIR, f), "utf8");

function migrated(upTo: number) {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = OFF");
  for (const f of files.slice(0, upTo)) db.exec(sql(f));
  return db;
}

/** A user, its personal space and two folders; the migration's input state. */
function seeded(db: DatabaseSync) {
  db.exec(
    `insert into users (id, email, name, role, created_at) values ('u1', 'u1@x.test', 'u1', 'member', 1), ('u2', 'u2@x.test', 'u2', 'member', 1)`,
  );
  db.exec(
    `insert or ignore into spaces (id, kind, name, owner_user_id, public_links, created_at) values ('u1', 'personal', 'u1', 'u1', 1, 1), ('u2', 'personal', 'u2', 'u2', 1, 1)`,
  );
  for (const [id, parent, name, depth] of [
    ["root", null, "Memory", 1],
    ["f1", "root", "one", 2],
    ["f2", "root", "two", 2],
  ] as const)
    db.prepare(
      "insert into folders (id, space_id, parent_id, name, kind, depth, created_by, created_at, updated_at) values (?, 'u1', ?, ?, 'sealed', ?, 'u1', 1, 1)",
    ).run(id, parent, name, depth);
}

const bind = (db: DatabaseSync, u: string, key: string, f: string) =>
  db
    .prepare(
      "insert into memory_projects (user_id, key, folder_id, created_at) values (?, ?, ?, 1)",
    )
    .run(u, key, f);

describe("memory_projects migration", () => {
  it("is there, and applies on top of the folders migration with seeded data", () => {
    expect(at).toBeGreaterThan(0);
    expect(files.findIndex((f) => f.endsWith("_folders.sql"))).toBeLessThan(at);
    const db = migrated(at);
    seeded(db);
    db.exec(sql(files[at] as string));
    db.exec("PRAGMA foreign_keys = ON");
    bind(db, "u1", "github.com/o/r", "f1");
    expect(
      db.prepare("select count(*) as n from memory_projects").get(),
    ).toEqual({ n: 1 });
    // The old rows are untouched.
    expect(db.prepare("select count(*) as n from folders").get()).toEqual({
      n: 3,
    });
  });

  it("holds UNIQUE(user_id, key), UNIQUE(folder_id) and the key length check", () => {
    const db = migrated(at + 1);
    seeded(db);
    db.exec("PRAGMA foreign_keys = ON");
    bind(db, "u1", "k", "f1");
    expect(() => bind(db, "u1", "k", "f2")).toThrow(/UNIQUE/);
    expect(() => bind(db, "u1", "other", "f1")).toThrow(/UNIQUE/);
    expect(() => bind(db, "u1", "", "f2")).toThrow(/CHECK/);
    expect(() => bind(db, "u1", "x".repeat(201), "f2")).toThrow(/CHECK/);
    expect(() => bind(db, "u1", "x".repeat(200), "f2")).not.toThrow();
  });

  it("cascades when the folder is deleted", () => {
    const db = migrated(at + 1);
    seeded(db);
    db.exec("PRAGMA foreign_keys = ON");
    bind(db, "u1", "a", "f1");
    bind(db, "u1", "b", "f2");
    db.exec("delete from folders where id = 'f1'");
    expect(db.prepare("select key from memory_projects").all()).toEqual([
      { key: "b" },
    ]);
    db.exec("delete from memory_projects");
    bind(db, "u1", "c", "f2");
    db.exec("delete from folders where id = 'f2'");
    expect(
      db.prepare("select count(*) as n from memory_projects").get(),
    ).toEqual({ n: 0 });
  });

  it("cascades when the user is deleted", () => {
    const db = migrated(at + 1);
    seeded(db);
    db.exec("PRAGMA foreign_keys = ON");
    bind(db, "u1", "a", "f1");
    bind(db, "u2", "k", "f2");
    db.exec("delete from users where id = 'u2'");
    expect(db.prepare("select user_id from memory_projects").all()).toEqual([
      { user_id: "u1" },
    ]);
  });

  it("memory_scopes holds the byte cap and cascades with its folder", () => {
    const db = migrated(at + 1);
    seeded(db);
    db.exec("PRAGMA foreign_keys = ON");
    const put = (f: string, bytes: number) =>
      db
        .prepare("insert into memory_scopes (folder_id, bytes) values (?, ?)")
        .run(f, bytes);
    put("f1", 25_600);
    expect(() => put("f2", 25_601)).toThrow(/memory_scope_cap/);
    expect(() => put("f2", -1)).toThrow(/CHECK/);
    expect(() => put("f1", 0)).toThrow(/UNIQUE|PRIMARY/);
    expect(() => put("nope", 0)).toThrow(/FOREIGN/);
    expect(() =>
      db.exec("update memory_scopes set bytes = 25601 where folder_id = 'f1'"),
    ).toThrow(/memory_scope_cap/);
    db.exec("delete from folders where id = 'f1'");
    expect(db.prepare("select count(*) as n from memory_scopes").get()).toEqual(
      { n: 0 },
    );
  });

  it("memory_forgets keeps the reason with no artifact foreign key, caps it at 200, and cascades with the user", () => {
    const db = migrated(at + 1);
    seeded(db);
    db.exec("PRAGMA foreign_keys = ON");
    const put = (a: string, u: string, reason: string) =>
      db
        .prepare(
          "insert into memory_forgets (artifact_id, user_id, reason, at) values (?, ?, ?, 1)",
        )
        .run(a, u, reason);
    put("gone-artifact", "u1", "why");
    put("other", "u2", "y".repeat(200));
    expect(() => put("x", "u1", "y".repeat(201))).toThrow(/CHECK/);
    expect(() => put("x", "nobody", "why")).toThrow(/FOREIGN/);
    db.exec("delete from users where id = 'u2'");
    expect(db.prepare("select artifact_id from memory_forgets").all()).toEqual([
      { artifact_id: "gone-artifact" },
    ]);
  });

  it("migration-seed has a rule for each table", () => {
    for (const t of ["memory_projects", "memory_scopes", "memory_forgets"])
      expect(Object.keys(RULES)).toContain(t);
  });
});
