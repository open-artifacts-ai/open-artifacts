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
const target = "0135_memory_distill_receipts.sql";
const TABLE = "memory_distill_receipts";

it.each([false, true])(
  "adds empty distill receipts table and changes nothing else (populated=%s)",
  (populated) => {
    const db = new DatabaseSync(":memory:");
    const apply = (file: string) =>
      applyMigration(db, file, readFileSync(join(directory, file), "utf8"));
    const rows = (sql: string) =>
      db.prepare(sql).all() as Record<string, unknown>[];
    const rest = () => {
      const schema = rows(
        `select type, name, tbl_name, sql from sqlite_master where tbl_name <> '${TABLE}' order by type, name`,
      );
      return schema.map((s) => [
        s.sql,
        s.type === "table" && s.name !== "d1_migrations"
          ? rows(`select count(*) as n from "${s.name}"`)
          : null,
      ]);
    };
    try {
      db.exec(D1_MIGRATIONS);
      for (const file of readdirSync(directory)
        .filter((f) => /^\d{4}_.*\.sql$/.test(f) && f < target)
        .sort())
        apply(file);
      db.exec("pragma foreign_keys = on");
      if (populated) seedRelease(db, 0.002);
      const before = rest();
      apply(target);
      expect(rest()).toEqual(before);
      expect(rows(`select * from ${TABLE}`)).toEqual([]);

      db.exec(
        "insert into users(id,email,name,role,created_at) values('u1','u1@example.org','U','member',1),('u2','u2@example.org','V','member',1)",
      );
      const add = (over: Record<string, string | number | null>) => {
        const row: Record<string, string | number | null> = {
          owner_id: "u1",
          receipt_id: "r12345678",
          payload_hash: "a".repeat(64),
          status: "pending",
          created_at: 1,
          updated_at: 1,
          expires_at: 1000,
          ...over,
        };
        return db
          .prepare(
            `insert into ${TABLE}(${Object.keys(row)}) values(${Object.keys(row).map(() => "?")})`,
          )
          .run(...Object.values(row));
      };
      add({});
      // Same receipt id allowed for a different owner; unique per owner.
      expect(() => add({})).toThrow(/UNIQUE|PRIMARY KEY/);
      add({ owner_id: "u2" });
      for (const bad of <Record<string, string | number | null>[]>[
        { receipt_id: "bad1", status: "bogus" },
        { receipt_id: "bad2", input_tokens: -1 },
        { receipt_id: "bad3", output_tokens: -1 },
        { receipt_id: "bad4", result_json: "{" },
      ]) {
        expect(() => add(bad)).toThrow(/CHECK/);
      }
      expect(() => add({ owner_id: "missing", receipt_id: "badfk" })).toThrow(
        /FOREIGN KEY/,
      );
      // Removing a member cascades only their receipts.
      db.exec("delete from users where id = 'u1'");
      expect(rows(`select owner_id from ${TABLE}`)).toEqual([
        { owner_id: "u2" },
      ]);
      expect(rows("pragma foreign_key_check")).toEqual([]);
      expect(rows("pragma integrity_check")).toEqual([
        { integrity_check: "ok" },
      ]);
    } finally {
      closeDb(db);
    }
  },
);
