// #4336: the configurable Memory Always-on character limit.
// Layer 1: the typed `int` Quonfig config `memory.always_on_max_chars`
// (evaluated from the delivery snapshot, clamped, compiled fallback offline).
// Layer 2: the workspace override in D1 `settings`, set from Settings >
// Experimental (GET/PATCH R.settingsEarlyAccess): bounds, audit, cache,
// fail-closed flags, and every server path honoring the effective limit
// (save_memory, proposal cards, confirmation, folder meter, consent, session
// load), including lowering below usage, which never removes a rule.
import { env } from "cloudflare:workers";
import {
  type CommentList,
  type EarlyAccessView,
  type FolderDetail,
  MEMORY_ALWAYS_ON_LIMIT_BOUNDS,
  MEMORY_ALWAYS_ON_LIMIT_CONFIG,
  MEMORY_ALWAYS_ON_LIMIT_SETTING,
  MEMORY_LIMITS,
  type Member,
  newId,
  R,
} from "@oa/shared";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import type { Env } from "../src/env.js";
import {
  evaluateIntConfig,
  type FlagContexts,
  type FlagSnapshot,
} from "../src/flags/evaluator.js";
import { resetFlagsMemoryCache, runtimeConfigInt } from "../src/flags/index.js";
import { invalidateLabsPrefs, LABS_FLAGS_KEY } from "../src/flags/labs.js";
import {
  invalidateAlwaysOnOverride,
  MEMORY_LIMIT_TTL_MS,
  memoryAlwaysOnCeiling,
  parseAlwaysOnOverride,
  readAlwaysOnOverride,
  resolveMemoryAlwaysOnLimit,
} from "../src/flags/memory-limit.js";
import { loadPerUserAlwaysOn } from "../src/mcp/memory-server.js";
import { userActor } from "../src/services/audit.js";
import {
  applyMemoryLimitPatch,
  patchEarlyAccess,
} from "../src/services/early-access.js";
import {
  MEMORY_ALWAYS_ON_CONFIRM_PREFIX,
  memoryConsentSummary,
  saveMemory,
} from "../src/services/memory.js";
import { getUser } from "../src/services/users.js";
import { api, errOf, login } from "./helpers.js";

const app = createApp();
const tag = newId().slice(0, 6).toLowerCase();
const KEY = MEMORY_ALWAYS_ON_LIMIT_CONFIG;
const { min: MIN, hardMax: HARD_MAX } = MEMORY_ALWAYS_ON_LIMIT_BOUNDS;
const DEFAULT = MEMORY_LIMITS.alwaysOnChars;

const E = (over: Record<string, unknown> = {}): Env =>
  ({
    ...(env as object),
    FEATURES: undefined,
    QUONFIG_SDK_KEY: undefined,
    QUONFIG_ENV: undefined,
    FLAG_OVERRIDES: undefined,
    HOSTED: undefined,
    POSTHOG_KEY: undefined,
    ...over,
  }) as unknown as Env;

/** Self-hosted (no Quonfig): Early Access, Shared Memory and folders on. */
const ON = (extra = "") =>
  E({
    FLAG_OVERRIDES: `labs.early_access=true,memory.enabled=true,folders.enabled=true${extra ? `,${extra}` : ""}`,
  });
const MEMORY_OFF = () =>
  E({ FLAG_OVERRIDES: "labs.early_access=true,memory.enabled=false" });
const LABS_OFF = () =>
  E({ FLAG_OVERRIDES: "memory.enabled=true,folders.enabled=true" });

const CONTEXTS: FlagContexts = {
  install: {
    key: "inst-a",
    host: "a.example.com",
    hosted: true,
    plan: "paid",
    environment: "production",
  },
  user: { key: "u1", role: "owner", emailDomain: "x.com" },
};

const intConfig = (
  value: unknown,
  extra: Record<string, unknown> = {},
): FlagSnapshot["configs"][number] => ({
  key: KEY,
  type: "config",
  valueType: "int",
  default: { rules: [{ criteria: [], value: { type: "int", value } }] },
  ...extra,
});

const fakeCache = () => {
  const map = new Map<string, Response>();
  return {
    match: async (key: string) => map.get(key)?.clone(),
    put: async (key: string, res: Response) => {
      map.set(key, res);
    },
  };
};
const serve = (snapshot: FlagSnapshot): typeof fetch =>
  (async () =>
    new Response(JSON.stringify(snapshot), { status: 200 })) as never;
const HOSTED = (over: Record<string, unknown> = {}) =>
  E({
    QUONFIG_SDK_KEY: `sdk-${newId()}`,
    INSTALL_ID: "inst-a",
    APP_HOST: "a.example.com",
    ...over,
  });
const OWNER = { id: "u-owner", role: "owner" as const, email: "o@x.com" };
const hostedCeiling = (snapshot: FlagSnapshot, e: Env = HOSTED()) =>
  memoryAlwaysOnCeiling(e, OWNER, undefined, {
    fetchImpl: serve(snapshot),
    cache: fakeCache(),
    allowStale: false,
  });

const storeOverride = async (value: string | null) => {
  if (value === null)
    await env.DB.prepare("delete from settings where key = ?1")
      .bind(MEMORY_ALWAYS_ON_LIMIT_SETTING)
      .run();
  else
    await env.DB.prepare(
      "insert into settings (key, value) values (?1, ?2) on conflict (key) do update set value = excluded.value",
    )
      .bind(MEMORY_ALWAYS_ON_LIMIT_SETTING, value)
      .run();
  invalidateAlwaysOnOverride(env);
};
const storedOverride = async () =>
  (
    await env.DB.prepare("select value from settings where key = ?1")
      .bind(MEMORY_ALWAYS_ON_LIMIT_SETTING)
      .first<{ value: string }>()
  )?.value ?? null;

const PATH = R.settingsEarlyAccess;
const view = async (r: Response): Promise<EarlyAccessView> => {
  expect(r.status).toBe(200);
  return (await r.json()) as EarlyAccessView;
};
const patch = (cookie: string, body: unknown, e: Env = ON()) =>
  api(app, PATH, cookie, { method: "PATCH", body }, e);

let owner: string;
let ownerId: string;
let admin: string;
let member: string;

beforeEach(async () => {
  await storeOverride(null);
  await env.DB.prepare("delete from settings where key = ?1")
    .bind(LABS_FLAGS_KEY)
    .run();
  invalidateLabsPrefs(env);
  resetFlagsMemoryCache();
  if (!owner) {
    ({ cookie: owner, userId: ownerId } = await login(
      `lim-owner-${tag}@x.com`,
      "owner",
    ));
    ({ cookie: admin } = await login(`lim-admin-${tag}@x.com`, "admin"));
    ({ cookie: member } = await login(`lim-member-${tag}@x.com`, "member"));
  }
});

describe("Layer 1: evaluateIntConfig (typed int Quonfig config)", () => {
  const ev = (configs: FlagSnapshot["configs"], envId?: string) =>
    evaluateIntConfig({ configs }, envId, CONTEXTS, KEY);

  it("reads a number and an int64 sent as a decimal string", () => {
    expect(ev([intConfig(100_000)])).toBe(100_000);
    expect(ev([intConfig("150000")])).toBe(150_000);
    expect(ev([intConfig(" 42 ")])).toBe(42);
  });

  it("is undefined when absent, not an integer, or matching nothing", () => {
    expect(ev([])).toBeUndefined();
    expect(ev([intConfig(1.5)])).toBeUndefined();
    expect(ev([intConfig(true)])).toBeUndefined();
    expect(ev([intConfig("12abc")])).toBeUndefined();
    expect(ev([intConfig(null)])).toBeUndefined();
    expect(ev([intConfig(Number.MAX_SAFE_INTEGER + 2)])).toBeUndefined();
    expect(
      ev([
        {
          key: KEY,
          default: {
            rules: [
              {
                criteria: [
                  {
                    propertyName: "install.key",
                    operator: "PROP_IS_ONE_OF",
                    valueToMatch: { type: "string_list", value: ["other"] },
                  },
                ],
                value: { type: "int", value: 5 },
              },
            ],
          },
        },
      ]),
    ).toBeUndefined();
  });

  it("ignores a segment that shares the key", () => {
    expect(ev([{ ...intConfig(7), type: "segment" }])).toBeUndefined();
  });

  it("applies environment rules first, then targeting, then the default", () => {
    const config = intConfig(100_000, {
      environment: {
        id: "env-prod",
        rules: [
          {
            criteria: [
              {
                propertyName: "install.key",
                operator: "PROP_IS_ONE_OF",
                valueToMatch: { type: "string_list", value: ["inst-a"] },
              },
            ],
            value: { type: "int", value: 120_000 },
          },
        ],
      },
    });
    expect(ev([config], "env-prod")).toBe(120_000);
    expect(ev([config], "env-other")).toBe(100_000);
  });

  it("leaves boolean flag evaluation unchanged", () => {
    const flag = {
      key: "memory.enabled",
      default: { rules: [{ value: { type: "bool", value: 1 } }] },
    };
    // A non-boolean value on a flag still fails closed (not coerced as int).
    expect(
      evaluateIntConfig({ configs: [flag] }, undefined, CONTEXTS, "nope"),
    ).toBeUndefined();
  });
});

describe("Layer 1: runtimeConfigInt and the install ceiling", () => {
  it("offline (self-hosted, no QUONFIG_SDK_KEY) makes no fetch and falls back to the compiled default", async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      return new Response("{}");
    }) as never;
    expect(
      await runtimeConfigInt(E(), KEY, OWNER, undefined, { fetchImpl }),
    ).toBeUndefined();
    expect(await memoryAlwaysOnCeiling(E(), OWNER)).toBe(DEFAULT);
    expect(calls).toBe(0);
  });

  it("hosted: reads the live int config (100,000 in Quonfig today)", async () => {
    expect(await hostedCeiling({ configs: [intConfig(100_000)] })).toBe(
      100_000,
    );
    resetFlagsMemoryCache();
    expect(await hostedCeiling({ configs: [intConfig("150000")] })).toBe(
      150_000,
    );
  });

  it("clamps an out-of-bounds value into [min, hardMax]", async () => {
    expect(await hostedCeiling({ configs: [intConfig(10)] })).toBe(MIN);
    resetFlagsMemoryCache();
    expect(await hostedCeiling({ configs: [intConfig(9_999_999)] })).toBe(
      HARD_MAX,
    );
    resetFlagsMemoryCache();
    expect(await hostedCeiling({ configs: [intConfig(-5)] })).toBe(MIN);
  });

  it("falls back to the compiled default when malformed, absent or unreachable", async () => {
    expect(await hostedCeiling({ configs: [intConfig("lots")] })).toBe(DEFAULT);
    resetFlagsMemoryCache();
    expect(await hostedCeiling({ configs: [] })).toBe(DEFAULT);
    resetFlagsMemoryCache();
    const down = (async () => new Response("no", { status: 503 })) as never;
    expect(
      await memoryAlwaysOnCeiling(HOSTED(), OWNER, undefined, {
        fetchImpl: down,
        cache: fakeCache(),
        allowStale: false,
      }),
    ).toBe(DEFAULT);
    resetFlagsMemoryCache();
    const boom = (async () => {
      throw new Error("network");
    }) as never;
    expect(
      await memoryAlwaysOnCeiling(HOSTED(), OWNER, undefined, {
        fetchImpl: boom,
        cache: fakeCache(),
        allowStale: false,
      }),
    ).toBe(DEFAULT);
  });
});

describe("Layer 2: the stored override", () => {
  it("parses only whole numbers", () => {
    expect(parseAlwaysOnOverride("10000")).toBe(10_000);
    expect(parseAlwaysOnOverride(" 1500 ")).toBe(1_500);
    expect(parseAlwaysOnOverride(null)).toBeNull();
    expect(parseAlwaysOnOverride("")).toBeNull();
    expect(parseAlwaysOnOverride("1.5")).toBeNull();
    expect(parseAlwaysOnOverride("-10")).toBeNull();
    expect(parseAlwaysOnOverride("abc")).toBeNull();
  });

  it("caches for the TTL and re-reads after it", async () => {
    await storeOverride("20000");
    let t = 1_000;
    const now = () => t;
    expect(await readAlwaysOnOverride(env, { now })).toBe(20_000);
    await env.DB.prepare("update settings set value = '30000' where key = ?1")
      .bind(MEMORY_ALWAYS_ON_LIMIT_SETTING)
      .run();
    expect(await readAlwaysOnOverride(env, { now })).toBe(20_000);
    t += MEMORY_LIMIT_TTL_MS;
    expect(await readAlwaysOnOverride(env, { now })).toBe(30_000);
    expect(await readAlwaysOnOverride(env, { fresh: true })).toBe(30_000);
  });

  it("applies only while labs.early_access and memory.enabled are both on", async () => {
    await storeOverride("10000");
    expect((await resolveMemoryAlwaysOnLimit(ON(), OWNER)).limit).toBe(10_000);
    const off = await resolveMemoryAlwaysOnLimit(LABS_OFF(), OWNER);
    expect(off).toMatchObject({
      limit: DEFAULT,
      applied: false,
      override: 10_000,
    });
    expect((await resolveMemoryAlwaysOnLimit(MEMORY_OFF(), OWNER)).limit).toBe(
      DEFAULT,
    );
  });

  it("is clamped into [min, ceiling], so a lowered Quonfig ceiling wins", async () => {
    await storeOverride("90000");
    const e = HOSTED({
      FLAG_OVERRIDES: "labs.early_access=true,memory.enabled=true",
    });
    const r = await resolveMemoryAlwaysOnLimit(e, OWNER, undefined, {
      fetchImpl: serve({ configs: [intConfig(50_000)] }),
      cache: fakeCache(),
      allowStale: false,
    });
    expect(r).toMatchObject({ limit: 50_000, ceiling: 50_000 });
    await storeOverride("12");
    expect((await resolveMemoryAlwaysOnLimit(ON(), OWNER)).limit).toBe(MIN);
  });

  it("validates a patch value against the bounds", () => {
    expect(applyMemoryLimitPatch(10_000, DEFAULT, true)).toBe(10_000);
    expect(applyMemoryLimitPatch(MIN, DEFAULT, true)).toBe(MIN);
    expect(applyMemoryLimitPatch(null, DEFAULT, true)).toBeNull();
    // The default itself stores nothing (follows future default changes).
    expect(applyMemoryLimitPatch(DEFAULT, DEFAULT, true)).toBeNull();
    expect(() => applyMemoryLimitPatch(MIN - 1, DEFAULT, true)).toThrow(
      /between 1,500 and 100,000/,
    );
    expect(() => applyMemoryLimitPatch(DEFAULT + 1, DEFAULT, true)).toThrow();
    expect(() => applyMemoryLimitPatch(10_000, DEFAULT, false)).toThrow(
      /not enabled/,
    );
  });
});

describe("Settings > Experimental API (GET/PATCH early-access)", () => {
  it("GET shows the limit, default, bounds, no override and the caller's usage", async () => {
    const v = await view(await api(app, PATH, owner, {}, ON()));
    expect(v.memoryAlwaysOn).toEqual({
      limit: DEFAULT,
      defaultLimit: DEFAULT,
      min: MIN,
      max: DEFAULT,
      override: null,
      usageChars: 0,
      usageCount: 0,
    });
  });

  it("fails closed: no panel while memory.enabled is off, 404 while labs.early_access is off", async () => {
    const v = await view(await api(app, PATH, owner, {}, MEMORY_OFF()));
    expect(v.memoryAlwaysOn).toBeUndefined();
    const r = await patch(owner, { memoryAlwaysOnLimit: 10_000 }, MEMORY_OFF());
    expect(r.status).toBe(400);
    expect(await storedOverride()).toBeNull();
    const gone = await api(app, PATH, owner, {}, LABS_OFF());
    expect(gone.status).toBe(404);
    const gonePatch = await patch(
      owner,
      { memoryAlwaysOnLimit: 10_000 },
      LABS_OFF(),
    );
    expect(gonePatch.status).toBe(404);
  });

  it("owner and admin may change it; a member gets 403 admins_only", async () => {
    const r = await patch(member, { memoryAlwaysOnLimit: 10_000 });
    expect(r.status).toBe(403);
    expect((await errOf(r)).code).toBe("admins_only");
    const a = await view(await patch(admin, { memoryAlwaysOnLimit: 20_000 }));
    expect(a.memoryAlwaysOn?.limit).toBe(20_000);
  });

  it("PATCH stores the override, audits it, and serves it at once (cache replaced)", async () => {
    // Warm the cache with "no override" first.
    expect(await readAlwaysOnOverride(env)).toBeNull();
    const v = await view(await patch(owner, { memoryAlwaysOnLimit: 10_000 }));
    expect(v.memoryAlwaysOn).toMatchObject({
      limit: 10_000,
      override: 10_000,
      defaultLimit: DEFAULT,
    });
    expect(await storedOverride()).toBe("10000");
    expect(await readAlwaysOnOverride(env)).toBe(10_000);
    const row = await env.DB.prepare(
      "select actor_id, target_type, target_id, detail from audit_events where action = 'settings.memory_always_on_limit_updated' and actor_id = ?1 order by at desc limit 1",
    )
      .bind(ownerId)
      .first<{
        actor_id: string;
        target_type: string;
        target_id: string;
        detail: string;
      }>();
    expect(row).toMatchObject({
      target_type: "settings",
      target_id: "memory_always_on_limit",
    });
    expect(JSON.parse(row?.detail ?? "{}")).toMatchObject({
      from: null,
      to: 10_000,
    });
  });

  it("rejects out-of-bounds and non-integer values (400), storing nothing", async () => {
    for (const bad of [MIN - 1, DEFAULT + 1, 0, -5, 2.5, "10000"]) {
      const r = await patch(owner, { memoryAlwaysOnLimit: bad });
      expect(r.status, String(bad)).toBe(400);
    }
    expect(await storedOverride()).toBeNull();
  });

  it("Reset (null) deletes the row and audits the reset", async () => {
    await patch(owner, { memoryAlwaysOnLimit: 10_000 });
    const v = await view(await patch(owner, { memoryAlwaysOnLimit: null }));
    expect(v.memoryAlwaysOn).toMatchObject({ limit: DEFAULT, override: null });
    expect(await storedOverride()).toBeNull();
    const n = await env.DB.prepare(
      "select count(*) as n from audit_events where action = 'settings.memory_always_on_limit_updated' and actor_id = ?1",
    )
      .bind(ownerId)
      .first<{ n: number }>();
    expect(n?.n).toBeGreaterThanOrEqual(2);
  });

  it("a patch that changes nothing writes nothing", async () => {
    const before = await env.DB.prepare(
      "select count(*) as n from audit_events where action = 'settings.memory_always_on_limit_updated'",
    ).first<{ n: number }>();
    await patch(owner, { memoryAlwaysOnLimit: null });
    await patch(owner, { memoryAlwaysOnLimit: DEFAULT });
    const after = await env.DB.prepare(
      "select count(*) as n from audit_events where action = 'settings.memory_always_on_limit_updated'",
    ).first<{ n: number }>();
    expect(after?.n).toBe(before?.n);
  });

  it("the limit and flag toggles batch into one request", async () => {
    const user = await getUser(env, ownerId);
    const v = await patchEarlyAccess(
      ON(),
      {
        id: ownerId,
        role: "owner",
        email: (user as Member).email,
      },
      { autoEnroll: true, memoryAlwaysOnLimit: 50_000 },
      userActor(ownerId),
    );
    expect(v.autoEnroll).toBe(true);
    expect(v.memoryAlwaysOn?.limit).toBe(50_000);
  });
});

// ------------------------------------------------- enforcement across paths

const RULE_BODY = "x".repeat(2_000);

async function memberOf(userId: string): Promise<Member> {
  const u = await getUser(env, userId);
  expect(u).toBeTruthy();
  return u as Member;
}

async function confirm(
  cookie: string,
  saved: Awaited<ReturnType<typeof saveMemory>>,
  e: Env = ON(),
) {
  const p = saved.alwaysOnProposal;
  return api(
    app,
    R.commentAnswer(saved.id, p?.threadId ?? "", p?.commentId ?? ""),
    cookie,
    {
      method: "POST",
      body: { optionId: `${MEMORY_ALWAYS_ON_CONFIRM_PREFIX}${p?.proposalId}` },
    },
    e,
  );
}

async function memoryRoot(cookie: string, e: Env = ON()) {
  const r = await api(app, R.folders, cookie, {}, e);
  expect(r.status).toBe(200);
  const root = (
    (await r.json()) as { items: { id: string; kind: string }[] }
  ).items.find((f) => f.kind === "sealed");
  expect(root).toBeTruthy();
  const d = await api(app, R.folder(root?.id ?? ""), cookie, {}, e);
  expect(d.status).toBe(200);
  return (await d.json()) as FolderDetail;
}

describe("enforcement: every path honors the effective limit", () => {
  it("save_memory refuses a rule over a lowered limit (memory_full / too_large)", async () => {
    const m = await login(`lim-save-${tag}@x.com`);
    await storeOverride(String(MIN));
    const user = await memberOf(m.userId);
    await expect(
      saveMemory(
        ON(),
        user,
        {
          title: "Long rule",
          summary: "Too long for the limit",
          body: RULE_BODY,
          alwaysOn: true,
          confirmNew: true,
        },
        null,
      ),
    ).rejects.toMatchObject({ code: "too_large" });
    // With Early Access off the override does not apply: the default allows it.
    const ok = await saveMemory(
      LABS_OFF(),
      user,
      {
        title: "Long rule",
        summary: "Fits the default",
        body: RULE_BODY,
        alwaysOn: true,
        confirmNew: true,
      },
      null,
    );
    expect(ok.alwaysOnProposal).toBeDefined();
  });

  it("the proposal card, folder meter and consent summary carry the workspace limit", async () => {
    const m = await login(`lim-card-${tag}@x.com`);
    await storeOverride("20000");
    const user = await memberOf(m.userId);
    const saved = await saveMemory(
      ON(),
      user,
      {
        title: "Short rule",
        summary: "Short",
        body: "Use pnpm.",
        alwaysOn: true,
        confirmNew: true,
      },
      null,
    );
    const comments = await api(app, R.comments(saved.id), m.cookie, {}, ON());
    const list = (await comments.json()) as CommentList;
    const ask = list.threads.find(
      (t) => t.id === saved.alwaysOnProposal?.threadId,
    )?.comments[0]?.ask;
    expect(ask?.memoryProposal?.maxAlwaysOnChars).toBe(20_000);
    const detail = await memoryRoot(m.cookie);
    expect(detail.memory?.alwaysOnLimit).toBe(20_000);
    // Without Early Access, the meter shows the install default again.
    const plain = await memoryRoot(m.cookie, LABS_OFF());
    expect(plain.memory?.alwaysOnLimit).toBe(DEFAULT);
  });

  it("lowering below usage keeps existing rules, blocks new ones, and keeps them loading", async () => {
    const m = await login(`lim-lower-${tag}@x.com`);
    const user = await memberOf(m.userId);
    // Two rules under the default: one confirmed, one still pending.
    const first = await saveMemory(
      ON(),
      user,
      {
        title: "Rule one",
        summary: "First",
        body: RULE_BODY,
        alwaysOn: true,
        confirmNew: true,
      },
      null,
    );
    expect((await confirm(m.cookie, first)).status).toBe(200);
    const pending = await saveMemory(
      ON(),
      user,
      {
        title: "Rule two",
        summary: "Second",
        body: "Short second rule.",
        alwaysOn: true,
        confirmNew: true,
      },
      null,
    );
    const usage = (await memoryConsentSummary(env, m.userId)).alwaysOnChars;
    expect(usage).toBeGreaterThan(MIN);

    // Lower the limit below current usage from Settings > Experimental.
    const v = await view(await patch(owner, { memoryAlwaysOnLimit: MIN }));
    expect(v.memoryAlwaysOn?.limit).toBe(MIN);

    // Confirming the pending rule is refused, never demoting the existing one.
    const refused = await confirm(m.cookie, pending);
    expect(refused.status).toBeGreaterThanOrEqual(400);
    expect((await errOf(refused)).code).toBe("memory_full");
    const after = await memoryConsentSummary(env, m.userId);
    expect(after).toMatchObject({ alwaysOnCount: 1, alwaysOnChars: usage });

    // A new always-on save is blocked too.
    await expect(
      saveMemory(
        ON(),
        user,
        {
          title: "Rule three",
          summary: "Third",
          body: "Tiny.",
          alwaysOn: true,
          confirmNew: true,
        },
        null,
      ),
    ).rejects.toMatchObject({ code: "memory_full" });

    // The meter reports over-cap; the existing rule still loads at session start.
    const detail = await memoryRoot(m.cookie);
    expect(detail.memory?.alwaysOnLimit).toBe(MIN);
    expect(detail.memory?.alwaysOnChars).toBe(usage);
    const loaded = await loadPerUserAlwaysOn(
      ON(),
      new Request("https://x/memory/mcp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
      }),
      user,
    );
    expect(loaded.map((i) => i.title)).toEqual(["Rule one"]);

    // Raising it again (Reset) lets the pending rule through.
    await patch(owner, { memoryAlwaysOnLimit: null });
    expect((await confirm(m.cookie, pending)).status).toBe(200);
    expect((await memoryConsentSummary(env, m.userId)).alwaysOnCount).toBe(2);
  });
});
