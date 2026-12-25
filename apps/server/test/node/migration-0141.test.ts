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
const target = "0141_support_access.sql";
const TABLE = "support_access_grants";

it.each([false, true])(
  "adds empty support_access_grants table and changes nothing else (populated=%s)",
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
          id: "g1",
          user_id: "u1",
          status: "active",
          created_at: 1000,
          expires_at: 86_401_000,
          ...over,
        };
        return db
          .prepare(
            `insert into ${TABLE}(${Object.keys(row)}) values(${Object.keys(row).map(() => "?")})`,
          )
          .run(...Object.values(row));
      };
      add({ id: "g1", impersonation_sid: "sid-1" });
      add({ id: "g2", user_id: "u2", impersonation_sid: "sid-2" });
      // Unique impersonation_sid enforced when non-null.
      expect(() =>
        add({ id: "g3", user_id: "u2", impersonation_sid: "sid-1" }),
      ).toThrow(/UNIQUE/);
      // CHECK constraint rejects unknown status values.
      expect(() => add({ id: "bad1", status: "bogus" })).toThrow(/CHECK/);
      // FK enforces valid user_id.
      expect(() => add({ id: "badfk", user_id: "missing" })).toThrow(
        /FOREIGN KEY/,
      );
      // Deleting a user cascades only their grants.
      db.exec("delete from users where id = 'u1'");
      expect(rows(`select id, user_id from ${TABLE}`)).toEqual([
        { id: "g2", user_id: "u2" },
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
