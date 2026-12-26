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
const target = "0147_chrome_extension_prefs.sql";

it("adds the empty chrome_extension_prefs table and changes no row (#6011)", () => {
  const db = new DatabaseSync(":memory:");
  const apply = (file: string) =>
    applyMigration(db, file, readFileSync(join(directory, file), "utf8"));
  try {
    db.exec(D1_MIGRATIONS);
    for (const file of readdirSync(directory)
      .filter((f) => /^\d{4}_.*\.sql$/.test(f) && f < target)
      .sort())
      apply(file);
    db.exec(
      "insert into users(id,email,name,role,created_at) values('u','u@example.org','U','member',1)",
    );
    const before = db.prepare("select * from users").all();

    apply(target);

    expect(db.prepare("select * from users").all()).toEqual(before);
    expect(
      db.prepare("select count(*) as n from chrome_extension_prefs").get(),
    ).toEqual({ n: 0 });
  } finally {
    closeDb(db);
  }
});
