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
const target = "0152_oauth_grants_disabled.sql";

it("adds nullable disabled_at to agent_grants and gateway_grants while preserving existing rows (#6135)", () => {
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
      "insert into users(id, email, name, role, created_at, status) values('u1', 'u1@example.com', 'U1', 'member', 1000, 'active')",
    );
    db.exec(
      "insert into agent_grants(grant_id, user_id, label, artifacts_connected) values('g-existing', 'u1', 'Work', 1)",
    );
    db.exec(
      "insert into gateway_grants(grant_id, user_id, first_seen_at, last_seen_at, revoked_at, client_name) values('gw-existing', 'u1', 1000, 2000, null, 'Claude')",
    );

    apply(target);

    expect(
      db
        .prepare(
          "select grant_id, disabled_at from agent_grants where grant_id = 'g-existing'",
        )
        .get(),
    ).toEqual({ grant_id: "g-existing", disabled_at: null });
    expect(
      db
        .prepare(
          "select grant_id, disabled_at from gateway_grants where grant_id = 'gw-existing'",
        )
        .get(),
    ).toEqual({ grant_id: "gw-existing", disabled_at: null });

    db.exec(
      "update agent_grants set disabled_at = 5000 where grant_id = 'g-existing'",
    );
    db.exec(
      "update gateway_grants set disabled_at = 6000 where grant_id = 'gw-existing'",
    );
    expect(
      db
        .prepare(
          "select disabled_at from agent_grants where grant_id = 'g-existing'",
        )
        .get(),
    ).toEqual({ disabled_at: 5000 });
    expect(
      db
        .prepare(
          "select disabled_at from gateway_grants where grant_id = 'gw-existing'",
        )
        .get(),
    ).toEqual({ disabled_at: 6000 });
  } finally {
    closeDb(db);
  }
});
