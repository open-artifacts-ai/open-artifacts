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
const target = "0135_knowledge_graph.sql";

function migrated(seed: number) {
  const db = new DatabaseSync(":memory:");
  db.exec(D1_MIGRATIONS);
  for (const file of readdirSync(directory)
    .filter((f) => /^\d{4}_.*\.sql$/.test(f) && f < target)
    .sort())
    applyMigration(db, file, readFileSync(join(directory, file), "utf8"));
  db.exec("pragma foreign_keys = on");
  if (seed) seedRelease(db, seed);
  const rows = (sql: string) =>
    db.prepare(sql).all() as Record<string, unknown>[];
  const apply = () =>
    applyMigration(db, target, readFileSync(join(directory, target), "utf8"));
  return { db, rows, apply };
}

it.each([0, 0.002])(
  "0135_knowledge_graph starts empty and changes no existing row or definition (seed=%s)",
  (seed) => {
    const { db, rows, apply } = migrated(seed);
    const before = () =>
      rows(
        "select type,name,sql from sqlite_master where name not like '%artifact_links%' and name not like '%entities%' and name not like '%kg_auto_extract%' order by type,name",
      ).map((s) => [
        s.sql,
        s.type === "table" && s.name !== "d1_migrations"
          ? rows(`select count(*) as n from "${s.name}"`)
          : null,
      ]);
    try {
      const was = before();
      apply();
      expect(before()).toEqual(was);
      expect(rows("select * from artifact_links")).toEqual([]);
      expect(rows("select * from entities")).toEqual([]);
      expect(rows("select * from artifact_entities")).toEqual([]);
      expect(rows("select * from kg_auto_extract_rules")).toEqual([]);
      expect(rows("pragma foreign_key_check")).toEqual([]);
    } finally {
      closeDb(db);
    }
  },
);

it("cascades deletes cleanly and enforces graph constraints", () => {
  const { db, rows, apply } = migrated(0);
  try {
    apply();
    db.exec(`
      insert into users(id,email,name,role,created_at) values('u1','a@acme.com','A','member',1);
      insert into artifacts(id,owner_id,title,format,current_version,created_at,updated_at) values
        ('art1','u1','One','markdown',1,1,1),
        ('art2','u1','Two','markdown',1,1,1);
      insert into entities(id,kind,canonical_key,display_name,created_at,updated_at) values
        ('e1','company','domain:acme.com','acme.com',1,1);
      insert into artifact_links(id,source_artifact_id,target_artifact_id,link_kind,created_at,updated_at) values
        ('l1','art1','art2','artifact_ref',1,1);
      insert into artifact_entities(artifact_id,entity_id,source,status,confidence,created_at,updated_at) values
        ('art1','e1','auto_domain','confirmed',1.0,1,1);
    `);

    // Self artifact_ref is rejected by CHECK constraint.
    expect(() =>
      db.exec(
        "insert into artifact_links(id,source_artifact_id,target_artifact_id,link_kind,created_at,updated_at) values('l2','art1','art1','artifact_ref',1,1)",
      ),
    ).toThrow();

    // Deleting source artifact cascades artifact_links and artifact_entities.
    db.exec("delete from artifacts where id = 'art1'");
    expect(rows("select * from artifact_links")).toEqual([]);
    expect(rows("select * from artifact_entities")).toEqual([]);
    expect(rows("pragma foreign_key_check")).toEqual([]);
  } finally {
    closeDb(db);
  }
});
