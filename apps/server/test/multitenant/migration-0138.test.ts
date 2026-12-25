import { applyD1Migrations, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { D1Migration } from "@cloudflare/vitest-plugin";
import { expect, it } from "vitest";
import type { Env } from "../../src/env.js";
import { migrate } from "../../src/multitenant/database.js";
import { type SharedEnv, withTenantEnv } from "../../src/multitenant/env.js";
import migrations from "../../src/multitenant/migrations.gen.json";
import { tenant } from "./fixture.js";

const target = "0138_drop_bus_send_keys.sql";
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
  const config = tenant("i5795upgrade");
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
  "drops bus_send_keys without affecting users or bus_machines on upgrade (hosted=%s)",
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
        "insert into bus_machines(id,user_id,token_hash,label,created_at) values('m1','owner','th1','Laptop',1)",
      )
      .run();
    await db
      .prepare(
        "insert into bus_send_keys(user_id,name,token_hash,epoch,machine_id,agent_id,namespace,agent_name,created_at) values('owner','alert-0','sk1',0,'m1','a1','releases','Manager',1)",
      )
      .run();

    const beforeUsers = await db
      .prepare("select * from users order by id")
      .all();
    const beforeMachines = await db
      .prepare("select * from bus_machines order by id")
      .all();

    await upgrade();

    const objects = await db
      .prepare(
        "select name from sqlite_master where tbl_name = 'bus_send_keys' or name in ('bus_send_keys', 'bus_send_keys_token_hash_unique')",
      )
      .all();
    expect(objects.results).toEqual([]);
    expect(
      (await db.prepare("select * from users order by id").all()).results,
    ).toEqual(beforeUsers.results);
    expect(
      (await db.prepare("select * from bus_machines order by id").all())
        .results,
    ).toEqual(beforeMachines.results);
  },
);
