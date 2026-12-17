import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { closeDb } from "../../scripts/migration-seed.ts";
import {
  applyMigration,
  D1_MIGRATIONS,
} from "../../scripts/migration-timing.ts";

it("adds nullable system answer reservations without rewriting Phase 1 cards or receipts", () => {
  const db = new DatabaseSync(":memory:");
  try {
    const dir = join(__dirname, "../../migrations");
    const next = "0115_system_ask_reservations.sql";
    const apply = (name: string) =>
      applyMigration(db, name, readFileSync(join(dir, name), "utf8"));
    db.exec(D1_MIGRATIONS);
    for (const name of readdirSync(dir)
      .filter((n) => /^\d{4}_.*\.sql$/.test(n) && n < next)
      .sort())
      apply(name);
    db.exec("pragma foreign_keys=off");
    const insert = db.prepare(`insert into ask_effects
     (id,ask_ref,kind,actor_id,ask_artifact_id,confirm_option_id,payload_json,status,result_json,created_at)
     values (?,'artifact:page:thread:'||?,'signing_send_invites','owner','page','send','{"requestId":"req"}',?,?,1)`);
    insert.run("one", "first", "pending", null);
    insert.run(
      "two",
      "second",
      "committed",
      '{"optionId":"send","result":{"invitations":{"sent":1}}}',
    );
    const cards = () =>
      db
        .prepare("select rowid,* from ask_effects order by rowid")
        .all() as Record<string, unknown>[];
    const before = cards();
    apply(next);
    expect(cards()).toEqual(
      before.map((r) => ({ ...r, claim_token: null, claim_until: null })),
    );
    // An older worker can still write against the old column list.
    insert.run("three", "third", "pending", null);
    expect(cards()[2]).toMatchObject({
      claim_token: null,
      claim_until: null,
      status: "pending",
    });
  } finally {
    closeDb(db);
  }
});
