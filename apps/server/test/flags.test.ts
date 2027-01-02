// The Workers-safe runtime-flag evaluator (#3947): offline zero-fetch mode,
// FLAG_OVERRIDES, primary->secondary failover, malformed
// and timeout fail-closed behaviour, the in-memory + edge cache with SWR, and
// the /me payload (booleans only, no rule or secret leakage).
import { env } from "cloudflare:workers";
import {
  DEFAULT_RUNTIME_FLAGS,
  MeSchema,
  R,
  RUNTIME_FLAGS,
  type RuntimeFlags,
} from "@oa/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import type { Env } from "../src/env.js";
import { evaluateSnapshot, type FlagSnapshot } from "../src/flags/evaluator.js";
import {
  buildFlagContexts,
  cacheDigest,
  cachedRuntimeFlags,
  finalizeFlags,
  offlineFlags,
  parseSnapshot,
  resetFlagsMemoryCache,
  runtimeFlags,
} from "../src/flags/index.js";
import { fetchAndWait, login } from "./helpers.js";

const app = createApp();

const E = (over: Record<string, unknown> = {}): Env =>
  ({
    ...(env as object),
    // Deterministic defaults; override the fields each test cares about.
    QUONFIG_SDK_KEY: undefined,
    QUONFIG_ENV: undefined,
    FLAG_OVERRIDES: undefined,
    APP_HOST: "app.example.com",
    ENVIRONMENT: "production",
    HOSTED: undefined,
    INSTALL_ID: undefined,
    PLAN: undefined,
    ...over,
  }) as unknown as Env;

const user = {
  id: "user-1",
  role: "owner" as const,
  email: "owner@example.com",
};

// A rollout flag (compiled default off), so "fails closed" reads as false.
const snap = (folders: boolean): FlagSnapshot => ({
  configs: [
    {
      key: "agents.consolidated_view",
      type: "feature_flag",
      valueType: "bool",
      default: {
        rules: [{ criteria: [], value: { type: "bool", value: folders } }],
      },
    },
  ],
});

const ok = (body: unknown): typeof fetch =>
  (async () =>
    new Response(JSON.stringify(body), {
      status: 200,
    })) as unknown as typeof fetch;

const fakeCache = () => {
  const map = new Map<string, Response>();
  return {
    match: async (key: string) => map.get(key),
    put: async (key: string, res: Response) => {
      map.set(key, res);
    },
  } as unknown as Cache;
};

beforeEach(() => resetFlagsMemoryCache());
afterEach(() => vi.useRealTimers());

describe("offline mode (no QUONFIG_SDK_KEY)", () => {
  it("makes zero fetch calls and serves compiled defaults", async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls++;
      return new Response("{}");
    }) as unknown as typeof fetch;
    const out = await runtimeFlags(E({}), user, undefined, { fetchImpl });
    expect(calls).toBe(0);
    expect(out).toEqual({ ...DEFAULT_RUNTIME_FLAGS });
  });

  it("applies FLAG_OVERRIDES", async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls++;
      return new Response("{}");
    }) as unknown as typeof fetch;
    const out = await runtimeFlags(
      E({
        // A bare key turns a rollout flag on; retired GA keys are ignored.
        FLAG_OVERRIDES: "design.enabled=false, agents.consolidated_view",
      }),
      user,
      undefined,
      { fetchImpl },
    );
    expect(calls).toBe(0);
    expect(out).toEqual({
      "docs.enabled": false,
      "design.enabled": false,
      "design.html_artboards": false,
      "slides.manual_edit": false,
      "comments.permalinks": false,
      "comments.freehand_drawings": false,
      "agents.consolidated_view": true,
      "auth.readonly_tokens": false,
      "auth.scoped_pats": false,
      "auth.dafny_policy": false,
      "artifacts.streams": false,
      "asks.system": false,
      "artifacts.slug_urls": false,
      "artifacts.esigning": false,
      "inbox.slide_over_tray": false,
      "artifacts.viewer_presence": false,
      "memory.semantic_recall": false,
      "analytics.mcp_tracking": false,
      "desktop.app": false,
      "desktop.local_sync": false,
      "library.pins": false,
      "sharing.cross_instance": false,
      "artifacts.relink_agent": false,
      "artifacts.agent_actions": false,
      "docs.images": false,
      "docs.unify_markdown": false,
      "onboarding.inspiration_v1": false,
      "artifacts.react_runtime": false,
      "mobile.apns_push": false,
      "mobile.native_comments": false,
      "mobile.native_triage": false,
      "viewer.permission_requests": false,
      "app.command_palette": false,
      "dashboard.auto_reload": false,
      "dashboard.sticky_top_bar": false,
      "auth.v10_screens": false,
      "billing.referral_invites": false,
      "billing.grandfathered_pricing": false,
      "folders.project_links": false,
      "folders.bulk_mcp_move": false,
      "asks.decision_subscriptions": false,
      "settings.directory": false,
      "settings.redesign": false,
      "agents.hosted_ai": false,
      "ai.connectors": false,
      "ai.local_stdio_connectors": false,
      "ai.ask_resume": false,
      "ai.workspace_reads": false,
      "ai.guarded_authoring": false,
      "ai.tool_search": false,
      "ai.member_credits": false,
      "ai.byok": false,
      "ai.library_thread": false,
      "ai.assistant_personalization": false,
      "ai.frontier_models": false,
      "mcp.instance_config": false,
      "mcp.unified_memory": false,
      "onboarding.context_bootstrap": false,
      "onboarding.desktop_first": false,
      "onboarding.wizard_v1": false,
      "search.semantic_library": false,
      "capture.email": false,
      "capture.url": false,
      "capture.meetings": false,
      "capture.chrome_extension": false,
      "knowledge.graph": false,
      "admin.support_access": false,
    });
  });
});

describe("finalizeFlags / offlineFlags", () => {
  it("keeps FLAG_OVERRIDES above the evaluation", () => {
    const out = finalizeFlags(E({ FLAG_OVERRIDES: "design.enabled=false" }), {
      ...DEFAULT_RUNTIME_FLAGS,
      "design.enabled": true,
    });
    expect(out["design.enabled"]).toBe(false);
  });

  it("offlineFlags is the compiled defaults without overrides", () => {
    expect(offlineFlags(E({}))).toEqual({ ...DEFAULT_RUNTIME_FLAGS });
  });
});

describe("buildFlagContexts", () => {
  it("derives install.key from INSTALL_ID, else the host, and user.key from id", () => {
    const withId = buildFlagContexts(
      E({ INSTALL_ID: "inst-9", HOSTED: "1", PLAN: "paid" }),
      user,
    );
    expect(withId.install.key).toBe("inst-9");
    expect(withId.install.host).toBe("app.example.com");
    expect(withId.install.hosted).toBe(true);
    expect(withId.install.plan).toBe("paid");
    expect(withId.user.key).toBe("user-1");
    expect(withId.user.role).toBe("owner");
    expect(withId.user.emailDomain).toBe("example.com");

    const fallback = buildFlagContexts(E({ INSTALL_ID: "" }), user);
    expect(fallback.install.key).toBe("app.example.com");
  });
});

describe("parseSnapshot", () => {
  it("accepts an envelope and drops configs without a key", () => {
    const parsed = parseSnapshot({
      configs: [
        { key: "design.enabled" },
        { key: 3 },
        "not-an-object",
        { noKey: true },
      ],
    });
    expect(parsed).toEqual({ configs: [{ key: "design.enabled" }] });
  });

  it("rejects a non-envelope", () => {
    expect(parseSnapshot(undefined)).toBeUndefined();
    expect(parseSnapshot(null)).toBeUndefined();
    expect(parseSnapshot({ nope: true })).toBeUndefined();
    expect(parseSnapshot("x")).toBeUndefined();
  });
});

describe("online evaluation", () => {
  it("evaluates the fetched snapshot against the request contexts", async () => {
    const fetchImpl = ok({
      configs: [
        {
          key: "design.enabled",
          default: {
            rules: [
              {
                criteria: [
                  {
                    propertyName: "user.role",
                    operator: "PROP_IS_ONE_OF",
                    valueToMatch: { type: "string_list", value: ["owner"] },
                  },
                ],
                value: { type: "bool", value: true },
              },
            ],
          },
        },
      ],
    });
    const out = await runtimeFlags(
      E({ QUONFIG_SDK_KEY: "qf_sk_x" }),
      user,
      undefined,
      {
        fetchImpl,
        cache: fakeCache(),
      },
    );
    expect(out["design.enabled"]).toBe(true);
  });

  it("uses meta.environment for environment rules when QUONFIG_ENV is unset", async () => {
    const fetchImpl = ok({
      meta: { environment: "staging" },
      configs: [
        {
          key: "design.enabled",
          environment: {
            id: "staging",
            rules: [{ criteria: [], value: { type: "bool", value: true } }],
          },
          default: {
            rules: [{ criteria: [], value: { type: "bool", value: false } }],
          },
        },
      ],
    });
    const out = await runtimeFlags(
      E({ QUONFIG_SDK_KEY: "qf_sk_x" }),
      user,
      undefined,
      { fetchImpl, cache: fakeCache() },
    );
    expect(out["design.enabled"]).toBe(true);
  });

  it("fails over from primary to secondary", async () => {
    const calls: string[] = [];
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = String(input);
      calls.push(url);
      if (url.startsWith("https://primary.quonfig.com"))
        return new Response("", { status: 500 });
      return new Response(JSON.stringify(snap(true)), { status: 200 });
    }) as unknown as typeof fetch;
    const out = await runtimeFlags(
      E({ QUONFIG_SDK_KEY: "qf_sk_x" }),
      user,
      undefined,
      {
        fetchImpl,
        cache: fakeCache(),
      },
    );
    expect(calls).toEqual([
      "https://primary.quonfig.com/api/v2/configs",
      "https://secondary.quonfig.com/api/v2/configs",
    ]);
    expect(out["agents.consolidated_view"]).toBe(true);
  });

  it("fails closed to compiled defaults on malformed envelopes", async () => {
    const fetchImpl = (async () =>
      new Response(JSON.stringify({ notConfigs: true }), {
        status: 200,
      })) as unknown as typeof fetch;
    const out = await runtimeFlags(
      E({ QUONFIG_SDK_KEY: "qf_sk_x" }),
      user,
      undefined,
      {
        fetchImpl,
        cache: fakeCache(),
      },
    );
    expect(out).toEqual({ ...DEFAULT_RUNTIME_FLAGS });
  });

  it("aborts a hung fetch on timeout and fails closed", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const fetchImpl = (async (
      _input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      await new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener("abort", () =>
          reject(new Error("Aborted")),
        );
      });
      return new Response("{}");
    }) as unknown as typeof fetch;
    const p = runtimeFlags(E({ QUONFIG_SDK_KEY: "qf_sk_x" }), user, undefined, {
      fetchImpl,
      cache: fakeCache(),
    });
    await vi.advanceTimersByTimeAsync(3_000); // primary aborts
    await vi.advanceTimersByTimeAsync(3_000); // secondary aborts
    expect(await p).toEqual({ ...DEFAULT_RUNTIME_FLAGS });
  });
});

describe("caching and stale-while-revalidate", () => {
  it("serves the edge cache on a cold isolate without fetching", async () => {
    const t = 1_000;
    const now = () => t;
    const cache = fakeCache();
    const key = `https://oa-flags.invalid/v1/${await cacheDigest(
      E({ QUONFIG_SDK_KEY: "qf_sk_x" }),
    )}/snapshot`;
    await cache.put(
      key,
      new Response(JSON.stringify({ snapshot: snap(true), at: t }), {
        headers: { "content-type": "application/json" },
      }),
    );
    let calls = 0;
    const fetchImpl = (async () => {
      calls++;
      return new Response(JSON.stringify(snap(false)));
    }) as unknown as typeof fetch;
    const out = await runtimeFlags(
      E({ QUONFIG_SDK_KEY: "qf_sk_x" }),
      user,
      undefined,
      {
        fetchImpl,
        cache,
        now,
      },
    );
    expect(out["agents.consolidated_view"]).toBe(true);
    expect(calls).toBe(0);
  });

  it("serves a stale snapshot at once and refreshes it in the background (SWR)", async () => {
    let t = 0;
    const now = () => t;
    const pending: Promise<unknown>[] = [];
    const ctx = {
      waitUntil: (p: Promise<unknown>) => {
        pending.push(p);
      },
    } as Pick<ExecutionContext, "waitUntil">;

    let current = snap(true);
    const fetchImpl = (async () =>
      new Response(JSON.stringify(current), {
        status: 200,
      })) as unknown as typeof fetch;
    const cache = fakeCache();

    // Cold fetch installs folders=true at t=0.
    const first = await runtimeFlags(
      E({ QUONFIG_SDK_KEY: "qf_sk_x" }),
      user,
      ctx,
      {
        fetchImpl,
        cache,
        now,
      },
    );
    expect(first["agents.consolidated_view"]).toBe(true);
    // The cold-path cache write is waitUntil'd too (#3948); await and clear it
    // so the stale-read step below sees only its own refresh.
    expect(pending.length).toBe(1);
    await pending[0];
    pending.length = 0;

    // Beyond the 30s TTL the upstream now answers folders=false.
    t = 31_000;
    current = snap(false);
    const stale = await runtimeFlags(
      E({ QUONFIG_SDK_KEY: "qf_sk_x" }),
      user,
      ctx,
      {
        fetchImpl,
        cache,
        now,
      },
    );
    // The stale value is served immediately, and a refresh was scheduled.
    expect(stale["agents.consolidated_view"]).toBe(true);
    expect(pending.length).toBe(1);
    await pending[0];

    // The refreshed snapshot is now the fresh in-memory value.
    const fresh = await runtimeFlags(
      E({ QUONFIG_SDK_KEY: "qf_sk_x" }),
      user,
      ctx,
      {
        fetchImpl,
        cache,
        now,
      },
    );
    expect(fresh["agents.consolidated_view"]).toBe(false);
  });

  it("allowStale: false serves fresh TTL cache, awaits refresh when expired, and fails closed if refresh fails", async () => {
    let t = 0;
    const now = () => t;
    const pending: Promise<unknown>[] = [];
    const ctx = {
      waitUntil: (p: Promise<unknown>) => {
        pending.push(p);
      },
    } as Pick<ExecutionContext, "waitUntil">;

    let calls = 0;
    let mode: "true" | "false" | "error" = "true";
    const fetchImpl = (async () => {
      calls++;
      if (mode === "error") return new Response("", { status: 500 });
      return new Response(JSON.stringify(snap(mode === "true")), {
        status: 200,
      });
    }) as unknown as typeof fetch;
    const cache = fakeCache();

    // Cold fetch populates cache with folders=true at t=0.
    const first = await runtimeFlags(
      E({ QUONFIG_SDK_KEY: "qf_sk_x" }),
      user,
      ctx,
      { fetchImpl, cache, now, allowStale: false },
    );
    expect(first["agents.consolidated_view"]).toBe(true);
    expect(calls).toBe(1);
    await Promise.all(pending.splice(0));

    // Within 30s TTL: served from fresh memory cache without fetching.
    t = 15_000;
    const withinTtl = await runtimeFlags(
      E({ QUONFIG_SDK_KEY: "qf_sk_x" }),
      user,
      ctx,
      { fetchImpl, cache, now, allowStale: false },
    );
    expect(withinTtl["agents.consolidated_view"]).toBe(true);
    expect(calls).toBe(1);

    // Past TTL and upstream flipped to false: MUST await refresh and NEVER serve stale true.
    t = 31_000;
    mode = "false";
    const afterFlip = await runtimeFlags(
      E({ QUONFIG_SDK_KEY: "qf_sk_x" }),
      user,
      ctx,
      { fetchImpl, cache, now, allowStale: false },
    );
    expect(afterFlip["agents.consolidated_view"]).toBe(false);
    expect(calls).toBe(2);
    await Promise.all(pending.splice(0));

    // Re-seed true at t=31_000, then expire and make upstream fail: MUST fail closed (false), never stale true.
    resetFlagsMemoryCache();
    mode = "true";
    const seeded = await runtimeFlags(
      E({ QUONFIG_SDK_KEY: "qf_sk_x" }),
      user,
      ctx,
      { fetchImpl, cache: fakeCache(), now, allowStale: false },
    );
    expect(seeded["agents.consolidated_view"]).toBe(true);
    await Promise.all(pending.splice(0));

    t = 65_000;
    mode = "error";
    const failClosed = await runtimeFlags(
      E({ QUONFIG_SDK_KEY: "qf_sk_x" }),
      user,
      ctx,
      { fetchImpl, cache: fakeCache(), now, allowStale: false },
    );
    expect(failClosed["agents.consolidated_view"]).toBe(false);
  });

  it("cachedRuntimeFlags never fetches over HTTP on cold or expired caches and serves fresh memory/edge cache", async () => {
    let t = 1_000;
    const now = () => t;
    const cache = fakeCache();
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    try {
      // Cold cache with QUONFIG_SDK_KEY set -> zero fetches, fails closed to offlineFlags.
      const cold = await cachedRuntimeFlags(
        E({ QUONFIG_SDK_KEY: "qf_sk_cached_only" }),
        user,
        { cache, now },
      );
      expect(cold).toEqual({ ...DEFAULT_RUNTIME_FLAGS });
      expect(fetchSpy).not.toHaveBeenCalled();

      // Cold cache still honors local FLAG_OVERRIDES without fetching.
      const coldOverride = await cachedRuntimeFlags(
        E({
          QUONFIG_SDK_KEY: "qf_sk_cached_only",
          FLAG_OVERRIDES: "analytics.mcp_tracking=true",
        }),
        user,
        { cache, now },
      );
      expect(coldOverride["analytics.mcp_tracking"]).toBe(true);
      expect(fetchSpy).not.toHaveBeenCalled();

      // Fresh edge cache -> evaluated without fetching and promoted into memory cache.
      const key = `https://oa-flags.invalid/v1/${await cacheDigest(
        E({ QUONFIG_SDK_KEY: "qf_sk_cached_only" }),
      )}/snapshot`;
      await cache.put(
        key,
        new Response(JSON.stringify({ snapshot: snap(true), at: t }), {
          headers: { "content-type": "application/json" },
        }),
      );
      const fromEdge = await cachedRuntimeFlags(
        E({ QUONFIG_SDK_KEY: "qf_sk_cached_only" }),
        user,
        { cache, now },
      );
      expect(fromEdge["agents.consolidated_view"]).toBe(true);
      expect(fetchSpy).not.toHaveBeenCalled();

      // Within TTL -> served from memory cache even with an empty edge cache.
      t = 15_000;
      const fromMem = await cachedRuntimeFlags(
        E({ QUONFIG_SDK_KEY: "qf_sk_cached_only" }),
        user,
        { cache: fakeCache(), now },
      );
      expect(fromMem["agents.consolidated_view"]).toBe(true);
      expect(fetchSpy).not.toHaveBeenCalled();

      // Past 30s TTL -> fails closed to offlineFlags with zero fetches (no SWR).
      t = 35_000;
      const expired = await cachedRuntimeFlags(
        E({ QUONFIG_SDK_KEY: "qf_sk_cached_only" }),
        user,
        { cache, now },
      );
      expect(expired["agents.consolidated_view"]).toBe(false);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("cache key isolation (#3948)", () => {
  it("names the cache by a SHA-256 of SDK key and env, not the raw key", async () => {
    const keyA = "qf_sk_alpha_secret";
    const keyB = "qf_sk_beta_secret";
    const dA = await cacheDigest(E({ QUONFIG_SDK_KEY: keyA }));
    const dB = await cacheDigest(E({ QUONFIG_SDK_KEY: keyB }));
    expect(dA).not.toBe(dB);
    expect(dA).toMatch(/^[0-9a-f]{64}$/);
    expect(
      await cacheDigest(E({ QUONFIG_SDK_KEY: keyA, QUONFIG_ENV: "staging" })),
    ).not.toBe(dA);
  });

  it("never writes the raw SDK key into the cache Request URL", async () => {
    const keyA = "qf_sk_alpha_secret";
    const keys: string[] = [];
    const cache = {
      match: async () => undefined,
      put: async (key: string) => {
        keys.push(key);
      },
    } as unknown as Cache;
    const fetchImpl = (async () =>
      new Response(JSON.stringify(snap(true)), {
        status: 200,
      })) as unknown as typeof fetch;
    await runtimeFlags(E({ QUONFIG_SDK_KEY: keyA }), user, undefined, {
      fetchImpl,
      cache,
    });
    expect(keys.length).toBeGreaterThan(0);
    for (const key of keys) expect(key).not.toContain(keyA);
  });

  it("different keys do not collide in memory or the edge cache", async () => {
    const keyA = "qf_sk_alpha_secret";
    const keyB = "qf_sk_beta_secret";
    const fetchImpl = (async (
      _input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const headers = init?.headers as Record<string, string> | undefined;
      const auth = headers?.authorization ?? "";
      const decoded = auth.startsWith("Basic ") ? atob(auth.slice(6)) : auth;
      return new Response(
        JSON.stringify(snap(decoded.includes("alpha_secret"))),
        { status: 200 },
      );
    }) as unknown as typeof fetch;
    const cache = fakeCache();
    const a = await runtimeFlags(
      E({ QUONFIG_SDK_KEY: keyA }),
      user,
      undefined,
      { fetchImpl, cache },
    );
    expect(a["agents.consolidated_view"]).toBe(true);
    const b = await runtimeFlags(
      E({ QUONFIG_SDK_KEY: keyB }),
      user,
      undefined,
      { fetchImpl, cache },
    );
    expect(b["agents.consolidated_view"]).toBe(false);
    // Back to A: still its own snapshot, no collision with B.
    const a2 = await runtimeFlags(
      E({ QUONFIG_SDK_KEY: keyA }),
      user,
      undefined,
      { fetchImpl, cache },
    );
    expect(a2["agents.consolidated_view"]).toBe(true);
  });
});

describe("GET /api/v1/me flags payload", () => {
  it("returns the evaluated flags, booleans only, no rule or secret leakage", async () => {
    const { cookie } = await login("flags@example.com", "owner");
    const r = await fetchAndWait(
      app,
      new Request(`http://app.localhost${R.me}`, {
        headers: { "x-oa-request": "1", cookie },
      }),
      E({
        ENVIRONMENT: "dev",
        FLAG_OVERRIDES:
          "agents.consolidated_view, artifacts.pdf_export=false, library.dnd_context_menu=false, comments.ask_cards_v2=false, asks.phase2=false, docs.suggesting_and_ask_bar=false, library.header_v2=false, inbox.search_v2=false, folders.enabled=false, asks.undo_send=false, settings.theme_picker=false, labs.early_access=false, artifacts.attachments=false, slides.enabled=false, artifacts.inline_edit=false, comments.reaction_cards=false",
      }),
    );
    expect(r.status).toBe(200);
    const raw = (await r.json()) as { flags: Record<string, unknown> };
    // Wire-compat shim (#5464): all 14 removed flags stay pinned true on /me
    // for older browser/Electron tabs and shipped iOS builds, even if overridden.
    expect(raw.flags["artifacts.pdf_export"]).toBe(true);
    expect(raw.flags["library.dnd_context_menu"]).toBe(true);
    expect(raw.flags["comments.ask_cards_v2"]).toBe(true);
    expect(raw.flags["asks.phase2"]).toBe(true);
    expect(raw.flags["docs.suggesting_and_ask_bar"]).toBe(true);
    expect(raw.flags["library.header_v2"]).toBe(true);
    expect(raw.flags["inbox.search_v2"]).toBe(true);
    expect(raw.flags["folders.enabled"]).toBe(true);
    expect(raw.flags["asks.undo_send"]).toBe(true);
    expect(raw.flags["settings.theme_picker"]).toBe(true);
    expect(raw.flags["labs.early_access"]).toBe(true);
    expect(raw.flags["artifacts.attachments"]).toBe(true);
    expect(raw.flags["slides.enabled"]).toBe(true);
    expect(raw.flags["artifacts.inline_edit"]).toBe(true);
    expect(raw.flags["comments.reaction_cards"]).toBe(true);
    expect(raw.flags["slides.live_present"]).toBe(true);
    expect(raw.flags["mobile.native_actions"]).toBe(true);
    const me = MeSchema.parse(raw);
    expect(me.flags).toEqual({
      "docs.enabled": false,
      "design.enabled": false,
      "design.html_artboards": false,
      "slides.manual_edit": false,
      "comments.permalinks": false,
      "comments.freehand_drawings": false,
      "agents.consolidated_view": true,
      "auth.readonly_tokens": false,
      "auth.scoped_pats": false,
      "auth.dafny_policy": false,
      "artifacts.streams": false,
      "asks.system": false,
      "artifacts.slug_urls": false,
      "artifacts.esigning": false,
      "inbox.slide_over_tray": false,
      "artifacts.viewer_presence": false,
      "memory.semantic_recall": false,
      "analytics.mcp_tracking": false,
      "desktop.app": false,
      "desktop.local_sync": false,
      "library.pins": false,
      "sharing.cross_instance": false,
      "artifacts.relink_agent": false,
      "artifacts.agent_actions": false,
      "docs.images": false,
      "docs.unify_markdown": false,
      "onboarding.inspiration_v1": false,
      "artifacts.react_runtime": false,
      "mobile.apns_push": false,
      "mobile.native_comments": false,
      "mobile.native_triage": false,
      "viewer.permission_requests": false,
      "app.command_palette": false,
      "dashboard.auto_reload": false,
      "dashboard.sticky_top_bar": false,
      "auth.v10_screens": false,
      "billing.referral_invites": false,
      "billing.grandfathered_pricing": false,
      "folders.project_links": false,
      "folders.bulk_mcp_move": false,
      "asks.decision_subscriptions": false,
      "settings.directory": false,
      "settings.redesign": false,
      "agents.hosted_ai": false,
      "ai.connectors": false,
      "ai.local_stdio_connectors": false,
      "ai.ask_resume": false,
      "ai.workspace_reads": false,
      "ai.guarded_authoring": false,
      "ai.tool_search": false,
      "ai.member_credits": false,
      "ai.byok": false,
      "ai.library_thread": false,
      "ai.assistant_personalization": false,
      "ai.frontier_models": false,
      "mcp.instance_config": false,
      "mcp.unified_memory": false,
      "onboarding.context_bootstrap": false,
      "onboarding.desktop_first": false,
      "onboarding.wizard_v1": false,
      "search.semantic_library": false,
      "capture.email": false,
      "capture.url": false,
      "capture.meetings": false,
      "capture.chrome_extension": false,
      "knowledge.graph": false,
      "admin.support_access": false,
    });
    // Exactly the runtime flags, nothing else, on the wire.
    expect(Object.keys(me.flags).sort()).toEqual([...RUNTIME_FLAGS].sort());
    const text = JSON.stringify(raw);
    expect(text).not.toContain("qf_sk");
    expect(text).not.toContain("rules");
    expect(text).not.toContain("QUONFIG");
  });
});

// Keep the pure evaluator import exercised through the orchestrator too.
describe("evaluateSnapshot reachability", () => {
  it("is the same function the orchestrator composes", () => {
    const flags = evaluateSnapshot(
      snap(true),
      undefined,
      buildFlagContexts(E({}), user),
    );
    expect(flags["agents.consolidated_view"]).toBe(true);
    expect(flags satisfies RuntimeFlags).toBeTruthy();
  });
});
