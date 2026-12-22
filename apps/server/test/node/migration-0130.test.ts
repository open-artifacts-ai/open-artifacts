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
const target = "0130_memory_proposals.sql";
const TABLES = "'memory_proposal_batches','memory_proposals'";

it.each([false, true])(
  "adds empty proposal tables and changes nothing else (populated=%s)",
  (populated) => {
    const db = new DatabaseSync(":memory:");
    const apply = (file: string) =>
      applyMigration(db, file, readFileSync(join(directory, file), "utf8"));
    const rows = (sql: string) =>
      db.prepare(sql).all() as Record<string, unknown>[];
    // Everything outside the new tables: the schema, and a count per table.
    const rest = () => {
      const schema = rows(
        `select type, name, tbl_name, sql from sqlite_master where tbl_name not in (${TABLES}) order by type, name`,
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
      expect(rows("select * from memory_proposal_batches")).toEqual([]);
      expect(rows("select * from memory_proposals")).toEqual([]);

      db.exec(
        "insert into users(id,email,name,role,created_at) values('u1','u1@example.org','U','member',1),('u2','u2@example.org','V','member',1)",
      );
      const batch = (id: string, owner: string) =>
        db
          .prepare(
            "insert into memory_proposal_batches(id,owner_id,created_at,updated_at) values(?,?,1,1)",
          )
          .run(id, owner);
      const add = (over: Record<string, string | null>) => {
        const row: Record<string, string | number | null> = {
          id: "p1",
          batch_id: "b1",
          owner_id: "u1",
          source: "agent",
          title: "t",
          summary: "s",
          body: "b",
          scope: "global",
          cadence: "onDemand",
          created_at: 1,
          updated_at: 1,
          ...over,
        };
        return db
          .prepare(
            `insert into memory_proposals(${Object.keys(row)}) values(${Object.keys(row).map(() => "?")})`,
          )
          .run(...Object.values(row));
      };
      batch("b1", "u1");
      batch("b2", "u2");
      // One open batch per member.
      expect(() => batch("b3", "u1")).toThrow(/UNIQUE/);
      add({});
      for (const bad of <Record<string, string>[]>[
        { status: "saved" },
        { cadence: "always" },
        { source: "me" },
        { scope: "project" },
        { project_key: "github.com/a/b" },
        { status: "approved" },
        { approved_artifact_id: "a1" },
        { provenance_json: "{" },
      ])
        expect(() => add({ id: "bad", ...bad }), JSON.stringify(bad)).toThrow(
          /CHECK/,
        );
      expect(() => add({ id: "bad", batch_id: "none" })).toThrow(/FOREIGN KEY/);
      // A removed member takes their proposals, and nobody else's.
      add({ id: "p2", batch_id: "b2", owner_id: "u2" });
      db.exec("delete from users where id = 'u1'");
      expect(rows("select id from memory_proposals")).toEqual([{ id: "p2" }]);
      expect(rows("pragma foreign_key_check")).toEqual([]);
      expect(rows("pragma integrity_check")).toEqual([
        { integrity_check: "ok" },
      ]);
    } finally {
      closeDb(db);
    }
  },
);
