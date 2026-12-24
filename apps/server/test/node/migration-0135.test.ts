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
const target = "0135_capture_email.sql";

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
  "0135 starts empty and changes no existing row or definition (seed=%s)",
  (seed) => {
    const { db, rows, apply } = migrated(seed);
    const before = () =>
      rows(
        "select type,name,sql from sqlite_master where name not like 'email_capture_%' and tbl_name not like 'email_capture_%' order by type,name",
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
      expect(rows("select * from email_capture_addresses")).toEqual([]);
      expect(rows("pragma foreign_key_check")).toEqual([]);
    } finally {
      closeDb(db);
    }
  },
);

it("0135 enforces unique token, policy enum, enabled check, and cascade delete", () => {
  const { db, rows, apply } = migrated(0);
  try {
    apply();
    db.exec(
      `insert into users(id,email,name,role,created_at) values
         ('u1','u1@example.org','U1','member',1),
         ('u2','u2@example.org','U2','member',1)`,
    );
    db.exec(
      `insert into email_capture_addresses
         (user_id,local_part_token,enabled,sender_policy,created_at,rotated_at,updated_at)
       values ('u1','aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',1,'own_email_only',1,1,1)`,
    );
    // Duplicate token refused
    expect(() =>
      db.exec(
        `insert into email_capture_addresses
           (user_id,local_part_token,enabled,sender_policy,created_at,rotated_at,updated_at)
         values ('u2','aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',1,'own_email_only',1,1,1)`,
      ),
    ).toThrow();
    // Invalid sender_policy refused
    expect(() =>
      db.exec(
        `insert into email_capture_addresses
           (user_id,local_part_token,enabled,sender_policy,created_at,rotated_at,updated_at)
         values ('u2','bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',1,'anyone',1,1,1)`,
      ),
    ).toThrow();
    // Invalid enabled refused
    expect(() =>
      db.exec(
        `insert into email_capture_addresses
           (user_id,local_part_token,enabled,sender_policy,created_at,rotated_at,updated_at)
         values ('u2','bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',2,'any_verified',1,1,1)`,
      ),
    ).toThrow();
    // Cascade delete removes row with user
    db.exec("delete from users where id = 'u1'");
    expect(rows("select * from email_capture_addresses")).toEqual([]);
  } finally {
    closeDb(db);
  }
});
