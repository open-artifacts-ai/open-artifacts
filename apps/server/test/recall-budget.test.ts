import { env } from "cloudflare:workers";
import { newId, SEMANTIC_RECALL_FLAG } from "@oa/shared";
import { afterEach, expect, it, vi } from "vitest";
import { createPat } from "../src/auth/pat.js";
import type { Env } from "../src/env.js";
import { resetFlagsMemoryCache } from "../src/flags/index.js";
import {
  embedQuery,
  embedUserWords,
  pauseRecall,
  RECALL_DAILY_LIMIT,
  RECALL_PAUSE_KEY,
  RecallPaused,
  recallAccess,
  recallMode,
} from "../src/services/user-word-recall.js";
import { login } from "./helpers.js";
import { close, connect, textOf, tool } from "./mcp-helpers.js";
import { fakeAi, fakeVectorize, withRecall } from "./recall-fakes.js";

const midnight = Date.UTC(2027, 0, 1);
const today = midnight - 1;

function setup(overrides: Partial<Env> = {}) {
  const ai = fakeAi();
  const index = fakeVectorize();
  const e = withRecall(
    {
      ...(env as unknown as Env),
      HOSTED: "1",
      FLAG_OVERRIDES: SEMANTIC_RECALL_FLAG,
      ...overrides,
    },
    ai,
    index,
  );
  return { e, ai, index };
}

async function open(e: Env, now = today) {
  const access = await recallAccess(e, now);
  if (access.mode !== "hybrid") throw new Error(access.reason);
  return access;
}

afterEach(async () => {
  vi.restoreAllMocks();
  resetFlagsMemoryCache();
  await env.DB.batch([
    env.DB.prepare(
      "delete from counters where key like 'recall:embeddings%' or key like '%:recall:%'",
    ),
    env.DB.prepare("delete from settings where key=?").bind(RECALL_PAUSE_KEY),
  ]);
});

it("uses install-targeted Quonfig rules and fails closed on an expired snapshot", async () => {
  const { e, ai } = setup({
    APP_HOST: "enabled.example.org",
    QUONFIG_SDK_KEY: "test-recall-4992",
    FLAG_OVERRIDES: undefined,
  });
  const now = vi.spyOn(Date, "now").mockReturnValue(today);
  const provider = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
    Response.json({
      configs: [
        {
          key: SEMANTIC_RECALL_FLAG,
          type: "feature_flag",
          valueType: "bool",
          default: {
            rules: [
              {
                criteria: [
                  {
                    propertyName: "install.host",
                    operator: "PROP_IS_ONE_OF",
                    valueToMatch: { type: "string_list", value: [e.APP_HOST] },
                  },
                ],
                value: { type: "bool", value: true },
              },
            ],
          },
        },
      ],
    }),
  );
  expect(await recallMode(e)).toBe("hybrid");
  expect(await recallMode({ ...e, APP_HOST: "other.example.org" })).toBe(
    "keyword",
  );
  provider.mockResolvedValue(new Response(null, { status: 503 }));
  now.mockReturnValue(midnight + 31_000);
  expect(await recallMode(e)).toBe("keyword");
  expect(ai.calls).toHaveLength(0);
});

it.each(["1", undefined])(
  "a failed pause read never reaches either binding (HOSTED=%s)",
  async (hosted) => {
    const { e, ai, index } = setup({
      HOSTED: hosted,
      FLAG_OVERRIDES: "memory.enabled,memory.semantic_recall",
    });
    const { userId } = await login(`pause-${newId()}@example.org`, "owner");
    const { token } = await createPat(env, userId, "pause");
    const client = await connect(token, { env: e });
    const prepare = e.DB.prepare.bind(e.DB);
    const read = vi.spyOn(e.DB, "prepare").mockImplementation((sql) => {
      if (sql.includes("as paused")) throw new Error("pause read unavailable");
      return prepare(sql);
    });
    const lookup = vi.spyOn(index, "getByIds");
    try {
      expect(await recallMode(e)).toBe("keyword");
      await embedUserWords(e);
      for (const name of ["memory_search", "list_user_decisions"]) {
        const result = await tool(client, name, { q: "saffron" });
        expect(result.isError, textOf(result)).toBeFalsy();
        expect(result.structuredContent).toMatchObject({ recall: "keyword" });
      }
      expect(
        read.mock.calls.filter(([sql]) => sql.includes("as paused")).length,
      ).toBeGreaterThanOrEqual(4);
      expect(ai.calls).toHaveLength(0);
      expect(lookup).not.toHaveBeenCalled();
      expect(index.queries).toHaveLength(0);
      expect(index.upserts).toHaveLength(0);
      expect(index.deletes).toHaveLength(0);
    } finally {
      read.mockRestore();
      await close(client);
    }
  },
);

it.each([
  ["hosted default", "1", "memory.enabled", "keyword"],
  ["hosted on", "1", "memory.enabled,memory.semantic_recall", "hybrid"],
  ["self-hosted bindings", undefined, "memory.enabled", "hybrid"],
  [
    "self-hosted opt-out",
    undefined,
    "memory.enabled,memory.semantic_recall=false",
    "keyword",
  ],
] as const)("reports %s on both MCP tools", async (_, hosted, flags, mode) => {
  const { e, ai, index } = setup({
    HOSTED: hosted,
    FLAG_OVERRIDES: flags,
    RECALL_DAILY_LIMIT: hosted ? "2" : undefined,
  });
  const { userId } = await login(`recall-${newId()}@example.org`, "owner");
  const { token } = await createPat(env, userId, "recall");
  const client = await connect(token, { env: e });
  try {
    for (const name of ["memory_search", "list_user_decisions"]) {
      const result = await tool(client, name, { q: "saffron" });
      expect(result.isError, textOf(result)).toBeFalsy();
      expect(result.structuredContent).toMatchObject({ recall: mode });
    }
  } finally {
    await close(client);
  }
  expect(ai.calls).toHaveLength(mode === "hybrid" ? 2 : 0);
  expect(index.queries).toHaveLength(mode === "hybrid" ? 3 : 0);
  expect(await recallMode(e)).toBe(hosted ? "keyword" : mode);
  const counter = await e.DB.prepare(
    "select n from counters where key='recall:embeddings'",
  ).first();
  expect(counter).toEqual(mode === "hybrid" ? { n: 2 } : null);
});

it("limits hosted overrides, counts each input before AI and never rolls the counter backwards", async () => {
  const { e, ai } = setup();
  expect((await open(e)).remaining).toBe(RECALL_DAILY_LIMIT);
  expect((await open({ ...e, RECALL_DAILY_LIMIT: "999999" })).remaining).toBe(
    512,
  );
  for (const limit of ["0", "-1", "1.5", "invalid"]) {
    expect(await recallMode({ ...e, RECALL_DAILY_LIMIT: limit })).toBe(
      "keyword",
    );
  }
  const limited = { ...e, RECALL_DAILY_LIMIT: "3" };
  const first = await open(limited);
  const concurrent = await open(limited);
  await first.embed(["a", "b"]);
  await expect(concurrent.embed(["c", "d"])).rejects.toBeInstanceOf(
    RecallPaused,
  );
  expect(await recallMode(limited, today)).toBe("hybrid");
  await embedQuery(first, "final");
  expect(await recallMode(limited, today)).toBe("keyword");
  expect(await recallMode(limited, midnight)).toBe("hybrid");
  await embedQuery(await open(limited, midnight), "tomorrow");
  await expect(embedQuery(concurrent, "late")).rejects.toBeInstanceOf(
    RecallPaused,
  );
  expect((await open(limited, midnight)).remaining).toBe(2);
  expect(ai.calls.map((c) => c.input.length)).toEqual([2, 1, 1]);
});

it("honors a pause set after the budget read and charges attempted work even on AI failure", async () => {
  const { e, ai } = setup({ RECALL_DAILY_LIMIT: "2" });
  const access = await open(e);
  ai.failWith = new Error("failed after dispatch");
  await expect(embedQuery(access, "query")).rejects.toThrow(
    "failed after dispatch",
  );
  expect((await open(e)).remaining).toBe(1);
  await pauseRecall(e, today);
  await expect(embedQuery(access, "second")).rejects.toBeInstanceOf(
    RecallPaused,
  );
  expect(await recallMode(e, today)).toBe("keyword");
  expect((await open(e, midnight)).remaining).toBe(2);
  expect(ai.calls).toHaveLength(1);
});

it("fails closed on a malformed pause at admission and again during reservation", async () => {
  const { e, ai, index } = setup();
  const earlier = await open(e);
  for (const value of ["", "invalid", "0x1", "-1"]) {
    await e.DB.prepare("insert or replace into settings(key,value) values(?,?)")
      .bind(RECALL_PAUSE_KEY, value)
      .run();
    expect(await recallMode(e, today)).toBe("keyword");
    await expect(embedQuery(earlier, "query")).rejects.toBeInstanceOf(
      RecallPaused,
    );
  }
  expect(ai.calls).toEqual([]);
  expect(index.queries).toEqual([]);
});

it("splits a queue at the remaining budget and resumes pending work at midnight", async () => {
  const { e, ai, index } = setup({ RECALL_DAILY_LIMIT: "2" });
  const { DB } = e;
  await DB.batch([
    DB.prepare(
      "insert into users(id,email,name,role,created_at) values('owner','queued@example.org','Owner','owner',1)",
    ),
    DB.prepare(
      "insert into artifacts(id,owner_id,title,format,created_at,updated_at) values('page','owner','Title','markdown',1,1)",
    ),
    ...["a", "b", "c"].map((id) =>
      DB.prepare(`insert into user_words(artifact_id,thread_id,comment_id,kind,user_id,at,text,guest_text,eligible,keywords,guest_keywords)
      values('page','thread',?1,'decision','owner','2026-01-01T00:00:00.000Z',?1,?1,0,'[]','[]')`).bind(
        id,
      ),
    ),
  ]);
  const pending = DB.prepare(
    "select comment_id, attempts from user_words_embed_queue order by comment_id",
  );
  // A failed reservation is not a bad document. Don't dispatch, retry or
  // consume the queue while accounting is unavailable.
  const prepare = DB.prepare.bind(DB);
  const unavailable = vi.spyOn(DB, "prepare").mockImplementation((sql) => {
    if (sql.startsWith("insert into counters")) throw new Error("unavailable");
    return prepare(sql);
  });
  await embedUserWords(e, today);
  unavailable.mockRestore();
  expect(ai.calls).toHaveLength(0);
  expect((await pending.all()).results).toEqual(
    ["a", "b", "c"].map((comment_id) => ({ comment_id, attempts: 0 })),
  );
  await embedUserWords(e, today);
  expect(ai.calls.map((c) => c.input.length)).toEqual([2]);
  expect(index.store.size).toBe(2);
  expect((await pending.all()).results).toEqual([
    { comment_id: "c", attempts: 0 },
  ]);
  await embedUserWords(e, today);
  expect(ai.calls).toHaveLength(1);
  await embedUserWords(e, midnight);
  expect(ai.calls.map((c) => c.input.length)).toEqual([2, 1]);
  expect(index.store.size).toBe(3);
  expect((await pending.all()).results).toEqual([]);
});

function signal() {
  let fire!: () => void;
  const ready = new Promise<void>((resolve) => {
    fire = resolve;
  });
  return { fire, ready };
}

it.each(["1", undefined])(
  "shares one embedding and one deadline across concurrent memory scopes (HOSTED=%s)",
  async (hosted) => {
    const { e, ai, index } = setup({
      HOSTED: hosted,
      FLAG_OVERRIDES: "memory.enabled,memory.semantic_recall",
    });
    const { userId } = await login(`timing-${newId()}@example.org`, "owner");
    const { token } = await createPat(env, userId, "timing");
    const client = await connect(token, { env: e });
    const info = vi.spyOn(console, "log").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const q = "privatequerymarker";
    const search = () =>
      tool(client, "memory_search", { q, scopes: ["memory", "decisions"] });
    try {
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      const both = signal();
      const release = signal();
      const query = index.query.bind(index);
      const lookup = vi
        .spyOn(index, "query")
        .mockImplementation(async (...args) => {
          const result = await query(...args);
          if (index.queries.length === 2) both.fire();
          await release.ready;
          return result;
        });
      const pending = search();
      await both.ready;
      expect(ai.calls).toHaveLength(1);
      expect(index.queries.map((x) => x.filter?.s).sort()).toEqual([
        "page",
        "word",
      ]);
      await vi.advanceTimersByTimeAsync(2500);
      release.fire();
      expect((await pending).structuredContent).toMatchObject({
        recall: "hybrid",
      });
      expect(info).toHaveBeenCalledWith(
        JSON.stringify({
          evt: "semantic_recall_timing",
          tool: "memory_search",
          outcome: "ok",
          stage: "query",
          reserveMs: 0,
          embedMs: 0,
          queryMs: 2500,
          totalMs: 2500,
        }),
      );
      lookup.mockRestore();

      const entered = signal();
      const resume = signal();
      ai.holdNext = { entered: entered.fire, release: resume.ready };
      const slow = search();
      await entered.ready;
      await vi.advanceTimersByTimeAsync(4000);
      expect((await slow).structuredContent).toMatchObject({
        recall: "keyword",
      });
      expect(info).toHaveBeenCalledWith(
        JSON.stringify({
          evt: "semantic_recall_timing",
          tool: "memory_search",
          outcome: "timeout",
          stage: "embed",
          reserveMs: 0,
          embedMs: 4000,
          queryMs: 0,
          totalMs: 4000,
        }),
      );
      resume.fire();
      await vi.advanceTimersByTimeAsync(0);
      expect(index.queries).toHaveLength(2);
      ai.failWith = new Error(q);
      expect((await search()).structuredContent).toMatchObject({
        recall: "keyword",
      });
      expect(JSON.stringify([info.mock.calls, warn.mock.calls])).not.toContain(
        q,
      );
    } finally {
      vi.useRealTimers();
      await close(client);
    }
  },
);

it("caps self-hosted inputs by default and rejects malformed overrides", async () => {
  const { e } = setup({ HOSTED: undefined });
  expect((await open(e)).remaining).toBe(512);
  expect((await open({ ...e, RECALL_DAILY_LIMIT: "900" })).remaining).toBe(900);
  for (const value of ["oops", "-1", "1.2", "0", "999999999999999999999999"])
    expect(await recallMode({ ...e, RECALL_DAILY_LIMIT: value })).toBe(
      "keyword",
    );
});

it("limits a member across both MCP tools before dispatch, leaving teammates and indexing capacity", async () => {
  const { e, ai } = setup({
    FLAG_OVERRIDES: "memory.enabled,memory.semantic_recall",
  });
  const { userId } = await login(`query-${newId()}@example.org`, "owner");
  const { token } = await createPat(env, userId, "recall");
  const client = await connect(token, { env: e });
  const now = Date.now();
  vi.spyOn(Date, "now").mockReturnValue(now);
  const stamp = new Date(now).toISOString();
  const seed = async (key: string, n: number, period: string) =>
    e.DB.prepare("insert or replace into counters(key,n,day) values(?,?,?)")
      .bind(key, n, period)
      .run();
  try {
    await seed(
      `${e.INSTALL_ID ?? e.APP_HOST}:recall:${userId}`,
      10,
      stamp.slice(0, 16),
    );
    expect(
      (await tool(client, "memory_search", { q: "saffron" })).structuredContent,
    ).toMatchObject({ recall: "keyword" });
    await seed(
      `${e.INSTALL_ID ?? e.APP_HOST}:recall:${userId}`,
      0,
      stamp.slice(0, 16),
    );
    await seed(`recall:embeddings:u:${userId}`, 64, stamp.slice(0, 10));
    expect(
      (await tool(client, "list_user_decisions", { q: "saffron" }))
        .structuredContent,
    ).toMatchObject({ recall: "keyword" });
    expect(ai.calls).toHaveLength(0);
    const access = await open(e, now);
    await access.reserveQuery("teammate");
    await embedQuery(access, "saffron");
    await seed("recall:embeddings:queries", 384, stamp.slice(0, 10));
    await expect(access.reserveQuery("another")).rejects.toBeInstanceOf(
      RecallPaused,
    );
    await access.embed(["background"]);
    expect(ai.calls).toHaveLength(2);
  } finally {
    await close(client);
  }
});
