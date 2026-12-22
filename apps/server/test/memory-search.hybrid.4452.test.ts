import {
  createExecutionContext,
  waitOnExecutionContext,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { Client } from "@modelcontextprotocol/client";
import {
  type Member,
  type MemorySearchOutput,
  newId,
  R,
  type SaveMemoryOutput,
} from "@oa/shared";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { callerOf } from "../src/auth/authz.js";
import { createPat } from "../src/auth/pat.js";
import { RECOVERY_CRON, scheduled } from "../src/cron.js";
import type { Env } from "../src/env.js";
import {
  embedMemoryPages,
  memorySearch,
  reconcileUserWords,
} from "../src/page-reads/index.js";
import { publish } from "../src/services/artifacts.js";
import { indexVersionOrThrow } from "../src/services/search.js";
import {
  embedUserWords,
  RECALL_PAUSE_KEY,
} from "../src/services/user-word-recall.js";
import { getUser } from "../src/services/users.js";
import { api, login } from "./helpers.js";
import {
  close,
  connect,
  MEMORY_ENV,
  MEMORY_URL,
  textOf,
  tool,
} from "./mcp-helpers.js";
import { fakeAi, fakeVectorize, withRecall } from "./recall-fakes.js";

// #4452: memory_search gets the same hybrid recall as list_user_decisions,
// /memory/mcp advertises only the scopes it can use, and an install backfills
// its own vectors. Workers AI and Vectorize are the fakes in recall-fakes.ts.

const app = createApp();
const tag = newId().slice(0, 6).toLowerCase();
const ai = fakeAi();
const index = fakeVectorize();
const base = () => MEMORY_ENV({ PLAN: "paid", FEATURES: "spaces" }) as Env;
const bound = () => withRecall(base(), ai, index);
const unbound = () => base();

const clients: Client[] = [];
afterAll(async () => {
  await Promise.all(clients.map((c) => close(c)));
});
afterEach(async () => {
  await env.DB.prepare(
    "delete from counters where key like '%:recall:%' or key like 'recall:embeddings%'",
  ).run();
  index.failQuery = null;
  index.failWrites = null;
  ai.failWith = null;
  await env.DB.prepare("delete from settings where key in (?1,?2,?3,?4,?5,?6)")
    .bind(
      RECALL_PAUSE_KEY,
      "memory_embed_cursor",
      "user_words_reconcile_at",
      "user_words_reconcile_cursor",
      "user_words_reset_pending",
      "memory_prune_cursor",
    )
    .run();
});

type U = { cookie: string; userId: string; member: Member; token: string };
let owner: U;
beforeAll(async () => {
  const l = await login(`ms4452-${tag}@x.com`);
  const member = (await getUser(env as unknown as Env, l.userId)) as Member;
  const { token } = await createPat(env, l.userId, "ms4452");
  owner = { ...l, member, token };
});

const mem = async (e: Env = bound()) => {
  const c = await connect(owner.token, { url: MEMORY_URL, env: e });
  clients.push(c);
  return c;
};
const main = async (e: Env = bound()) => {
  const c = await connect(owner.token, { env: e });
  clients.push(c);
  return c;
};
async function save(c: Client, title: string, body: string) {
  const r = await tool(c, "save_memory", {
    title,
    summary: title,
    body,
    confirmNew: true,
  });
  expect(r.isError, textOf(r)).toBeFalsy();
  const out = r.structuredContent as unknown as SaveMemoryOutput;
  await indexVersionOrThrow(base(), out.id, 1);
  return out.id;
}
async function search(c: Client, args: Record<string, unknown>) {
  const r = await tool(c, "memory_search", args);
  expect(r.isError, textOf(r)).toBeFalsy();
  return r.structuredContent as unknown as MemorySearchOutput;
}
const ids = (o: MemorySearchOutput) =>
  o.hits.map((h) =>
    h.pointer.kind === "memory" ? h.pointer.id : h.pointer.kind,
  );

describe("#4452 memory_search hybrid recall", () => {
  it("finds a note by meaning when no keyword matches, and reports hybrid", async () => {
    const c = await mem();
    const id = await save(c, "Rollout policy", "toggle it on in staging first");
    await save(c, "Spice rack", "saffron and paprika");
    expect(index.store.has(`m:${id}`)).toBe(false);
    const ctx = createExecutionContext();
    await scheduled(
      { cron: RECOVERY_CRON, scheduledTime: Date.UTC(2026, 0, 6, 12) },
      bound(),
      ctx,
    );
    await waitOnExecutionContext(ctx);
    const out = await search(c, { q: "activate everywhere" });
    expect(out.recall).toBe("hybrid");
    expect(ids(out)).toEqual([id]);
    expect(index.queries.at(-1)?.filter).toMatchObject({
      u: owner.userId,
      s: "page",
    });
  });

  it("falls back to keywords and says keyword when the vector path is unavailable", async () => {
    const c = await mem(unbound());
    const id = await save(c, "Rollout policy zebra", "toggle it on in staging");
    const miss = await search(c, { q: "activate everywhere" });
    expect(miss).toMatchObject({ recall: "keyword", hits: [] });
    const hit = await search(c, { q: "zebra" });
    expect(hit.recall).toBe("keyword");
    expect(ids(hit)).toEqual([id]);
    // Bound, but the index errors: the same fallback, still answering.
    const b = await mem();
    index.failQuery = new Error("index down");
    const down = await search(b, { q: "zebra" });
    expect(down.recall).toBe("keyword");
    expect(ids(down)).toEqual([id]);
  });

  it("an edited note is embedded again; a deleted note never answers though its vector is still there; a foreign vector never answers", async () => {
    const c = await mem();
    const id = await save(c, "Plain note", "saffron");
    await embedMemoryPages(bound());
    const before = index.store.get(`m:${id}`)?.metadata.t as number;
    expect(before).toBeDefined();
    // An edit moves updated_at: the next tick embeds it again.
    await env.DB.prepare("update artifacts set updated_at=?1 where id=?2")
      .bind(before + 5000, id)
      .run();
    await embedMemoryPages(bound());
    expect(index.store.get(`m:${id}`)?.metadata.t).toBe(before + 5000);
    // A vector for a note this user does not own is filtered out by the index filter.
    index.store.set("m:someoneelse", {
      values: index.store.get(`m:${id}`)?.values as number[],
      metadata: { u: "other", a: "x", t: 1, s: "page", v: 1 },
      visible: true,
    });
    const live = await search(c, { q: "spice" });
    expect(ids(live)).toContain(id);
    expect(ids(live)).not.toContain("someoneelse");
    // Deleted in D1, vector still in the index: D1 re-read drops it.
    await env.DB.prepare("update artifacts set deleted_at=?1 where id=?2")
      .bind(Date.now(), id)
      .run();
    expect(index.store.has(`m:${id}`)).toBe(true);
    const gone = await search(c, { q: "spice" });
    expect(ids(gone)).not.toContain(id);
  });

  it("the cron removes the vector of a deleted or expired note", async () => {
    const c = await mem();
    const del = await save(c, "Doomed note", "saffron");
    const exp = await save(c, "Expiring note", "paprika");
    await embedMemoryPages(bound());
    expect(index.store.has(`m:${del}`)).toBe(true);
    expect(index.store.has(`m:${exp}`)).toBe(true);
    await env.DB.prepare("update artifacts set deleted_at=?1 where id=?2")
      .bind(Date.now(), del)
      .run();
    await env.DB.prepare(
      "update memory_meta set expires_at=?1 where artifact_id=?2",
    )
      .bind(Date.now() - 1000, exp)
      .run();
    await embedMemoryPages(bound());
    expect(index.store.has(`m:${del}`)).toBe(false);
    expect(index.store.has(`m:${exp}`)).toBe(false);
  });

  it("the cron window backfills notes written before recall was bound, in id order", async () => {
    const c = await mem(unbound());
    const saved: string[] = [];
    for (let i = 0; i < 3; i++)
      saved.push(await save(c, `Old note ${i}`, "toggle the rollout"));
    index.store.clear();
    await embedMemoryPages(bound());
    for (const id of saved) expect(index.store.has(`m:${id}`)).toBe(true);
    // Nothing changed: a second tick embeds nothing new.
    const calls = ai.documents().length;
    await embedMemoryPages(bound());
    expect(ai.documents().length).toBe(calls);
  });

  it("an allowance error pauses embedding and recall until the next day", async () => {
    const c = await mem(unbound());
    await save(c, "Allowance note", "toggle");
    index.store.clear();
    ai.failWith = Object.assign(new Error("Account limited"), { code: 3036 });
    await embedMemoryPages(bound());
    ai.failWith = null;
    const row = await env.DB.prepare("select value from settings where key=?")
      .bind(RECALL_PAUSE_KEY)
      .first<{ value: string }>();
    expect(Number(row?.value)).toBeGreaterThan(Date.now());
    const out = await search(await mem(), { q: "toggle" });
    expect(out.recall).toBe("keyword");
  });
});

describe("#4452 memory_search over decisions and threads on /mcp", () => {
  it("returns a thread comment by meaning when no keyword matches", async () => {
    const page = (
      await publish(
        env as unknown as Env,
        owner.member,
        {
          title: "doc",
          format: "html",
          content: "<p>hello</p>",
          comments: "everyone",
        } as never,
        null,
        undefined,
        "create",
      )
    ).id;
    const posted = await api(app, R.comments(page), owner.cookie, {
      method: "POST",
      body: {
        body: "Flip it on in staging and test there",
        anchor: { kind: "note" },
      },
    });
    expect(posted.status).toBe(201);
    await embedUserWords(bound());
    const c = await main();
    const out = await search(c, {
      q: "rollout for all",
      scopes: ["threads"],
    });
    expect(out.recall).toBe("hybrid");
    expect(out.hits.map((h) => h.kind)).toEqual(["thread"]);
    expect(out.hits[0]?.snippet).toContain("Flip it on in staging");
    // Without the bindings the same query finds nothing and says keyword.
    const k = await search(await main(unbound()), {
      q: "rollout for all",
      scopes: ["threads"],
    });
    expect(k).toMatchObject({ recall: "keyword", hits: [] });
  });
});

describe("#4452 memory_search decisions by meaning on /mcp", () => {
  it("returns an answered ask by meaning when no keyword matches", async () => {
    const page = (
      await publish(
        env as unknown as Env,
        owner.member,
        {
          title: "doc3",
          format: "html",
          content: "<p>hello</p>",
          comments: "everyone",
        } as never,
        null,
        undefined,
        "create",
      )
    ).id;
    const c = await main();
    const asked = await tool(c, "add_comment", {
      id: page,
      body: "Question",
      ask: {
        question: "Which layout do we ship?",
        options: [
          { id: "wide", label: "Wide hero" },
          { id: "compact", label: "Compact hero" },
        ],
        recommended: { optionId: "compact", why: "Loads faster" },
        to: [{ key: "me" }],
      },
    });
    const row = asked.structuredContent as unknown as {
      threadId: string;
      commentId: string;
    };
    const r = await api(
      app,
      R.commentAnswer(page, row.threadId, row.commentId),
      owner.cookie,
      { method: "POST", body: { ownWords: { text: "toggle the rollout" } } },
    );
    expect(r.status).toBe(200);
    await embedUserWords(bound());
    const out = await search(c, {
      q: "activate everywhere",
      scopes: ["decisions"],
    });
    expect(out.recall).toBe("hybrid");
    expect(out.hits.map((h) => h.kind)).toContain("decision");
  });
});

const scopesOf = (t: { inputSchema: unknown } | undefined) => {
  const props = (t?.inputSchema as { properties?: Record<string, unknown> })
    ?.properties as Record<
    string,
    { items: { enum?: string[]; const?: string } }
  >;
  return props.scopes?.items ?? ({} as { enum?: string[]; const?: string });
};

describe("#4452 scopes on /memory/mcp and /mcp", () => {
  it("/memory/mcp lists only the memory scope; /mcp still lists all four", async () => {
    const m = await mem();
    const mt = (await m.listTools()).tools.find(
      (t) => t.name === "memory_search",
    );
    const scopeItems = scopesOf(mt);
    expect(scopeItems.enum ?? [scopeItems.const]).toEqual(["memory"]);
    expect(mt?.description).not.toMatch(/FTS5/);
    expect(mt?.description).toMatch(/only the `memory` scope/i);

    const w = await main();
    const wt = (await w.listTools()).tools.find(
      (t) => t.name === "memory_search",
    );
    const all = scopesOf(wt).enum;
    expect(all).toEqual(["memory", "decisions", "threads", "versions"]);
  });

  it("/memory/mcp still refuses other scopes if a client sends them", async () => {
    const c = await mem();
    const r = await tool(c, "memory_search", {
      q: "anything",
      scopes: ["decisions"],
    });
    expect(r.isError).toBe(true);
  });

  it("memorySearch itself fails closed without workspace access, whatever the schema says", async () => {
    for (const scope of ["decisions", "threads", "versions"] as const) {
      await expect(
        memorySearch(bound(), callerOf(owner.member), {
          q: "anything",
          scopes: [scope],
        } as never),
      ).rejects.toMatchObject({
        code: "forbidden",
        message: expect.stringMatching(
          /only reaches your private Memory folder/,
        ),
      });
    }
    await expect(
      memorySearch(
        bound(),
        callerOf(owner.member),
        { q: "anything", scopes: ["memory", "decisions"] } as never,
        { allowWorkspace: false },
      ),
    ).rejects.toMatchObject({ code: "forbidden" });
  });
});

describe("#4452 decisions backfill", () => {
  it("requeues entries whose vector records are gone, and when the index was recreated empty", async () => {
    const page = (
      await publish(
        env as unknown as Env,
        owner.member,
        {
          title: "doc2",
          format: "html",
          content: "<p>hello</p>",
          comments: "everyone",
        } as never,
        null,
        undefined,
        "create",
      )
    ).id;
    await api(app, R.comments(page), owner.cookie, {
      method: "POST",
      body: { body: "toggle the rollout", anchor: { kind: "note" } },
    });
    await embedUserWords(bound());
    const embedded = async () =>
      (
        await env.DB.prepare(
          "select count(*) as n from user_word_vectors where artifact_id=?",
        )
          .bind(page)
          .first<{ n: number }>()
      )?.n;
    expect(await embedded()).toBe(1);
    // An immediately invisible write and an old but unsettled write are
    // both insufficient evidence of an index reset.
    index.store.clear();
    await reconcileUserWords(bound());
    expect(await embedded()).toBe(1);
    const describe = index.describe;
    index.describe = async () => ({
      ...(await describe()),
      processedUpToMutation: "older",
      processedUpToDatetime: new Date(0).toISOString(),
    });
    try {
      await reconcileUserWords(bound(), Date.now() + 12 * 60_000);
      expect(await embedded()).toBe(1);
    } finally {
      index.describe = describe;
    }
    // A settled missing write still triggers recovery.
    await reconcileUserWords(bound(), Date.now() + 12 * 60_000);
    expect(await embedded()).toBe(0);
    await embedUserWords(bound());
    expect(await embedded()).toBe(1);
    expect(index.store.size).toBeGreaterThan(0);
    // The empty-index check runs on every tick, not once an hour.
    index.store.clear();
    await reconcileUserWords(bound(), Date.now() + 12 * 60_000);
    expect(await embedded()).toBe(0);
  });

  it("heals when memory notes refilled the recreated index first, and ignores the hourly gate", async () => {
    const c = await mem();
    await save(c, "Refill note", "saffron");
    const page = (
      await publish(
        env as unknown as Env,
        owner.member,
        {
          title: "doc4",
          format: "html",
          content: "<p>hello</p>",
          comments: "everyone",
        } as never,
        null,
        undefined,
        "create",
      )
    ).id;
    await api(app, R.comments(page), owner.cookie, {
      method: "POST",
      body: { body: "toggle the rollout", anchor: { kind: "note" } },
    });
    await embedUserWords(bound());
    await embedMemoryPages(bound());
    await reconcileUserWords(bound());
    const embedded = async () =>
      (
        await env.DB.prepare(
          "select count(*) as n from user_word_vectors where artifact_id=?",
        )
          .bind(page)
          .first<{ n: number }>()
      )?.n;
    expect(await embedded()).toBe(1);
    // Age the prior write beyond its settlement margin before the note
    // advances the index watermark to a different receipt.
    await env.DB.prepare(
      "update recall_vectors set write_at=write_at-720000 where artifact_id=?",
    )
      .bind(page)
      .run();
    // The index is recreated empty, then a note tick refills it before reconcile is due.
    index.store.clear();
    await embedMemoryPages(bound());
    expect(index.store.size).toBeGreaterThan(0);
    await reconcileUserWords(bound(), Date.now() + 12 * 60_000);
    expect(await embedded()).toBe(0);
    await embedUserWords(bound());
    expect(await embedded()).toBe(1);
  });

  it("does not requeue rows already queued, and walks the rest with a cursor", async () => {
    const page = (
      await publish(
        env as unknown as Env,
        owner.member,
        {
          title: "doc5",
          format: "html",
          content: "<p>hello</p>",
          comments: "everyone",
        } as never,
        null,
        undefined,
        "create",
      )
    ).id;
    await api(app, R.comments(page), owner.cookie, {
      method: "POST",
      body: { body: "flip the switch", anchor: { kind: "note" } },
    });
    const queue = async () =>
      (
        await env.DB.prepare(
          "select count(*) as n from user_words_embed_queue where artifact_id=?",
        )
          .bind(page)
          .first<{ n: number }>()
      )?.n;
    expect(await queue()).toBe(1);
    await env.DB.prepare(
      "update user_words_embed_queue set attempts=2 where artifact_id=?",
    )
      .bind(page)
      .run();
    await reconcileUserWords(bound());
    const row = await env.DB.prepare(
      "select attempts as a from user_words_embed_queue where artifact_id=?",
    )
      .bind(page)
      .first<{ a: number }>();
    expect(row?.a).toBe(2);
  });
});
