import {
  createExecutionContext,
  waitOnExecutionContext,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, expect, it, vi } from "vitest";
import { callerOf } from "../../src/auth/authz.js";
import { DIRECTORY_SYNC_CRON, scheduled } from "../../src/cron.js";
import type { Env } from "../../src/env.js";
import { type SharedEnv, withTenantEnv } from "../../src/multitenant/env.js";
import {
  purgeTenantRecall,
  reconcileTenantRecall,
} from "../../src/multitenant/index.js";
import { search } from "../../src/services/search.js";
import { getUser } from "../../src/services/users.js";
import { fakeAi, fakeVectorize } from "../recall-fakes.js";
import { tenant } from "./fixture.js";

afterEach(() => vi.restoreAllMocks());

/** Page and user IDs are the same in every workspace, on purpose. */
async function workspace(
  base: SharedEnv,
  id: string,
  body: string,
  flags = "search.semantic_library",
  vars: Record<string, string> = {},
) {
  const config = tenant(id);
  Object.assign(config.vars, { FLAG_OVERRIDES: flags, ...vars });
  const e = withTenantEnv(base, config);
  await e.DB.batch([
    e.DB.prepare(
      "insert into users(id,email,name,role,created_at) values('u',?,'Owner','owner',1)",
    ).bind(e.OWNER_EMAIL),
    e.DB.prepare(
      "insert into artifacts(id,owner_id,title,format,current_version,created_at,updated_at) values('page','u','Notes','markdown',1,1,1)",
    ),
    e.DB.prepare(
      "insert into versions(artifact_id,version,entry,manifest,created_by,created_at,text_indexed) values('page',1,'index.md','[]','u',1,1)",
    ),
    e.DB.prepare(
      "insert into artifact_search(rowid,artifact_id,title,body) select rowid,id,title,?1 from artifacts where id='page'",
    ).bind(body),
  ]);
  const caller = callerOf(await getUser(e, "u"));
  return { e, find: async (q: string) => (await search(e, caller, q)).items };
}
async function tick(e: Env) {
  const ctx = createExecutionContext();
  await scheduled({ cron: DIRECTORY_SYNC_CRON }, e, ctx);
  await waitOnExecutionContext(ctx);
}
function shared() {
  const ai = fakeAi();
  const index = fakeVectorize();
  return {
    ai,
    index,
    base: { ...env, AI: ai, RECALL_INDEX: index } as unknown as SharedEnv,
  };
}

it("keeps workspaces apart, and the purge of one leaves the other", async () => {
  const { base, index } = shared();
  const [a, b] = await Promise.all([
    workspace(base, "ilibrary000a", "saffron saffron saffron"),
    workspace(base, "ilibrary000b", "launch launch launch"),
  ]);
  await tick(a.e);
  await tick(b.e);
  // Library vectors stay in each workspace's database.
  expect(index.upserts).toEqual([]);
  expect(await a.find("spice paprika")).toMatchObject([
    { id: "page", matchKind: "semantic" },
  ]);
  expect(await b.find("spice paprika")).toEqual([]);
  expect(index.queries).toEqual([]);

  // What the former encoder left in the shared index goes with its workspace.
  for (const w of ["ilibrary000a", "ilibrary000b"]) {
    await index.upsert([{ id: `${w}:l:old`, values: [1], metadata: {} }]);
    await reconcileTenantRecall(base, w, [`${w}:l:old`]);
  }
  index.settleWrites();
  for (let i = 0; i < 4; i++) {
    if (await purgeTenantRecall(base, "ilibrary000a")) break;
    index.settleWrites();
  }
  expect([...index.store.keys()]).not.toContain("ilibrary000a:l:old");
  expect(
    await a.e.DB.prepare("select count(*) as n from recall_vectors").first("n"),
  ).toBe(0);
  await tick(a.e);
  expect(
    await a.e.DB.prepare("select count(*) as n from recall_vectors").first("n"),
  ).toBe(0);
  expect(await b.find("release shipping")).toMatchObject([{ id: "page" }]);
});

it("removes an orphan Library vector the platform's inventory names", async () => {
  const { base, index } = shared();
  const a = await workspace(base, "ilibrary000c", "saffron");
  const orphan = "ilibrary000c:l:orphan";
  await index.upsert([{ id: orphan, values: [1], metadata: {} }]);
  await reconcileTenantRecall(base, "ilibrary000c", [orphan]);
  index.settleWrites();
  await tick(a.e);
  index.settleWrites();
  await tick(a.e);
  expect(index.store.has(orphan)).toBe(false);
});

it("is off by default on hosted, and its quota is not Memory's", async () => {
  const { base, ai, index } = shared();
  const off = await workspace(base, "ilibrary000d", "saffron", "");
  await tick(off.e);
  expect(await off.find("spice paprika")).toEqual([]);
  expect([ai.calls, index.upserts, index.queries]).toEqual([[], [], []]);
  // Memory's daily limit of 0 turns Memory recall off, and only that.
  const on = await workspace(base, "ilibrary000e", "saffron", undefined, {
    RECALL_DAILY_LIMIT: "0",
  });
  await tick(on.e);
  expect(await on.find("spice paprika")).toHaveLength(1);
  const { results } = await on.e.DB.prepare(
    "select key from counters where key like 'lib:embed%' or key like 'recall:%' order by key",
  ).all();
  expect(results).toEqual([
    { key: "lib:embed:bulk" },
    { key: "lib:embed:docs" },
    { key: "lib:embed:queries" },
  ]);
});
