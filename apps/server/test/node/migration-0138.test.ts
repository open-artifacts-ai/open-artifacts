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
const target = "0138_drop_bus_send_keys.sql";

it.each([false, true])(
  "drops retired bus_send_keys table without affecting other tables (populated=%s)",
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
        expect(seeded.rows.bus_send_keys).toBeGreaterThan(0);
      }

      const beforeSendKeySchema = rows(
        "select name from sqlite_master where tbl_name = 'bus_send_keys' order by name",
      );
      expect(beforeSendKeySchema.map((r) => r.name)).toEqual([
        "bus_send_keys",
        "bus_send_keys_token_hash_unique",
        "sqlite_autoindex_bus_send_keys_1",
      ]);

      const beforeSchema = rows(
        "select type, name, tbl_name, sql from sqlite_master where tbl_name <> 'bus_send_keys' order by type, name",
      );
      const beforeUsers = rows("select * from users order by id");
      const beforeMachines = rows("select * from bus_machines order by id");
      if (populated) {
        expect(beforeUsers.length).toBeGreaterThan(0);
        expect(beforeMachines.length).toBeGreaterThan(0);
      }

      apply(target);

      expect(
        rows(
          "select name from sqlite_master where tbl_name = 'bus_send_keys' or name in ('bus_send_keys', 'bus_send_keys_token_hash_unique')",
        ),
      ).toEqual([]);
      expect(
        rows(
          "select type, name, tbl_name, sql from sqlite_master where tbl_name <> 'bus_send_keys' order by type, name",
        ),
      ).toEqual(beforeSchema);
      expect(rows("select * from users order by id")).toEqual(beforeUsers);
      expect(rows("select * from bus_machines order by id")).toEqual(
        beforeMachines,
      );
      expect(rows("pragma foreign_key_check")).toEqual([]);
      expect(rows("pragma integrity_check")).toEqual([
        { integrity_check: "ok" },
      ]);
    } finally {
      closeDb(db);
    }
  },
);

it("is a clean no-op on a fresh database without bus_send_keys", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(D1_MIGRATIONS);
    applyMigration(db, target, readFileSync(join(directory, target), "utf8"));
    expect(
      db
        .prepare(
          "select name from sqlite_master where tbl_name = 'bus_send_keys'",
        )
        .all(),
    ).toEqual([]);
    expect(db.prepare("pragma integrity_check").all()).toEqual([
      { integrity_check: "ok" },
    ]);
  } finally {
    closeDb(db);
  }
});
