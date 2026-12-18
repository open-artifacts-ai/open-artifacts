import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { closeDb } from "../../scripts/migration-seed.ts";

it("keeps historical dismissals archived without changing any existing fields", () => {
  const db = new DatabaseSync(":memory:");
  try {
    const migration = (name: string) =>
      readFileSync(join(__dirname, "../../migrations", name), "utf8");
    db.exec("PRAGMA foreign_keys = OFF");
    db.exec(migration("0043_inbox_items.sql"));
    const insert = db.prepare(`INSERT INTO inbox_items
      (id,user_id,kind,level,key,artifact_id,actor,excerpt,created_at,read_at)
      VALUES (?,?,'reply','update',?,'page','{}','hello',1,?)`);
    insert.run("one", "a", "reply:1", null);
    insert.run("two", "a", "reply:2", 1234567890123);
    insert.run("three", "b", "reply:1", 0);
    const rows = () =>
      db
        .prepare("SELECT rowid, * FROM inbox_items ORDER BY rowid")
        .all() as Record<string, unknown>[];
    const before = rows();
    db.exec(migration("0112_inbox_done.sql"));
    expect(rows()).toEqual(before.map((r) => ({ ...r, done_at: r.read_at })));
    expect(
      db
        .prepare(
          "SELECT name FROM pragma_index_info('inbox_items_done_idx') ORDER BY seqno",
        )
        .all(),
    ).toEqual([{ name: "user_id" }, { name: "done_at" }]);
    insert.run("four", "b", "reply:2", 123);
    expect(rows().at(-1)).toMatchObject({ read_at: 123, done_at: null });
  } finally {
    closeDb(db);
  }
});
