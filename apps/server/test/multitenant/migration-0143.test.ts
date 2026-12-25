import { applyD1Migrations, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { D1Migration } from "@cloudflare/vitest-plugin";
import { expect, it } from "vitest";
import type { Env } from "../../src/env.js";
import { migrate } from "../../src/multitenant/database.js";
import { type SharedEnv, withTenantEnv } from "../../src/multitenant/env.js";
import migrations from "../../src/multitenant/migrations.gen.json";
import { tenant } from "./fixture.js";

const target = "0143_backfill_legacy_ask_effects.sql";
const bindings = env as unknown as SharedEnv & {
  DEDICATED: D1Database;
  TEST_MIGRATIONS: D1Migration[];
};

async function previousInstall(hosted: boolean) {
  if (!hosted) {
    const { DEDICATED: DB, TEST_MIGRATIONS: steps } = bindings;
    await applyD1Migrations(
      DB,
      steps.filter((m) => m.name < target),
    );
    return {
      e: { ...env, DB } as Env,
      upgrade: () =>
        applyD1Migrations(
          DB,
          steps.filter((m) => m.name <= target),
        ),
    };
  }
  const config = tenant("i4730upgrade");
  const db = bindings.WORKSPACE_DB.getByName(config.installId);
  await runInDurableObject(db, async (_, { storage }) => {
    await storage.deleteAll();
    migrate(
      storage,
      migrations.filter((m) => m.name < target),
    );
  });
  return {
    e: withTenantEnv(bindings, config),
    upgrade: () =>
      runInDurableObject(db, (_, { storage }) =>
        migrate(
          storage,
          migrations.filter((m) => m.name <= target),
        ),
      ),
  };
}

it.each([false, true])(
  "backfills legacy folder_move_confirms and memory_always_on_proposals into ask_effects on upgrade (hosted=%s)",
  async (hosted) => {
    const { e, upgrade } = await previousInstall(hosted);
    const db = e.DB;
    await db
      .prepare(
        "insert into users(id,email,name,role,created_at) values('u4730','u4730@example.org','User','member',1)",
      )
      .run();
    await db
      .prepare(
        "insert into artifacts(id,owner_id,space_id,title,format,visibility,created_at,updated_at) values('a4730','u4730','u4730','Page','html','private',1,1)",
      )
      .run();
    await db
      .prepare(
        `insert into folder_move_confirms
          (id,comment_id,ask_artifact_id,thread_id,actor_id,action,item_id,confirm_token,preview_body,preview_question,created_at,expires_at)
         values('f4730','cf4730','a4730','tf4730','u4730','artifact.move_folder','a4730','tok','body','Move?',10,20)`,
      )
      .run();
    await db
      .prepare(
        `insert into memory_always_on_proposals
          (id,user_id,artifact_id,version,title,ask_artifact_id,thread_id,comment_id,created_at)
         values('m4730','u4730','a4730',1,'Rule','a4730','tm4730','cm4730',11)`,
      )
      .run();

    await upgrade();

    const migrated = await db
      .prepare(
        "select id, ask_ref, kind, status from ask_effects where id in ('f4730', 'm4730') order by id",
      )
      .all();
    expect(migrated.results).toEqual([
      {
        id: "f4730",
        ask_ref: "artifact:a4730:tf4730:cf4730",
        kind: "folder_move",
        status: "pending",
      },
      {
        id: "m4730",
        ask_ref: "artifact:a4730:tm4730:cm4730",
        kind: "memory_always_on",
        status: "pending",
      },
    ]);
  },
);
