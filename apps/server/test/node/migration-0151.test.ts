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
const target = "0151_user_onboarding.sql";

it("creates user_onboarding with canonical enum CHECK constraints and cascade delete (#6109)", () => {
  const db = new DatabaseSync(":memory:");
  const apply = (file: string) =>
    applyMigration(db, file, readFileSync(join(directory, file), "utf8"));
  try {
    db.exec(D1_MIGRATIONS);
    db.exec("PRAGMA foreign_keys = ON;");
    for (const file of readdirSync(directory)
      .filter((f) => /^\d{4}_.*\.sql$/.test(f) && f < target)
      .sort())
      apply(file);

    db.exec(
      "insert into users(id,email,name,role,created_at) values('u1','u1@example.org','U1','owner',1),('u2','u2@example.org','U2','member',1)",
    );

    apply(target);

    db.exec(
      "insert into user_onboarding(user_id, role, use_case, company_size, updated_at) values('u1', 'engineering', 'team_docs', '11_50', 100)",
    );
    const row = db
      .prepare(
        "select user_id, role, use_case, company_size, current_step, completed_steps_json, starter_artifact_id, bg_memory_opt_in, completed_at, dismissed_at, updated_at from user_onboarding where user_id = 'u1'",
      )
      .get();
    expect(row).toEqual({
      user_id: "u1",
      role: "engineering",
      use_case: "team_docs",
      company_size: "11_50",
      current_step: 1,
      completed_steps_json: "[]",
      starter_artifact_id: null,
      bg_memory_opt_in: 0,
      completed_at: null,
      dismissed_at: null,
      updated_at: 100,
    });

    // Reject invalid canonical enum values and out-of-range steps.
    expect(() =>
      db.exec(
        "insert into user_onboarding(user_id, role, updated_at) values('u2', 'unknown_role', 100)",
      ),
    ).toThrow(/CHECK constraint failed/);
    expect(() =>
      db.exec(
        "insert into user_onboarding(user_id, use_case, updated_at) values('u2', 'invalid_uc', 100)",
      ),
    ).toThrow(/CHECK constraint failed/);
    expect(() =>
      db.exec(
        "insert into user_onboarding(user_id, company_size, updated_at) values('u2', '500_plus', 100)",
      ),
    ).toThrow(/CHECK constraint failed/);
    expect(() =>
      db.exec(
        "insert into user_onboarding(user_id, current_step, updated_at) values('u2', 6, 100)",
      ),
    ).toThrow(/CHECK constraint failed/);
    expect(() =>
      db.exec(
        "insert into user_onboarding(user_id, bg_memory_opt_in, updated_at) values('u2', 2, 100)",
      ),
    ).toThrow(/CHECK constraint failed/);

    // Deleting a user cascades to user_onboarding.
    db.exec("delete from users where id = 'u1'");
    const afterDelete = db
      .prepare("select count(*) as n from user_onboarding where user_id = 'u1'")
      .get() as { n: number };
    expect(afterDelete.n).toBe(0);
  } finally {
    closeDb(db);
  }
});
