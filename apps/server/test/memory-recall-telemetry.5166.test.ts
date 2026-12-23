// #5166: privacy-safe recall adoption telemetry (`load_memory`, `memory_search`,
// `save_memory`) across /mcp and /memory/mcp, plus cold-start all-scope recall
// pipeline optimization (uncontended reservation, single D1 round-trip for
// decisions+threads, single projectFolder lookup, parallel version search,
// deduplicated post-read user check). Zero sleeps: deterministic signals and
// fake timers only.
import {
  createExecutionContext,
  waitOnExecutionContext,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import {
  ANALYTICS_MCP_TRACKING_FLAG,
  DEFAULT_RUNTIME_FLAGS,
  MCP_PATH,
  MEMORY_FLAG,
  MEMORY_MCP_PATH,
  type Member,
  type MemorySearchOutput,
  newId,
  R,
  type SaveMemoryOutput,
  SEMANTIC_RECALL_FLAG,
} from "@oa/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { callerOf } from "../src/auth/authz.js";
import { createPat } from "../src/auth/pat.js";
import type { Env } from "../src/env.js";
import { resetFlagsMemoryCache } from "../src/flags/index.js";
import worker from "../src/index.js";
import { instrumentMcpServer } from "../src/mcp/analytics.js";
import { embedMemoryPages, memorySearch } from "../src/page-reads/index.js";
import * as analyticsService from "../src/services/analytics.js";
import {
  MEMORY_RECALL_MODES,
  MEMORY_RECALL_SCOPES,
  MEMORY_RECALL_TOOLS,
  memberDistinctId,
  normalizeMemoryRecallHitCount,
  normalizeMemoryRecallMode,
  normalizeMemoryRecallScopes,
  normalizeMemoryRecallTool,
  resetAnalyticsMemo,
  sanitizeMemoryRecallTelemetry,
  trackMemoryRecallTelemetry,
} from "../src/services/analytics.js";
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
  MCP_URL,
  MEMORY_ENV,
  MEMORY_URL,
  textOf,
  tool,
} from "./mcp-helpers.js";
import { fakeAi, fakeVectorize, withRecall } from "./recall-fakes.js";

const app = createApp();
const tag = newId().slice(0, 6).toLowerCase();

const hostedEnv = (over: Partial<Env> = {}) =>
  ({
    ...(env as unknown as Env),
    HOSTED: "1",
    PLAN: "paid",
    FEATURES: "spaces",
    POSTHOG_KEY: "phc_test_5166",
    INSTALL_ID: "inst-recall-5166",
    FLAG_OVERRIDES: `${MEMORY_FLAG}=1,${ANALYTICS_MCP_TRACKING_FLAG}=1,${SEMANTIC_RECALL_FLAG}=1`,
    ...over,
  }) as Env;

const fetchSpy = vi.fn();
let held: Promise<unknown>[] = [];
const fakeCtx = { waitUntil: (p: Promise<unknown>) => void held.push(p) };
const flushFakeCtx = async () => {
  await Promise.all(held);
  held = [];
};

type CapturedPostHog = {
  api_key: string;
  event: string;
  distinct_id: string;
  properties: Record<string, unknown>;
};

const posthogCalls = () =>
  fetchSpy.mock.calls.filter(([url]) =>
    String(url).includes("posthog.com/capture/"),
  );

const posthogBodies = (): CapturedPostHog[] =>
  posthogCalls().map(([, init]) => JSON.parse(String(init.body)));

const recallPostHogEvents = () =>
  posthogBodies().filter((b) => b.event === "memory_recall_telemetry");

const mcpToolCallEvents = () =>
  posthogBodies().filter((b) => b.event === "$mcp_tool_call");

function parseRecallLogs(logSpy: ReturnType<typeof vi.spyOn>) {
  const out: Record<string, unknown>[] = [];
  for (const call of logSpy.mock.calls) {
    const raw = String(call[0] ?? "");
    if (!raw.startsWith("{")) continue;
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (parsed.evt === "memory_recall_telemetry") out.push(parsed);
    } catch {
      // ignore non-JSON logs
    }
  }
  return out;
}

function rpcReq(
  url: string,
  token: string,
  body: Record<string, unknown>,
  extraHeaders: Record<string, string> = {},
): Request {
  return new Request(url, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...extraHeaders,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, ...body }),
  });
}

async function callMcpRpc(
  req: Request,
  e: Env,
): Promise<{ status: number; text: string }> {
  const ctx = createExecutionContext();
  const res = await worker.fetch(req as never, e as never, ctx as never);
  const text = await res.text();
  await waitOnExecutionContext(ctx);
  return { status: res.status, text };
}

function signal() {
  let fire!: () => void;
  const ready = new Promise<void>((resolve) => {
    fire = resolve;
  });
  return { fire, ready };
}

beforeEach(async () => {
  held = [];
  fetchSpy.mockReset();
  fetchSpy.mockResolvedValue(new Response("{}", { status: 200 }));
  vi.stubGlobal("fetch", fetchSpy);
  resetAnalyticsMemo();
  resetFlagsMemoryCache();
  await env.DB.batch([
    env.DB.prepare("delete from settings where key like 'analytics:%'"),
    env.DB.prepare("delete from counters where key='recall:embeddings'"),
    env.DB.prepare("delete from settings where key=?").bind(RECALL_PAUSE_KEY),
  ]);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("#5166 privacy-safe recall telemetry allowlists and gating", () => {
  it("normalizes tool, recall mode, scopes, hitCount, and drops freeform values", () => {
    for (const t of MEMORY_RECALL_TOOLS) {
      expect(normalizeMemoryRecallTool(t)).toBe(t);
    }
    expect(normalizeMemoryRecallTool("publish_artifact")).toBeNull();
    expect(normalizeMemoryRecallTool("memory_read")).toBeNull();
    expect(normalizeMemoryRecallTool("secret_tool")).toBeNull();
    expect(normalizeMemoryRecallTool(undefined)).toBeNull();

    for (const m of MEMORY_RECALL_MODES) {
      expect(normalizeMemoryRecallMode(m)).toBe(m);
    }
    expect(normalizeMemoryRecallMode("vector_secret")).toBe("none");
    expect(normalizeMemoryRecallMode(undefined)).toBe("none");

    expect(
      normalizeMemoryRecallScopes([
        "versions",
        "memory",
        "decisions",
        "memory",
        "github.com/secretcorp/private-repo",
        "alice@secretcorp.com",
        "threads",
      ]),
    ).toEqual(["decisions", "memory", "threads", "versions"]);
    expect(normalizeMemoryRecallScopes(MEMORY_RECALL_SCOPES)).toEqual([
      ...MEMORY_RECALL_SCOPES,
    ]);
    expect(normalizeMemoryRecallScopes(undefined)).toEqual([]);

    expect(normalizeMemoryRecallHitCount(7.6)).toBe(8);
    expect(normalizeMemoryRecallHitCount(-3)).toBe(0);
    expect(normalizeMemoryRecallHitCount(Number.NaN)).toBe(0);
    expect(normalizeMemoryRecallHitCount(undefined)).toBe(0);

    expect(
      sanitizeMemoryRecallTelemetry({
        tool: "memory_search",
        endpoint: MCP_PATH,
        recall: "hybrid",
        scopes: ["threads", "github.com/acme/secret", "decisions"],
        hitCount: 3.4,
        latencyMs: 42.7,
        clientProduct: "Claude Code",
      }),
    ).toEqual({
      tool: "memory_search",
      endpoint: "/mcp",
      recall: "hybrid",
      scopes: ["decisions", "threads"],
      hitCount: 3,
      latencyMs: 43,
      clientProduct: "claude_code",
    });
    expect(
      sanitizeMemoryRecallTelemetry({
        tool: "not_a_memory_tool",
        endpoint: MCP_PATH,
        recall: "hybrid",
        scopes: ["memory"],
        hitCount: 1,
        latencyMs: 10,
        clientProduct: "codex",
      }),
    ).toBeNull();
  });

  it("keeps raw sender unexported, logs on all installs, and gates PostHog fail-closed", async () => {
    expect("sendMemoryRecallTelemetry" in analyticsService).toBe(false);
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const onFlags = {
      ...DEFAULT_RUNTIME_FLAGS,
      [ANALYTICS_MCP_TRACKING_FLAG]: true,
    };
    const offFlags = { ...DEFAULT_RUNTIME_FLAGS };

    // Self-hosted: structured log emits, zero PostHog network calls.
    trackMemoryRecallTelemetry(
      hostedEnv({ HOSTED: undefined }),
      onFlags,
      {
        userId: "member-self-1",
        userRole: "member",
        tool: "memory_search",
        endpoint: MEMORY_MCP_PATH,
        recall: "hybrid",
        scopes: ["memory"],
        hitCount: 2,
        latencyMs: 18.4,
        clientProduct: "Claude Desktop",
        authKind: "oauth",
      },
      fakeCtx,
    );
    expect(held).toHaveLength(0);

    // Hosted with flag OFF: structured log emits, zero PostHog network calls.
    trackMemoryRecallTelemetry(
      hostedEnv(),
      offFlags,
      {
        userId: "member-off-1",
        userRole: "member",
        tool: "load_memory",
        endpoint: MEMORY_MCP_PATH,
        recall: "none",
        scopes: ["project", "global"],
        hitCount: 5,
        latencyMs: 9.2,
        clientProduct: "Codex",
        authKind: "pat",
      },
      fakeCtx,
    );
    expect(held).toHaveLength(0);

    // Hosted with flag ON + guest: structured log emits, zero PostHog calls.
    trackMemoryRecallTelemetry(
      hostedEnv(),
      onFlags,
      {
        userId: "guest-1",
        userRole: "guest",
        tool: "save_memory",
        endpoint: MEMORY_MCP_PATH,
        recall: "none",
        scopes: ["global"],
        hitCount: 1,
        latencyMs: 15,
        clientProduct: "OpenCode",
        authKind: "pat",
      },
      fakeCtx,
    );
    expect(held).toHaveLength(0);

    // Hosted with flag ON + active member + ctx: structured log AND PostHog emit.
    trackMemoryRecallTelemetry(
      hostedEnv(),
      onFlags,
      {
        userId: "member-on-1",
        userRole: "member",
        tool: "memory_search",
        endpoint: MCP_PATH,
        recall: "keyword",
        scopes: ["versions", "memory", "github.com/secret/repo"],
        hitCount: 4,
        latencyMs: 123.6,
        clientProduct: "Google Antigravity",
        authKind: "pat",
      },
      fakeCtx,
    );
    expect(held).toHaveLength(1);
    await flushFakeCtx();

    const logs = parseRecallLogs(logSpy);
    expect(logs).toEqual([
      {
        evt: "memory_recall_telemetry",
        tool: "memory_search",
        endpoint: "/memory/mcp",
        recall: "hybrid",
        scopes: "memory",
        hitCount: 2,
        latencyMs: 18,
        clientProduct: "claude_desktop",
      },
      {
        evt: "memory_recall_telemetry",
        tool: "load_memory",
        endpoint: "/memory/mcp",
        recall: "none",
        scopes: "global,project",
        hitCount: 5,
        latencyMs: 9,
        clientProduct: "codex",
      },
      {
        evt: "memory_recall_telemetry",
        tool: "save_memory",
        endpoint: "/memory/mcp",
        recall: "none",
        scopes: "global",
        hitCount: 1,
        latencyMs: 15,
        clientProduct: "opencode",
      },
      {
        evt: "memory_recall_telemetry",
        tool: "memory_search",
        endpoint: "/mcp",
        recall: "keyword",
        scopes: "memory,versions",
        hitCount: 4,
        latencyMs: 124,
        clientProduct: "antigravity",
      },
    ]);

    const ph = recallPostHogEvents();
    expect(ph).toHaveLength(1);
    expect(ph[0].distinct_id).toBe(
      await memberDistinctId(hostedEnv(), "member-on-1"),
    );
    expect(ph[0].properties).toMatchObject({
      tool: "memory_search",
      endpoint: "/mcp",
      recall: "keyword",
      scopes: ["memory", "versions"],
      hitCount: 4,
      latencyMs: 124,
      clientProduct: "antigravity",
      auth_kind: "pat",
      $geoip_disable: true,
    });
    expect(JSON.stringify([logs, ph])).not.toContain("github.com/secret/repo");
    expect(JSON.stringify([logs, ph])).not.toContain("member-on-1");
  });
});

describe("#5166 end-to-end recall telemetry redaction across /mcp and /memory/mcp", () => {
  it("emits safe metadata for save_memory, load_memory, and memory_search (hybrid & keyword) with zero query/content/PII leakage", async () => {
    const email = `telemetry-5166-${tag}@secretcorp.test`;
    const u = await login(email, "owner");
    const pat = (await createPat(env, u.userId, "Secret PAT Alice")).token;
    const ai = fakeAi();
    const index = fakeVectorize();
    const eHybrid = withRecall(hostedEnv(), ai, index);
    const eKeyword = hostedEnv();
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    const secretProject = `github.com/secretcorp/top-secret-${tag}`;
    const secretTitle = "CONFIDENTIAL-MERGER-TIMELINE-5166";
    const secretSummary = "Top secret board acquisition memo";
    const secretBody =
      "toggle rollout in staging first before flipping globally for bob@secretcorp.test";
    const secretQuery = "activate staging rollout everywhere";

    // 1. save_memory (project scope) on /memory/mcp with Antigravity _meta
    const saveRes = await callMcpRpc(
      rpcReq(
        MEMORY_URL,
        pat,
        {
          method: "tools/call",
          params: {
            name: "save_memory",
            arguments: {
              project: secretProject,
              title: secretTitle,
              summary: secretSummary,
              body: secretBody,
              confirmNew: true,
            },
            _meta: { "antigravity.google/conversation_id": "conv-secret-1" },
          },
        },
        { "user-agent": "Alice-Custom-UA/1.0 (laptop.secretcorp.test)" },
      ),
      eHybrid,
    );
    expect(saveRes.status).toBe(200);
    const savedId = /"id":"([A-Za-z0-9_-]+)"/.exec(saveRes.text)?.[1];
    expect(savedId).toBeTruthy();
    await indexVersionOrThrow(eHybrid, savedId as string, 1);
    await embedMemoryPages(eHybrid);

    // 2. load_memory (with project) on /memory/mcp with OpenCode _meta
    const loadRes = await callMcpRpc(
      rpcReq(MEMORY_URL, pat, {
        method: "tools/call",
        params: {
          name: "load_memory",
          arguments: { project: secretProject },
          _meta: { "ai.opencode/sessionID": "sess-secret-2" },
        },
      }),
      eHybrid,
    );
    expect(loadRes.status).toBe(200);

    // 3. memory_search (hybrid) on /memory/mcp with Claude Code UA
    const memSearchRes = await callMcpRpc(
      rpcReq(
        MEMORY_URL,
        pat,
        {
          method: "tools/call",
          params: {
            name: "memory_search",
            arguments: { q: secretQuery },
          },
        },
        { "user-agent": "claude-code/2.1.0" },
      ),
      eHybrid,
    );
    expect(memSearchRes.status).toBe(200);
    expect(memSearchRes.text).toContain('"recall":"hybrid"');

    // 4. memory_search (hybrid, all scopes) on /mcp with Codex UA
    const mainHybridRes = await callMcpRpc(
      rpcReq(
        MCP_URL,
        pat,
        {
          method: "tools/call",
          params: {
            name: "memory_search",
            arguments: { q: secretQuery },
          },
        },
        { "user-agent": "codex-mcp-client/0.9.0" },
      ),
      eHybrid,
    );
    expect(mainHybridRes.status).toBe(200);
    expect(mainHybridRes.text).toContain('"recall":"hybrid"');

    // 5. memory_search (keyword fallback when unbound) on /mcp with unknown freeform UA
    const mainKeywordRes = await callMcpRpc(
      rpcReq(
        MCP_URL,
        pat,
        {
          method: "tools/call",
          params: {
            name: "memory_search",
            arguments: { q: "staging", scopes: ["versions", "memory"] },
          },
        },
        { "user-agent": "AliceInternalHarness/9.9 (secretcorp.test)" },
      ),
      eKeyword,
    );
    expect(mainKeywordRes.status).toBe(200);
    expect(mainKeywordRes.text).toContain('"recall":"keyword"');

    const logs = parseRecallLogs(logSpy);
    expect(logs).toHaveLength(5);
    expect(logs[0]).toMatchObject({
      evt: "memory_recall_telemetry",
      tool: "save_memory",
      endpoint: "/memory/mcp",
      recall: "none",
      scopes: "project",
      hitCount: 1,
      clientProduct: "antigravity",
    });
    expect(logs[1]).toMatchObject({
      evt: "memory_recall_telemetry",
      tool: "load_memory",
      endpoint: "/memory/mcp",
      recall: "none",
      scopes: "global,project",
      hitCount: 1,
      clientProduct: "opencode",
    });
    expect(logs[2]).toMatchObject({
      evt: "memory_recall_telemetry",
      tool: "memory_search",
      endpoint: "/memory/mcp",
      recall: "hybrid",
      scopes: "memory",
      hitCount: 1,
      clientProduct: "claude_code",
    });
    expect(logs[3]).toMatchObject({
      evt: "memory_recall_telemetry",
      tool: "memory_search",
      endpoint: "/mcp",
      recall: "hybrid",
      scopes: "decisions,memory,threads,versions",
      hitCount: 1,
      clientProduct: "codex",
    });
    expect(logs[4]).toMatchObject({
      evt: "memory_recall_telemetry",
      tool: "memory_search",
      endpoint: "/mcp",
      recall: "keyword",
      scopes: "memory,versions",
      hitCount: 1,
      clientProduct: "other",
    });
    for (const l of logs) {
      expect(typeof l.latencyMs).toBe("number");
      expect(Number.isInteger(l.latencyMs)).toBe(true);
      expect(l.latencyMs as number).toBeGreaterThanOrEqual(0);
    }

    const ph = recallPostHogEvents();
    expect(ph).toHaveLength(5);
    expect(ph.map((e) => e.properties.tool)).toEqual([
      "save_memory",
      "load_memory",
      "memory_search",
      "memory_search",
      "memory_search",
    ]);
    expect(ph[3].properties).toMatchObject({
      endpoint: "/mcp",
      recall: "hybrid",
      scopes: ["decisions", "memory", "threads", "versions"],
      hitCount: 1,
      clientProduct: "codex",
    });
    expect(ph[4].properties).toMatchObject({
      endpoint: "/mcp",
      recall: "keyword",
      scopes: ["memory", "versions"],
      hitCount: 1,
      clientProduct: "other",
    });

    // The standard PostHog MCP event carries the two enums on memory_search
    // only; load_memory and save_memory stay as they were.
    const toolCalls = mcpToolCallEvents();
    expect(
      toolCalls.map(({ properties: p }) => [
        p.$mcp_tool_name,
        p.recall_mode,
        p.hit_bucket,
      ]),
    ).toEqual([
      ["save_memory", undefined, undefined],
      ["load_memory", undefined, undefined],
      ["memory_search", "hybrid", "1-3"],
      ["memory_search", "hybrid", "1-3"],
      ["memory_search", "keyword", "1-3"],
    ]);
    for (const { properties } of toolCalls.slice(0, 2)) {
      expect("recall_mode" in properties).toBe(false);
      expect("hit_bucket" in properties).toBe(false);
    }

    // STRICT PRIVACY INVARIANT: zero query text, titles, summaries, bodies,
    // project keys, artifact IDs, emails, user IDs, or PAT labels in ANY
    // telemetry log or PostHog payload.
    const telemetrySerialized = JSON.stringify([
      logs,
      posthogCalls().map(([, init]) => String(init.body)),
    ]);
    const allLogsSerialized = JSON.stringify(logSpy.mock.calls);
    for (const forbidden of [
      secretQuery,
      "staging",
      secretTitle,
      secretSummary,
      secretBody,
      secretProject,
      u.userId,
      email,
      "secretcorp",
      "Secret PAT Alice",
      "AliceInternalHarness",
      "conv-secret-1",
      "sess-secret-2",
    ]) {
      expect(telemetrySerialized).not.toContain(forbidden);
      expect(allLogsSerialized).not.toContain(forbidden);
    }
    expect(telemetrySerialized).not.toContain(savedId as string);
  });

  it("emits recall=none, hitCount=0, and zero secret leakage on thrown error catch(e) paths (memory_search, save_memory, load_memory)", async () => {
    const email = `telemetry-err-5166-${tag}@secreterr.test`;
    const u = await login(email, "owner");
    const pat = (await createPat(env, u.userId, "Secret Error PAT")).token;
    const e = hostedEnv();
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    const secretProject = `github.com/secreterr/private-repo-${tag}`;
    const secretTitle = "CONFIDENTIAL-ERROR-TITLE-5166";
    const secretSummary = "Confidential error summary text";
    const secretBody = "TOP-SECRET-BODY-PAYLOAD-5166";

    // Seed one note so a follow-up save_memory triggers `similar_exists`.
    const seed = await callMcpRpc(
      rpcReq(MEMORY_URL, pat, {
        method: "tools/call",
        params: {
          name: "save_memory",
          arguments: {
            title: secretTitle,
            summary: secretSummary,
            body: secretBody,
            confirmNew: true,
          },
        },
      }),
      e,
    );
    expect(seed.status).toBe(200);
    const seedId = /"id":"([A-Za-z0-9_-]+)"/.exec(seed.text)?.[1];
    expect(seedId).toBeTruthy();
    await indexVersionOrThrow(e, seedId as string, 1);

    // Reset spies so we inspect ONLY the error-path calls below.
    logSpy.mockClear();
    fetchSpy.mockClear();

    // 1. memory_search bad_request (punctuation-only query -> sanitizeQuery returns null) on /mcp
    const badSearchMain = await callMcpRpc(
      rpcReq(
        MCP_URL,
        pat,
        {
          method: "tools/call",
          params: {
            name: "memory_search",
            arguments: { q: "!!! ??? ---", scopes: ["threads", "decisions"] },
          },
        },
        { "user-agent": "claude-code/2.1.0" },
      ),
      e,
    );
    expect(badSearchMain.status).toBe(200);
    expect(badSearchMain.text).toContain("bad_request");

    // 2. memory_search bad_request on /memory/mcp
    const badSearchMem = await callMcpRpc(
      rpcReq(
        MEMORY_URL,
        pat,
        {
          method: "tools/call",
          params: {
            name: "memory_search",
            arguments: { q: "!!!" },
          },
        },
        { "user-agent": "codex-mcp-client/0.9.0" },
      ),
      e,
    );
    expect(badSearchMem.status).toBe(200);
    expect(badSearchMem.text).toContain("bad_request");

    // 3. save_memory similar_exists with secret title/summary/body
    const dupSave = await callMcpRpc(
      rpcReq(
        MEMORY_URL,
        pat,
        {
          method: "tools/call",
          params: {
            name: "save_memory",
            arguments: {
              title: secretTitle,
              summary: secretSummary,
              body: `${secretBody}-duplicate`,
            },
          },
        },
        { "user-agent": "cursor-vscode/1.0.0" },
      ),
      e,
    );
    expect(dupSave.status).toBe(200);
    expect(dupSave.text).toContain("similar_exists");

    // 4. save_memory too_large with oversized body containing secret marker and secret project key
    const hugeBody = `${secretBody}-oversized-${"x".repeat(40_000)}`;
    const bigSave = await callMcpRpc(
      rpcReq(MEMORY_URL, pat, {
        method: "tools/call",
        params: {
          name: "save_memory",
          arguments: {
            project: secretProject,
            title: `${secretTitle}-big`,
            summary: secretSummary,
            body: hugeBody,
            confirmNew: true,
          },
          _meta: { "antigravity.google/conversation_id": "conv-err-5166" },
        },
      }),
      e,
    );
    expect(bigSave.status).toBe(200);
    expect(bigSave.text).toContain("too_large");

    // 5. load_memory error (transient D1 failure inside loadMemory with secret project key)
    const origPrepare = e.DB.prepare.bind(e.DB);
    const failLoadSpy = vi.spyOn(e.DB, "prepare").mockImplementation((sql) => {
      if (sql.includes("from memory_projects mp")) {
        throw new Error(`D1 fault on ${secretProject}`);
      }
      return origPrepare(sql);
    });
    const loadErr = await callMcpRpc(
      rpcReq(MEMORY_URL, pat, {
        method: "tools/call",
        params: {
          name: "load_memory",
          arguments: { project: secretProject },
          _meta: { "ai.opencode/sessionID": "sess-err-5166" },
        },
      }),
      e,
    );
    failLoadSpy.mockRestore();
    expect(loadErr.status).toBe(200);
    expect(loadErr.text).toContain('"isError":true');

    const logs = parseRecallLogs(logSpy);
    expect(logs).toHaveLength(5);
    expect(logs[0]).toMatchObject({
      tool: "memory_search",
      endpoint: "/mcp",
      recall: "none",
      scopes: "decisions,threads",
      hitCount: 0,
      clientProduct: "claude_code",
    });
    expect(logs[1]).toMatchObject({
      tool: "memory_search",
      endpoint: "/memory/mcp",
      recall: "none",
      scopes: "memory",
      hitCount: 0,
      clientProduct: "codex",
    });
    expect(logs[2]).toMatchObject({
      tool: "save_memory",
      endpoint: "/memory/mcp",
      recall: "none",
      scopes: "global",
      hitCount: 0,
      clientProduct: "cursor",
    });
    expect(logs[3]).toMatchObject({
      tool: "save_memory",
      endpoint: "/memory/mcp",
      recall: "none",
      scopes: "project",
      hitCount: 0,
      clientProduct: "antigravity",
    });
    expect(logs[4]).toMatchObject({
      tool: "load_memory",
      endpoint: "/memory/mcp",
      recall: "none",
      scopes: "global,project",
      hitCount: 0,
      clientProduct: "opencode",
    });

    const ph = recallPostHogEvents();
    expect(ph).toHaveLength(5);
    for (const ev of ph) {
      expect(ev.properties.recall).toBe("none");
      expect(ev.properties.hitCount).toBe(0);
    }
    // A failed call reports no recall on the standard MCP event either.
    for (const { properties } of mcpToolCallEvents()) {
      expect("recall_mode" in properties).toBe(false);
      expect("hit_bucket" in properties).toBe(false);
    }
    expect(mcpToolCallEvents()).toHaveLength(5);

    const serialized = JSON.stringify([
      logs,
      posthogCalls().map(([, init]) => String(init.body)),
    ]);
    for (const forbidden of [
      secretTitle,
      secretSummary,
      secretBody,
      secretProject,
      "!!! ??? ---",
      email,
      u.userId,
      "Secret Error PAT",
      "conv-err-5166",
      "sess-err-5166",
    ]) {
      expect(serialized).not.toContain(forbidden);
    }
  });
});

describe("#5166 recall_mode and hit_bucket on $mcp_tool_call", () => {
  /** Runs one instrumented tools/call that returns `result`. */
  async function toolCall(
    name: string,
    result: Record<string, unknown>,
    e: Env = hostedEnv(),
  ) {
    const handlers = new Map<string, (...a: unknown[]) => Promise<unknown>>([
      ["tools/call", async () => ({ content: [], ...result })],
    ]);
    instrumentMcpServer(
      {
        server: {
          _requestHandlers: handlers,
          getClientVersion: () => undefined,
          getNegotiatedProtocolVersion: () => undefined,
        },
      } as never,
      {
        env: e,
        flags: {
          ...DEFAULT_RUNTIME_FLAGS,
          [ANALYTICS_MCP_TRACKING_FLAG]: true,
        },
        endpoint: MEMORY_MCP_PATH,
        user: { id: "member-bucket", role: "member" },
        agent: null,
        exec: fakeCtx,
      },
    );
    await handlers.get("tools/call")?.({ params: { name } });
    await flushFakeCtx();
    return mcpToolCallEvents().at(-1)?.properties;
  }

  const hits = (n: number) =>
    Array.from({ length: n }, () => ({ title: "SECRET-HIT-TITLE" }));

  it.each([
    [0, "0"],
    [1, "1-3"],
    [3, "1-3"],
    [4, "4+"],
    [30, "4+"],
  ])("buckets %i hit(s) as %s", async (count, bucket) => {
    for (const recall of ["hybrid", "keyword"]) {
      const props = await toolCall("memory_search", {
        structuredContent: {
          recall,
          query: "SECRET-QUERY",
          hits: hits(count),
        },
      });
      expect(props).toMatchObject({ recall_mode: recall, hit_bucket: bucket });
    }
    expect(
      JSON.stringify(posthogCalls().map(([, init]) => String(init.body))),
    ).not.toContain("SECRET");
  });

  it("adds neither to other tools, failed searches, or unknown shapes", async () => {
    const structuredContent = { recall: "hybrid", hits: hits(1) };
    for (const [name, result] of [
      ["load_memory", { structuredContent }],
      ["memory_search", { isError: true, structuredContent }],
      [
        "memory_search",
        { structuredContent: { recall: "SECRET-MODE", hits: "SECRET-HITS" } },
      ],
      ["memory_search", {}],
    ] as const) {
      const props = await toolCall(name, result);
      expect(props?.$mcp_tool_name).toBe(name);
      expect(props && "recall_mode" in props).toBe(false);
      expect(props && "hit_bucket" in props).toBe(false);
      expect(JSON.stringify(props)).not.toContain("SECRET");
    }
  });

  it("sends nothing to PostHog on a self-hosted install", async () => {
    await toolCall(
      "memory_search",
      { structuredContent: { recall: "hybrid", hits: hits(2) } },
      hostedEnv({ HOSTED: undefined }),
    );
    expect(posthogCalls()).toHaveLength(0);
  });
});

describe("#5166 cold-start all-scope semantic recall optimization", () => {
  it("reserves recall budget and dispatches AI embedding BEFORE firing heavy all-scope keyword D1 queries, then runs keyword scans in parallel with AI", async () => {
    const u = await login(`cold-order-${tag}@example.org`, "owner");
    const member = (await getUser(env as unknown as Env, u.userId)) as Member;
    const { token } = await createPat(env, u.userId, "cold-order");
    const ai = fakeAi();
    const index = fakeVectorize();
    const e = withRecall(hostedEnv(), ai, index);

    // Seed one memory note so hybrid recall has a real target.
    const memClient = await connect(token, { url: MEMORY_URL, env: e });
    try {
      const saved = await tool(memClient, "save_memory", {
        title: "Cold start test note",
        summary: "Cold start summary",
        body: "toggle it on in staging first",
        confirmNew: true,
      });
      expect(saved.isError, textOf(saved)).toBeFalsy();
      const out = saved.structuredContent as unknown as SaveMemoryOutput;
      await indexVersionOrThrow(e, out.id, 1);
      await embedMemoryPages(e);
    } finally {
      await close(memClient);
    }

    // Track D1 query order relative to AI dispatch while holding AI in flight.
    const events: string[] = [];
    const aiEntered = signal();
    const aiRelease = signal();
    const keywordRanWhileAiHeld = signal();
    let keywordSeenDuringAi = 0;

    ai.holdNext = {
      entered: () => {
        events.push("ai:dispatched");
        aiEntered.fire();
      },
      release: aiRelease.ready,
    };

    const origPrepare = e.DB.prepare.bind(e.DB);
    const prepareSpy = vi.spyOn(e.DB, "prepare").mockImplementation((sql) => {
      if (sql.startsWith("insert into counters")) {
        events.push("d1:reserve");
      } else if (sql.includes("from artifact_search")) {
        events.push("d1:keyword_memory");
        keywordSeenDuringAi++;
      } else if (sql.includes("from user_words w")) {
        events.push("d1:keyword_words");
        keywordSeenDuringAi++;
      } else if (
        sql.includes('from "artifacts" inner join "artifact_search"') ||
        sql.includes('artifact_search" match')
      ) {
        events.push("d1:keyword_versions");
        keywordSeenDuringAi++;
      }
      if (keywordSeenDuringAi >= 2) keywordRanWhileAiHeld.fire();
      return origPrepare(sql);
    });

    try {
      const pending = memorySearch(
        e,
        callerOf(member),
        { q: "activate everywhere" },
        { allowWorkspace: true },
      );

      // Wait until AI is in-flight AND keyword D1 queries have started concurrently.
      await aiEntered.ready;
      await keywordRanWhileAiHeld.ready;

      // Reservation and AI dispatch MUST happen before heavy keyword scans hit D1.
      const reserveIdx = events.indexOf("d1:reserve");
      const aiIdx = events.indexOf("ai:dispatched");
      const firstKeywordIdx = events.findIndex((ev) =>
        ev.startsWith("d1:keyword_"),
      );
      expect(reserveIdx).toBeGreaterThanOrEqual(0);
      expect(aiIdx).toBeGreaterThan(reserveIdx);
      expect(firstKeywordIdx).toBeGreaterThan(aiIdx);

      aiRelease.fire();
      const res = await pending;
      expect(res.recall).toBe("hybrid");
      expect(res.hits.length).toBeGreaterThanOrEqual(1);
    } finally {
      prepareSpy.mockRestore();
    }
  });

  it("combines decisions+threads queries, deduplicates projectFolder and user recheck, and preserves all-scope results & tenant isolation", async () => {
    const u = await login(`cold-bench-${tag}@example.org`, "owner");
    const other = await login(`cold-other-${tag}@example.org`, "owner");
    const member = (await getUser(env as unknown as Env, u.userId)) as Member;
    const { token } = await createPat(env, u.userId, "cold-bench");
    const { token: otherToken } = await createPat(
      env,
      other.userId,
      "cold-other",
    );
    const ai = fakeAi();
    const index = fakeVectorize();
    const e = withRecall(
      MEMORY_ENV({ PLAN: "paid", FEATURES: "spaces" }) as Env,
      ai,
      index,
    );

    const projectKey = `github.com/acme/bench-${tag}`;
    const memClient = await connect(token, { url: MEMORY_URL, env: e });
    const otherMemClient = await connect(otherToken, {
      url: MEMORY_URL,
      env: e,
    });
    const mainClient = await connect(token, { env: e });
    try {
      // Seed caller's project memory note + another user's private memory note
      const mine = await tool(memClient, "save_memory", {
        project: projectKey,
        title: "Bench rollout note",
        summary: "Bench rollout summary",
        body: "toggle it on in staging first",
        confirmNew: true,
      });
      expect(mine.isError, textOf(mine)).toBeFalsy();
      const mineId = (mine.structuredContent as unknown as SaveMemoryOutput).id;
      await indexVersionOrThrow(e, mineId, 1);

      const theirs = await tool(otherMemClient, "save_memory", {
        project: projectKey,
        title: "Foreign secret note",
        summary: "Foreign secret summary",
        body: "toggle it on in staging first foreign secret",
        confirmNew: true,
      });
      expect(theirs.isError, textOf(theirs)).toBeFalsy();
      const theirsId = (theirs.structuredContent as unknown as SaveMemoryOutput)
        .id;
      await indexVersionOrThrow(e, theirsId, 1);

      // Seed caller's artifact with a decision (answered ask) and a thread comment
      const page = (
        await publish(
          e,
          member,
          {
            title: "Bench version doc",
            format: "html",
            content: "<p>activate everywhere rollout guide</p>",
            comments: "everyone",
          } as never,
          null,
          undefined,
          "create",
        )
      ).id;
      await indexVersionOrThrow(e, page, 1);

      const asked = await tool(mainClient, "add_comment", {
        id: page,
        body: "Decision question",
        ask: {
          question: "How should we roll out?",
          options: [
            { id: "a", label: "Flip in staging first" },
            { id: "b", label: "Wait" },
          ],
          recommended: { optionId: "a", why: "Safer" },
          to: [{ key: "me" }],
        },
      });
      expect(asked.isError, textOf(asked)).toBeFalsy();
      const askPayload = asked.structuredContent as {
        threadId: string;
        commentId: string;
      };
      const ans = await api(
        app,
        R.commentAnswer(page, askPayload.threadId, askPayload.commentId),
        u.cookie,
        {
          method: "POST",
          body: { ownWords: { text: "Toggle in staging first" } },
        },
      );
      expect(ans.status).toBe(200);

      const threadPost = await api(app, R.comments(page), u.cookie, {
        method: "POST",
        body: {
          body: "Flip it on in staging and verify there",
          anchor: { kind: "note" },
        },
      });
      expect(threadPost.status).toBe(201);

      await embedMemoryPages(e);
      await embedUserWords(e);

      // Count D1 statements during an all-scope hybrid memory_search with project + credential.
      const sqlLog: string[] = [];
      const origPrepare = e.DB.prepare.bind(e.DB);
      const spy = vi.spyOn(e.DB, "prepare").mockImplementation((sql) => {
        sqlLog.push(sql);
        return origPrepare(sql);
      });

      let out: MemorySearchOutput;
      try {
        const res = await tool(mainClient, "memory_search", {
          q: "activate everywhere",
          project: projectKey,
          limit: 20,
        });
        expect(res.isError, textOf(res)).toBeFalsy();
        out = res.structuredContent as unknown as MemorySearchOutput;
      } finally {
        spy.mockRestore();
      }

      expect(out.recall).toBe("hybrid");
      const kinds = new Set(out.hits.map((h) => h.kind));
      expect(kinds.has("memory")).toBe(true);
      expect(kinds.has("decision")).toBe(true);
      expect(kinds.has("thread")).toBe(true);
      expect(kinds.has("version")).toBe(true);

      // Tenant isolation: other user's note MUST NOT appear.
      const hitIds = out.hits.map((h) =>
        h.pointer.kind === "memory" ? h.pointer.id : "",
      );
      expect(hitIds).toContain(mineId);
      expect(hitIds).not.toContain(theirsId);

      // Verify eliminated redundant D1 round-trips:
      // 1. projectFolder looked up at most ONCE (shared by keyword + meaning page queries).
      const projectLookups = sqlLog.filter((s) =>
        s.includes("from memory_projects mp join folders f"),
      );
      expect(projectLookups).toHaveLength(1);

      // 2. Keyword words search (decisions+threads) combined into ONE UNION ALL query.
      const keywordWordsQueries = sqlLog.filter(
        (s) =>
          s.includes("from user_words w") && s.includes("user_words_search"),
      );
      expect(keywordWordsQueries).toHaveLength(1);
      expect(keywordWordsQueries[0]).toContain("union all");

      // 3. Meaning words re-read (decisions+threads) combined into ONE user_word_vectors join.
      const meaningWordsQueries = sqlLog.filter(
        (s) =>
          s.includes("from user_words w") && s.includes("user_word_vectors"),
      );
      expect(meaningWordsQueries).toHaveLength(1);

      // 4. Regression check for Cloudflare D1's hard 100-bound-parameter ceiling:
      //    a 16-word all-scope query (the max term cap) MUST keep EVERY single
      //    D1 statement strictly <= 100 bound parameters while returning hits
      //    across all four scopes.
      let maxBindings = 0;
      const bindCounts: { sql: string; count: number }[] = [];
      const paramSpy = vi.spyOn(e.DB, "prepare").mockImplementation((sql) => {
        const prepared = origPrepare(sql);
        const origBind = prepared.bind.bind(prepared);
        prepared.bind = (...values: unknown[]) => {
          bindCounts.push({ sql: sql.slice(0, 80), count: values.length });
          if (values.length > maxBindings) maxBindings = values.length;
          return origBind(...values);
        };
        return prepared;
      });

      let wideOut: MemorySearchOutput;
      try {
        const sixteenWords =
          "alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima mike november activate staging";
        const wideRes = await tool(mainClient, "memory_search", {
          q: sixteenWords,
          project: projectKey,
          limit: 20,
        });
        expect(wideRes.isError, textOf(wideRes)).toBeFalsy();
        wideOut = wideRes.structuredContent as unknown as MemorySearchOutput;
      } finally {
        paramSpy.mockRestore();
      }
      expect(wideOut.recall).toBe("hybrid");
      expect(bindCounts.length).toBeGreaterThan(0);
      expect(maxBindings).toBeLessThanOrEqual(100);
      const wideKinds = new Set(wideOut.hits.map((h) => h.kind));
      expect(wideKinds.has("memory")).toBe(true);
      expect(wideKinds.has("decision")).toBe(true);
      expect(wideKinds.has("thread")).toBe(true);
    } finally {
      await Promise.all([
        close(memClient),
        close(otherMemClient),
        close(mainClient),
      ]);
    }
  });

  it("falls back cleanly to keyword on 4s cold-start AI stall and records recall=keyword telemetry", async () => {
    const u = await login(`cold-timeout-${tag}@example.org`, "owner");
    const { token } = await createPat(env, u.userId, "cold-timeout");
    const ai = fakeAi();
    const index = fakeVectorize();
    const e = withRecall(hostedEnv(), ai, index);
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    const memClient = await connect(token, { url: MEMORY_URL, env: e });
    const mainClient = await connect(token, { env: e });
    try {
      const saved = await tool(memClient, "save_memory", {
        title: "Timeout fallback note",
        summary: "Fallback summary",
        body: "unique fallback keyword zebra5166",
        confirmNew: true,
      });
      expect(saved.isError, textOf(saved)).toBeFalsy();
      const savedId = (saved.structuredContent as unknown as SaveMemoryOutput)
        .id;
      await indexVersionOrThrow(e, savedId, 1);

      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      const entered = signal();
      const release = signal();
      ai.holdNext = { entered: entered.fire, release: release.ready };

      const pending = tool(mainClient, "memory_search", {
        q: "zebra5166",
      });
      await entered.ready;
      await vi.advanceTimersByTimeAsync(4000);
      const res = await pending;
      release.fire();
      await vi.advanceTimersByTimeAsync(0);

      expect(res.isError, textOf(res)).toBeFalsy();
      const out = res.structuredContent as unknown as MemorySearchOutput;
      expect(out.recall).toBe("keyword");
      expect(out.hits).toHaveLength(1);

      const searchLog = parseRecallLogs(logSpy).find(
        (l) => l.tool === "memory_search",
      );
      expect(searchLog).toMatchObject({
        evt: "memory_recall_telemetry",
        tool: "memory_search",
        endpoint: "/mcp",
        recall: "keyword",
        scopes: "decisions,memory,threads,versions",
        hitCount: 1,
      });
      expect(
        JSON.stringify([logSpy.mock.calls, warnSpy.mock.calls]),
      ).not.toContain("zebra5166");
    } finally {
      vi.useRealTimers();
      await Promise.all([close(memClient), close(mainClient)]);
    }
  });
});
