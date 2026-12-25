import { applyD1Migrations, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { D1Migration } from "@cloudflare/vitest-plugin";
import { expect, it } from "vitest";
import type { Env } from "../../src/env.js";
import { migrate } from "../../src/multitenant/database.js";
import { type SharedEnv, withTenantEnv } from "../../src/multitenant/env.js";
import migrations from "../../src/multitenant/migrations.gen.json";
import { tenant } from "./fixture.js";

const target = "0145_library_local_vectors.sql";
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
  const config = tenant("i5706upgrade");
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
  "adds empty vector columns and keeps the indexed row (hosted=%s)",
  async (hosted) => {
    const { e, upgrade } = await previousInstall(hosted);
    await e.DB.batch([
      e.DB.prepare(
        "insert into users(id,email,name,role,created_at) values('u5706','u5706@example.org','User','member',1)",
      ),
      e.DB.prepare(
        "insert into artifacts(id,owner_id,title,format,created_at,updated_at) values('a5706','u5706','Page','markdown',1,1)",
      ),
      e.DB.prepare(
        "insert into library_search_state(artifact_id,indexed_seq,active_id) values('a5706',1,'l:x')",
      ),
    ]);

    await upgrade();

    const read = () =>
      e.DB.prepare(
        "select active_id,indexed_seq,vector,vector_model,vector_dims from library_search_state",
      ).first();
    expect(await read()).toEqual({
      active_id: "l:x",
      indexed_seq: 1,
      vector: null,
      vector_model: null,
      vector_dims: null,
    });
    await e.DB.prepare(
      "update library_search_state set vector=?, vector_model='m', vector_dims=1",
    )
      .bind(new Float32Array([1]).buffer)
      .run();
    expect(await read()).toMatchObject({ vector: [0, 0, 128, 63] });
  },
);
