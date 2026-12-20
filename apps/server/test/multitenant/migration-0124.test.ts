import { applyD1Migrations, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { D1Migration } from "@cloudflare/vitest-plugin";
import { expect, it } from "vitest";
import {
  claimWatchEvent,
  enqueueWatchEvent,
  insertWatch,
} from "../../src/ai/watch-store.js";
import type { Env } from "../../src/env.js";
import { migrate } from "../../src/multitenant/database.js";
import { type SharedEnv, withTenantEnv } from "../../src/multitenant/env.js";
import migrations from "../../src/multitenant/migrations.gen.json";

import { tenant } from "./fixture.js";

const target = "0124_assistant_watches.sql";
const bindings = env as unknown as SharedEnv & {
  DEDICATED: D1Database;
  TEST_MIGRATIONS: D1Migration[];
};

// Stop the actual D1 and hosted SQLite migrators one release before #5368.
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
  const config = tenant("i5368upgrade");
  const db = bindings.WORKSPACE_DB.getByName(config.installId);
  await runInDurableObject(db, async (_, { storage }) => {
    // The test object's constructor installs the latest schema automatically.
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
  "preserves existing users without auto-subscribing anyone (hosted=%s)",
  async (hosted) => {
    const { e, upgrade } = await previousInstall(hosted);
    const db = e.DB;
    await db
      .prepare(
        "insert into users(id,email,name,role,created_at) values('owner','test@example.org','User','member',1)",
      )
      .run();
    const before = await db
      .prepare("select * from users where id='owner'")
      .first();
    await upgrade();
    expect(
      await db.prepare("select * from users where id='owner'").first(),
    ).toEqual(before);
    expect(
      await db
        .prepare("select count(*) as n from assistant_watches")
        .first("n"),
    ).toBe(0);
    const { id } = await insertWatch(
      db,
      "owner",
      {
        operation: "save",
        destination: "page",
        request: "question",
        thread: "review",
        source: "page",
        event: "comment",
        hours: 1,
        credits: 1,
      },
      1,
    );
    expect(await enqueueWatchEvent(db, id, "comment", 2, 3)).toBe(true);
    expect(await claimWatchEvent(db, id, 100, 4)).toMatchObject({
      running: "comment",
      reserved: 100,
    });
    expect(await claimWatchEvent(db, id, 100, 4)).toBeNull();
  },
);
