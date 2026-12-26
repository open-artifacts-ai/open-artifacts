import {
  createExecutionContext,
  waitOnExecutionContext,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { callerOf } from "../src/auth/authz.js";
import { RECOVERY_CRON, scheduled } from "../src/cron.js";
import type { Env } from "../src/env.js";
import type { RankingDatabase } from "../src/multitenant/d1.js";
import { drainRecallDeletes } from "../src/page-reads/index.js";
import { softDelete } from "../src/services/artifacts.js";
import {
  deleteFolderShare,
  makeFolder,
  putFolderShare,
  trashFolder,
} from "../src/services/folders.js";
import { LIBRARY_DEADLINE_MS } from "../src/services/library-search.js";
import {
  clearLocalVectorCacheForTests,
  decodeHexVector,
  encodeVector,
  getCachedLocalVector,
  LOCAL_VECTOR_CACHE_MAX,
  libraryRanking,
  localVectorCacheSize,
  setCachedLocalVector,
} from "../src/services/library-vectors.js";
import { eraseMember, SYSTEM_ACTOR } from "../src/services/members.js";
import { search } from "../src/services/search.js";
import { deleteShare, putShare } from "../src/services/shares.js";
import { deferred } from "./helpers.js";
import {
  ids,
  indexLibrary,
  library,
  page,
  person,
  resetLibrary,
  searchPage,
  stateOf,
  toLegacy,
  type U,
  vectorsOf,
} from "./library-fakes.js";

const E = env as unknown as Env;
const MODEL = "@cf/baai/bge-small-en-v1.5";
let owner: U;
let reader: U;

beforeEach(async () => {
  await resetLibrary();
  owner = await person("local-owner");
  reader = await person("local-reader");
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// The fake model puts "saffron", "spice" and "paprika" on one idea.
const RECIPE = { title: "Paella", content: "saffron saffron saffron" };
const QUERY = "spice paprika";

const stored = (id: string) =>
  E.DB.prepare(
    "select vector, vector_model as model, vector_dims as dims, active_id as active from library_search_state where artifact_id=?",
  )
    .bind(id)
    .first<{
      vector: number[] | null;
      model: string | null;
      dims: number | null;
      active: string | null;
    }>();

async function indexed() {
  const lib = library();
  const recipe = await page(owner, RECIPE);
  await indexLibrary(lib.e);
  return { ...lib, recipe };
}

/**
 * `count` more settled pages with the recipe's text and vector, under IDs that
 * sort both before and after it.
 */
async function clone(recipe: string, count: number) {
  const clones = `with recursive n(i) as (select 1 union all select i+1 from n where i<${count})`;
  await E.DB.batch([
    E.DB.prepare(
      `${clones} insert into artifacts(id,owner_id,title,format,current_version,created_at,updated_at)
         select printf('%s-clone-%s-%04d', case when i%2 then '0' else 'z' end, ?2, i), ?1, 'Clone', 'markdown', 1, 1, 1 from n`,
    ).bind(owner.userId, recipe),
    E.DB.prepare(
      `insert into recall_vectors(vector_id,artifact_id,user_id,kind)
         select 'b:'||a.id, a.id, ?1, 'lib' from artifacts a where a.id like '%-clone-${recipe}-%'`,
    ).bind(owner.userId),
    E.DB.prepare(
      `insert into library_search_state(artifact_id,indexed_seq,active_id,vector,vector_model,vector_dims)
         select a.id, 1, 'b:'||a.id, s.vector, s.vector_model, s.vector_dims
           from artifacts a, library_search_state s where s.artifact_id=?1 and a.id like '%-clone-${recipe}-%'`,
    ).bind(recipe),
    E.DB.prepare("delete from library_search_changes"),
  ]);
}

describe("ranking", () => {
  const blob = (...v: number[]) => new Float32Array(v).buffer;
  const rank = (minScore: number | null, topK = 10) =>
    libraryRanking({
      query: [1, 0],
      model: "m",
      prefix: "l:",
      minScore,
      topK,
    });

  it("orders by exact cosine, drops what is under the floor, breaks ties by ID", () => {
    const r = rank(0.76);
    r.add("l:far", blob(0, 1), "m", 2);
    r.add("l:near", blob(0.8, 0.6), "m", 2);
    r.add("l:bb", blob(1, 0), "m", 2);
    r.add("l:aa", blob(1, 0), "m", 2);
    r.add("x:other", blob(1, 0), "m", 2);
    expect(r.result()).toEqual(["l:aa", "l:bb", "l:near"]);
  });
  it("keeps the best topK however many come in", () => {
    const r = rank(null, 2);
    for (let i = 0; i < 50; i++)
      r.add(`l:${String(i).padStart(2, "0")}`, blob(i, 50 - i), "m", 2);
    expect(r.result()).toEqual(["l:49", "l:48"]);
  });
  it("answers an empty corpus with nothing", () => {
    expect(rank(null).result()).toEqual([]);
  });
  it.each([
    ["empty", []],
    ["all zero", [0, 0]],
    ["not a number", [Number.NaN, 1]],
  ])("ranks nothing for a query vector that is %s", (_, query) => {
    const r = libraryRanking({
      query,
      model: "m",
      prefix: "l:",
      minScore: null,
      topK: 10,
    });
    r.add("l:good", blob(1, 0), "m", 2);
    expect(r.result()).toEqual([]);
  });
  it("never ranks a stored vector that is not a number", () => {
    const r = rank(null);
    r.add("l:nan", blob(Number.NaN, 0), "m", 2);
    r.add("l:good", blob(1, 0), "m", 2);
    expect(r.result()).toEqual(["l:good"]);
  });
  it("reads a byte view, number array, or hex string at any offset", () => {
    const bytes = new Uint8Array(9);
    bytes.set(new Uint8Array(blob(1, 0)), 1);
    const hexOf = (buf: ArrayBuffer) =>
      Array.from(new Uint8Array(buf), (b) =>
        b.toString(16).padStart(2, "0"),
      ).join("");
    const r = rank(null);
    r.add("l:view", bytes.subarray(1), "m", 2);
    r.add("l:array", Array.from(new Uint8Array(blob(0.8, 0.6))), "m", 2);
    r.add("l:hex-upper", hexOf(blob(0.9, 0.43589)).toUpperCase(), "m", 2);
    r.add("l:hex-lower", hexOf(blob(0.7, 0.71414)).toLowerCase(), "m", 2);
    r.add("l:hex-bad-char", "zzzzzzzzzzzzzzzz", "m", 2);
    r.add("l:hex-short", "00112233", "m", 2);
    expect(r.result()).toEqual([
      "l:view",
      "l:hex-upper",
      "l:array",
      "l:hex-lower",
    ]);
  });
  it.each([
    ["a BLOB of an unknown shape", "not bytes" as never, "m", 2],
    ["no vector", null, "m", 2],
    ["another model", blob(1, 0), "other", 2],
    ["another size", blob(1, 0, 0), "m", 3],
    ["a short blob", blob(1), "m", 2],
  ])("leaves out a page with %s", (_, v, model, dims) => {
    const r = rank(null);
    r.add("l:good", blob(1, 0), "m", 2);
    r.add("l:bad", v, model, dims);
    expect(r.result()).toEqual(["l:good"]);
  });
});

describe("local vectors", () => {
  it("stores a normalized float32 vector with the page's vector ID", async () => {
    const { recipe } = await indexed();
    const row = await stored(recipe);
    expect(row).toMatchObject({ model: MODEL, dims: 384 });
    const v = new Float32Array(Uint8Array.from(row?.vector ?? []).buffer);
    expect(v).toHaveLength(384);
    expect(Math.hypot(...v)).toBeCloseTo(1, 5);
  });

  it("answers from the workspace's own vectors, never the shared index", async () => {
    const { e, ai, index, recipe } = await indexed();
    const found = await searchPage(e, owner, QUERY);
    expect(ids(found)).toEqual([recipe]);
    expect(found.items[0]).toMatchObject({ matchKind: "semantic" });
    expect(index.queries).toEqual([]);
    expect(index.upserts).toEqual([]);
    expect([...new Set(ai.calls.map((c) => c.model))]).toEqual([MODEL]);
  });

  // Cosine to the query is exactly the first component.
  it.each([
    [0.6, true],
    [0.58, false],
    [0, false],
  ])("matches a page at similarity %s: %s", async (score, matches) => {
    const { e, recipe } = await indexed();
    const unit = (x: number) => {
      const v = new Float32Array(384);
      v[0] = x;
      v[1] = Math.sqrt(1 - x * x);
      return v;
    };
    await E.DB.prepare("update library_search_state set vector=?")
      .bind(unit(score).buffer)
      .run();
    const ai = e.AI as unknown as { run(): Promise<unknown> };
    vi.spyOn(ai, "run").mockResolvedValue({ data: [Array.from(unit(1))] });
    expect(ids(await searchPage(e, owner, QUERY))).toEqual(
      matches ? [recipe] : [],
    );
  });

  it("drops the copy of a trashed page on the next indexing run", async () => {
    const { e, recipe } = await indexed();
    await softDelete(E, owner.member, recipe);
    await indexLibrary(e);
    expect(await stored(recipe)).toMatchObject({ vector: null, active: null });
  });

  it("drops a copy whose vector was removed some other way", async () => {
    const { e, index, recipe } = await indexed();
    // What an erasure does: only the removal queue hears of it.
    await E.DB.prepare(
      "insert into user_word_vector_deletes(vector_id) select active_id from library_search_state where artifact_id=?",
    )
      .bind(recipe)
      .run();
    expect(ids(await searchPage(e, owner, QUERY))).toEqual([]);
    expect(index.queries).toEqual([]);
    await indexLibrary(e, Date.now() + 2 * 60 * 60_000);
    expect(await stored(recipe)).toMatchObject({ vector: null });
  });

  it("reads only candidate IDs in the ACL query and skips hex(ls.vector) on warm searches", async () => {
    const { e, recipe } = await indexed();
    const seen: string[] = [];
    const DB = new Proxy(e.DB, {
      get(db, key) {
        const v = Reflect.get(db, key);
        if (key === "prepare")
          return (text: string) => {
            seen.push(text);
            return db.prepare(text);
          };
        return typeof v === "function" ? v.bind(db) : v;
      },
    });
    // Cold search: 1 lightweight ACL ID query (no hex(ls.vector)) + 1 targeted hex(ls.vector) fetch.
    expect(ids(await searchPage({ ...e, DB }, owner, QUERY))).toEqual([recipe]);
    const aclQueries = seen.filter(
      (q) => q.includes("ls.vector") && !q.includes("hex(ls.vector)"),
    );
    const hexQueries = seen.filter((q) => q.includes("hex(ls.vector)"));
    expect(aclQueries).toHaveLength(1);
    expect(aclQueries[0]).not.toContain("in (select ls.artifact_id");
    expect(aclQueries[0]).not.toContain("artifact_search");
    expect(aclQueries[0]).not.toContain('"updated_at" desc');
    expect(hexQueries).toHaveLength(1);
    expect(hexQueries[0]).not.toContain("artifact_search");

    // Warm search: ACL ID query still runs live, ZERO hex(ls.vector) reads.
    seen.length = 0;
    expect(ids(await searchPage({ ...e, DB }, owner, QUERY))).toEqual([recipe]);
    expect(
      seen.filter(
        (q) => q.includes("ls.vector") && !q.includes("hex(ls.vector)"),
      ),
    ).toHaveLength(1);
    expect(seen.filter((q) => q.includes("hex(ls.vector)"))).toHaveLength(0);
  });

  it("drops an erased member's copies at once, with the flag off", async () => {
    const { off, index, recipe } = await indexed();
    expect((await stored(recipe))?.vector).toHaveLength(1536);
    await E.DB.prepare("update users set status='removed' where id=?")
      .bind(owner.userId)
      .run();
    // Their pages moved on first; only the vectors are still theirs.
    await E.DB.prepare(
      "update artifacts set owner_id=?1, space_id=?1 where owner_id=?2 or space_id=?2",
    )
      .bind(reader.userId, owner.userId)
      .run();
    // Nothing of theirs is in the index, so it is not waited for.
    index.failWrites = new Error("still pending");
    await eraseMember(off, owner.userId, SYSTEM_ACTOR);
    expect((await stored(recipe))?.vector ?? null).toBeNull();
    expect(await vectorsOf(recipe)).toEqual([]);
  });

  it("follows a folder share, its removal and the folder's trash", async () => {
    const lib = library();
    const folder = await makeFolder(E, owner.member, { name: "Kitchen" });
    const recipe = await page(owner, { ...RECIPE, folderId: folder.id });
    await indexLibrary(lib.e);
    const { email } = reader.member;
    // A widening share is previewed, then confirmed.
    const share = async () => {
      const put = (confirmToken?: string) =>
        putFolderShare(
          E,
          owner.member,
          folder.id,
          { email, role: "viewer", confirmToken },
          { interactive: true },
        );
      const preview = (await put()) as { confirmToken: string };
      await put(preview.confirmToken);
    };
    expect(ids(await searchPage(lib.e, reader, QUERY))).toEqual([]);
    await share();
    expect(ids(await searchPage(lib.e, reader, QUERY))).toEqual([recipe]);
    await deleteFolderShare(E, owner.member, folder.id, email);
    expect(ids(await searchPage(lib.e, reader, QUERY))).toEqual([]);
    await share();
    await trashFolder(E, owner.member, folder.id);
    expect(ids(await searchPage(lib.e, reader, QUERY))).toEqual([]);
    expect(ids(await searchPage(lib.e, owner, QUERY))).toEqual([]);
    expect(lib.index.queries).toEqual([]);
  });

  it("never returns a page that is unshared or trashed", async () => {
    const { e, index, recipe } = await indexed();
    expect(ids(await searchPage(e, reader, QUERY))).toEqual([]);
    const { email } = reader.member;
    await putShare(E, owner.member, recipe, { email, role: "viewer" });
    expect(ids(await searchPage(e, reader, QUERY))).toEqual([recipe]);
    await deleteShare(E, owner.member, recipe, email);
    expect(ids(await searchPage(e, reader, QUERY))).toEqual([]);
    await softDelete(E, owner.member, recipe);
    expect(ids(await searchPage(e, owner, QUERY))).toEqual([]);
    expect(index.queries).toEqual([]);
  });

  it("finds every readable match when the reader can open 1% of the pages", async () => {
    const { e, index, recipe } = await indexed();
    await clone(recipe, 199);
    const mine = [`0-clone-${recipe}-0101`, `z-clone-${recipe}-0100`];
    const { email } = reader.member;
    for (const id of mine)
      await putShare(E, owner.member, id, { email, role: "viewer" });
    await E.DB.prepare("delete from library_search_changes").run();
    expect(ids(await searchPage(e, reader, QUERY)).sort()).toEqual(mine);
    expect(index.queries).toEqual([]);
  });

  it("reads every candidate when there are more than one D1 read holds", async () => {
    const { e, index, recipe } = await indexed();
    await clone(recipe, 2100);
    const found = await searchPage(e, owner, QUERY, "&limit=100");
    expect(found.items).toHaveLength(100);
    expect(index.queries).toEqual([]);
  });
});

describe("moving from the former encoder", () => {
  const boats = { title: "Boats", content: "harbours tides sails anchors" };

  it("re-embeds a 256-d page without writing to the index, and retires its vector there", async () => {
    const { e, ai, index, recipe } = await indexed();
    const [old] = await toLegacy(index, recipe);
    // Before the indexer runs: found by words, not by meaning, and no error.
    expect(ids(await searchPage(e, owner, QUERY))).toEqual([]);
    expect(ids(await searchPage(e, owner, "saffron paella"))).toEqual([recipe]);
    expect(index.queries).toEqual([]);
    ai.calls.length = 0;
    await indexLibrary(e, Date.now() + 2 * 60 * 60_000);
    expect(await stored(recipe)).toMatchObject({ model: MODEL, dims: 384 });
    expect(ai.calls.map((c) => c.model)).toEqual([MODEL]);
    expect(index.upserts).toEqual([]);
    expect(ids(await searchPage(e, owner, QUERY))).toEqual([recipe]);
    for (let i = 0; i < 3; i++) {
      index.settleWrites();
      await drainRecallDeletes(e);
    }
    expect([...index.store.keys()]).not.toContain(old);
    expect(await vectorsOf(recipe)).toHaveLength(1);
  });

  it("answers from the pages already moved while the rest wait", async () => {
    const lib = library();
    const moved = await page(owner, RECIPE);
    const waiting = await page(owner, { ...RECIPE, title: "Risotto" });
    await indexLibrary(lib.e);
    await toLegacy(lib.index, waiting);
    expect(ids(await searchPage(lib.e, owner, QUERY))).toEqual([moved]);
    expect(lib.index.queries).toEqual([]);
  });

  it("keeps a page's turn through a model error, and leaves Memory's vectors", async () => {
    const { e, ai, index, recipe } = await indexed();
    await toLegacy(index, recipe);
    await index.upsert([
      { id: "m:kept", values: [1], metadata: { s: "page" } },
    ]);
    ai.failWith = new Error("transient");
    const now = Date.now() + 2 * 60 * 60_000;
    await indexLibrary(e, now);
    expect(await stateOf(recipe)).toMatchObject({ attempts: 1, priority: 1 });
    ai.failWith = null;
    await indexLibrary(e, now + 11 * 60_000);
    expect(await stored(recipe)).toMatchObject({ model: MODEL });
    index.settleWrites();
    await drainRecallDeletes(e);
    expect(index.store.has("m:kept")).toBe(true);
  });

  it("spends only the import quota, so edits still go first", async () => {
    const lib = library(undefined, { LIBRARY_DAILY_LIMIT: "6" });
    const old: string[] = [];
    for (let i = 0; i < 3; i++)
      old.push(await page(owner, { ...boats, title: `Old ${i}` }));
    await indexLibrary(lib.e);
    await toLegacy(lib.index, ...old);
    const runAt = Date.now() + 60 * 60_000 + 1;
    const runDay = new Date(runAt).toISOString().slice(0, 10);
    await E.DB.prepare(
      "insert into counters(key, n, day) values('lib:embed:bulk', 5, ?) on conflict(key) do update set n=5, day=excluded.day",
    )
      .bind(runDay)
      .run();
    const edit = await page(owner, RECIPE);
    await indexLibrary(lib.e, runAt);
    expect(await stored(edit)).toMatchObject({ model: MODEL });
    for (const id of old)
      expect(await stateOf(id)).toMatchObject({ active_id: null, attempts: 0 });
  });

  it("leaves nothing of a trashed page, with the flag off and no index", async () => {
    const { off, recipe } = await indexed();
    await softDelete(E, owner.member, recipe);
    await drainRecallDeletes({ ...off, RECALL_INDEX: undefined }, Date.now(), {
      artifact: recipe,
    });
    expect(await stored(recipe)).toMatchObject({ vector: null });
    expect(await vectorsOf(recipe)).toEqual([]);
  });

  it("re-embeds a legacy unbackfilled row and resets stale attempts", async () => {
    const { e, recipe } = await indexed();
    // Simulate a pre-0145 row (null vector/model/dims) that previously had failed attempts.
    await E.DB.prepare(
      "update library_search_state set vector=null, vector_model=null, vector_dims=null, attempts=2 where artifact_id=?",
    )
      .bind(recipe)
      .run();
    // Even if an unchanged edit triggers prepare() before the hourly sweep, it must re-embed.
    await E.DB.prepare("update versions set text_indexed=1 where artifact_id=?")
      .bind(recipe)
      .run();
    await indexLibrary(e);
    expect(await stored(recipe)).toMatchObject({ model: MODEL, dims: 384 });
    expect((await stored(recipe))?.vector).toHaveLength(1536);
    expect(await stateOf(recipe)).toMatchObject({ attempts: 0 });
    expect(ids(await searchPage(e, owner, QUERY))).toEqual([recipe]);

    // And requeueStale resets stale attempts when re-queuing legacy rows.
    await E.DB.prepare(
      "update library_search_state set vector=null, vector_model=null, vector_dims=null, attempts=2 where artifact_id=?",
    )
      .bind(recipe)
      .run();
    await indexLibrary(e, Date.now() + 2 * 60 * 60_000);
    expect((await stored(recipe))?.vector).toHaveLength(1536);
    expect(await stateOf(recipe)).toMatchObject({ attempts: 0 });
  });

  it("drains local vectors immediately on softDelete and on RECOVERY_CRON without RECALL_INDEX", async () => {
    const lib = library();
    const aiOnly = { ...lib.e, RECALL_INDEX: undefined } as Env;
    const recipe = await page(owner, RECIPE);
    const noon = Date.UTC(2026, 5, 1, 12, 0);
    const ctx1 = createExecutionContext();
    await scheduled({ cron: RECOVERY_CRON, scheduledTime: noon }, aiOnly, ctx1);
    await waitOnExecutionContext(ctx1);
    expect(await vectorsOf(recipe)).toHaveLength(1);
    expect(ids(await searchPage(aiOnly, owner, QUERY))).toEqual([recipe]);

    // Soft-delete with AI-only env immediately drains the local vector without waiting for cron.
    await softDelete(aiOnly, owner.member, recipe);
    expect(await stored(recipe)).toMatchObject({ vector: null });
    expect(await vectorsOf(recipe)).toEqual([]);
    expect(
      await E.DB.prepare(
        "select count(*) as n from user_word_vector_deletes",
      ).first("n"),
    ).toBe(0);

    // And a delete queued by DB trigger alone (e.g. without immediate drain) is cleaned up by RECOVERY_CRON.
    const second = await page(owner, { ...RECIPE, title: "Second Paella" });
    const ctx2 = createExecutionContext();
    await scheduled(
      { cron: RECOVERY_CRON, scheduledTime: noon + 120_000 },
      aiOnly,
      ctx2,
    );
    await waitOnExecutionContext(ctx2);
    expect(await vectorsOf(second)).toHaveLength(1);
    await E.DB.prepare("update artifacts set deleted_at=1 where id=?")
      .bind(second)
      .run();
    const ctx3 = createExecutionContext();
    await scheduled(
      { cron: RECOVERY_CRON, scheduledTime: noon + 240_000 },
      aiOnly,
      ctx3,
    );
    await waitOnExecutionContext(ctx3);
    expect(await vectorsOf(second)).toEqual([]);
    expect(
      await E.DB.prepare(
        "select count(*) as n from user_word_vector_deletes",
      ).first("n"),
    ).toBe(0);
  });
});

describe("parallel D1 prefetch and per-stage timing telemetry (#5706)", () => {
  const parseTimingLogs = (lines: string[]) =>
    lines
      .filter((l) => l.includes("library_search_timing"))
      .map((l) => JSON.parse(l) as Record<string, unknown>);

  it("overlaps lightweight ACL IDs with reserve and fetches missing vectors concurrently with embed after reserve", async () => {
    const { e, ai, recipe } = await indexed();
    const events: string[] = [];
    const embedEntered = deferred<void>();
    const embedRelease = deferred<void>();
    const candidatesSeen = deferred<void>();

    ai.holdNext = {
      entered: () => {
        events.push("embed:start");
        embedEntered.resolve();
      },
      release: embedRelease.promise.then(() => {
        events.push("embed:end");
      }),
    };

    const DB = new Proxy(e.DB, {
      get(db, key) {
        const v = Reflect.get(db, key);
        if (key !== "prepare") return typeof v === "function" ? v.bind(db) : v;
        return (query: string) => {
          if (query.includes("insert into counters")) {
            events.push("reserve:prepare");
            const stmt = db.prepare(query);
            const wrap = (s: D1PreparedStatement): D1PreparedStatement =>
              new Proxy(s, {
                get(t, k) {
                  if (k === "bind")
                    return (...a: unknown[]) => wrap(t.bind(...a));
                  if (k === "all")
                    return async (...a: unknown[]) => {
                      const res = await t.all(...(a as []));
                      events.push("reserve:done");
                      return res;
                    };
                  const val = Reflect.get(t, k);
                  return typeof val === "function" ? val.bind(t) : val;
                },
              });
            return wrap(stmt);
          }
          if (
            query.includes("ls.vector is not null") &&
            !query.includes("hex(ls.vector)")
          ) {
            events.push("aclIds:prepare");
          }
          if (query.includes("hex(ls.vector)")) {
            events.push("candidates:prepare");
            candidatesSeen.resolve();
          }
          return db.prepare(query);
        };
      },
    });

    const running = searchPage({ ...e, DB }, owner, QUERY);
    await Promise.all([embedEntered.promise, candidatesSeen.promise]);
    // Lightweight ACL IDs overlap with quota reservation; missing vector BLOB
    // hydration and Workers AI embed both wait until quota reservation succeeds
    // and run concurrently before embed finishes.
    const aclPrepareIdx = events.indexOf("aclIds:prepare");
    const reserveDoneIdx = events.indexOf("reserve:done");
    const candidatesIdx = events.indexOf("candidates:prepare");
    const embedStartIdx = events.indexOf("embed:start");
    expect(aclPrepareIdx).toBeGreaterThanOrEqual(0);
    expect(aclPrepareIdx).toBeLessThan(reserveDoneIdx);
    expect(reserveDoneIdx).toBeGreaterThan(events.indexOf("reserve:prepare"));
    expect(candidatesIdx).toBeGreaterThan(reserveDoneIdx);
    expect(embedStartIdx).toBeGreaterThan(reserveDoneIdx);
    expect(events).not.toContain("embed:end");

    embedRelease.resolve();
    expect(ids(await running)).toEqual([recipe]);
  });

  it("skips candidate scans when paused/over-quota and suppresses prefetch rejections on embed errors", async () => {
    const { e, ai, recipe } = await indexed();
    const words = "saffron paella";

    const failingCandidateDb = (
      mode: "reject_candidates" | "normal",
    ): { DB: D1Database; candidateReads: () => number } => {
      let reads = 0;
      const DB = new Proxy(e.DB, {
        get(db, key) {
          const v = Reflect.get(db, key);
          if (key !== "prepare")
            return typeof v === "function" ? v.bind(db) : v;
          return (query: string) => {
            if (!query.includes("hex(ls.vector)")) return db.prepare(query);
            reads++;
            if (mode === "normal") return db.prepare(query);
            const fail = async () => {
              await Promise.resolve();
              throw new Error("simulated_prefetch_d1_error");
            };
            const stmt = db.prepare(query);
            const wrap = (s: D1PreparedStatement): D1PreparedStatement =>
              new Proxy(s, {
                get(t, k) {
                  if (k === "bind")
                    return (...a: unknown[]) => wrap(t.bind(...a));
                  if (
                    k === "all" ||
                    k === "raw" ||
                    k === "run" ||
                    k === "first"
                  )
                    return fail;
                  const val = Reflect.get(t, k);
                  return typeof val === "function" ? val.bind(t) : val;
                },
              });
            return wrap(stmt);
          };
        },
      });
      return { DB, candidateReads: () => reads };
    };

    // Case 1: LibraryPaused (paused setting) -> keyword fallback, 0 AI calls, 0 candidate scans.
    await E.DB.prepare(
      "insert into settings(key,value) values('library:paused_until', ?1) on conflict(key) do update set value=excluded.value",
    )
      .bind(String(Date.now() + 60_000))
      .run();
    const callsBefore = ai.calls.length;
    const pausedDb = failingCandidateDb("reject_candidates");
    const pausedRes = await searchPage({ ...e, DB: pausedDb.DB }, owner, words);
    expect(ids(pausedRes)).toEqual([recipe]);
    expect(pausedRes.items[0]).not.toHaveProperty("matchKind");
    expect(ai.calls).toHaveLength(callsBefore);
    expect(pausedDb.candidateReads()).toBe(0);
    await E.DB.prepare("select 1").run();

    // Case 2: Embed error + rejecting candidate prefetch -> keyword fallback, 0 unhandled rejections.
    await E.DB.prepare(
      "delete from settings where key='library:paused_until'",
    ).run();
    ai.failWith = new Error("embed_boom");
    const errDb = failingCandidateDb("reject_candidates");
    const errRes = await searchPage({ ...e, DB: errDb.DB }, owner, words);
    expect(ids(errRes)).toEqual([recipe]);
    expect(errRes.items[0]).not.toHaveProperty("matchKind");
    expect(errDb.candidateReads()).toBe(1);
    await E.DB.prepare("select 1").run();
  });

  it("leaves hosted rankedRead path untouched without prefetching D1 candidates", async () => {
    const { e, recipe } = await indexed();
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args) => {
      logs.push(args.map(String).join(" "));
    });

    let hexQueries = 0;
    let rankedCalls = 0;
    const rankedRead: NonNullable<RankingDatabase["rankedRead"]> = async (
      candidates,
      then,
      slot,
      spec,
    ) => {
      rankedCalls++;
      const rawCandidates = (await e.DB.prepare(candidates.sql)
        .bind(...candidates.params)
        .raw()) as unknown[][];
      const ranking = libraryRanking(spec);
      for (const [id, vec, model, dims] of rawCandidates) {
        ranking.add(
          id as string,
          vec as number[] | ArrayBuffer | null,
          model as string | null,
          dims as number | null,
        );
      }
      const matchedIds = ranking.result();
      if (!matchedIds.length) return { ids: [], rows: [] };
      const params = [...then.params];
      params[slot] = JSON.stringify(matchedIds);
      const rows = (await e.DB.prepare(then.sql)
        .bind(...params)
        .raw()) as unknown[][];
      return { ids: matchedIds, rows };
    };
    const rankedDb = new Proxy(e.DB, {
      get(db, key) {
        if (key === "rankedRead") return rankedRead;
        const v = Reflect.get(db, key);
        if (key !== "prepare") return typeof v === "function" ? v.bind(db) : v;
        return (query: string) => {
          if (query.includes("hex(ls.vector)")) hexQueries++;
          return db.prepare(query);
        };
      },
    }) as RankingDatabase;

    const found = await searchPage({ ...e, DB: rankedDb }, owner, QUERY);
    expect(ids(found)).toEqual([recipe]);
    expect(found.items[0]).toMatchObject({ matchKind: "semantic" });
    expect(rankedCalls).toBe(1);
    expect(hexQueries).toBe(0);

    const timings = parseTimingLogs(logs);
    expect(timings).toHaveLength(1);
    expect(timings[0]).toMatchObject({
      outcome: "ok",
      stage: "query",
      interrupted: false,
      candidatesMs: 0,
      resolveMs: 0,
    });
  });

  it("logs exact per-stage ms on both ok and timeout with zero PII", async () => {
    const { e, ai, recipe } = await indexed();
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args) => {
      logs.push(args.map(String).join(" "));
    });

    // 1. Successful D1 search logs reserveMs, embedMs, queryMs, resolveMs, candidatesMs.
    const okFound = await searchPage(e, owner, QUERY);
    expect(ids(okFound)).toEqual([recipe]);
    const okTimings = parseTimingLogs(logs);
    expect(okTimings).toHaveLength(1);
    expect(okTimings[0]).toMatchObject({
      outcome: "ok",
      stage: "resolve",
      interrupted: false,
    });
    for (const k of [
      "reserveMs",
      "embedMs",
      "queryMs",
      "resolveMs",
      "candidatesMs",
      "totalMs",
    ]) {
      expect(typeof okTimings[0]?.[k]).toBe("number");
      expect(okTimings[0]?.[k] as number).toBeGreaterThanOrEqual(0);
    }

    // 2. Timeout during embed logs completed reserveMs and in-flight embedMs & candidatesMs at 350ms, with zero PII.
    logs.length = 0;
    const entered = deferred<void>();
    const release = deferred<void>();
    ai.holdNext = {
      entered: () => entered.resolve(),
      release: release.promise,
    };
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const t0 = Date.now();
    const running = search(e, callerOf(owner.member), "saffron paella");
    await entered.promise;
    vi.advanceTimersByTime(LIBRARY_DEADLINE_MS);
    const timedOut = await running;
    expect(ids(timedOut)).toEqual([recipe]);
    expect(timedOut.items[0]).not.toHaveProperty("matchKind");

    const timeoutTimings = parseTimingLogs(logs);
    expect(timeoutTimings).toHaveLength(1);
    expect(timeoutTimings[0]).toMatchObject({
      outcome: "timeout",
      stage: "embed",
      interrupted: true,
      totalMs: LIBRARY_DEADLINE_MS,
      queryMs: 0,
      resolveMs: 0,
    });
    expect(timeoutTimings[0]?.reserveMs as number).toBeGreaterThanOrEqual(0);
    expect(timeoutTimings[0]?.embedMs as number).toBeGreaterThanOrEqual(0);
    expect(
      (timeoutTimings[0]?.reserveMs as number) +
        (timeoutTimings[0]?.embedMs as number),
    ).toBe(LIBRARY_DEADLINE_MS);
    expect(timeoutTimings[0]?.candidatesMs as number).toBeGreaterThanOrEqual(0);
    expect(Date.now() - t0).toBe(LIBRARY_DEADLINE_MS);

    for (const line of logs.filter((l) =>
      l.includes("library_search_timing"),
    )) {
      expect(line).not.toContain("saffron");
      expect(line).not.toContain(recipe);
      expect(line).not.toContain("rawMatchedIds");
      expect(line).not.toContain("filteredOutCount");
    }

    release.resolve();
    await E.DB.prepare("select 1").run();
  });

  it("reuses prefetched page 1 once and keyset-pages batch 2+ when candidates exceed 2,000", async () => {
    const { e, recipe } = await indexed();
    await clone(recipe, 2050);
    const aclSqls: string[] = [];
    const hexSqls: string[] = [];
    const DB = new Proxy(e.DB, {
      get(db, key) {
        const v = Reflect.get(db, key);
        if (key !== "prepare") return typeof v === "function" ? v.bind(db) : v;
        return (query: string) => {
          if (query.includes("hex(ls.vector)")) hexSqls.push(query);
          else if (query.includes("ls.vector is not null")) aclSqls.push(query);
          return db.prepare(query);
        };
      },
    });
    const cold = await searchPage({ ...e, DB }, owner, QUERY, "&limit=100");
    expect(cold.items).toHaveLength(100);
    // Exactly 2 keyset-paged ACL ID queries: page 1 (prefetched, no keyset predicate)
    // and page 2 (keyset continuation `ls.artifact_id > ?`), plus 2 cold hex fetches.
    expect(aclSqls).toHaveLength(2);
    expect(aclSqls[0]).not.toContain("ls.artifact_id >");
    expect(aclSqls[1]).toContain("ls.artifact_id >");
    expect(hexSqls).toHaveLength(2);

    // Warm 2nd search still keyset-pages live ACL IDs, but makes ZERO hex(ls.vector) reads.
    aclSqls.length = 0;
    hexSqls.length = 0;
    const warm = await searchPage({ ...e, DB }, owner, QUERY, "&limit=100");
    expect(ids(warm)).toEqual(ids(cold));
    expect(aclSqls).toHaveLength(2);
    expect(hexSqls).toHaveLength(0);
  });

  it("drops pages edited, sealed, or unshared while embed is in flight after prefetch", async () => {
    const { e, ai, recipe } = await indexed();
    const { email } = reader.member;
    await putShare(E, owner.member, recipe, { email, role: "viewer" });

    // Case 1: Page unshared from reader while embed is held (prefetch already read the candidate).
    {
      const entered = deferred<void>();
      const release = deferred<void>();
      ai.holdNext = {
        entered: () => entered.resolve(),
        release: release.promise,
      };
      const running = searchPage(e, reader, QUERY);
      await entered.promise;
      await deleteShare(E, owner.member, recipe, email);
      release.resolve();
      expect(ids(await running)).toEqual([]);
    }

    // Case 2: Page edited while embed is held (prefetch already read the stale vector).
    {
      const entered = deferred<void>();
      const release = deferred<void>();
      ai.holdNext = {
        entered: () => entered.resolve(),
        release: release.promise,
      };
      const running = searchPage(e, owner, QUERY);
      await entered.promise;
      await E.DB.prepare("update artifacts set title='Boats' where id=?")
        .bind(recipe)
        .run();
      release.resolve();
      expect(ids(await running)).toEqual([]);
    }

    // Re-index and verify Case 3: Page moved into a sealed folder while embed is held.
    await indexLibrary(e);
    await E.DB.prepare("update artifacts set title='Paella' where id=?")
      .bind(recipe)
      .run();
    await indexLibrary(e);
    const sealedFolder = await makeFolder(E, owner.member, { name: "Vault" });
    await E.DB.prepare("update folders set kind='sealed' where id=?")
      .bind(sealedFolder.id)
      .run();
    {
      const entered = deferred<void>();
      const release = deferred<void>();
      ai.holdNext = {
        entered: () => entered.resolve(),
        release: release.promise,
      };
      const running = searchPage(e, owner, QUERY);
      await entered.promise;
      await E.DB.prepare("update artifacts set folder_id=?1 where id=?2")
        .bind(sealedFolder.id, recipe)
        .run();
      release.resolve();
      expect(ids(await running)).toEqual([]);
    }
  });
});

describe("self-hosted D1 isolate vector cache (#5706)", () => {
  const spyVectorFetches = (base: D1Database) => {
    const hexBatches: string[][] = [];
    const DB = new Proxy(base, {
      get(db, key) {
        const v = Reflect.get(db, key);
        if (key !== "prepare") return typeof v === "function" ? v.bind(db) : v;
        return (query: string) => {
          const stmt = db.prepare(query);
          if (!query.includes("hex(ls.vector)")) return stmt;
          const wrap = (
            s: D1PreparedStatement,
            bound?: unknown[],
          ): D1PreparedStatement =>
            new Proxy(s, {
              get(t, k) {
                if (k === "bind")
                  return (...a: unknown[]) => wrap(t.bind(...a), a);
                if (k === "all" || k === "raw")
                  return (...a: unknown[]) => {
                    const first = bound?.[0];
                    if (typeof first === "string" && first.startsWith("[")) {
                      hexBatches.push(JSON.parse(first) as string[]);
                    } else {
                      hexBatches.push([]);
                    }
                    return (
                      t[k as "all" | "raw"] as (...args: unknown[]) => unknown
                    )(...a);
                  };
                const val = Reflect.get(t, k);
                return typeof val === "function" ? val.bind(t) : val;
              },
            });
          return wrap(stmt);
        };
      },
    });
    return { DB, hexBatches };
  };

  it("warm-isolate hit makes zero hex(ls.vector) reads and preserves exact top-K ranking", async () => {
    const lib = library();
    const high = await page(owner, {
      title: "High match",
      content: "saffron saffron saffron",
    });
    const mid = await page(owner, {
      title: "Mid match",
      content: "saffron boats",
    });
    const low = await page(owner, {
      title: "Low match",
      content: "harbours tides sails",
    });
    await indexLibrary(lib.e);

    // Assign deterministic unit vectors with distinct cosines against query [1, 0, ...].
    const unit = (x: number) => {
      const v = new Float32Array(384);
      v[0] = x;
      v[1] = Math.sqrt(1 - x * x);
      return v;
    };
    await E.DB.batch([
      E.DB.prepare(
        "update library_search_state set vector=?1 where artifact_id=?2",
      ).bind(unit(0.95).buffer, high),
      E.DB.prepare(
        "update library_search_state set vector=?1 where artifact_id=?2",
      ).bind(unit(0.75).buffer, mid),
      E.DB.prepare(
        "update library_search_state set vector=?1 where artifact_id=?2",
      ).bind(unit(0.2).buffer, low),
    ]);
    const ai = lib.e.AI as unknown as { run(): Promise<unknown> };
    vi.spyOn(ai, "run").mockResolvedValue({ data: [Array.from(unit(1))] });

    const spy = spyVectorFetches(lib.e.DB);
    const cold = await searchPage({ ...lib.e, DB: spy.DB }, owner, QUERY);
    expect(ids(cold)).toEqual([high, mid]);
    expect(spy.hexBatches).toHaveLength(1);
    expect(spy.hexBatches[0]).toHaveLength(3);
    expect(localVectorCacheSize()).toBe(3);

    // Second search hits the warm isolate cache: 0 hex(ls.vector) reads, identical order.
    spy.hexBatches.length = 0;
    const warm = await searchPage({ ...lib.e, DB: spy.DB }, owner, QUERY);
    expect(ids(warm)).toEqual([high, mid]);
    expect(warm.items.map((i) => i.matchKind)).toEqual([
      "semantic",
      "semantic",
    ]);
    expect(spy.hexBatches).toHaveLength(0);
  });

  it("partial-miss fetches ONLY missing active_ids for newly added and re-embedded pages", async () => {
    const lib = library();
    const cached = await page(owner, {
      title: "Cached Paella",
      content: "saffron saffron saffron",
    });
    const editable = await page(owner, {
      title: "Editable Dish",
      content: "harbours tides sails",
    });
    await indexLibrary(lib.e);

    const cachedVecId = (await stored(cached))?.active as string;
    const oldEditableVecId = (await stored(editable))?.active as string;
    const spy = spyVectorFetches(lib.e.DB);

    // 1st search warms both existing pages.
    expect(
      ids(await searchPage({ ...lib.e, DB: spy.DB }, owner, QUERY)),
    ).toEqual([cached]);
    expect(spy.hexBatches).toHaveLength(1);
    expect(spy.hexBatches[0]?.sort()).toEqual(
      [cachedVecId, oldEditableVecId].sort(),
    );

    // Add one new page AND edit `editable` so it gets a fresh active_id.
    const added = await page(owner, {
      title: "New Paella",
      content: "saffron saffron saffron",
    });
    await E.DB.prepare("update artifacts set title='Updated Paella' where id=?")
      .bind(editable)
      .run();
    await E.DB.prepare(
      "update artifact_search set title='Updated Paella', body='saffron saffron saffron' where artifact_id=?",
    )
      .bind(editable)
      .run();
    await indexLibrary(lib.e);

    const addedVecId = (await stored(added))?.active as string;
    const newEditableVecId = (await stored(editable))?.active as string;
    expect(newEditableVecId).not.toBe(oldEditableVecId);

    // 2nd search must fetch ONLY [addedVecId, newEditableVecId], NOT cachedVecId!
    spy.hexBatches.length = 0;
    const found = await searchPage({ ...lib.e, DB: spy.DB }, owner, QUERY);
    expect(ids(found).sort()).toEqual([added, cached, editable].sort());
    expect(spy.hexBatches).toHaveLength(1);
    expect(spy.hexBatches[0]?.sort()).toEqual(
      [addedVecId, newEditableVecId].sort(),
    );
    expect(spy.hexBatches[0]).not.toContain(cachedVecId);

    // 3rd search is 100% warm: 0 hex(ls.vector) reads.
    spy.hexBatches.length = 0;
    expect(
      ids(await searchPage({ ...lib.e, DB: spy.DB }, owner, QUERY)).sort(),
    ).toEqual([added, cached, editable].sort());
    expect(spy.hexBatches).toHaveLength(0);
  });

  it("warms cold isolate cache via ctx.waitUntil even when the first search times out at 350ms", async () => {
    const { e, ai, recipe } = await indexed();
    const spy = spyVectorFetches(e.DB);
    const entered = deferred<void>();
    const release = deferred<void>();
    ai.holdNext = {
      entered: () => entered.resolve(),
      release: release.promise,
    };

    const ctx = createExecutionContext();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const running = search(
      { ...e, DB: spy.DB },
      callerOf(owner.member),
      "saffron paella",
      undefined,
      25,
      undefined,
      undefined,
      { ctx },
    );
    await entered.promise;
    vi.advanceTimersByTime(LIBRARY_DEADLINE_MS);
    const timedOut = await running;
    expect(ids(timedOut)).toEqual([recipe]);
    expect(timedOut.items[0]).not.toHaveProperty("matchKind");

    // Background waitUntil finishes populating the isolate cache.
    await waitOnExecutionContext(ctx);
    release.resolve();
    vi.useRealTimers();
    expect(spy.hexBatches).toHaveLength(1);
    expect(localVectorCacheSize()).toBe(1);

    // Next search is warm: 0 hex(ls.vector) fetches and returns semantic hit.
    spy.hexBatches.length = 0;
    const warm = await searchPage({ ...e, DB: spy.DB }, owner, QUERY);
    expect(ids(warm)).toEqual([recipe]);
    expect(warm.items[0]).toMatchObject({ matchKind: "semantic" });
    expect(spy.hexBatches).toHaveLength(0);
  });

  it("never returns revoked, deleted, sealed, or re-embedded pages even when their old active_id is cached", async () => {
    const lib = library();
    const sharedPage = await page(owner, {
      title: "Shared Paella",
      content: "saffron saffron saffron",
    });
    const deletedPage = await page(owner, {
      title: "Deleted Paella",
      content: "saffron saffron saffron",
    });
    const editedPage = await page(owner, {
      title: "Edited Paella",
      content: "saffron saffron saffron",
    });
    await indexLibrary(lib.e);
    const { email } = reader.member;
    await putShare(E, owner.member, sharedPage, { email, role: "viewer" });

    // Warm the isolate cache for all three active_ids.
    expect(ids(await searchPage(lib.e, owner, QUERY)).sort()).toEqual(
      [deletedPage, editedPage, sharedPage].sort(),
    );
    expect(ids(await searchPage(lib.e, reader, QUERY))).toEqual([sharedPage]);
    expect(localVectorCacheSize()).toBe(3);

    // 1. Revoke reader share: reader gets [] while sharedPage remains cached for owner.
    await deleteShare(E, owner.member, sharedPage, email);
    expect(ids(await searchPage(lib.e, reader, QUERY))).toEqual([]);
    expect(localVectorCacheSize()).toBe(3);

    // 2. Soft-delete deletedPage: excluded even while its old active_id is still in cache.
    await softDelete(E, owner.member, deletedPage);
    expect(ids(await searchPage(lib.e, owner, QUERY)).sort()).toEqual(
      [editedPage, sharedPage].sort(),
    );

    // 3. Move sharedPage into a sealed folder: excluded even while its active_id is still in cache.
    const vault = await makeFolder(E, owner.member, { name: "Vault" });
    await E.DB.prepare("update folders set kind='sealed' where id=?")
      .bind(vault.id)
      .run();
    await E.DB.prepare("update artifacts set folder_id=?1 where id=?2")
      .bind(vault.id, sharedPage)
      .run();
    expect(ids(await searchPage(lib.e, owner, QUERY))).toEqual([editedPage]);

    // 4. Edit & re-embed editedPage to unrelated text: old active_id stays in cache, NEVER returned.
    await E.DB.prepare("update artifacts set title='Boats' where id=?")
      .bind(editedPage)
      .run();
    await E.DB.prepare(
      "update artifact_search set title='Boats', body='harbours tides sails' where artifact_id=?",
    )
      .bind(editedPage)
      .run();
    await indexLibrary(lib.e);
    expect(ids(await searchPage(lib.e, owner, QUERY))).toEqual([]);
  });

  it("fails closed on quota/purge without calling AI, fetching vectors, or populating cache", async () => {
    const { e, ai, recipe } = await indexed();
    const spy = spyVectorFetches(e.DB);
    await E.DB.prepare(
      "insert into settings(key,value) values('recall:purge','1') on conflict(key) do update set value=excluded.value",
    ).run();

    const callsBefore = ai.calls.length;
    const found = await searchPage(
      { ...e, DB: spy.DB },
      owner,
      "saffron paella",
    );
    expect(ids(found)).toEqual([recipe]);
    expect(found.items[0]).not.toHaveProperty("matchKind");
    expect(ai.calls).toHaveLength(callsBefore);
    expect(spy.hexBatches).toHaveLength(0);
    expect(localVectorCacheSize()).toBe(0);
  });

  it("never reads or writes the isolate cache when HOSTED=1 or rankedRead is present", async () => {
    const { e, recipe } = await indexed();
    const vecId = (await stored(recipe))?.active as string;
    const hostedEnv = { ...e, HOSTED: "1" } as Env;

    // 1. HOSTED=1 writes nothing to the isolate cache.
    const spy1 = spyVectorFetches(hostedEnv.DB);
    expect(
      ids(await searchPage({ ...hostedEnv, DB: spy1.DB }, owner, QUERY)),
    ).toEqual([recipe]);
    expect(localVectorCacheSize()).toBe(0);
    expect(spy1.hexBatches).toHaveLength(1);

    // 2. Even if an entry exists in the isolate cache, HOSTED=1 never reads it
    // (still runs the direct hex(ls.vector) query and leaves cache untouched).
    const bogus = new Float32Array(384);
    bogus[383] = 1;
    setCachedLocalVector(MODEL, vecId, bogus);
    expect(localVectorCacheSize()).toBe(1);
    const spy2 = spyVectorFetches(hostedEnv.DB);
    expect(
      ids(await searchPage({ ...hostedEnv, DB: spy2.DB }, owner, QUERY)),
    ).toEqual([recipe]);
    expect(spy2.hexBatches).toHaveLength(1);

    // 3. Hosted WorkspaceDbDO (rankedRead) never reads or writes the isolate cache.
    clearLocalVectorCacheForTests();
    const rankedRead: NonNullable<RankingDatabase["rankedRead"]> = async (
      candidates,
      then,
      slot,
      spec,
    ) => {
      const rawCandidates = (await e.DB.prepare(candidates.sql)
        .bind(...candidates.params)
        .raw()) as unknown[][];
      const ranking = libraryRanking(spec);
      for (const [id, vec, model, dims] of rawCandidates) {
        ranking.add(
          id as string,
          vec as number[] | ArrayBuffer | null,
          model as string | null,
          dims as number | null,
        );
      }
      const matchedIds = ranking.result();
      if (!matchedIds.length) return { ids: [], rows: [] };
      const params = [...then.params];
      params[slot] = JSON.stringify(matchedIds);
      const rows = (await e.DB.prepare(then.sql)
        .bind(...params)
        .raw()) as unknown[][];
      return { ids: matchedIds, rows };
    };
    const rankedDb = new Proxy(e.DB, {
      get(db, key) {
        if (key === "rankedRead") return rankedRead;
        const v = Reflect.get(db, key);
        return typeof v === "function" ? v.bind(db) : v;
      },
    }) as RankingDatabase;
    expect(ids(await searchPage({ ...e, DB: rankedDb }, owner, QUERY))).toEqual(
      [recipe],
    );
    expect(localVectorCacheSize()).toBe(0);
  });

  it("bounds the isolate vector cache by LRU cap and validates hex vector decoding", () => {
    clearLocalVectorCacheForTests();
    expect(LOCAL_VECTOR_CACHE_MAX).toBe(4096);

    const v = (x: number) => new Float32Array([x, Math.sqrt(1 - x * x)]);
    setCachedLocalVector("gen-a", "b:1", v(1), 3);
    setCachedLocalVector("gen-a", "b:2", v(0.8), 3);
    setCachedLocalVector("gen-a", "b:3", v(0.6), 3);
    expect(localVectorCacheSize()).toBe(3);

    // Touch b:1 so b:2 becomes least-recently-used.
    expect(getCachedLocalVector("gen-a", "b:1", 2)?.[0]).toBeCloseTo(1, 5);
    // Different generation never collides.
    expect(getCachedLocalVector("gen-b", "b:1", 2)).toBeUndefined();

    // Inserting b:4 evicts b:2 and keeps size capped at 3.
    setCachedLocalVector("gen-a", "b:4", v(0.5), 3);
    expect(localVectorCacheSize()).toBe(3);
    expect(getCachedLocalVector("gen-a", "b:2", 2)).toBeUndefined();
    expect(getCachedLocalVector("gen-a", "b:1", 2)).toBeDefined();
    expect(getCachedLocalVector("gen-a", "b:3", 2)).toBeDefined();
    expect(getCachedLocalVector("gen-a", "b:4", 2)).toBeDefined();

    // Default maxEntries cap is enforced.
    clearLocalVectorCacheForTests();
    const unit = new Float32Array(2);
    unit[0] = 1;
    for (let i = 0; i < LOCAL_VECTOR_CACHE_MAX + 25; i++) {
      setCachedLocalVector("gen-cap", `b:${i}`, unit);
    }
    expect(localVectorCacheSize()).toBe(LOCAL_VECTOR_CACHE_MAX);
    expect(getCachedLocalVector("gen-cap", "b:0", 2)).toBeUndefined();
    expect(
      getCachedLocalVector("gen-cap", `b:${LOCAL_VECTOR_CACHE_MAX + 24}`, 2),
    ).toBeDefined();

    // decodeHexVector validates hex, length, finiteness, zero-norm, and normalizes unnormalized inputs.
    const toHex = (buf: ArrayBuffer) =>
      Array.from(new Uint8Array(buf), (b) =>
        b.toString(16).padStart(2, "0"),
      ).join("");
    const encoded = encodeVector([3, 4], 2) as ArrayBuffer;
    const decoded = decodeHexVector(toHex(encoded), 2);
    expect(decoded?.[0]).toBeCloseTo(0.6, 5);
    expect(decoded?.[1]).toBeCloseTo(0.8, 5);
    const unnorm = decodeHexVector(toHex(new Float32Array([3, 4]).buffer), 2);
    expect(unnorm?.[0]).toBeCloseTo(0.6, 5);
    expect(unnorm?.[1]).toBeCloseTo(0.8, 5);
    expect(
      decodeHexVector(toHex(new Float32Array([0, 0]).buffer), 2),
    ).toBeNull();
    expect(
      decodeHexVector(toHex(new Float32Array([Number.NaN, 1]).buffer), 2),
    ).toBeNull();
    expect(decodeHexVector("zzzzzzzzzzzzzzzz", 2)).toBeNull();
    expect(decodeHexVector("0011", 2)).toBeNull();
  });

  it("retains warm cache hits in a per-batch snapshot when concurrent LRU eviction happens during embed", async () => {
    const { e, ai, recipe } = await indexed();
    const vecId = (await stored(recipe))?.active as string;
    const spy = spyVectorFetches(e.DB);

    // 1st search warms `recipe` in the isolate LRU cache.
    expect(ids(await searchPage({ ...e, DB: spy.DB }, owner, QUERY))).toEqual([
      recipe,
    ]);
    expect(spy.hexBatches).toHaveLength(1);
    expect(getCachedLocalVector(MODEL, vecId, 384)).toBeDefined();

    // 2nd search gets a warm hit in warmVectors(), then embed is held while
    // 4,096 distinct vectors completely evict `recipe` from the global LRU.
    spy.hexBatches.length = 0;
    const entered = deferred<void>();
    const release = deferred<void>();
    ai.holdNext = {
      entered: () => entered.resolve(),
      release: release.promise,
    };

    const running = searchPage({ ...e, DB: spy.DB }, owner, QUERY);
    await entered.promise;
    const filler = new Float32Array(384);
    filler[0] = 1;
    for (let i = 0; i < LOCAL_VECTOR_CACHE_MAX; i++) {
      setCachedLocalVector(MODEL, `b:evict-${i}`, filler);
    }
    expect(localVectorCacheSize()).toBe(LOCAL_VECTOR_CACHE_MAX);
    expect(getCachedLocalVector(MODEL, vecId, 384)).toBeUndefined();

    release.resolve();
    const found = await running;
    expect(ids(found)).toEqual([recipe]);
    expect(found.items[0]).toMatchObject({ matchKind: "semantic" });
    expect(spy.hexBatches).toHaveLength(0);
  });

  it("preserves rank #133 in a full LIBRARY_WINDOW when the top 33 pages are revoked mid-embed with zero extra D1 RTTs", async () => {
    const lib = library();
    const revokedSeed = await page(owner, {
      title: "Top Revoked",
      content: "saffron saffron saffron",
    });
    const runnerUp = await page(owner, {
      title: "Readable Runner Up",
      content: "saffron saffron saffron",
    });
    await indexLibrary(lib.e);

    // 133 matching pages shared to reader:
    // - #1..#33: revokedSeed + 32 revoked clones (score 0.99) -> all 33 revoked mid-embed
    // - #34..#132: 99 surviving clones (score 0.85)
    // - #133: runnerUp (score 0.70)
    await clone(revokedSeed, 32);
    await clone(runnerUp, 99);
    const unit = (x: number) => {
      const v = new Float32Array(384);
      v[0] = x;
      v[1] = Math.sqrt(1 - x * x);
      return v;
    };
    const { email } = reader.member;
    await putShare(E, owner.member, revokedSeed, { email, role: "viewer" });
    await putShare(E, owner.member, runnerUp, { email, role: "viewer" });
    await E.DB.batch([
      E.DB.prepare(
        "update library_search_state set vector=?1 where artifact_id=?2 or artifact_id like ?3",
      ).bind(unit(0.99).buffer, revokedSeed, `%-clone-${revokedSeed}-%`),
      E.DB.prepare(
        "update library_search_state set vector=?1 where artifact_id like ?2",
      ).bind(unit(0.85).buffer, `%-clone-${runnerUp}-%`),
      E.DB.prepare(
        "update library_search_state set vector=?1 where artifact_id=?2",
      ).bind(unit(0.7).buffer, runnerUp),
      E.DB.prepare(
        `insert into shares(artifact_id,email,role,created_by,created_at)
         select id, lower(?1), 'viewer', ?2, 1 from artifacts
         where id like ?3 or id like ?4`,
      ).bind(
        email,
        owner.userId,
        `%-clone-${revokedSeed}-%`,
        `%-clone-${runnerUp}-%`,
      ),
      E.DB.prepare("delete from library_search_changes"),
    ]);

    const revokedIds = (
      await E.DB.prepare("select id from artifacts where id=?1 or id like ?2")
        .bind(revokedSeed, `%-clone-${revokedSeed}-%`)
        .all<{ id: string }>()
    ).results.map((r) => r.id);
    expect(revokedIds).toHaveLength(33);

    const entered = deferred<void>();
    const release = deferred<void>();
    const ai = lib.e.AI as unknown as { run(): Promise<unknown> };
    vi.spyOn(ai, "run").mockImplementation(async () => {
      entered.resolve();
      await release.promise;
      return { data: [Array.from(unit(1))] };
    });

    let resolveQueries = 0;
    const DB = new Proxy(lib.e.DB, {
      get(db, key) {
        const v = Reflect.get(db, key);
        if (key !== "prepare") return typeof v === "function" ? v.bind(db) : v;
        return (query: string) => {
          if (query.includes("cast(je.key as integer) as rank"))
            resolveQueries++;
          return db.prepare(query);
        };
      },
    });

    const running = searchPage({ ...lib.e, DB }, reader, QUERY, "&limit=100");
    await entered.promise;
    // Bulk-revoke all 33 top-ranked pages while embed is in flight (after ACL IDs prefetch).
    await E.DB.prepare(
      "delete from shares where email=lower(?1) and (artifact_id=?2 or artifact_id like ?3)",
    )
      .bind(email, revokedSeed, `%-clone-${revokedSeed}-%`)
      .run();
    release.resolve();

    const found = await running;
    const matchedIds = ids(found);
    expect(matchedIds).toHaveLength(100);
    for (const revId of revokedIds) expect(matchedIds).not.toContain(revId);
    expect(matchedIds[99]).toBe(runnerUp);
    expect(resolveQueries).toBe(1);
  });
});
