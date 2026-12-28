import {
  createExecutionContext,
  evictDurableObject,
  waitOnExecutionContext,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, expect, it, vi } from "vitest";
import { callerOf } from "../../src/auth/authz.js";
import { DIRECTORY_SYNC_CRON, scheduled } from "../../src/cron.js";
import type { Env } from "../../src/env.js";
import { type SharedEnv, withTenantEnv } from "../../src/multitenant/env.js";
import shared, {
  purgeTenantRecall,
  reconcileTenantRecall,
} from "../../src/multitenant/index.js";
import { mintRequestCaller } from "../../src/page-reads/caller.js";
import {
  drainRecallDeletes,
  embedMemoryPages,
  listUserDecisions,
  memorySearch,
  reconcileUserWords,
} from "../../src/page-reads/index.js";
import {
  embedUserWords,
  pauseRecall,
  recallMode,
} from "../../src/services/user-word-recall.js";
import { getUser } from "../../src/services/users.js";
import { createTrackedExecutionContext, deferred } from "../helpers.js";
import { fakeAi, fakeVectorize } from "../recall-fakes.js";
import { tenant } from "./fixture.js";

// Shared AI and index, real per-install SQLite DOs. Even user, page, comment,
// revision and logical vector IDs collide between these workspaces.
function bindings() {
  const ai = fakeAi();
  const index = fakeVectorize();
  const writes = vi.spyOn(index, "upsert");
  const lookups = vi.spyOn(index, "getByIds");
  const base = { ...env, AI: ai, RECALL_INDEX: index } as unknown as SharedEnv;
  return { ai, index, writes, lookups, base };
}

async function workspace(
  base: SharedEnv,
  id: string,
  text: string,
  { limit = 4, flags = "memory.enabled,memory.semantic_recall" } = {},
) {
  const config = tenant(id);
  config.vars.FLAG_OVERRIDES = flags;
  config.vars.RECALL_DAILY_LIMIT = String(limit);
  const e = withTenantEnv(base, config);
  const { DB } = e;
  await DB.batch([
    DB.prepare(
      "insert into users(id,email,name,role,created_at) values('u',?,'Owner','owner',1)",
    ).bind(e.OWNER_EMAIL),
    DB.prepare(
      "insert into folders(id,space_id,name,kind,depth,created_by,created_at,updated_at) values('root','u','Memory','sealed',1,'u',1,1)",
    ),
    DB.prepare(`insert into artifacts(id,owner_id,folder_id,title,format,current_version,comments,created_at,updated_at)
      values('note','u','root',?1,'markdown',1,1,1,1),('page','u',null,'Page','markdown',1,1,1,1)`).bind(
      text,
    ),
    DB.prepare(
      "insert into memory_meta(artifact_id,user_id) values('note','u')",
    ),
    DB.prepare(
      "insert into artifact_search(rowid,artifact_id,title,body) select rowid,id,title,title from artifacts where id='note'",
    ),
    DB.prepare(`insert into user_words(artifact_id,thread_id,comment_id,kind,user_id,at,text,guest_text,eligible,keywords,guest_keywords)
      values('page','thread','comment','decision','u','2026-01-01T00:00:00.000Z',?1,?1,0,json_array(?1),json_array(?1))`).bind(
      text,
    ),
  ]);
  const caller = mintRequestCaller(callerOf(await getUser(e, "u")));
  const memory = (q: string) =>
    memorySearch(
      e,
      caller,
      { q, scopes: ["memory", "decisions"] },
      { allowWorkspace: true },
    );
  const decisions = (q: string) => listUserDecisions(e, caller, null, { q });
  async function health() {
    const ctx = createTrackedExecutionContext({ TENANT: config });
    const res = await shared.fetch(
      new Request(`https://${e.APP_HOST}/healthz`) as Parameters<
        typeof shared.fetch
      >[0],
      base,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(Object.keys(body as object).sort()).toEqual([
      "installId",
      "oauthStore",
      "ok",
      "plan",
      "recall",
      "version",
    ]);
    return body;
  }
  return { e, config, memory, decisions, health };
}

async function tick(e: Env) {
  const ctx = createExecutionContext();
  await scheduled({ cron: DIRECTORY_SYNC_CRON }, e, ctx);
  await waitOnExecutionContext(ctx);
}

afterEach(() => vi.restoreAllMocks());

it("gates the hosted tick, all three drain stages, both searches and health before any binding call", async () => {
  const { base, ai, index, lookups } = bindings();
  // Default off despite both bindings and memory.enabled. No workspace
  // enrollment is allowed to switch on the shared AI resource.
  const a = await workspace(base, "ioff00000001", "saffron", {
    flags: "memory.enabled",
  });
  const { DB } = a.e;
  await DB.batch([
    DB.prepare("insert into settings(key,value) values('labs_flags',?)").bind(
      JSON.stringify({ autoEnroll: true, enabled: [], disabled: [] }),
    ),
    // Reconciliation has real work if the gate leaks.
    DB.prepare(`insert into user_word_vectors(vector_id,artifact_id,comment_id,user_id,kind,at,model)
      values('old','page','gone','u','decision','2026-01-01T00:00:00.000Z','old')`),
  ]);
  await tick(a.e);
  // Even pending deletion work cannot open the ordinary read/write paths.
  await DB.prepare(
    "insert into user_word_vector_deletes(vector_id) values('orphan')",
  ).run();
  await embedUserWords(a.e);
  await embedMemoryPages(a.e);
  await reconcileUserWords(a.e);
  expect(await a.health()).toMatchObject({ recall: "keyword" });
  expect(await a.memory("saffron")).toMatchObject({
    recall: "keyword",
    hits: [{ kind: "memory" }, { kind: "decision" }],
  });
  expect(await a.decisions("saffron")).toMatchObject({
    recall: "keyword",
    entries: [{ text: "saffron" }],
  });
  expect(ai.calls).toHaveLength(0);
  expect(lookups).not.toHaveBeenCalled();
  expect(index.upserts).toHaveLength(0);
  expect(index.deletes).toHaveLength(0);
  expect(index.queries).toHaveLength(0);
  expect(
    await a.e.DB.prepare("select attempts from user_words_embed_queue").first(),
  ).toEqual({ attempts: 0 });
  expect(
    await a.e.DB.prepare(
      "select n from counters where key='recall:embeddings'",
    ).first(),
  ).toBeNull();
});

it("isolates vector lookups and daily spend across eviction and the UTC day boundary", async () => {
  const midnight = Date.UTC(2027, 0, 1);
  const clock = vi.spyOn(Date, "now").mockReturnValue(midnight - 1);
  const { base, ai, index, writes, lookups } = bindings();
  const [a, b] = await Promise.all([
    workspace(base, "irecall0000a", "saffron"),
    workspace(base, "irecall0000b", "launch"),
  ]);
  await Promise.all([tick(a.e), tick(b.e)]);
  expect(ai.documents()).toHaveLength(4);
  expect(index.store.size).toBe(4);
  for (const {
    config: { installId },
  } of [a, b]) {
    expect(writes).toHaveBeenCalledWith([
      expect.objectContaining({
        id: `${installId}:m:note`,
        namespace: installId,
        metadata: expect.objectContaining({ installId, s: "page" }),
      }),
    ]);
    expect(writes).toHaveBeenCalledWith([
      expect.objectContaining({
        id: expect.stringMatching(`^${installId}:w:`),
        namespace: installId,
        metadata: expect.objectContaining({ installId, s: "word" }),
      }),
    ]);
  }
  expect(await a.health()).toMatchObject({ recall: "hybrid" });
  expect(await a.memory("paprika")).toMatchObject({
    recall: "hybrid",
    hits: [{ title: "saffron" }, { snippet: "saffron" }],
  });
  // Two index scopes share just one query embedding.
  expect(ai.queries()).toHaveLength(1);
  expect(index.queries).toHaveLength(2);
  for (const query of index.queries) {
    expect(query).toMatchObject({
      namespace: a.config.installId,
      filter: { installId: a.config.installId, u: "u" },
    });
  }
  expect(await a.decisions("paprika")).toMatchObject({
    recall: "hybrid",
    entries: [{ text: "saffron" }],
  });
  expect(await a.health()).toMatchObject({ recall: "keyword" });
  await evictDurableObject(base.WORKSPACE_DB.getByName(a.config.installId));
  lookups.mockClear();
  await tick(a.e);
  expect(await a.memory("saffron")).toMatchObject({
    recall: "keyword",
    hits: [{ kind: "memory" }, { kind: "decision" }],
  });
  expect(await a.decisions("saffron")).toMatchObject({
    recall: "keyword",
    entries: [{ text: "saffron" }],
  });
  expect(lookups).not.toHaveBeenCalled();
  expect(ai.calls).toHaveLength(6);
  expect(index.queries).toHaveLength(3);

  expect(await b.health()).toMatchObject({ recall: "hybrid" });
  expect(await b.memory("paprika")).toMatchObject({
    recall: "hybrid",
    hits: [],
  });
  expect(await b.decisions("shipping")).toMatchObject({
    recall: "hybrid",
    entries: [{ text: "launch" }],
  });
  expect(index.queries.at(-1)).toMatchObject({
    namespace: b.config.installId,
    filter: { installId: b.config.installId },
  });

  clock.mockReturnValue(midnight);
  expect(await a.health()).toMatchObject({ recall: "hybrid" });
  expect(await a.memory("paprika")).toMatchObject({
    recall: "hybrid",
    hits: [{ title: "saffron" }, { snippet: "saffron" }],
  });
  expect(
    await a.e.DB.prepare(
      "select day,n from counters where key='recall:embeddings'",
    ).first(),
  ).toEqual({ day: "2027-01-01", n: 1 });
  expect(await recallMode(b.e)).toBe("hybrid");
});

it("allows only one concurrent caller to use the last input", async () => {
  vi.spyOn(Date, "now").mockReturnValue(Date.UTC(2026, 11, 31, 12));
  const { base, ai, index } = bindings();
  const a = await workspace(base, "irace0000001", "saffron", { limit: 1 });
  const results = await Promise.all([
    a.memory("saffron"),
    a.decisions("saffron"),
    a.decisions("saffron"),
  ]);
  expect(results.map((r) => r.recall).sort()).toEqual([
    "hybrid",
    "keyword",
    "keyword",
  ]);
  expect(ai.queries()).toHaveLength(1);
  expect(index.queries.length).toBe(results[0].recall === "hybrid" ? 2 : 1);
  expect(await a.health()).toMatchObject({ recall: "keyword" });
});

it("stops a tick at the cap and resumes a partial note batch on the next day", async () => {
  const { base, ai, index, lookups } = bindings();
  const a = await workspace(base, "inotes000001", "saffron", { limit: 1 });
  const { DB } = a.e;
  await DB.batch([
    DB.prepare(`insert into artifacts(id,owner_id,folder_id,title,format,current_version,comments,created_at,updated_at)
      values('new','u','root','launch','markdown',1,1,2,2)`),
    DB.prepare(
      "insert into memory_meta(artifact_id,user_id) values('new','u')",
    ),
    DB.prepare(
      "insert into artifact_search(rowid,artifact_id,title,body) select rowid,id,title,title from artifacts where id='new'",
    ),
  ]);
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.UTC(2026, 11, 31));
  await tick(a.e);
  expect(index.store.size).toBe(1);
  // Recorded words spent the last input. The note stage skipped even its lookup.
  expect(lookups).not.toHaveBeenCalled();
  clock.mockReturnValue(Date.UTC(2027, 0, 1));
  await tick(a.e);
  expect(index.store.has("inotes000001:m:new")).toBe(true);
  expect(index.store.has("inotes000001:m:note")).toBe(false);
  clock.mockReturnValue(Date.UTC(2027, 0, 2));
  await tick(a.e);
  expect(index.store.has("inotes000001:m:note")).toBe(true);
  expect(ai.calls.map((c) => c.input.length)).toEqual([1, 1, 1]);
});

it("charges failed batches and individual retries, deferring untouched rows", async () => {
  const { base, ai, index } = bindings();
  const a = await workspace(base, "iretry000001", "saffron", { limit: 3 });
  const { DB } = a.e;
  await DB.prepare(`insert into user_words(artifact_id,thread_id,comment_id,kind,user_id,at,text,guest_text,eligible,keywords,guest_keywords)
    select artifact_id,thread_id,'zzz',kind,user_id,at,'bad','bad',eligible,'[]','[]' from user_words where comment_id='comment'`).run();
  ai.failWhen = (text) => text.includes("bad");
  const midnight = Date.UTC(2027, 0, 1);
  await embedUserWords(a.e, midnight - 1);
  expect(ai.calls.map((c) => c.input.length)).toEqual([2, 1]);
  expect(index.store.size).toBe(1);
  const pending = DB.prepare(
    "select comment_id, attempts from user_words_embed_queue",
  );
  expect((await pending.all()).results).toEqual([
    { comment_id: "zzz", attempts: 0 },
  ]);
  expect(await recallMode(a.e, midnight - 1)).toBe("keyword");
  ai.failWhen = null;
  await embedUserWords(a.e, midnight);
  expect(index.store.size).toBe(2);
  expect((await pending.all()).results).toEqual([]);
});

it("keeps a provider allowance pause local even with daily inputs left", async () => {
  const midnight = Date.UTC(2027, 0, 1);
  const clock = vi.spyOn(Date, "now").mockReturnValue(midnight - 1);
  const { base, ai, index } = bindings();
  const a = await workspace(base, "ipause00000a", "saffron");
  const b = await workspace(base, "ipause00000b", "launch");
  ai.failWith = Object.assign(new Error("Daily neuron allocation exhausted"), {
    status: 429,
  });
  expect(await a.memory("saffron")).toMatchObject({
    recall: "keyword",
    hits: [{ kind: "memory" }, { kind: "decision" }],
  });
  ai.failWith = null;
  await tick(a.e);
  expect(await a.health()).toMatchObject({ recall: "keyword" });
  expect(ai.calls).toHaveLength(1);
  expect(index.queries).toHaveLength(0);
  expect((await b.decisions("launch")).recall).toBe("hybrid");
  clock.mockReturnValue(midnight);
  expect((await a.decisions("saffron")).recall).toBe("hybrid");
});

it.each(["off", "paused", "exhausted"] as const)(
  "durably erases only the affected installation's hard-deleted note and words while %s",
  async (state) => {
    const { base, ai, index, lookups } = bindings();
    const a = await workspace(base, `ierase0000${state[0]}a`, "saffron", {
      limit: state === "exhausted" ? 2 : 4,
    });
    const b = await workspace(base, `ierase0000${state[0]}b`, "launch");
    await tick(a.e);
    await tick(b.e);
    const { DB } = a.e;
    const ids = [...index.store.keys()];
    const mine = ids.filter((id) => id.startsWith(`${a.config.installId}:`));
    expect(mine).toHaveLength(2);
    expect(
      (
        await DB.prepare(
          "select physical_id from recall_vectors order by physical_id",
        ).all()
      ).results,
    ).toEqual(mine.sort().map((physical_id) => ({ physical_id })));
    if (state === "paused") await pauseRecall(a.e);
    const restricted =
      state === "off"
        ? withTenantEnv(base, {
            ...a.config,
            vars: { ...a.config.vars, FLAG_OVERRIDES: "memory.enabled" },
          })
        : a.e;
    expect(await recallMode(restricted)).toBe("keyword");
    await DB.prepare("delete from artifacts").run();
    const pending = DB.prepare(
      "select count(*) n from user_word_vector_deletes",
    );
    expect(await pending.first("n")).toBe(2);
    await evictDurableObject(base.WORKSPACE_DB.getByName(a.config.installId));
    lookups.mockClear();
    const calls = ai.calls.length;
    await embedMemoryPages(restricted);
    await embedUserWords(restricted);
    expect(lookups).not.toHaveBeenCalled();
    expect(index.deletes).toEqual([]);
    // A newer receipt for the other workspace cannot settle these writes.
    await drainRecallDeletes(restricted);
    expect(index.deletes).toEqual([]);
    index.settleWrites();
    // Privileged erasure needs no AI binding at all.
    await tick(state === "off" ? { ...restricted, AI: undefined } : restricted);
    expect(index.deletes.flat().sort()).toEqual(mine);
    expect([...index.store.keys()]).toEqual(
      ids.filter((id) => !mine.includes(id)),
    );
    expect(await pending.first("n")).toBe(0);
    expect(ai.calls).toHaveLength(calls);
    expect(index.queries).toHaveLength(0);
    expect(index.upserts).toHaveLength(4);
  },
);

it("does not retire an accepted delete until processed and independently absent", async () => {
  const { base, index } = bindings();
  const a = await workspace(base, "ipending000a", "saffron");
  await embedMemoryPages(a.e);
  const { DB } = a.e;
  const id = `${a.config.installId}:m:note`;
  await DB.prepare("update memory_meta set expires_at=1").run();
  await pauseRecall(a.e);
  const describe = index.describe.bind(index);
  const delayed = vi.spyOn(index, "describe");
  const deletes = vi
    .spyOn(index, "deleteByIds")
    .mockImplementationOnce(async () => {
      delayed.mockResolvedValue({
        ...(await describe()),
        processedUpToMutation: "older",
        processedUpToDatetime: new Date(0).toISOString(),
      });
      return { mutationId: "accepted" };
    });
  const queued = DB.prepare("select delete_mutation from recall_vectors");
  await tick(a.e);
  expect(await queued.first()).toEqual({ delete_mutation: "accepted" });
  await evictDurableObject(base.WORKSPACE_DB.getByName(a.config.installId));
  await tick(a.e);
  expect(deletes).toHaveBeenCalledTimes(1);
  expect(index.store.has(id)).toBe(true);
  delayed.mockResolvedValue({
    ...(await describe()),
    processedUpToMutation: "accepted",
    processedUpToDatetime: new Date(0).toISOString(),
  });
  await drainRecallDeletes(a.e);
  // The settled mutation still has a visible vector. Retain the tombstone.
  expect(await queued.first()).toEqual({ delete_mutation: null });
  delayed.mockRestore();
  await tick(a.e);
  expect(index.store.has(id)).toBe(false);
  expect(await queued.first()).toBeNull();
});

it("fences an in-flight upsert before workspace purge and will not acknowledge a pending mutation", async () => {
  const { base, index, ai } = bindings();
  const a = await workspace(base, "ipurge00000a", "saffron");
  const install = a.config.installId;
  const { DB } = a.e;
  const upsert = index.upsert.bind(index);
  const entered = deferred<void>();
  const gate = deferred<void>();
  vi.spyOn(index, "upsert").mockImplementationOnce(async (vs) => {
    entered.resolve();
    await gate.promise;
    return upsert(vs);
  });
  const writing = embedMemoryPages(a.e);
  await entered.promise;
  const id = `${install}:m:note`;
  const record = DB.prepare("select physical_id from recall_vectors");
  expect(await record.first("physical_id")).toBe(id);
  expect(await purgeTenantRecall(base, install)).toBe(false);
  expect(await recallMode(a.e)).toBe("keyword");
  await embedUserWords(a.e);
  expect(ai.calls).toHaveLength(1);
  expect(index.deletes).toHaveLength(0);
  const old = await index.describe();
  const progress = vi.spyOn(index, "describe").mockResolvedValue({
    ...old,
    processedUpToDatetime: new Date(0).toISOString(),
  });
  gate.resolve();
  await writing;
  expect(await purgeTenantRecall(base, install)).toBe(false);
  expect(index.deletes).toHaveLength(0);
  expect(index.store.has(id)).toBe(true);
  progress.mockRestore();
  expect(await purgeTenantRecall(base, install)).toBe(true);
  expect(await record.first()).toBeNull();
  expect(index.store.size).toBe(0);
  expect(await recallMode(a.e)).toBe("keyword");
  expect(await purgeTenantRecall(base, install)).toBe(true);
});

it("reconciles an audited legacy inventory, rejects foreign IDs and resumes purge in bounded batches", async () => {
  const { base, index } = bindings();
  const a = await workspace(base, "ilegacy0000a", "saffron");
  const install = a.config.installId;
  await embedMemoryPages(a.e);
  const legacy = Array.from({ length: 24 }, (_, n) => `${install}:m:lost${n}`);
  const foreign = "ilegacy0000b:m:lost";
  await index.upsert([...legacy, foreign].map((id) => ({ id, values: [0] })));
  await expect(
    reconcileTenantRecall(base, install, [...legacy, foreign]),
  ).rejects.toThrow("Invalid recall inventory");
  await expect(purgeTenantRecall(base, "bad")).rejects.toThrow(
    "Invalid workspace",
  );
  await reconcileTenantRecall(base, install, [...legacy, `${install}:m:note`]);
  await drainRecallDeletes(a.e);
  expect(index.deletes[0]).toHaveLength(20);
  expect(index.store.has(`${install}:m:note`)).toBe(true);
  expect(
    await purgeTenantRecall({ ...base, RECALL_INDEX: undefined }, install),
  ).toBe(false);
  await evictDurableObject(base.WORKSPACE_DB.getByName(install));
  index.settleWrites();
  expect(await purgeTenantRecall(base, install)).toBe(true);
  expect([...index.store.keys()]).toEqual([foreign]);
});

it.each(["never", "cursor", "inventory", "word", "pending"] as const)(
  "unbound workspace purge distinguishes speculative legacy notes from actual writes (%s)",
  async (evidence) => {
    const { base, index, lookups, ai } = bindings();
    const unbound = { ...base, RECALL_INDEX: undefined };
    const install = `inoindex000${evidence[0]}`;
    const { e, config } = await workspace(unbound, install, "saffron");
    const { DB } = e;
    // Exactly the speculative note backfill produced by migration 0118.
    await DB.prepare(`insert into recall_vectors(vector_id,artifact_id,user_id)
      select 'm:' || artifact_id,artifact_id,user_id from memory_meta`).run();
    if (evidence === "cursor")
      await DB.prepare(
        "insert into settings(key,value) values('memory_embed_cursor','')",
      ).run();
    if (evidence === "inventory")
      await reconcileTenantRecall(unbound, install, [`${install}:m:note`]);
    if (evidence === "word")
      await DB.prepare(`insert into user_word_vectors(vector_id,artifact_id,comment_id,user_id,kind,at,model)
        values('w:prior','page','comment','u','decision','2026-01-01T00:00:00.000Z','old')`).run();
    if (evidence === "pending")
      await DB.prepare(
        "insert into user_word_vector_deletes(vector_id) values('w:prior')",
      ).run();
    if (evidence !== "never") {
      const suffix =
        evidence === "word" || evidence === "pending" ? "w:prior" : "m:note";
      await index.upsert([{ id: `${install}:${suffix}`, values: [0] }]);
    }
    expect(await purgeTenantRecall(unbound, install)).toBe(
      evidence === "never",
    );
    await evictDurableObject(base.WORKSPACE_DB.getByName(install));
    expect(await purgeTenantRecall(unbound, install)).toBe(
      evidence === "never",
    );
    expect(await recallMode(withTenantEnv(base, config))).toBe("keyword");
    expect(lookups).not.toHaveBeenCalled();
    expect(index.deletes).toEqual([]);
    if (evidence !== "never") {
      expect(index.store.size).toBe(1);
      expect(await purgeTenantRecall(base, install)).toBe(true);
      expect(index.store.size).toBe(0);
    }
    expect(ai.calls).toHaveLength(0);
  },
);

it.each([5_000, 30_000])(
  "keeps an absent ID pending across concurrent purges with %i ms clock skew until the deletion receipt settles",
  async (skew) => {
    const { base, index, lookups } = bindings();
    const a = await workspace(
      base,
      skew === 5000 ? "iabsent0000a" : "iabsent0000b",
      "saffron",
    );
    const install = a.config.installId;
    const describe = index.describe.bind(index);
    const watermark = Date.now() + skew;
    const progress = vi.spyOn(index, "describe").mockResolvedValue({
      ...(await describe()),
      processedUpToDatetime: new Date(watermark).toISOString(),
    });
    await embedMemoryPages(a.e);
    const read = async (field: "write_at" | "delete_at") =>
      a.e.DB.prepare(
        "select write_at,delete_at from recall_vectors",
      ).first<number>(field);
    expect(await read("write_at")).toBeGreaterThanOrEqual(watermark + 60_000);
    lookups.mockClear();
    const purge = () => purgeTenantRecall(base, install);
    expect(await purge()).toBe(false);
    expect(index.deletes).toEqual([]);
    const old = await describe();
    progress.mockResolvedValue({
      ...old,
      processedUpToDatetime: new Date(watermark).toISOString(),
    });
    expect(await Promise.all([purge(), purge()])).toEqual([false, false]);
    expect(index.deletes).toEqual([[`${install}:m:note`]]);
    expect(index.store.size).toBe(0);
    expect(lookups).not.toHaveBeenCalled();
    const receipt = await a.e.DB.prepare(
      "select delete_mutation from recall_vectors",
    ).first<string>("delete_mutation");
    expect(receipt).toBeTruthy();
    expect(await read("delete_at")).toBeGreaterThanOrEqual(watermark + 60_000);
    expect(await purge()).toBe(false);
    progress.mockResolvedValue({
      ...old,
      processedUpToMutation: String(receipt),
      processedUpToDatetime: new Date(0).toISOString(),
    });
    expect(await purge()).toBe(true);
    expect(lookups).toHaveBeenCalledWith([`${install}:m:note`]);
    expect(index.deletes).toHaveLength(1);
  },
);

it("tracks an in-flight decision ID before a concurrent word deletion can remove its source", async () => {
  const { base, index } = bindings();
  const a = await workspace(base, "iwords00000a", "saffron", { limit: 1 });
  const { DB } = a.e;
  const upsert = index.upsert.bind(index);
  const entered = deferred<void>();
  const gate = deferred<void>();
  vi.spyOn(index, "upsert").mockImplementationOnce(async (vs) => {
    entered.resolve();
    await gate.promise;
    return upsert(vs);
  });
  const writing = embedUserWords(a.e);
  await entered.promise;
  const row = DB.prepare(
    "select physical_id from recall_vectors where comment_id='comment'",
  );
  const physical = await row.first<string>("physical_id");
  expect(physical).toMatch(/^iwords00000a:w:/);
  expect(await recallMode(a.e)).toBe("keyword");
  await DB.prepare("delete from user_words").run();
  expect(
    await DB.prepare("select count(*) n from user_word_vector_deletes").first(
      "n",
    ),
  ).toBe(1);
  await drainRecallDeletes(a.e);
  expect(index.deletes).toEqual([]);
  gate.resolve();
  await writing;
  expect(index.deletes).toEqual([[physical]]);
  expect(index.store.size).toBe(0);
  expect(await row.first()).toBeNull();
  expect(
    await DB.prepare("select * from user_word_vectors").first(),
  ).toBeNull();
});

it("purges 6,000 tenant vectors in bounded batched passes respecting deleteByIds <= 100, getByIds <= 20, and D1 bind limits", async () => {
  const { base, index, lookups } = bindings();
  const a = await workspace(base, "ibulk000000a", "saffron");
  const install = a.config.installId;
  const { DB } = a.e;

  const total = 6000;
  const foreign = "ibulk000000b:m:keep";
  await index.upsert([{ id: foreign, values: [0] }]);

  // Seed 6,000 vectors into both the shared Vectorize fake and tenant recall_vectors ledger.
  const logicalIds = Array.from({ length: total }, (_, i) => `m:v${i}`);
  for (let i = 0; i < total; i += 1000) {
    const chunk = logicalIds.slice(i, i + 1000);
    await index.upsert(
      chunk.map((id) => ({ id: `${install}:${id}`, values: [0] })),
    );
    await DB.prepare(
      `insert into recall_vectors(vector_id, physical_id, artifact_id, user_id)
       select value, ?1 || value, 'note', 'u' from json_each(?2)`,
    )
      .bind(`${install}:`, JSON.stringify(chunk))
      .run();
  }
  expect(index.store.size).toBe(total + 1);

  let maxBindParams = 0;

  lookups.mockClear();

  // Run full 6,000-vector purge via purgeTenantRecall.
  let passes = 0;
  let done = false;
  while (!done && passes < 50) {
    passes++;
    done = await purgeTenantRecall(base, install);
  }

  expect(done).toBe(true);
  const deleteLens = index.deletes.map((ids) => ids.length);
  const getLens = lookups.mock.calls.map(([ids]) => ids.length);
  // 6,000 vectors at 500/pass = 12 passes, chunked into 100-ID deleteByIds calls (60 calls).
  expect(passes).toBe(12);
  expect(deleteLens.length).toBe(60);
  expect(Math.max(...deleteLens)).toBeLessThanOrEqual(100);
  expect(Math.max(...deleteLens)).toBe(100);
  expect(getLens.length).toBe(300);
  expect(Math.max(...getLens)).toBeLessThanOrEqual(20);
  expect(Math.min(...getLens)).toBeGreaterThan(0);
  expect([...index.store.keys()]).toEqual([foreign]);
  expect(
    await DB.prepare("select count(*) as n from recall_vectors").first("n"),
  ).toBe(0);
  expect(
    await DB.prepare(
      "select count(*) as n from user_word_vector_deletes",
    ).first("n"),
  ).toBe(0);

  // Idempotent on subsequent call.
  expect(await purgeTenantRecall(base, install)).toBe(true);
  expect(index.deletes.length).toBe(60);

  // Verify D1 bind-parameter ceiling (< 100) on a 1,200-vector drainRecallDeletes call.
  const moreIds = Array.from({ length: 1200 }, (_, i) => `m:b${i}`);
  for (let i = 0; i < moreIds.length; i += 600) {
    const chunk = moreIds.slice(i, i + 600);
    await index.upsert(
      chunk.map((id) => ({ id: `${install}:${id}`, values: [0] })),
    );
    await DB.batch([
      DB.prepare(
        `insert into recall_vectors(vector_id, physical_id, artifact_id, user_id)
         select value, ?1 || value, 'note', 'u' from json_each(?2)`,
      ).bind(`${install}:`, JSON.stringify(chunk)),
      DB.prepare(
        `insert or ignore into user_word_vector_deletes(vector_id)
         select value from json_each(?1)`,
      ).bind(JSON.stringify(chunk)),
    ]);
  }
  const origPrepare = DB.prepare.bind(DB);
  vi.spyOn(DB, "prepare").mockImplementation((query: string) => {
    const s = origPrepare(query);
    const origBind = s.bind.bind(s);
    s.bind = (...vals: unknown[]) => {
      if (vals.length > maxBindParams) maxBindParams = vals.length;
      return origBind(...vals);
    };
    return s;
  });
  let drainPasses = 0;
  let drainDone = false;
  while (!drainDone && drainPasses < 10) {
    drainPasses++;
    drainDone = await drainRecallDeletes(a.e, Date.now(), "workspace");
  }
  expect(drainDone).toBe(true);
  expect(drainPasses).toBe(3);
  expect(maxBindParams).toBeGreaterThan(0);
  expect(maxBindParams).toBeLessThan(100);
});

it("handles async settlement and mid-batch getByIds failure across >1,000 vectors without duplicate deletes", async () => {
  const { base, index, lookups } = bindings();
  const a = await workspace(base, "iasync00000a", "saffron");
  const install = a.config.installId;
  const { DB } = a.e;

  const total = 1500;
  const logicalIds = Array.from({ length: total }, (_, i) => `m:a${i}`);
  for (let i = 0; i < total; i += 500) {
    const chunk = logicalIds.slice(i, i + 500);
    await index.upsert(
      chunk.map((id) => ({ id: `${install}:${id}`, values: [0] })),
    );
    await DB.prepare(
      `insert into recall_vectors(vector_id, physical_id, artifact_id, user_id)
       select value, ?1 || value, 'note', 'u' from json_each(?2)`,
    )
      .bind(`${install}:`, JSON.stringify(chunk))
      .run();
  }

  // Simulate async Vectorize: deleteByIds returns a receipt that is NOT yet
  // processed on the immediate describe() check, and settles on the next pass.
  let settledTime = 0;
  const origDescribe = index.describe.bind(index);
  vi.spyOn(index, "describe").mockImplementation(async () => ({
    ...(await origDescribe()),
    processedUpToMutation: "none",
    processedUpToDatetime: new Date(settledTime).toISOString(),
  }));

  // Also inject a single transient getByIds failure midway through verifying
  // the first settled 500-vector batch to prove partial progress + no re-delete.
  lookups.mockRestore();
  let getCalls = 0;
  const origGet = index.getByIds.bind(index);
  vi.spyOn(index, "getByIds").mockImplementation(async (ids) => {
    expect(ids.length).toBeLessThanOrEqual(20);
    getCalls++;
    if (getCalls === 5) throw new Error("transient getByIds error");
    return origGet(ids);
  });

  let passes = 0;
  let done = false;
  while (!done && passes < 20) {
    passes++;
    // Mutations accepted in earlier passes settle before the next pass starts.
    if (passes > 3) settledTime = Date.now() + 120_000;
    done = await purgeTenantRecall(base, install);
  }

  expect(done).toBe(true);
  // 3 delete passes + 3 verify passes + 1 retry pass after the injected getByIds fault = 7 passes.
  expect(passes).toBe(7);
  // Exactly 15 deleteByIds calls (3 passes × 5 chunks of 100) — the getByIds retry did NOT re-issue deleteByIds.
  expect(index.deletes).toHaveLength(15);
  for (const batch of index.deletes) {
    expect(batch.length).toBe(100);
  }
  expect(index.store.size).toBe(0);
  expect(
    await DB.prepare("select count(*) as n from recall_vectors").first("n"),
  ).toBe(0);
});

it("breaks write_mutation deadlock on an idle index after 60s without weakening settlement proof or spamming barriers", async () => {
  const t0 = Date.UTC(2027, 1, 1);
  const clock = vi.spyOn(Date, "now").mockReturnValue(t0);
  const { base, index } = bindings();
  const a = await workspace(base, "iwdead00000a", "saffron");
  const b = await workspace(base, "iwdead00000b", "launch");
  const installA = a.config.installId;
  const { DB } = a.e;

  // Two upserts land within 60s: tenant A at t0, tenant B at t0 + 1s.
  // Tenant B's receipt overwrites processedUpToMutation while
  // processedUpToDatetime stays frozen at t0 + 1_001 (never calling settleWrites).
  await embedMemoryPages(a.e);
  clock.mockReturnValue(t0 + 1_000);
  await embedMemoryPages(b.e);

  const frozen = await index.describe();
  const describe = index.describe.bind(index);
  expect(Date.parse(String(frozen.processedUpToDatetime))).toBe(t0 + 1_001);
  expect(index.store.has(`${installA}:m:note`)).toBe(true);
  expect(index.store.has(`${b.config.installId}:m:note`)).toBe(true);

  // Before the 60s settlement margin elapses, no delete or barrier is sent.
  clock.mockReturnValue(t0 + 30_000);
  expect(await purgeTenantRecall(base, installA)).toBe(false);
  expect(index.deletes).toEqual([]);
  expect(
    await DB.prepare("select count(*) as n from recall_vectors").first("n"),
  ).toBe(1);

  // Advance wall clock past t0 + 61s while simulating an async Vectorize index
  // that has not yet processed the barrier mutation.
  clock.mockReturnValue(t0 + 65_000);
  const lagDescribe = vi.spyOn(index, "describe").mockResolvedValue(frozen);

  // A transient barrier error must release the cooldown so the next retry runs.
  index.failWrites = new Error("transient barrier error");
  expect(await purgeTenantRecall(base, installA)).toBe(false);
  index.failWrites = null;
  expect(index.deletes).toEqual([]);

  // First post-margin call emits exactly one tenant-scoped barrier delete, but
  // does NOT delete the real vector or drop the row while describe() is frozen.
  expect(await purgeTenantRecall(base, installA)).toBe(false);
  expect(index.deletes).toEqual([[`${installA}:b:settle`]]);
  expect(index.store.has(`${installA}:m:note`)).toBe(true);
  expect(
    await DB.prepare("select count(*) as n from recall_vectors").first("n"),
  ).toBe(1);

  // Repeated polls inside the 60s cooldown window do not spam extra barriers.
  clock.mockReturnValue(t0 + 66_000);
  expect(await purgeTenantRecall(base, installA)).toBe(false);
  clock.mockReturnValue(t0 + 67_000);
  expect(await purgeTenantRecall(base, installA)).toBe(false);
  expect(index.deletes).toEqual([[`${installA}:b:settle`]]);
  expect(index.store.has(`${installA}:m:note`)).toBe(true);
  expect(
    await DB.prepare("select count(*) as n from recall_vectors").first("n"),
  ).toBe(1);

  // Once Vectorize confirms processing the barrier, processedUpToDatetime is
  // t0 + 65_001 > write_at (t0 + 60_000), so purge completes cleanly.
  lagDescribe.mockImplementation(describe);
  clock.mockReturnValue(t0 + 68_000);
  expect(await purgeTenantRecall(base, installA)).toBe(true);
  expect(index.deletes).toEqual([
    [`${installA}:b:settle`],
    [`${installA}:m:note`],
  ]);
  expect(index.store.has(`${installA}:m:note`)).toBe(false);
  expect(index.store.has(`${b.config.installId}:m:note`)).toBe(true);
  expect(
    await DB.prepare("select count(*) as n from recall_vectors").first("n"),
  ).toBe(0);
  expect(
    await DB.prepare(
      "select count(*) as n from user_word_vector_deletes",
    ).first("n"),
  ).toBe(0);
});

it("breaks delete_mutation deadlock across multi-batch purges after 60s while preserving absence verification", async () => {
  const t0 = Date.UTC(2027, 1, 2);
  const clock = vi.spyOn(Date, "now").mockReturnValue(t0);
  const { base, index } = bindings();
  const a = await workspace(base, "iddead00000a", "saffron");
  const install = a.config.installId;
  const { DB } = a.e;

  const foreign = "iddead00000b:m:keep";
  await index.upsert([{ id: foreign, values: [0] }]);

  // Seed 600 vectors (two DELETE_BATCH=500 delete passes: 500 + 100).
  const total = 600;
  const logicalIds = Array.from({ length: total }, (_, i) => `m:d${i}`);
  await index.upsert(
    logicalIds.map((id) => ({ id: `${install}:${id}`, values: [0] })),
  );
  await DB.prepare(
    `insert into recall_vectors(vector_id, physical_id, artifact_id, user_id)
     select value, ?1 || value, 'note', 'u' from json_each(?2)`,
  )
    .bind(`${install}:`, JSON.stringify(logicalIds))
    .run();

  // Simulate async Vectorize: track accepted receipts separately from what
  // describe() reports as processed.
  let processedMutation = "init";
  let processedTime = t0 - 1_000;
  const origDescribe = index.describe.bind(index);
  vi.spyOn(index, "describe").mockImplementation(async () => ({
    ...(await origDescribe()),
    processedUpToMutation: processedMutation,
    processedUpToDatetime: new Date(processedTime).toISOString(),
  }));
  const origDelete = index.deleteByIds.bind(index);
  const acceptedReceipts: { mutationId: string; at: number }[] = [];
  vi.spyOn(index, "deleteByIds").mockImplementation(async (ids) => {
    const res = await origDelete(ids);
    acceptedReceipts.push({ mutationId: res.mutationId, at: Date.now() });
    return res;
  });

  // Pass 1 (t0): deletes first 500 vectors in 5×100 chunks (d1..d5).
  expect(await purgeTenantRecall(base, install)).toBe(false);
  // Pass 2 (t0 + 1s): deletes remaining 100 vectors (d6).
  clock.mockReturnValue(t0 + 1_000);
  expect(await purgeTenantRecall(base, install)).toBe(false);
  expect(acceptedReceipts).toHaveLength(6);

  // Vectorize finishes d1..d6 at t0 + 1s, then goes idle.
  // processedUpToMutation is d6; processedUpToDatetime stays frozen at t0 + 1s.
  processedMutation = acceptedReceipts[5].mutationId;
  processedTime = t0 + 1_000;

  // Pass 3 (t0 + 2s): visits d1..d5's 500 rows (oldest checked_at) -> not settled.
  clock.mockReturnValue(t0 + 2_000);
  expect(await purgeTenantRecall(base, install)).toBe(false);
  // Pass 4 (t0 + 3s): visits d6's 100 rows -> exact receipt match retires them.
  clock.mockReturnValue(t0 + 3_000);
  expect(await purgeTenantRecall(base, install)).toBe(false);
  expect(
    await DB.prepare("select count(*) as n from recall_vectors").first("n"),
  ).toBe(500);

  // Before t0 + 60s, d1..d5's 500 rows wait without sending a barrier.
  clock.mockReturnValue(t0 + 30_000);
  expect(await purgeTenantRecall(base, install)).toBe(false);
  expect(index.deletes).toHaveLength(6);

  // Simulate one vector from d1 surviving in the index to verify we still
  // require independent getByIds absence proof after the barrier settles.
  const survivor = `${install}:m:d0`;
  index.store.set(survivor, { values: [0], metadata: {}, visible: true });

  // Advance wall clock past t0 + 61s while the barrier is still unprocessed.
  clock.mockReturnValue(t0 + 65_000);
  expect(await purgeTenantRecall(base, install)).toBe(false);
  expect(index.deletes).toHaveLength(7);
  expect(index.deletes[6]).toEqual([`${install}:b:settle`]);
  expect(
    await DB.prepare("select count(*) as n from recall_vectors").first("n"),
  ).toBe(500);

  // Cooldown prevents spamming another barrier while still unprocessed.
  clock.mockReturnValue(t0 + 66_000);
  expect(await purgeTenantRecall(base, install)).toBe(false);
  expect(index.deletes).toHaveLength(7);
  expect(
    await DB.prepare("select count(*) as n from recall_vectors").first("n"),
  ).toBe(500);

  // Vectorize processes the barrier at t0 + 65s (> d1..d5's delete_at of t0 + 60s).
  processedMutation = acceptedReceipts[6].mutationId;
  processedTime = t0 + 65_000;

  // Next pass verifies all 500 rows: retires 499 absent rows and retains the
  // 1 surviving row with delete_mutation cleared for re-deletion.
  clock.mockReturnValue(t0 + 67_000);
  expect(await purgeTenantRecall(base, install)).toBe(false);
  expect(
    await DB.prepare(
      "select vector_id, delete_mutation from recall_vectors",
    ).all(),
  ).toMatchObject({
    results: [{ vector_id: "m:d0", delete_mutation: null }],
  });

  // Next pass re-deletes the surviving vector and confirms absence once settled.
  clock.mockReturnValue(t0 + 68_000);
  expect(await purgeTenantRecall(base, install)).toBe(false);
  expect(acceptedReceipts).toHaveLength(8);
  expect(index.deletes[7]).toEqual([survivor]);
  processedMutation = acceptedReceipts[7].mutationId;
  processedTime = t0 + 68_000;
  clock.mockReturnValue(t0 + 69_000);
  expect(await purgeTenantRecall(base, install)).toBe(true);

  expect([...index.store.keys()]).toEqual([foreign]);
  expect(
    await DB.prepare("select count(*) as n from recall_vectors").first("n"),
  ).toBe(0);
  expect(
    await DB.prepare(
      "select count(*) as n from user_word_vector_deletes",
    ).first("n"),
  ).toBe(0);
});

it("drains stalled writes in bounded calls on the default fakeVectorize without settleWrites()", async () => {
  const t0 = Date.UTC(2027, 1, 3);
  const clock = vi.spyOn(Date, "now").mockReturnValue(t0);
  const { base, index } = bindings();
  const a = await workspace(base, "ibound00000a", "saffron");
  const b = await workspace(base, "ibound00000b", "launch");

  // Two upserts within 1s: tenant A's note and decision, then tenant B's note.
  await embedMemoryPages(a.e);
  await embedUserWords(a.e);
  clock.mockReturnValue(t0 + 1_000);
  await embedMemoryPages(b.e);

  await a.e.DB.prepare("delete from artifacts").run();

  // At t0 + 1s, neither write is settled.
  expect(await drainRecallDeletes(a.e, clock(), "workspace")).toBe(false);
  expect(index.deletes).toEqual([]);

  // Wall clock advances past t0 + 61s; without calling settleWrites(),
  // drainRecallDeletes resolves all stalled rows in bounded calls.
  clock.mockReturnValue(t0 + 62_000);
  let calls = 0;
  let finished = false;
  while (!finished && calls < 5) {
    calls++;
    finished = await drainRecallDeletes(a.e, clock(), "workspace");
  }
  expect(finished).toBe(true);
  expect(calls).toBeLessThanOrEqual(2);
  expect(
    [...index.store.keys()].filter((k) =>
      k.startsWith(`${a.config.installId}:`),
    ),
  ).toEqual([]);
  expect(index.store.has(`${b.config.installId}:m:note`)).toBe(true);
});

it("caps every Vectorize deleteByIds call at 100 IDs (code 40007) and retries mid-pass failures idempotently", async () => {
  const { base, index } = bindings();
  const a = await workspace(base, "icap1000000a", "saffron");
  const install = a.config.installId;
  const { DB } = a.e;

  // Verify the Vectorize fake enforces the real 100-ID deleteByIds ceiling.
  await expect(
    index.deleteByIds(Array.from({ length: 101 }, (_, i) => `x:${i}`)),
  ).rejects.toThrow("VECTOR_DELETE_ERROR (code = 40007)");

  // Seed 250 vectors (> 100, reproducing the >100-vector shared_purge failure).
  const total = 250;
  const logicalIds = Array.from({ length: total }, (_, i) => `m:c${i}`);
  await index.upsert(
    logicalIds.map((id) => ({ id: `${install}:${id}`, values: [0] })),
  );
  await DB.prepare(
    `insert into recall_vectors(vector_id, physical_id, artifact_id, user_id)
     select value, ?1 || value, 'note', 'u' from json_each(?2)`,
  )
    .bind(`${install}:`, JSON.stringify(logicalIds))
    .run();

  // Fail the second 100-ID chunk once to prove chunk 1's receipt is persisted
  // and not re-deleted on retry.
  let attempts = 0;
  const origDelete = index.deleteByIds.bind(index);
  vi.spyOn(index, "deleteByIds").mockImplementation(async (ids) => {
    expect(ids.length).toBeLessThanOrEqual(100);
    attempts++;
    if (attempts === 2) throw new Error("transient deleteByIds error");
    return origDelete(ids);
  });

  // Pass 1: chunk 1 (100 IDs) succeeds and persists its receipt; chunk 2 fails.
  expect(await purgeTenantRecall(base, install)).toBe(false);
  expect(index.deletes.map((ids) => ids.length)).toEqual([100]);

  // Pass 2: chunk 1 is verified without re-deleting; chunks 2 (100) and 3 (50)
  // are deleted and verified cleanly.
  expect(await purgeTenantRecall(base, install)).toBe(true);
  expect(index.deletes.map((ids) => ids.length)).toEqual([100, 100, 50]);
  expect(index.store.size).toBe(0);
  expect(
    await DB.prepare("select count(*) as n from recall_vectors").first("n"),
  ).toBe(0);
  expect(
    await DB.prepare(
      "select count(*) as n from user_word_vector_deletes",
    ).first("n"),
  ).toBe(0);
});
