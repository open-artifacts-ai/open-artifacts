import { applyD1Migrations, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { D1Migration } from "@cloudflare/vitest-plugin";
import { expect, it } from "vitest";
import type { Env } from "../../src/env.js";
import { migrate } from "../../src/multitenant/database.js";
import { type SharedEnv, withTenantEnv } from "../../src/multitenant/env.js";
import migrations from "../../src/multitenant/migrations.gen.json";
import { tenant } from "./fixture.js";

const target = "0131_drop_page_chat.sql";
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
  const config = tenant("i4651upgrade");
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
  "drops only Page Chat on upgrade (hosted=%s)",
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
        "insert into artifacts(id,owner_id,title,format,created_at,updated_at,chat,chat_agent,chat_agent_name) values('page1','owner','Page','markdown',1,1,1,'role:deck','Deck')",
      )
      .run();
    await db
      .prepare(
        "insert into chat_messages(id,artifact_id,seq,author_kind,author_name,text,created_at) values('msg1','page1',1,'user','User','Message',1)",
      )
      .run();
    await db
      .prepare(
        "insert into chat_pictures(id,artifact_id,user_id,type,r2_key,bytes,created_at) values('pic1','page1','owner','image/png','key1',1,1)",
      )
      .run();
    const page = () => db.prepare("select * from artifacts").first();
    const {
      chat: _chat,
      chat_agent: _agent,
      chat_agent_name: _agentName,
      ...kept
    } = (await page()) as Record<string, unknown>;

    await upgrade();

    const objects = await db
      .prepare(
        "select name from sqlite_master where tbl_name in ('chat_messages','chat_pictures')",
      )
      .all();
    expect(objects.results).toEqual([]);
    expect(await page()).toEqual(kept);
  },
);
