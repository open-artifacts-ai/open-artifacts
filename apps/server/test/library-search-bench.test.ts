import { env } from "cloudflare:workers";
import { TEST_HOOKS } from "@oa/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { callerOf } from "../src/auth/authz.js";
import { createPat } from "../src/auth/pat.js";
import type { Env } from "../src/env.js";
import {
  runLibraryBenchMatrix,
  runLibraryBenchQuery,
} from "../src/page-reads/index.js";
import { LIBRARY_DEADLINE_MS } from "../src/services/library-search.js";
import {
  BGE_SMALL_EN_ADAPTER,
  EMBEDDING_GEMMA_2_ADAPTER,
  packFloat32Matrix,
} from "../src/services/library-search-adapters.js";
import { deleteShare, putShare } from "../src/services/shares.js";
import { deferred, login } from "./helpers.js";
import {
  counter,
  indexLibrary,
  LIBRARY_ON,
  page,
  person,
  resetLibrary,
  stateOf,
  toLegacy,
  type U,
} from "./library-fakes.js";
import { embedText, fakeVectorize } from "./recall-fakes.js";

const E = env as unknown as Env;
const app = createApp();
const HOOK_KEY = "k".repeat(48);

let owner: U;
let reader: U;
let outsider: U;

beforeEach(async () => {
  await resetLibrary();
  owner = await person("bench-owner");
  reader = await person("bench-reader");
  outsider = await person("bench-outsider");
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function bgeVector(text: string): number[] {
  const base = embedText(text);
  const v = new Array<number>(BGE_SMALL_EN_ADAPTER.dimensions).fill(0);
  for (let i = 0; i < base.length; i++) v[i] = base[i] as number;
  return v;
}

function benchAi() {
  const calls: { model: string; input: string[]; dimensions: number }[] = [];
  let holdNext: { entered: () => void; release: Promise<void> } | null = null;
  let failWith: Error | null = null;
  return {
    calls,
    setHold(h: typeof holdNext) {
      holdNext = h;
    },
    setFail(e: Error | null) {
      failWith = e;
    },
    async run(
      model: string,
      body: { input?: string[]; dimensions?: number; text?: string[] },
    ) {
      const texts = body.input ?? body.text ?? [];
      calls.push({
        model,
        input: texts,
        dimensions: body.dimensions ?? BGE_SMALL_EN_ADAPTER.dimensions,
      });
      if (holdNext) {
        const h = holdNext;
        holdNext = null;
        h.entered();
        await h.release;
      }
      if (failWith) throw failWith;
      if (model === EMBEDDING_GEMMA_2_ADAPTER.model) {
        return {
          data: texts.map((t) => ({ embedding: embedText(t) })),
        };
      }
      if (model === BGE_SMALL_EN_ADAPTER.model) {
        return {
          data: texts.map((t) => bgeVector(t)),
        };
      }
      throw new Error(`unexpected model ${model}`);
    },
  };
}

async function seedDualBench(flags = LIBRARY_ON) {
  const ai = benchAi();
  const currentIndex = fakeVectorize();
  const bgeIndex = fakeVectorize();
  const e = {
    ...(env as unknown as Env),
    PLAN: "paid",
    FLAG_OVERRIDES: flags,
    AI: ai,
    RECALL_INDEX: currentIndex,
    LIBRARY_BENCH_INDEX: bgeIndex,
  } as unknown as Env;

  const recipe = await page(owner, {
    title: "Paella Notes",
    content: "saffron saffron saffron",
    visibility: "private",
  });
  const decoy = await page(owner, {
    title: "Harbour Guide",
    content: "anchor tide harbour sail",
    visibility: "team",
  });
  const shared = await page(owner, {
    title: "Spice Pantry",
    content: "paprika paprika saffron",
    visibility: "private",
  });
  await putShare(e, owner.member, shared, {
    email: reader.member.email,
    role: "viewer",
  });

  await indexLibrary(e);
  // The benchmark's "current" paths read the former encoder's vectors.
  const [recipeVid, decoyVid, sharedVid] = await toLegacy(
    currentIndex,
    recipe,
    decoy,
    shared,
  );

  // Reuse identical float32 document vectors in both stores per encoder.
  const currentRows =
    recipeVid && decoyVid && sharedVid
      ? [
          {
            vectorId: recipeVid,
            artifactId: recipe,
            values: currentIndex.store.get(recipeVid)?.values ?? [],
          },
          {
            vectorId: decoyVid,
            artifactId: decoy,
            values: currentIndex.store.get(decoyVid)?.values ?? [],
          },
          {
            vectorId: sharedVid,
            artifactId: shared,
            values: currentIndex.store.get(sharedVid)?.values ?? [],
          },
        ]
      : [];
  const currentMatrix = packFloat32Matrix(
    EMBEDDING_GEMMA_2_ADAPTER.generation,
    EMBEDDING_GEMMA_2_ADAPTER.dimensions,
    currentRows,
  );

  const bgeRows = [
    {
      vectorId: `b:${recipe}`,
      artifactId: recipe,
      values: bgeVector("Paella Notes saffron saffron saffron"),
    },
    {
      vectorId: `b:${decoy}`,
      artifactId: decoy,
      values: bgeVector("Harbour Guide anchor tide harbour sail"),
    },
    {
      vectorId: `b:${shared}`,
      artifactId: shared,
      values: bgeVector("Spice Pantry paprika paprika saffron"),
    },
  ];
  const bgeMatrix = packFloat32Matrix(
    BGE_SMALL_EN_ADAPTER.generation,
    BGE_SMALL_EN_ADAPTER.dimensions,
    bgeRows,
  );
  await bgeIndex.upsert(
    bgeRows.map((r) => ({
      id: r.vectorId,
      values: r.values,
      metadata: {
        s: BGE_SMALL_EN_ADAPTER.source,
        a: r.artifactId,
        t: 1,
        v: 1,
      },
    })),
  );
  const bgeMap = new Map(bgeRows.map((r) => [r.vectorId, r.artifactId]));
  ai.calls.length = 0;

  return {
    e,
    ai,
    currentIndex,
    bgeIndex,
    recipe,
    decoy,
    shared,
    vectors: {
      current: currentMatrix,
      bge_small: bgeMatrix,
      bgeSmallVectorToArtifact: bgeMap,
    },
  };
}

describe("4-path semantic Library search benchmark (#5705/#5706)", () => {
  it("fails closed when search.semantic_library is off (zero AI or index calls)", async () => {
    const { e, ai, currentIndex, bgeIndex, vectors } = await seedDualBench("");
    const res = await runLibraryBenchQuery(e, callerOf(owner.member), {
      pathId: "bge_small_local",
      q: "spice paprika",
      vectors,
    });
    expect(res).toBeNull();
    expect(ai.calls).toEqual([]);
    expect(currentIndex.queries).toEqual([]);
    expect(bgeIndex.queries).toEqual([]);
  });

  it("runs all 4 paths with separate indexes, cache disabled, and single responses", async () => {
    const { e, ai, currentIndex, bgeIndex, recipe, shared, vectors } =
      await seedDualBench();
    const matrix = await runLibraryBenchMatrix(e, callerOf(owner.member), {
      queries: [
        {
          queryId: "q1",
          q: "spice paprika",
          visibilityTier: "full",
          language: "en",
          queryType: "paraphrase",
          relevantIds: [recipe, shared],
        },
        {
          queryId: "q2",
          q: "où est le safran",
          visibilityTier: "full",
          language: "multilingual",
          queryType: "nl",
          relevantIds: [recipe, shared],
        },
      ],
      vectors,
      seed: 123,
    });
    expect(matrix).not.toBeNull();
    expect(matrix!.report.queryCacheEnabled).toBe(false);
    expect(matrix!.trials).toHaveLength(8);
    expect(matrix!.executionOrder).toHaveLength(8);
    for (const p of [
      "current_shared",
      "current_local",
      "bge_small_shared",
      "bge_small_local",
    ] as const) {
      expect(matrix!.report.paths[p].trials).toBe(2);
      expect(matrix!.report.paths[p].delivered.recall10).toBeGreaterThan(0);
    }
    expect(currentIndex.queries.every((q) => q.filter?.s === "lib")).toBe(true);
    expect(bgeIndex.queries.every((q) => q.filter?.s === "lib_bge_small")).toBe(
      true,
    );
    // Repeat query must NOT be served from cache: 2 queries x 4 paths = 8 live embeds.
    expect(ai.calls).toHaveLength(8);
    // Memory counters remain completely untouched.
    expect(await counter("recall:embeddings")).toBe(0);
  });

  it("enforces live ACL filtering before local ranking and never leaks private pages", async () => {
    const { e, recipe, shared, vectors } = await seedDualBench();
    for (const pathId of [
      "current_shared",
      "current_local",
      "bge_small_shared",
      "bge_small_local",
    ] as const) {
      const res = await runLibraryBenchQuery(e, callerOf(reader.member), {
        pathId,
        q: "spice paprika",
        vectors,
      });
      expect(res).not.toBeNull();
      const ids = res!.items.map((i) => i.id);
      expect(ids).toContain(shared);
      expect(ids).not.toContain(recipe);
    }

    // Revoke share mid-flight -> stillReadable() drops it even after ranking.
    const ai = benchAi();
    const entered = deferred<void>();
    const release = deferred<void>();
    ai.setHold({ entered: () => entered.resolve(), release: release.promise });
    const e2 = { ...e, AI: ai } as unknown as Env;
    const p = runLibraryBenchQuery(e2, callerOf(reader.member), {
      pathId: "bge_small_local",
      q: "spice paprika",
      vectors,
    });
    await entered.promise;
    await deleteShare(e2, owner.member, shared, reader.member.email);
    release.resolve();
    const revoked = await p;
    expect(revoked!.items.map((i) => i.id)).not.toContain(shared);
  });

  it("refuses revoked PAT credentials on stillReadable() after lookup", async () => {
    const { e, shared, vectors } = await seedDualBench();
    const pat = await createPat(e, reader.member.id, "bench-pat");
    const res = await runLibraryBenchQuery(e, callerOf(reader.member), {
      pathId: "current_local",
      q: "spice paprika",
      vectors,
      credential: { kind: "rest_pat", tokenId: pat.id },
    });
    expect(res!.items.map((i) => i.id)).toContain(shared);

    await E.DB.prepare("update tokens set revoked_at = 1 where id = ?1")
      .bind(pat.id)
      .run();
    await expect(
      runLibraryBenchQuery(e, callerOf(reader.member), {
        pathId: "current_local",
        q: "spice paprika",
        vectors,
        credential: { kind: "rest_pat", tokenId: pat.id },
      }),
    ).rejects.toThrow("Login required");
  });

  it("enforces the unchanged 350 ms deadline and handles late resolve/reject safely", async () => {
    vi.useFakeTimers();
    const { e, ai, vectors } = await seedDualBench();

    for (const rejectLate of [false, true]) {
      const entered = deferred<void>();
      const release = deferred<void>();
      ai.setHold({
        entered: () => entered.resolve(),
        release: release.promise,
      });
      ai.setFail(rejectLate ? new Error("late_boom") : null);

      const p = runLibraryBenchQuery(e, callerOf(owner.member), {
        pathId: "current_local",
        q: "spice paprika",
        vectors,
      });
      await entered.promise;
      await vi.advanceTimersByTimeAsync(LIBRARY_DEADLINE_MS + 1);
      const out = await p;
      expect(out!.timing.outcome).toBe("timeout");
      expect(out!.timing.fallback).toBe(true);
      expect(out!.timing.interrupted).toBe(true);
      expect(out!.timing.stage).toBe("embed");
      expect(out!.timing.elapsedLowerBoundMs).toBeGreaterThanOrEqual(
        LIBRARY_DEADLINE_MS,
      );
      release.resolve();
      await Promise.resolve();
    }
  });

  it("reserves quota BEFORE live inference and skips reservation in lookup_only mode", async () => {
    const { e, ai, vectors } = await seedDualBench();
    // Lookup-only skips reservation and inference.
    const lookupOnly = await runLibraryBenchQuery(e, callerOf(owner.member), {
      pathId: "bge_small_local",
      q: "spice paprika",
      mode: "lookup_only",
      precomputedQueryVector: bgeVector("spice paprika"),
      vectors,
    });
    expect(lookupOnly!.timing.fallback).toBe(false);
    expect(lookupOnly!.timing.embedMs).toBe(0);
    expect(ai.calls).toHaveLength(0);
    expect(await counter("lib:embed:queries")).toBe(0);

    // Exhaust per-user minute quota -> live inference is NOT called.
    const minute = new Date().toISOString().slice(0, 16);
    await E.DB.prepare(
      "insert into counters(key, n, day) values(?1, 10, ?2) on conflict(key) do update set n=10, day=?2",
    )
      .bind(`lib:minute:${owner.userId}`, minute)
      .run();
    const refused = await runLibraryBenchQuery(e, callerOf(owner.member), {
      pathId: "bge_small_shared",
      q: "spice paprika",
      vectors,
    });
    expect(refused!.timing.outcome).toBe("paused");
    expect(refused!.timing.fallback).toBe(true);
    expect(ai.calls).toHaveLength(0);
  });

  it("preserves exact ID and exact title pins across all 4 paths", async () => {
    const { e, recipe, vectors } = await seedDualBench();
    for (const pathId of [
      "current_shared",
      "current_local",
      "bge_small_shared",
      "bge_small_local",
    ] as const) {
      const byId = await runLibraryBenchQuery(e, callerOf(owner.member), {
        pathId,
        q: recipe,
        vectors,
      });
      expect(byId!.items[0]?.id).toBe(recipe);
      expect(byId!.diagnostics.pinnedById).toBe(true);

      // Outsider cannot pin a private ID.
      const denied = await runLibraryBenchQuery(e, callerOf(outsider.member), {
        pathId,
        q: recipe,
        vectors,
      });
      expect(denied!.items).toEqual([]);
    }
  });

  it("never logs query text, page IDs, vectors, or candidate counts in library_search_timing", async () => {
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args) => {
      logs.push(args.map(String).join(" "));
    });
    const { e, recipe, vectors } = await seedDualBench();
    await runLibraryBenchQuery(e, callerOf(owner.member), {
      pathId: "current_shared",
      q: "secretuniquequery saffron",
      vectors,
    });
    const timingLines = logs.filter((l) => l.includes("library_search_timing"));
    expect(timingLines.length).toBeGreaterThan(0);
    for (const line of timingLines) {
      expect(line).not.toContain("secretuniquequery");
      expect(line).not.toContain(recipe);
      expect(line).not.toContain("rawMatchedIds");
      expect(line).not.toContain("filteredOutCount");
    }
    expect(await stateOf(recipe)).not.toBeNull();
  });

  it("gates POST /__test/library-search-bench by hooks, key, TEST_DOMAIN, and flag", async () => {
    const { ai, currentIndex, bgeIndex, recipe } = await seedDualBench();
    const testLogin = await login("suite-bench@bench.test", "member");
    const passRl = {
      limit: async () => ({ success: true }),
    } as unknown as RateLimit;
    const testEnv = {
      ...E,
      RL_ANON: passRl,
      RL_HOOKS: passRl,
      TEST_HOOKS: "1",
      TEST_HOOK_KEY: HOOK_KEY,
      TEST_DOMAIN: "bench.test",
      FLAG_OVERRIDES: LIBRARY_ON,
      AI: ai,
      RECALL_INDEX: currentIndex,
      LIBRARY_BENCH_INDEX: bgeIndex,
    } as unknown as Env;

    const post = (body: unknown, overEnv: Env = testEnv) =>
      app.request(
        `http://app.test${TEST_HOOKS.librarySearchBench}`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${HOOK_KEY}`,
            "content-type": "application/json",
            "cf-connecting-ip": "198.51.100.42",
          },
          body: JSON.stringify(body),
        },
        overEnv,
        {
          waitUntil() {},
          passThroughOnException() {},
          props: {},
        } as unknown as ExecutionContext,
      );

    // Flag off -> 404.
    const offRes = await post(
      {
        email: "suite-bench@bench.test",
        pathId: "current_shared",
        q: "spice paprika",
      },
      { ...testEnv, FLAG_OVERRIDES: "" } as Env,
    );
    expect(offRes.status, await offRes.clone().text()).toBe(404);

    // Non-TEST_DOMAIN user -> 404.
    const badUser = await post({
      email: owner.member.email,
      pathId: "current_shared",
      q: "spice paprika",
    });
    expect(badUser.status).toBe(404);

    // Valid TEST_DOMAIN user + flag on -> 200.
    const okRes = await post({
      email: "suite-bench@bench.test",
      pathId: "bge_small_local",
      q: "spice paprika",
      mode: "lookup_only",
      precomputedQueryVector: bgeVector("spice paprika"),
      matrix: {
        generation: BGE_SMALL_EN_ADAPTER.generation,
        dimensions: BGE_SMALL_EN_ADAPTER.dimensions,
        rows: [
          {
            vectorId: `b:${recipe}`,
            artifactId: recipe,
            values: bgeVector("saffron"),
          },
        ],
      },
    });
    expect(okRes.status).toBe(200);
    const body = (await okRes.json()) as {
      timing: { pathId: string; queryCacheEnabled: boolean };
    };
    expect(body.timing.pathId).toBe("bge_small_local");
    expect(body.timing.queryCacheEnabled).toBe(false);
    expect(testLogin.userId).toBeTruthy();

    // Ensure audit event carries no query text or page ID.
    const audit = await E.DB.prepare(
      "select detail from audit_events where action = 'test_hook.library_search_bench' order by at desc limit 1",
    ).first<{ detail: string }>();
    expect(audit?.detail).not.toContain("spice paprika");
    expect(audit?.detail).not.toContain(recipe);

    // Owner email / role: "owner" under TEST_DOMAIN must still be refused (404).
    await login("suite-owner@bench.test", "owner");
    const ownerRes = await post(
      {
        email: "suite-owner@bench.test",
        pathId: "current_shared",
        q: "spice paprika",
      },
      { ...testEnv, OWNER_EMAIL: "suite-owner@bench.test" } as Env,
    );
    expect(ownerRes.status).toBe(404);
  });

  it("fails closed in lookup_only mode on missing, empty, wrong-dim, or NaN vectors", async () => {
    const { e, ai, bgeIndex, vectors } = await seedDualBench();

    // Missing or empty precomputedQueryVector -> null, zero AI/index calls, zero quota spend.
    for (const precomputedQueryVector of [undefined, []]) {
      const res = await runLibraryBenchQuery(e, callerOf(owner.member), {
        pathId: "bge_small_shared",
        q: "spice paprika",
        mode: "lookup_only",
        precomputedQueryVector,
        vectors,
      });
      expect(res).toBeNull();
    }
    expect(ai.calls).toHaveLength(0);
    expect(bgeIndex.queries).toHaveLength(0);
    expect(await counter("lib:embed:queries")).toBe(0);

    // Wrong dimension -> fallback error, never reaches index.query.
    const badDim = await runLibraryBenchQuery(e, callerOf(owner.member), {
      pathId: "bge_small_shared",
      q: "spice paprika",
      mode: "lookup_only",
      precomputedQueryVector: [1, 2, 3],
      vectors,
    });
    expect(badDim?.timing.fallback).toBe(true);
    expect(badDim?.timing.outcome).toBe("error");
    expect(badDim?.timing.stage).toBe("embed");
    expect(bgeIndex.queries).toHaveLength(0);

    // Non-finite value -> fallback error, never reaches index.query.
    const badVal = bgeVector("spice paprika");
    badVal[0] = Number.NaN;
    const nonFinite = await runLibraryBenchQuery(e, callerOf(owner.member), {
      pathId: "bge_small_shared",
      q: "spice paprika",
      mode: "lookup_only",
      precomputedQueryVector: badVal,
      vectors,
    });
    expect(nonFinite?.timing.fallback).toBe(true);
    expect(nonFinite?.timing.outcome).toBe("error");
    expect(bgeIndex.queries).toHaveLength(0);

    // Unnormalized valid vector -> normalized to unit norm before querying index.
    const scaled = bgeVector("spice paprika").map((x) => x * 10);
    const ok = await runLibraryBenchQuery(e, callerOf(owner.member), {
      pathId: "bge_small_shared",
      q: "spice paprika",
      mode: "lookup_only",
      precomputedQueryVector: scaled,
      vectors,
    });
    expect(ok?.timing.fallback).toBe(false);
    expect(bgeIndex.queries).toHaveLength(1);
  });

  it("excludes attachment_only rows from local eligibility and diagnoses starvation from semantic IDs", async () => {
    const { e, recipe, shared, vectors } = await seedDualBench();
    // Add an attachment_only page directly to the BGE matrix.
    const att = await page(owner, {
      title: "Attachment Saffron",
      content: "saffron spice paprika",
      visibility: "private",
    });
    await E.DB.prepare("update artifacts set attachment_only = 1 where id = ?1")
      .bind(att)
      .run();
    const withAtt = packFloat32Matrix(
      BGE_SMALL_EN_ADAPTER.generation,
      BGE_SMALL_EN_ADAPTER.dimensions,
      [
        {
          vectorId: `b:${recipe}`,
          artifactId: recipe,
          values: bgeVector("Paella Notes saffron saffron saffron"),
        },
        {
          vectorId: `b:${shared}`,
          artifactId: shared,
          values: bgeVector("Spice Pantry paprika paprika saffron"),
        },
        {
          vectorId: `b:${att}`,
          artifactId: att,
          values: bgeVector("Attachment Saffron saffron spice paprika"),
        },
      ],
    );
    const localRes = await runLibraryBenchQuery(e, callerOf(owner.member), {
      pathId: "bge_small_local",
      q: "spice paprika",
      mode: "lookup_only",
      precomputedQueryVector: bgeVector("spice paprika"),
      vectors: { ...vectors, bge_small: withAtt },
    });
    expect(localRes?.items.map((i) => i.id)).not.toContain(att);
    expect(localRes?.diagnostics.rawMatchedIds).not.toContain(`b:${att}`);

    // Starvation uses resolved semantic IDs (not FTS keyword hits).
    // Publish a keyword-only page that matches FTS "paella saffron" but is NOT
    // in bgeIndex or the BGE matrix.
    const kwOnly = await page(owner, {
      title: "Paella Saffron Keyword Only",
      content: "paella saffron paella saffron",
      visibility: "private",
    });
    const matrix = await runLibraryBenchMatrix(e, callerOf(owner.member), {
      queries: [
        {
          queryId: "q-starve",
          q: "paella saffron",
          visibilityTier: "full",
          language: "en",
          queryType: "nl",
          relevantIds: [recipe, shared],
          precomputedVectors: {
            current: embedText("paella saffron"),
            bge_small: bgeVector("paella saffron"),
          },
        },
      ],
      mode: "lookup_only",
      vectors,
    });
    const bgeSharedTrial = matrix?.trials.find(
      (t) => t.pathId === "bge_small_shared",
    );
    expect(bgeSharedTrial?.returnedIds).toContain(kwOnly);
    expect(bgeSharedTrial?.starvation).toBeDefined();
    expect(bgeSharedTrial?.starvation?.visibleCandidates).toBeLessThan(
      bgeSharedTrial?.returnedIds.length ?? 0,
    );
  });
});
