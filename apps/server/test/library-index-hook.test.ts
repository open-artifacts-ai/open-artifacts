import { env } from "cloudflare:workers";
import { TEST_HOOKS, TestLibraryIndexResultSchema } from "@oa/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import type { Env } from "../src/env.js";
import { runTestLibraryIndex } from "../src/page-reads/index.js";
import { LIBRARY_PAUSE_KEY } from "../src/services/library-search.js";
import {
  LIBRARY_ON,
  library,
  page,
  person,
  resetLibrary,
  searchPage,
  stateOf,
  type U,
  vectorCount,
  vectorsOf,
} from "./library-fakes.js";

const E = env as unknown as Env;
const app = createApp();
const HOOK_KEY = "k".repeat(48);
const passRl = {
  limit: async () => ({ success: true }),
} as unknown as RateLimit;

let author: U;

beforeEach(async () => {
  await resetLibrary();
  author = await person("lib-idx-hook");
});

afterEach(() => {
  vi.restoreAllMocks();
});

function hookEnv(over: Partial<Env> = {}) {
  const lib = library(LIBRARY_ON, {
    RL_ANON: passRl,
    RL_HOOKS: passRl,
    TEST_HOOKS: "1",
    TEST_HOOK_KEY: HOOK_KEY,
    TEST_DOMAIN: "bench.test",
    ...over,
  });
  return lib;
}

function callHook(
  testEnv: Env,
  opts: {
    body?: unknown;
    rawBody?: string | null;
    key?: string | null;
    method?: string;
  } = {},
) {
  const method = opts.method ?? "POST";
  const headers: Record<string, string> = {
    "cf-connecting-ip": "198.51.100.55",
  };
  if (opts.key !== null) {
    headers.authorization = `Bearer ${opts.key ?? HOOK_KEY}`;
  }
  let body: string | undefined;
  if (opts.rawBody !== undefined) {
    body = opts.rawBody ?? undefined;
  } else if (method !== "GET") {
    headers["content-type"] = "application/json";
    body = JSON.stringify(opts.body ?? {});
  }
  return app.request(
    `http://app.test${TEST_HOOKS.libraryIndex}`,
    { method, headers, body },
    testEnv,
    {
      waitUntil() {},
      passThroughOnException() {},
      props: {},
    } as unknown as ExecutionContext,
  );
}

describe("POST /__test/library-index (#5706)", () => {
  it("fails closed when TEST_HOOKS !== '1', TEST_HOOK_KEY is wrong, or search.semantic_library is off", async () => {
    const id = await page(author, {
      title: "Fail Closed Page",
      content: "saffron paprika cardamom",
      visibility: "private",
    });
    const { e, ai, index } = hookEnv();

    // TEST_HOOKS unset or "0" -> uniform 404, zero work.
    for (const val of [undefined, "0"]) {
      const r = await callHook({ ...e, TEST_HOOKS: val } as Env);
      expect(r.status).toBe(404);
      const j = (await r.json()) as { error?: { details?: unknown } };
      expect(j.error?.details).toBeUndefined();
    }

    // Wrong or missing TEST_HOOK_KEY -> uniform 404 (no refusal reason).
    for (const key of ["wrong-key", null]) {
      const r = await callHook(e, { key });
      expect(r.status).toBe(404);
      const j = (await r.json()) as { error?: { details?: unknown } };
      expect(j.error?.details).toBeUndefined();
    }

    // search.semantic_library off -> 404 refused, zero AI/index/state writes.
    const flagOff = await callHook({ ...e, FLAG_OVERRIDES: "" } as Env);
    expect(flagOff.status).toBe(404);

    // Missing AI binding -> 404 refused (RECALL_INDEX is not required for local Library vectors).
    const noAi = await callHook({ ...e, AI: undefined } as Env);
    expect(noAi.status).toBe(404);

    // Invalid body / method -> 404 refused.
    const badKey = await callHook(e, { body: { extra: true } });
    expect(badKey.status).toBe(404);
    const badType = await callHook(e, { body: { maxTicks: 1.5 } });
    expect(badType.status).toBe(404);
    const getRes = await callHook(e, { method: "GET" });
    expect(getRes.status).toBe(404);

    // Direct helper refuses when TEST_HOOKS is off.
    await expect(
      runTestLibraryIndex({ ...e, TEST_HOOKS: "0" } as Env),
    ).rejects.toThrow("Test hooks disabled");

    // Nothing touched in AI, recall index, or library_search_state.
    expect(ai.calls).toHaveLength(0);
    expect(index.store.size).toBe(0);
    expect(await stateOf(id)).toBeNull();
  });

  it("runs production indexLibrary(env), populates library_search_state, and enables semantic search", async () => {
    const id1 = await page(author, {
      title: "Paella Guide",
      content: "saffron saffron saffron",
      visibility: "private",
    });
    const id2 = await page(author, {
      title: "Harbour Notes",
      content: "anchor tide harbour",
      visibility: "team",
    });
    const { e, index } = hookEnv();

    // Empty body uses default maxTicks and drains cleanly.
    const res = await callHook(e, { rawBody: null });
    expect(res.status, await res.clone().text()).toBe(200);
    const out = TestLibraryIndexResultSchema.parse(await res.json());
    expect(out.ok).toBe(true);
    expect(out.ticks).toBe(1);
    expect(out.indexed).toBe(2);
    expect(out.deleted).toBe(0);
    expect(out.remaining).toBe(0);
    expect(out.durationMs).toBeGreaterThanOrEqual(0);

    // Both pages are now tracked in library_search_state and on the ledger.
    for (const id of [id1, id2]) {
      const st = await stateOf(id);
      expect(st?.active_id).toBeTruthy();
      expect(st?.indexed_seq).toBe(st?.source_seq);
      expect(await vectorsOf(id)).toEqual([st?.active_id]);
    }

    // Real semantic Library search now finds the indexed page by meaning.
    const hits = await searchPage(e, author, "golden spice dish");
    expect(hits.items.some((h) => h.id === id1)).toBe(true);

    // Audit row records the hook call without leaking page titles or IDs.
    const audit = await E.DB.prepare(
      "select detail from audit_events where action = 'test_hook.library_index' order by at desc limit 1",
    ).first<{ detail: string }>();
    expect(audit?.detail).toContain('"outcome":"ok"');
    expect(audit?.detail).not.toContain(id1);
    expect(audit?.detail).not.toContain("Paella");
  });

  it("runs without RECALL_INDEX when env.AI is bound", async () => {
    const id = await page(author, {
      title: "Local Only Page",
      content: "saffron paprika cardamom",
      visibility: "private",
    });
    const { e } = hookEnv({ RECALL_INDEX: undefined });
    const res = await callHook(e);
    expect(res.status, await res.clone().text()).toBe(200);
    const out = TestLibraryIndexResultSchema.parse(await res.json());
    expect(out.indexed).toBe(1);
    expect(out.remaining).toBe(0);
    const hits = await searchPage(e, author, "golden spice dish");
    expect(hits.items.some((h) => h.id === id)).toBe(true);
  });

  it("drains across multiple bounded ticks and clamps maxTicks", async () => {
    // 20 pages on Workers Free (1 batch = 16 pages/tick) requires 2 ticks to drain.
    const ids: string[] = [];
    for (let i = 0; i < 20; i++) {
      ids.push(
        await page(author, {
          title: `Doc ${i}`,
          content: `saffron topic number ${i}`,
          visibility: "private",
        }),
      );
    }
    const { e, index } = hookEnv({ PLAN: "free" });

    // maxTicks: 0 clamps to 1 -> indexes 16, leaves 4 remaining.
    const first = await callHook(e, { body: { maxTicks: 0 } });
    expect(first.status).toBe(200);
    const r1 = TestLibraryIndexResultSchema.parse(await first.json());
    expect(r1.ticks).toBe(1);
    expect(r1.indexed).toBe(16);
    expect(r1.deleted).toBe(0);
    expect(r1.remaining).toBe(4);

    // maxTicks: 999 clamps to 20 and stops immediately once remaining hits 0.
    const second = await callHook(e, { body: { maxTicks: 999 } });
    expect(second.status).toBe(200);
    const r2 = TestLibraryIndexResultSchema.parse(await second.json());
    expect(r2.ticks).toBe(1);
    expect(r2.indexed).toBe(4);
    expect(r2.deleted).toBe(0);
    expect(r2.remaining).toBe(0);

    expect(await vectorCount()).toBe(20);
    expect(index.upserts).toEqual([]);
    for (const id of ids) {
      const st = await stateOf(id);
      expect(st?.active_id).toBeTruthy();
      expect(st?.indexed_seq).toBe(st?.source_seq);
    }
  });

  it("drains all 20 pages in a single call across 2 ticks on free plan", async () => {
    for (let i = 0; i < 20; i++) {
      await page(author, {
        title: `Batch ${i}`,
        content: `paprika entry ${i}`,
        visibility: "private",
      });
    }
    const { e, index } = hookEnv({ PLAN: "free" });
    const res = await callHook(e, { body: { maxTicks: 5 } });
    expect(res.status).toBe(200);
    const out = TestLibraryIndexResultSchema.parse(await res.json());
    expect(out.ticks).toBe(2);
    expect(out.indexed).toBe(20);
    expect(out.deleted).toBe(0);
    expect(out.remaining).toBe(0);
    expect(await vectorCount()).toBe(20);
    expect(index.upserts).toEqual([]);
  });

  it("tracks deleted vectors when a page is removed and stops early when paused", async () => {
    const id = await page(author, {
      title: "Temporary Note",
      content: "saffron temporary note",
      visibility: "private",
    });
    const { e, index } = hookEnv();

    const idxRes = await callHook(e);
    expect(idxRes.status).toBe(200);
    expect(
      TestLibraryIndexResultSchema.parse(await idxRes.json()).indexed,
    ).toBe(1);
    expect(await vectorsOf(id)).toHaveLength(1);

    // Soft-delete triggers library_page_changed -> hook retires state + drains the removal queue.
    await E.DB.prepare("update artifacts set deleted_at = ?1 where id = ?2")
      .bind(Date.now(), id)
      .run();
    const delRes = await callHook(e);
    expect(delRes.status).toBe(200);
    const delOut = TestLibraryIndexResultSchema.parse(await delRes.json());
    expect(delOut.ticks).toBe(1);
    expect(delOut.indexed).toBe(0);
    expect(delOut.deleted).toBe(1);
    expect(delOut.remaining).toBe(0);
    expect((await stateOf(id))?.active_id).toBeNull();
    expect(await vectorsOf(id)).toHaveLength(0);

    // When Library indexing is paused, hook exits after 1 tick instead of spinning maxTicks.
    await page(author, {
      title: "Paused Page",
      content: "saffron paused page",
      visibility: "private",
    });
    await E.DB.prepare(
      "insert into settings(key, value) values(?1, ?2) on conflict(key) do update set value = excluded.value",
    )
      .bind(LIBRARY_PAUSE_KEY, String(Date.now() + 60_000))
      .run();
    const pausedRes = await callHook(e, { body: { maxTicks: 10 } });
    expect(pausedRes.status).toBe(200);
    const pausedOut = TestLibraryIndexResultSchema.parse(
      await pausedRes.json(),
    );
    expect(pausedOut.ticks).toBe(1);
    expect(pausedOut.indexed).toBe(0);
    expect(pausedOut.remaining).toBe(1);
  });
});
