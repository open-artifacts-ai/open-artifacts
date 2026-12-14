import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { MEMORY_LIMITS } from "@oa/shared";
import { describe, expect, it } from "vitest";
import { SCOPE_CAP_BYTES } from "../../src/page-reads/memory-cap.ts";

// Leo's 2026-12-11 directive: migration NNNN_memory_scope_cap_256k widens the
// memory_scope_cap CHECK from 25,600 to MEMORY_LIMITS' 256 KB scope cap
// (found by suffix, never by number).
const DIR = join(import.meta.dirname, "../../migrations");
const files = readdirSync(DIR)
  .filter((f) => f.endsWith(".sql"))
  .sort();
const at = files.findIndex((f) => f.endsWith("_memory_scope_cap_256k.sql"));
const sql = (f: string) => readFileSync(join(DIR, f), "utf8");

function migrated(upTo: number) {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = OFF");
  for (const f of files.slice(0, upTo)) db.exec(sql(f));
  return db;
}

/** A user, its personal space, a sealed Memory root and two project folders. */
function seeded(db: DatabaseSync) {
  db.exec(
    `insert into users (id, email, name, role, created_at) values ('u1', 'u1@x.test', 'u1', 'member', 1)`,
  );
  db.exec(
    `insert or ignore into spaces (id, kind, name, owner_user_id, public_links, created_at) values ('u1', 'personal', 'u1', 'u1', 1, 1)`,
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

const put = (db: DatabaseSync, f: string, bytes: number) =>
  db
    .prepare("insert into memory_scopes (folder_id, bytes) values (?, ?)")
    .run(f, bytes);

const tableSql = (db: DatabaseSync) =>
  (
    db
      .prepare(
        "select sql from sqlite_master where type = 'table' and name = 'memory_scopes'",
      )
      .get() as { sql: string }
  ).sql;

describe("memory_scope_cap 256 KB migration", () => {
  it("is the latest memory_scopes migration and pins the CHECK to MEMORY_LIMITS", () => {
    expect(at).toBeGreaterThan(
      files.findIndex((f) => f.endsWith("_memory_projects.sql")),
    );
    expect(MEMORY_LIMITS.globalBytes).toBe(262_144);
    expect(MEMORY_LIMITS.projectBytes).toBe(MEMORY_LIMITS.globalBytes);
    expect(SCOPE_CAP_BYTES).toBe(MEMORY_LIMITS.globalBytes);
    // No later migration touches memory_scopes again.
    for (const f of files.slice(at + 1))
      expect(sql(f), f).not.toMatch(/memory_scopes/);
    const text = sql(files[at] as string);
    expect(text.split("\n")[0]).toBe("-- oa:non-additive");
    expect(text).toMatch(/^-- oa:verify\s+\S/m);
    expect(text).toContain(`bytes <= ${MEMORY_LIMITS.globalBytes}`);
  });

  it("keeps every row, widens the CHECK to 262,144, and leaves no holding table", () => {
    const db = migrated(at);
    seeded(db);
    db.exec("PRAGMA foreign_keys = ON");
    put(db, "root", 25_600);
    put(db, "f1", 12_345);
    put(db, "f2", 0);
    expect(tableSql(db)).toContain("bytes <= 25600");
    // The old cap refuses anything past 25,600.
    expect(() =>
      db.exec("update memory_scopes set bytes = 25601 where folder_id = 'f2'"),
    ).toThrow(/memory_scope_cap/);
    const before = db
      .prepare("select folder_id, bytes from memory_scopes order by folder_id")
      .all();

    db.exec(sql(files[at] as string));

    expect(
      db
        .prepare(
          "select folder_id, bytes from memory_scopes order by folder_id",
        )
        .all(),
    ).toEqual(before);
    expect(tableSql(db)).toContain(`bytes <= ${MEMORY_LIMITS.globalBytes}`);
    expect(tableSql(db)).toContain("WITHOUT ROWID");
    expect(
      db
        .prepare(
          "select name from sqlite_master where type = 'table' and name like '_oa0092_%'",
        )
        .all(),
    ).toEqual([]);
    expect(db.prepare("PRAGMA foreign_key_check(memory_scopes)").all()).toEqual(
      [],
    );
  });

  it("holds the new byte cap, the primary key and the folder cascade", () => {
    const db = migrated(at + 1);
    seeded(db);
    db.exec("PRAGMA foreign_keys = ON");
    put(db, "f1", MEMORY_LIMITS.projectBytes);
    put(db, "root", 25_601);
    expect(() => put(db, "f2", MEMORY_LIMITS.globalBytes + 1)).toThrow(
      /memory_scope_cap/,
    );
    expect(() => put(db, "f2", -1)).toThrow(/CHECK/);
    expect(() => put(db, "f1", 0)).toThrow(/UNIQUE|PRIMARY/);
    expect(() => put(db, "nope", 0)).toThrow(/FOREIGN/);
    // The item-count overflow sentinel (SCOPE_CAP_BYTES + 1) is refused.
    expect(() =>
      db.exec(
        `update memory_scopes set bytes = ${SCOPE_CAP_BYTES + 1} where folder_id = 'f1'`,
      ),
    ).toThrow(/memory_scope_cap/);
    db.exec("delete from folders where id = 'f1'");
    expect(db.prepare("select folder_id from memory_scopes").all()).toEqual([
      { folder_id: "root" },
    ]);
  });
});
