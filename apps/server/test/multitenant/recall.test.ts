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
  type MaintenanceRequest,
  runMaintenance,
} from "../../src/services/maintenance.js";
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
  const real = e.DIRECTORY_SYNC;
  let tail: Promise<unknown> = Promise.resolve();
  // Match this fixture's fake AI/vector bindings and unregistered tenant env
  // in the fixed maintenance child too.
  const wrapped: Env = real
    ? {
        ...e,
        DIRECTORY_SYNC: new Proxy(real, {
          get(target, key) {
            if (key === "get")
              return (...args: Parameters<typeof real.get>) => {
                const stub = target.get(...args);
                return new Proxy(stub, {
                  get(child, method) {
                    if (method === "maintenance")
                      return (request: MaintenanceRequest) => {
                        const work = tail.then(() =>
                          runMaintenance(e, request),
                        );
                        tail = work.catch(() => {});
                        return work;
                      };
                    const value = Reflect.get(child, method, child);
                    return typeof value === "function"
                      ? value.bind(child)
                      : value;
                  },
                });
              };
            const value = Reflect.get(target, key, target);
            return typeof value === "function" ? value.bind(target) : value;
          },
        }),
      }
    : e;
  const ctx = createExecutionContext();
  await scheduled({ cron: DIRECTORY_SYNC_CRON }, wrapped, ctx);
  await waitOnExecutionContext(ctx);
}

afterEach(() => vi.restoreAllMocks());

it("gates the hosted tick, all three drain stages, both searches and health before any binding call", async () => {
  const { base, ai, index, lookups } = bindings();
  // Default off despite both bindings and memory.enabled. No workspace
  // enrollment is allowed to switch on the shared AI resource.
  const a = await workspace(base, "ioff00000001", "saffron", {
    flags: "memory.enabled,labs.early_access",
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

it("keeps an absent ID pending across concurrent purges until the deletion receipt settles", async () => {
  const { base, index, lookups } = bindings();
  const a = await workspace(base, "iabsent0000a", "saffron");
  const install = a.config.installId;
  await embedMemoryPages(a.e);
  const old = await index.describe();
  const progress = vi.spyOn(index, "describe").mockResolvedValue({
    ...old,
    processedUpToDatetime: new Date(0).toISOString(),
  });
  lookups.mockClear();
  const purge = () => purgeTenantRecall(base, install);
  expect(await Promise.all([purge(), purge()])).toEqual([false, false]);
  expect(index.deletes).toEqual([[`${install}:m:note`]]);
  expect(index.store.size).toBe(0);
  expect(lookups).not.toHaveBeenCalled();
  const receipt = await a.e.DB.prepare(
    "select delete_mutation from recall_vectors",
  ).first<string>("delete_mutation");
  expect(receipt).toBeTruthy();
  expect(await purge()).toBe(false);
  progress.mockResolvedValue({
    ...old,
    processedUpToMutation: String(receipt),
    processedUpToDatetime: new Date(0).toISOString(),
  });
  expect(await purge()).toBe(true);
  expect(lookups).toHaveBeenCalledWith([`${install}:m:note`]);
  expect(index.deletes).toHaveLength(1);
});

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
