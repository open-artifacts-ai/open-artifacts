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
const target = "0140_drop_artifacts_chat_columns.sql";
const DROPPED = ["chat", "chat_agent", "chat_agent_name"] as const;

it.each([false, true])(
  "drops only the retired artifacts chat columns and preserves rows, rowids, indexes and FTS (populated=%s)",
  (populated) => {
    const db = new DatabaseSync(":memory:");
    const apply = (file: string) =>
      applyMigration(db, file, readFileSync(join(directory, file), "utf8"));
    const rows = (sql: string) =>
      db.prepare(sql).all() as Record<string, unknown>[];
    const columns = () =>
      rows("pragma table_info(artifacts)").map((r) => String(r.name));
    try {
      db.exec(D1_MIGRATIONS);
      for (const file of readdirSync(directory)
        .filter((f) => /^\d{4}_.*\.sql$/.test(f) && f < target)
        .sort())
        apply(file);
      db.exec("pragma foreign_keys = on");

      const beforeColumns = columns();
      for (const col of DROPPED) expect(beforeColumns).toContain(col);

      if (populated) {
        const seeded = seedRelease(db, 0.002);
        expect(seeded.rows.artifacts).toBeGreaterThan(0);
        db.exec(`
          update artifacts set chat=1, chat_agent='role:deck', chat_agent_name='Deck';
          update artifact_search set body='migrationterm' where rowid=(select min(rowid) from artifact_search);
        `);
      }

      const stripDropped = (row: Record<string, unknown>) => {
        const copy = { ...row };
        for (const col of DROPPED) delete copy[col];
        return copy;
      };
      const artifacts = () =>
        rows("select rowid, * from artifacts order by rowid");
      const before = artifacts().map(stripDropped);
      const indexes = () =>
        rows(
          "select name, sql from sqlite_master where type='index' and tbl_name='artifacts' order by name",
        );
      const otherSchema = () =>
        rows(
          "select type, name, tbl_name, sql from sqlite_master where tbl_name <> 'artifacts' order by type, name",
        );
      const search = () =>
        rows(
          "select rowid, artifact_id from artifact_search where artifact_search match 'migrationterm'",
        );
      const originalIndexes = indexes();
      const originalOtherSchema = otherSchema();
      const matches = search();
      expect(matches).toHaveLength(populated ? 1 : 0);

      apply(target);

      const afterColumns = columns();
      for (const col of DROPPED) expect(afterColumns).not.toContain(col);
      expect(afterColumns).toEqual(
        beforeColumns.filter(
          (c) => !(DROPPED as readonly string[]).includes(c),
        ),
      );
      expect(artifacts()).toEqual(before);
      expect(indexes()).toEqual(originalIndexes);
      expect(otherSchema()).toEqual(originalOtherSchema);
      expect(search()).toEqual(matches);
      expect(rows("pragma foreign_key_check")).toEqual([]);
      expect(rows("pragma integrity_check")).toEqual([
        { integrity_check: "ok" },
      ]);
    } finally {
      closeDb(db);
    }
  },
);

it("applies cleanly on a fresh database through 0140", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(D1_MIGRATIONS);
    for (const file of readdirSync(directory)
      .filter((f) => /^\d{4}_.*\.sql$/.test(f) && f <= target)
      .sort())
      applyMigration(db, file, readFileSync(join(directory, file), "utf8"));
    const cols = (
      db.prepare("pragma table_info(artifacts)").all() as { name: string }[]
    ).map((r) => r.name);
    for (const col of DROPPED) expect(cols).not.toContain(col);
    expect(db.prepare("pragma foreign_key_check").all()).toEqual([]);
    expect(db.prepare("pragma integrity_check").all()).toEqual([
      { integrity_check: "ok" },
    ]);
  } finally {
    closeDb(db);
  }
});
