import { applyD1Migrations, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { D1Migration } from "@cloudflare/vitest-plugin";
import { expect, it } from "vitest";
import type { Env } from "../../src/env.js";
import { migrate } from "../../src/multitenant/database.js";
import { type SharedEnv, withTenantEnv } from "../../src/multitenant/env.js";
import migrations from "../../src/multitenant/migrations.gen.json";
import { tenant } from "./fixture.js";

const target = "0129_drop_assistant_watches.sql";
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
  const config = tenant("i5625upgrade");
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
  "drops assistant watch tables and sweeps assistant_watch ask_effects on upgrade (hosted=%s)",
  async (hosted) => {
    const { e, upgrade } = await previousInstall(hosted);
    const db = e.DB;
    await db
      .prepare(
        "insert into users(id,email,name,role,created_at) values('owner','test@example.org','User','member',1)",
      )
      .run();
    await db
      .prepare(
        "insert into artifacts(id,owner_id,title,format,created_at,updated_at) values('page1','owner','Page','markdown',1,1)",
      )
      .run();
    await db
      .prepare(
        `insert into assistant_watches(
          id,owner,operation,destination,thread,request,source,event,created,expires,cap
        ) values('w1','owner','op1','page1','t1','req1','page1','version',1,3600001,100)`,
      )
      .run();
    await db
      .prepare(
        "insert into assistant_watch_events(watch,delivery,occurred) values('w1','d1',2)",
      )
      .run();
    await db
      .prepare(
        `insert into ask_effects(
          id,ask_ref,kind,actor_id,ask_artifact_id,target_artifact_id,
          confirm_option_id,cancel_option_id,require_unedited,payload_json,status,created_at
        ) values('ef_watch','sys:w1','assistant_watch','owner','page1','page1','ok','no',1,'{}','pending',1)`,
      )
      .run();
    await db
      .prepare(
        `insert into ask_effects(
          id,ask_ref,kind,actor_id,ask_artifact_id,target_artifact_id,
          confirm_option_id,cancel_option_id,require_unedited,payload_json,status,created_at
        ) values('ef_keep','sys:m1','assistant_memory_forget','owner','page1','page1','ok','no',1,'{}','pending',2)`,
      )
      .run();

    await upgrade();

    const watchObjects = await db
      .prepare(
        "select name from sqlite_master where tbl_name in ('assistant_watches','assistant_watch_events')",
      )
      .all();
    expect(watchObjects.results).toEqual([]);

    const effects = await db
      .prepare("select id, kind from ask_effects order by id")
      .all();
    expect(effects.results).toEqual([
      { id: "ef_keep", kind: "assistant_memory_forget" },
    ]);
  },
);
