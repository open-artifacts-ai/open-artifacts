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
const target = "0142_telemetry_errors.sql";
const TABLE = "api_error_counts";

it.each([false, true])(
  "adds empty api_error_counts table and changes nothing else (populated=%s)",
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

      // Upsert increments count per (bucket_hour, error_code) and keeps max(last_seen_at).
      const upsert = db.prepare(
        `INSERT INTO ${TABLE} (bucket_hour, error_code, count, last_seen_at) VALUES (?, ?, 1, ?)
         ON CONFLICT(bucket_hour, error_code) DO UPDATE SET
           count = count + 1,
           last_seen_at = max(${TABLE}.last_seen_at, excluded.last_seen_at)`,
      );
      upsert.run(490000, "not_found", 1_764_000_100_000);
      upsert.run(490000, "not_found", 1_764_000_050_000);
      upsert.run(490000, "bad_request", 1_764_000_200_000);
      upsert.run(490001, "not_found", 1_764_003_700_000);
      expect(
        rows(
          `select bucket_hour, error_code, count, last_seen_at from ${TABLE} order by bucket_hour, error_code`,
        ),
      ).toEqual([
        {
          bucket_hour: 490000,
          error_code: "bad_request",
          count: 1,
          last_seen_at: 1_764_000_200_000,
        },
        {
          bucket_hour: 490000,
          error_code: "not_found",
          count: 2,
          last_seen_at: 1_764_000_100_000,
        },
        {
          bucket_hour: 490001,
          error_code: "not_found",
          count: 1,
          last_seen_at: 1_764_003_700_000,
        },
      ]);

      // CHECK constraint rejects negative count.
      expect(() =>
        db
          .prepare(
            `insert into ${TABLE}(bucket_hour, error_code, count, last_seen_at) values (490002, 'internal', -1, 1764007200000)`,
          )
          .run(),
      ).toThrow(/CHECK/);

      expect(rows("pragma foreign_key_check")).toEqual([]);
      expect(rows("pragma integrity_check")).toEqual([
        { integrity_check: "ok" },
      ]);
    } finally {
      closeDb(db);
    }
  },
);
