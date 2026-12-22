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
const target = "0131_drop_page_chat.sql";

it.each([false, true])(
  "drops only Page Chat and preserves artifact search (populated=%s)",
  (populated) => {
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
      db.exec("pragma foreign_keys = on");
      if (populated) {
        const seeded = seedRelease(db, 0.002);
        expect(seeded.rows.chat_messages).toBeGreaterThan(0);
        expect(seeded.rows.chat_pictures).toBeGreaterThan(0);
        db.exec(`
        update artifacts set chat=1, chat_agent='role:deck', chat_agent_name='Deck';
        update artifact_search set body='migrationterm' where rowid=(select min(rowid) from artifact_search);
      `);
      }
      const artifacts = () =>
        rows("select rowid, * from artifacts order by rowid");
      const before = artifacts().map(
        ({ chat, chat_agent, chat_agent_name, ...row }) => {
          expect([chat, chat_agent, chat_agent_name]).toEqual([
            1,
            "role:deck",
            "Deck",
          ]);
          return row;
        },
      );
      const indexes = () =>
        rows(
          "select name,sql from sqlite_master where type='index' and tbl_name='artifacts' order by name",
        );
      const search = () =>
        rows(
          "select rowid,artifact_id from artifact_search where artifact_search match 'migrationterm'",
        );
      const original = indexes();
      const matches = search();
      expect(matches).toHaveLength(populated ? 1 : 0);
      apply(target);
      expect(
        rows(
          "select name from sqlite_master where tbl_name in ('chat_messages','chat_pictures')",
        ),
      ).toEqual([]);
      expect(
        rows(
          "select name from pragma_table_info('artifacts') where name in ('chat','chat_agent','chat_agent_name')",
        ),
      ).toEqual([]);
      expect(artifacts()).toEqual(before);
      expect(indexes()).toEqual(original);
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
