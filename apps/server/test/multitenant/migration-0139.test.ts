import { applyD1Migrations, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { D1Migration } from "@cloudflare/vitest-plugin";
import { expect, it } from "vitest";
import type { Env } from "../../src/env.js";
import { migrate } from "../../src/multitenant/database.js";
import { type SharedEnv, withTenantEnv } from "../../src/multitenant/env.js";
import migrations from "../../src/multitenant/migrations.gen.json";
import { tenant } from "./fixture.js";

const target = "0139_drop_artifacts_chat_columns.sql";
const DROPPED = ["chat", "chat_agent", "chat_agent_name"] as const;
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
  const config = tenant("i5679upgrade");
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
  "drops only artifacts chat columns and preserves rows, rowids and FTS on upgrade (hosted=%s)",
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
        "insert into artifact_search(rowid,artifact_id,title,description,body) select rowid, id, title, '', 'migrationterm' from artifacts where id = 'page1'",
      )
      .run();

    const before = (await db
      .prepare("select rowid, * from artifacts where id = 'page1'")
      .first()) as Record<string, unknown>;
    expect(before.chat).toBe(1);
    expect(before.chat_agent).toBe("role:deck");
    expect(before.chat_agent_name).toBe("Deck");

    const expected = { ...before };
    for (const col of DROPPED) delete expected[col];

    const beforeMatches = (
      await db
        .prepare(
          "select rowid, artifact_id from artifact_search where artifact_search match 'migrationterm'",
        )
        .all()
    ).results;
    expect(beforeMatches).toHaveLength(1);

    await upgrade();

    const cols = (
      (await db.prepare("pragma table_info(artifacts)").all()).results as {
        name: string;
      }[]
    ).map((r) => r.name);
    for (const col of DROPPED) expect(cols).not.toContain(col);

    const after = await db
      .prepare("select rowid, * from artifacts where id = 'page1'")
      .first();
    expect(after).toEqual(expected);

    const afterMatches = (
      await db
        .prepare(
          "select rowid, artifact_id from artifact_search where artifact_search match 'migrationterm'",
        )
        .all()
    ).results;
    expect(afterMatches).toEqual(beforeMatches);
  },
);
