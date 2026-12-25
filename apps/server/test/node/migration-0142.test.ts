import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { closeDb } from "../../scripts/migration-seed.ts";
import {
  applyMigration,
  D1_MIGRATIONS,
} from "../../scripts/migration-timing.ts";

const directory = join(import.meta.dirname, "../../migrations");
const target = "0142_backfill_notification_interrupt.sql";

it("fills only a missing level from the old switch and keeps the column (#3687)", () => {
  const db = new DatabaseSync(":memory:");
  const apply = (file: string) =>
    applyMigration(db, file, readFileSync(join(directory, file), "utf8"));
  const rows = (sql: string) =>
    db.prepare(sql).all() as Record<string, unknown>[];
  try {
    db.exec(D1_MIGRATIONS);
    for (const file of readdirSync(directory)
      .filter((f) => /^\d{4}_.*\.sql$/.test(f) && f < target)
      .sort())
      apply(file);
    const add = (id: string, old: number, interrupt: string | null) => {
      db.prepare(
        "insert into users(id,email,name,role,created_at) values(?,?,'U','member',1)",
      ).run(id, `${id}@example.org`);
      db.prepare(
        "insert into notification_prefs(user_id,needs_you_browser,interrupt,updated_at) values(?,?,?,7)",
      ).run(id, old, interrupt);
    };
    add("off", 0, null);
    add("on", 1, null);
    add("all", 0, "everything");
    add("none", 1, "none");
    const before = rows(
      "select user_id, needs_you_browser, updated_at from notification_prefs order by user_id",
    );

    apply(target);

    expect(
      rows(
        "select user_id, interrupt from notification_prefs order by user_id",
      ),
    ).toEqual([
      { user_id: "all", interrupt: "everything" },
      { user_id: "none", interrupt: "none" },
      { user_id: "off", interrupt: "none" },
      { user_id: "on", interrupt: "mentions" },
    ]);
    expect(
      rows(
        "select user_id, needs_you_browser, updated_at from notification_prefs order by user_id",
      ),
    ).toEqual(before);
  } finally {
    closeDb(db);
  }
});
