import { applyD1Migrations, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { D1Migration } from "@cloudflare/vitest-plugin";
import type { Member } from "@oa/shared";
import { expect, it } from "vitest";
import type { Env } from "../../src/env.js";
import { migrate } from "../../src/multitenant/database.js";
import { type SharedEnv, withTenantEnv } from "../../src/multitenant/env.js";
import migrations from "../../src/multitenant/migrations.gen.json";
import {
  listMemoryProposals,
  reviewMemoryProposals,
  stageMemoryProposals,
} from "../../src/services/memory-proposals.js";
import { getUser } from "../../src/services/users.js";
import { tenant } from "./fixture.js";

const target = "0130_memory_proposals.sql";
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
  const config = tenant("i5643upgrade");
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
  "an upgraded install stages, lists and dismisses per member (hosted=%s)",
  async (hosted) => {
    const { e, upgrade } = await previousInstall(hosted);
    await e.DB.prepare(
      "insert into users(id,email,name,role,created_at) values('a','a@example.org','A','member',1),('b','b@example.org','B','member',1)",
    ).run();
    await upgrade();
    const a = (await getUser(e, "a")) as Member;
    const b = (await getUser(e, "b")) as Member;
    const draft = {
      title: "Prefers pnpm",
      summary: "Use pnpm",
      body: "Always use pnpm.",
      scope: "global" as const,
      cadence: "onDemand" as const,
    };
    const s = await stageMemoryProposals(e, a, [draft], { source: "agent" });
    expect(s).toMatchObject({ pending: 1, skipped: [] });
    // The same store, another member: nothing to see, nothing to decide.
    expect(await listMemoryProposals(e, "b")).toEqual({ batches: [] });
    await expect(
      reviewMemoryProposals(e, b, {
        action: "dismiss_all",
        batchId: s.batchId as string,
      }),
    ).rejects.toMatchObject({ code: "not_found" });
    expect(
      await reviewMemoryProposals(e, a, {
        action: "dismiss_all",
        batchId: s.batchId as string,
      }),
    ).toMatchObject({ results: [{ status: "dismissed" }], pending: 0 });
    expect(await listMemoryProposals(e, "a")).toEqual({ batches: [] });
  },
);
