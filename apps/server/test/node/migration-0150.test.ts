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
const target = "0150_assistant_personalization.sql";

it("adds personalization columns and case-insensitive unique handle index to assistant_prefs (#6108)", () => {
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
      "insert into users(id,email,name,role,created_at) values('u1','u1@example.org','U1','member',1),('u2','u2@example.org','U2','member',1)",
    );
    db.exec(
      "insert into assistant_prefs(user_id,model,custom_instructions,updated_at) values('u1','deepseek-v4.1-flash','Be brief.',100),('u2',null,'',200)",
    );

    apply(target);

    const rows = db
      .prepare(
        "select user_id, model, custom_instructions, handle, handle_lower, avatar_kind, avatar_key, avatar_type, avatar_animal, avatar_color, avatar_version from assistant_prefs order by user_id",
      )
      .all();
    expect(rows).toEqual([
      {
        user_id: "u1",
        model: "deepseek-v4.1-flash",
        custom_instructions: "Be brief.",
        handle: null,
        handle_lower: null,
        avatar_kind: "default",
        avatar_key: null,
        avatar_type: null,
        avatar_animal: null,
        avatar_color: null,
        avatar_version: 0,
      },
      {
        user_id: "u2",
        model: null,
        custom_instructions: "",
        handle: null,
        handle_lower: null,
        avatar_kind: "default",
        avatar_key: null,
        avatar_type: null,
        avatar_animal: null,
        avatar_color: null,
        avatar_version: 0,
      },
    ]);

    // Case-insensitive unique index allows multiple NULLs (verified above) and enforces uniqueness on non-NULL handle_lower.
    db.exec(
      "update assistant_prefs set handle = 'Jarvis', handle_lower = 'jarvis' where user_id = 'u1'",
    );
    expect(() =>
      db.exec(
        "update assistant_prefs set handle = 'JARVIS', handle_lower = 'jarvis' where user_id = 'u2'",
      ),
    ).toThrow(/UNIQUE constraint failed/);

    // Workspace bus role index tables exist and enforce primary key + lowercase lookup index.
    db.exec(
      "insert into workspace_bus_roles(user_id,role_id,role_name,role_name_lower,updated_at) values('u1','r1','Design','design',100)",
    );
    db.exec(
      "insert into workspace_bus_role_sync(user_id,synced_at) values('u1',100)",
    );
    const roleRow = db
      .prepare(
        "select user_id, role_id, role_name, role_name_lower from workspace_bus_roles where role_name_lower = 'design'",
      )
      .get();
    expect(roleRow).toEqual({
      user_id: "u1",
      role_id: "r1",
      role_name: "Design",
      role_name_lower: "design",
    });
  } finally {
    closeDb(db);
  }
});
