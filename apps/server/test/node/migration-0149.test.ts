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
const target = "0149_gateway_grants_client_name.sql";

it("adds nullable client_name to gateway_grants and preserves existing rows (cloud#869)", () => {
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
      "insert into gateway_grants(grant_id, user_id, first_seen_at, last_seen_at, revoked_at) values('gw-existing', 'u1', 1000, 2000, null)",
    );

    apply(target);

    const row = db
      .prepare(
        "select grant_id, user_id, first_seen_at, last_seen_at, revoked_at, client_name from gateway_grants where grant_id = 'gw-existing'",
      )
      .get();
    expect(row).toEqual({
      grant_id: "gw-existing",
      user_id: "u1",
      first_seen_at: 1000,
      last_seen_at: 2000,
      revoked_at: null,
      client_name: null,
    });
    db.exec(
      "insert into gateway_grants(grant_id, user_id, first_seen_at, last_seen_at, revoked_at, client_name) values('gw-named', 'u1', 3000, 4000, null, 'Claude Desktop')",
    );
    expect(
      db
        .prepare(
          "select client_name from gateway_grants where grant_id = 'gw-named'",
        )
        .get(),
    ).toEqual({ client_name: "Claude Desktop" });
  } finally {
    closeDb(db);
  }
});
