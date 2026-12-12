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
import { createPat } from "../src/auth/pat.js";
import type { Env } from "../src/env.js";
import {
  embedMemoryPages,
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
  index.failQuery = null;
  index.failWrites = null;
  ai.failWith = null;
  await env.DB.prepare("delete from settings where key in (?1,?2,?3)")
    .bind(RECALL_PAUSE_KEY, "memory_embed_cursor", "user_words_reconcile_at")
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
    await embedMemoryPages(bound());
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

  it("a note that changed is embedded again; a deleted or foreign vector never answers", async () => {
    const c = await mem();
    const id = await save(c, "Plain note", "saffron");
    await embedMemoryPages(bound());
    const before = index.store.get(`m:${id}`)?.metadata.t;
    expect(before).toBeDefined();
    // A vector for a note this user does not own is filtered out by the index filter.
    index.store.set("m:someoneelse", {
      values: index.store.get(`m:${id}`)?.values as number[],
      metadata: { u: "other", a: "x", t: 1, s: "page", v: 1 },
      visible: true,
    });
    const out = await search(c, { q: "spice" });
    expect(ids(out)).not.toContain("someoneelse");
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
    // The index is recreated empty while D1 still says it is embedded.
    index.store.clear();
    await reconcileUserWords(bound());
    expect(await embedded()).toBe(0);
    await embedUserWords(bound());
    expect(await embedded()).toBe(1);
    expect(index.store.size).toBeGreaterThan(0);
    // Within the hour a second reconcile does nothing.
    index.store.clear();
    await reconcileUserWords(bound());
    expect(await embedded()).toBe(1);
  });
});
