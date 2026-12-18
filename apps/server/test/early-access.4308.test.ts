// #4308: workspace self-enrollment in Early Access. The labs.early_access
// gate (404 off), Owner/Admin only (403 admins_only for members and guests),
// the curated beta catalog, PATCH validation and `requires` cascades, the
// audit row, the 30s prefs cache (per D1 binding, replaced on write), and
// the unified precedence offline (self-hosted, no QUONFIG_SDK_KEY) and
// hosted (Quonfig kill switch vs a plain default-off rule).
import { env } from "cloudflare:workers";
import {
  DEFAULT_RUNTIME_FLAGS,
  type EarlyAccessView,
  earlyAccessFlagKeys,
  GA_RUNTIME_FLAGS,
  MeSchema,
  newId,
  R,
  type RuntimeFlagKey,
} from "@oa/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { featuresOf } from "../src/billing/features.js";
import type { Env } from "../src/env.js";
import { WELL_KNOWN_SIGNING_PATH } from "../src/esigning/routes.js";
import type { FlagCriterion, FlagSnapshot } from "../src/flags/evaluator.js";
import {
  offlineFlags,
  resetFlagsMemoryCache,
  runtimeFlags,
  runtimeFlagsDetailed,
} from "../src/flags/index.js";
import {
  invalidateLabsPrefs,
  LABS_FLAGS_KEY,
  LABS_PREFS_TTL_MS,
  readLabsPrefs,
} from "../src/flags/labs.js";
import worker from "../src/index.js";
import { skillRuntimeFlags } from "../src/mcp/skill.js";
import { userActor } from "../src/services/audit.js";
import { patchEarlyAccess } from "../src/services/early-access.js";
import { api, errOf, fetchAndWait, login } from "./helpers.js";

const app = createApp();
const tag = newId().slice(0, 6).toLowerCase();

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

/** Self-hosted (no Quonfig) with Early Access on. */
const ON = (extra = "") =>
  E({ FLAG_OVERRIDES: `labs.early_access=true${extra ? `,${extra}` : ""}` });
const OFF = E();

const PATH = R.settingsEarlyAccess;

const view = async (r: Response): Promise<EarlyAccessView> => {
  expect(r.status).toBe(200);
  return (await r.json()) as EarlyAccessView;
};
const patch = (cookie: string, body: unknown, e: Env = ON()) =>
  api(app, PATH, cookie, { method: "PATCH", body }, e);
const storePrefs = async (prefs: unknown) => {
  await env.DB.prepare(
    "insert into settings (key, value) values (?1, ?2) on conflict (key) do update set value = excluded.value",
  )
    .bind(LABS_FLAGS_KEY, JSON.stringify(prefs))
    .run();
  invalidateLabsPrefs(env);
};
const storedPrefs = async () =>
  JSON.parse(
    (
      await env.DB.prepare("select value from settings where key = ?1")
        .bind(LABS_FLAGS_KEY)
        .first<{ value: string }>()
    )?.value ?? "null",
  );
const meFlags = async (cookie: string, e: Env) => {
  const r = await api(app, R.me, cookie, {}, e);
  expect(r.status).toBe(200);
  return MeSchema.parse(await r.json()).flags;
};

const OWNER_USER = { id: "u-owner", role: "owner" as const, email: "o@x.com" };

let owner: string;
let admin: string;
let member: string;
let guest: string;
let ownerId: string;

beforeEach(async () => {
  await env.DB.prepare("delete from settings where key = ?1")
    .bind(LABS_FLAGS_KEY)
    .run();
  invalidateLabsPrefs(env);
  resetFlagsMemoryCache();
  if (!owner) {
    ({ cookie: owner, userId: ownerId } = await login(
      `ea-owner-${tag}@x.com`,
      "owner",
    ));
    ({ cookie: admin } = await login(`ea-admin-${tag}@x.com`, "admin"));
    ({ cookie: member } = await login(`ea-member-${tag}@x.com`, "member"));
    ({ cookie: guest } = await login(`ea-guest-${tag}@x.com`, "guest"));
  }
});

describe("labs.early_access off (the default)", () => {
  it("is off in the compiled defaults", () => {
    expect(DEFAULT_RUNTIME_FLAGS["labs.early_access"]).toBe(false);
  });

  it("GET and PATCH are 404 for the owner", async () => {
    const g = await api(app, PATH, owner, {}, OFF);
    expect(g.status).toBe(404);
    expect((await errOf(g)).code).toBe("not_found");
    const p = await patch(owner, { autoEnroll: true }, OFF);
    expect(p.status).toBe(404);
    expect(await storedPrefs()).toBeNull();
  });

  it("is 404 before 401 or 403 (members and anonymous callers)", async () => {
    expect((await api(app, PATH, member, {}, OFF)).status).toBe(404);
    expect((await api(app, PATH, null, {}, OFF)).status).toBe(404);
  });

  it("ignores stored opt-ins and reads no prefs at all", async () => {
    await storePrefs({
      autoEnroll: true,
      enabled: ["slides.enabled"],
      disabled: [],
    });
    const prepare = vi.spyOn(env.DB, "prepare");
    try {
      const flags = await runtimeFlags(OFF, OWNER_USER);
      expect(flags).toEqual(DEFAULT_RUNTIME_FLAGS);
      expect(
        prepare.mock.calls.filter(([sql]) => String(sql).includes("settings")),
      ).toEqual([]);
    } finally {
      prepare.mockRestore();
    }
    expect((await meFlags(owner, OFF))["slides.enabled"]).toBe(false);
  });
});

describe("labs.early_access on: who may use it", () => {
  it("lets the owner and an admin read it", async () => {
    await view(await api(app, PATH, owner, {}, ON()));
    await view(await api(app, PATH, admin, {}, ON()));
  });

  it.each([
    ["member", () => member],
    ["guest", () => guest],
  ])("refuses a %s with 403 admins_only, read and write", async (_, who) => {
    const g = await api(app, PATH, who(), {}, ON());
    expect(g.status).toBe(403);
    expect((await errOf(g)).code).toBe("admins_only");
    const p = await patch(who(), { autoEnroll: true });
    expect(p.status).toBe(403);
    expect((await errOf(p)).code).toBe("admins_only");
    expect(await storedPrefs()).toBeNull();
  });

  it("refuses an anonymous caller with 401", async () => {
    expect((await api(app, PATH, null, {}, ON())).status).toBe(401);
  });
});

describe("the catalog (GET)", () => {
  it("lists only the curated beta features, all off, autoEnroll off", async () => {
    const v = await view(await api(app, PATH, owner, {}, ON()));
    expect(v.autoEnroll).toBe(false);
    expect(v.features.map((f) => f.key)).toEqual(earlyAccessFlagKeys());
    for (const internal of [
      "docs.enabled",
      "labs.early_access",
      "analytics.mcp_tracking",
      "analytics.onboarding",
      "library.header_v2",
    ])
      expect(v.features.map((f) => f.key)).not.toContain(internal);
    for (const f of v.features) {
      expect(f.enabled, f.key).toBe(false);
      expect(f.choice, f.key).toBeNull();
      expect(f.lockedBy, f.key).toBeNull();
      expect(f.title.length, f.key).toBeGreaterThan(0);
    }
    expect(
      v.features.find((f) => f.key === "slides.manual_edit")?.requires,
    ).toEqual(["slides.enabled"]);
  });

  it("drops a flag once it graduates to GA (compiled on)", async () => {
    const flags = DEFAULT_RUNTIME_FLAGS as Record<string, boolean>;
    const saved = flags["slides.enabled"];
    flags["slides.enabled"] = true;
    try {
      const v = await view(await api(app, PATH, owner, {}, ON()));
      expect(v.features.map((f) => f.key)).not.toContain("slides.enabled");
      const p = await patch(owner, { flags: { "slides.enabled": true } });
      expect(p.status).toBe(400);
    } finally {
      flags["slides.enabled"] = saved;
    }
  });

  it("shows an operator override as locked", async () => {
    const v = await view(
      await api(
        app,
        PATH,
        owner,
        {},
        ON("design.enabled=false,memory.enabled"),
      ),
    );
    const design = v.features.find((f) => f.key === "design.enabled");
    expect(design).toMatchObject({ enabled: false, lockedBy: "operator" });
    const memory = v.features.find((f) => f.key === "memory.enabled");
    expect(memory).toMatchObject({ enabled: true, lockedBy: "operator" });
  });
});

describe("PATCH: validation", () => {
  it.each([
    ["an internal flag", "analytics.mcp_tracking"],
    ["the internal Docs creation rollout", "docs.enabled"],
    ["the Early Access gate itself", "labs.early_access"],
    ["an unknown key", "nope.enabled"],
  ])("rejects %s with 400 and writes nothing", async (_, key) => {
    const r = await patch(owner, { flags: { [key]: true } });
    expect(r.status).toBe(400);
    expect((await errOf(r)).code).toBe("bad_request");
    expect(await storedPrefs()).toBeNull();
  });

  it("rejects an unknown body field with 400", async () => {
    const r = await patch(owner, { probe: 1 });
    expect(r.status).toBe(400);
  });

  it("rejects turning a flag on while turning off what it requires", async () => {
    const r = await patch(owner, {
      flags: { "slides.enabled": false, "slides.manual_edit": true },
    });
    expect(r.status).toBe(400);
    expect(await storedPrefs()).toBeNull();
  });

  it("rejects a flag the operator forced off", async () => {
    const e = ON("slides.enabled=false");
    const r = await patch(owner, { flags: { "slides.manual_edit": true } }, e);
    expect(r.status).toBe(400);
    expect((await errOf(r)).message).toContain("slides.enabled");
  });

  it("an empty patch changes nothing and writes no audit row", async () => {
    const before = await auditCount();
    await view(await patch(owner, {}));
    expect(await storedPrefs()).toBeNull();
    expect(await auditCount()).toBe(before);
  });
});

const auditCount = async () =>
  (
    await env.DB.prepare(
      "select count(*) as n from audit_events where action = 'settings.early_access_updated'",
    ).first<{ n: number }>()
  )?.n ?? 0;

describe("PATCH: self-hosted (offline) opt-in end to end", () => {
  it("enabling a dependent also enables what it requires, and /me shows both", async () => {
    const e = ON();
    const v = await view(
      await patch(owner, { flags: { "slides.manual_edit": true } }, e),
    );
    const byKey = Object.fromEntries(v.features.map((f) => [f.key, f]));
    expect(byKey["slides.manual_edit"]).toMatchObject({
      enabled: true,
      choice: "on",
    });
    expect(byKey["slides.enabled"]).toMatchObject({
      enabled: true,
      choice: "on",
    });
    expect(await storedPrefs()).toEqual({
      autoEnroll: false,
      enabled: ["slides.enabled", "slides.manual_edit"],
      disabled: [],
    });
    // Every member sees it, not only the admin who changed it.
    const flags = await meFlags(member, e);
    expect(flags["slides.enabled"]).toBe(true);
    expect(flags["slides.manual_edit"]).toBe(true);
    expect(flags["design.enabled"]).toBe(false);
  });

  it("writes one audit row with the changed flags", async () => {
    await view(await patch(owner, { flags: { "design.enabled": true } }));
    const row = await env.DB.prepare(
      "select actor_id, target_type, target_id, detail from audit_events where action = 'settings.early_access_updated' and actor_id = ?1 order by at desc limit 1",
    )
      .bind(ownerId)
      .first<{
        actor_id: string;
        target_type: string;
        target_id: string;
        detail: string;
      }>();
    expect(row).toMatchObject({
      actor_id: ownerId,
      target_type: "settings",
      target_id: "early_access",
    });
    expect(JSON.parse(row?.detail ?? "{}")).toEqual({
      flags: { "design.enabled": true },
    });
  });

  it("disabling a parent also turns off what requires it", async () => {
    const e = ON();
    await view(
      await patch(owner, { flags: { "slides.manual_edit": true } }, e),
    );
    const v = await view(
      await patch(owner, { flags: { "slides.enabled": false } }, e),
    );
    for (const k of ["slides.enabled", "slides.manual_edit"]) {
      expect(v.features.find((f) => f.key === k)).toMatchObject({
        enabled: false,
        choice: "off",
      });
    }
    const flags = await meFlags(owner, e);
    expect(flags["slides.manual_edit"]).toBe(false);
  });

  it("a dependent stays off while what it requires is off", async () => {
    // Stored by hand: only the dependent, with its parent opted out.
    await storePrefs({
      autoEnroll: false,
      enabled: ["slides.manual_edit"],
      disabled: ["slides.enabled"],
    });
    const flags = await runtimeFlags(ON(), OWNER_USER);
    expect(flags["slides.manual_edit"]).toBe(false);
    expect(flags["slides.enabled"]).toBe(false);
  });

  it("autoEnroll turns on every beta feature except an explicit opt-out, never internal ones", async () => {
    const e = ON();
    const v = await view(
      await patch(
        owner,
        { autoEnroll: true, flags: { "design.enabled": false } },
        e,
      ),
    );
    expect(v.autoEnroll).toBe(true);
    const flags = await meFlags(owner, e);
    for (const k of earlyAccessFlagKeys())
      expect(flags[k], k).toBe(k !== "design.enabled");
    for (const k of [
      "docs.enabled",
      "analytics.mcp_tracking",
      "analytics.onboarding",
      "auth.readonly_tokens",
    ] as RuntimeFlagKey[])
      expect(flags[k], k).toBe(false);
    // Internal GA flags keep their compiled default; autoEnroll never moves them.
    for (const k of GA_RUNTIME_FLAGS) expect(flags[k], k).toBe(true);
    // Opting back in clears the opt-out.
    await view(await patch(owner, { flags: { "design.enabled": true } }, e));
    expect((await storedPrefs()).disabled).toEqual([]);
    expect((await meFlags(owner, e))["design.enabled"]).toBe(true);
  });

  it("FLAG_OVERRIDES beats a workspace opt-in", async () => {
    await storePrefs({
      autoEnroll: true,
      enabled: ["design.enabled"],
      disabled: [],
    });
    const flags = offlineFlags(ON("design.enabled=false"), {
      autoEnroll: true,
      enabled: ["design.enabled"],
      disabled: [],
    });
    expect(flags["design.enabled"]).toBe(false);
    expect(
      (await runtimeFlags(ON("design.enabled=false"), OWNER_USER))[
        "design.enabled"
      ],
    ).toBe(false);
  });

  it("never changes billing features", async () => {
    const before = featuresOf(ON());
    await view(await patch(owner, { autoEnroll: true }));
    expect(featuresOf(ON())).toEqual(before);
  });

  it("flows into the served skill (/skill/files.md) and its flags", async () => {
    const e = ON();
    const off = await fetchAndWait(
      worker as never,
      new Request("https://app.localhost/skill/files.md"),
      e,
    );
    expect(await off.text()).not.toContain("native presentation decks");
    await view(await patch(owner, { flags: { "slides.enabled": true } }, e));
    expect((await skillRuntimeFlags(e))["slides.enabled"]).toBe(true);
    const on = await fetchAndWait(
      worker as never,
      new Request("https://app.localhost/skill/files.md"),
      e,
    );
    expect(await on.text()).toContain("native presentation decks");
  });
});

describe("opt-ins reach server routes and /memory/mcp", () => {
  it("a flag-gated route opens after the workspace opts in", async () => {
    const e = ON();
    const path = WELL_KNOWN_SIGNING_PATH;
    expect((await api(app, path, member, {}, e)).status).toBe(404);
    await view(
      await patch(owner, { flags: { "artifacts.esigning": true } }, e),
    );
    expect((await api(app, path, member, {}, e)).status).toBe(200);
  });

  it("/memory/mcp stops answering 404 once Shared Memory is on", async () => {
    const e = ON();
    const call = () =>
      fetchAndWait(
        worker as never,
        new Request("https://app.localhost/memory/mcp", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        }),
        e,
      );
    expect((await call()).status).toBe(404);
    await view(await patch(owner, { flags: { "memory.enabled": true } }, e));
    expect((await call()).status).toBe(401);
  });
});

describe("the prefs cache", () => {
  it("serves a cached read for 30s, then reads D1 again", async () => {
    let t = 1_000_000;
    const now = () => t;
    await storePrefs({ autoEnroll: false, enabled: [], disabled: [] });
    expect((await readLabsPrefs(env, { now })).enabled).toEqual([]);
    // Out-of-band write (no invalidation): this isolate keeps its entry...
    await env.DB.prepare("update settings set value = ?2 where key = ?1")
      .bind(
        LABS_FLAGS_KEY,
        JSON.stringify({
          autoEnroll: false,
          enabled: ["artifacts.slug_urls"],
          disabled: [],
        }),
      )
      .run();
    t += LABS_PREFS_TTL_MS - 1;
    expect((await readLabsPrefs(env, { now })).enabled).toEqual([]);
    // ...until the TTL passes.
    t += 1;
    expect((await readLabsPrefs(env, { now })).enabled).toEqual([
      "artifacts.slug_urls",
    ]);
  });

  it("a PATCH replaces this isolate's entry at once", async () => {
    const e = ON();
    // Warm the cache with no opt-ins.
    expect((await runtimeFlags(e, OWNER_USER))["artifacts.slug_urls"]).toBe(
      false,
    );
    await view(
      await patch(owner, { flags: { "artifacts.slug_urls": true } }, e),
    );
    expect((await runtimeFlags(e, OWNER_USER))["artifacts.slug_urls"]).toBe(
      true,
    );
    await view(
      await patch(owner, { flags: { "artifacts.slug_urls": false } }, e),
    );
    expect((await runtimeFlags(e, OWNER_USER))["artifacts.slug_urls"]).toBe(
      false,
    );
  });

  it("keys entries by D1 binding, so two databases never share one", async () => {
    await storePrefs({
      autoEnroll: false,
      enabled: ["artifacts.slug_urls"],
      disabled: [],
    });
    expect((await readLabsPrefs(env)).enabled).toEqual(["artifacts.slug_urls"]);
    const other = {
      prepare: () => ({
        bind: () => ({
          first: async () => ({
            value: JSON.stringify({
              autoEnroll: false,
              enabled: ["design.enabled"],
              disabled: [],
            }),
          }),
        }),
      }),
    } as unknown as D1Database;
    expect((await readLabsPrefs({ DB: other })).enabled).toEqual([
      "design.enabled",
    ]);
    expect((await readLabsPrefs(env)).enabled).toEqual(["artifacts.slug_urls"]);
  });

  it("reads a malformed row as no opt-ins, and drops unknown keys", async () => {
    await env.DB.prepare(
      "insert into settings (key, value) values (?1, 'not json') on conflict (key) do update set value = excluded.value",
    )
      .bind(LABS_FLAGS_KEY)
      .run();
    invalidateLabsPrefs(env);
    expect(await readLabsPrefs(env)).toEqual({
      autoEnroll: false,
      enabled: [],
      disabled: [],
    });
    await storePrefs({
      autoEnroll: true,
      enabled: ["nope", "memory.enabled"],
      disabled: ["memory.enabled", "x"],
    });
    expect(await readLabsPrefs(env)).toEqual({
      autoEnroll: true,
      enabled: ["memory.enabled"],
      disabled: [],
    });
  });
});

// --- Hosted (QUONFIG_SDK_KEY set) ---

const boolConfig = (
  key: string,
  value: boolean,
  criteria: FlagCriterion[] = [],
) => ({
  key,
  type: "feature_flag",
  valueType: "bool",
  default: { rules: [{ criteria, value: { type: "bool", value } }] },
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

const hostedFlags = (e: Env, snapshot: FlagSnapshot) =>
  runtimeFlagsDetailed(e, OWNER_USER, undefined, {
    fetchImpl: serve(snapshot),
    cache: fakeCache(),
    allowStale: false,
  });

describe("hosted: Quonfig precedence", () => {
  const gateOn = boolConfig("labs.early_access", true);

  it("a plain default-off rule does not block self-enrollment", async () => {
    await storePrefs({
      autoEnroll: false,
      enabled: ["slides.enabled"],
      disabled: [],
    });
    const r = await hostedFlags(HOSTED(), {
      configs: [gateOn, boolConfig("slides.enabled", false)],
    });
    expect(r.flags["slides.enabled"]).toBe(true);
    expect(r.source["slides.enabled"]).toBe("workspace");
  });

  it("an explicit kill switch forces the flag and its dependents off", async () => {
    await storePrefs({
      autoEnroll: true,
      enabled: ["slides.enabled", "slides.manual_edit"],
      disabled: [],
    });
    const r = await hostedFlags(HOSTED(), {
      configs: [
        gateOn,
        boolConfig("slides.enabled", false),
        boolConfig("kill.slides.enabled", true),
      ],
    });
    expect(r.flags["slides.enabled"]).toBe(false);
    expect(r.source["slides.enabled"]).toBe("kill");
    expect(r.flags["slides.manual_edit"]).toBe(false);
    // Other opted-in features stay on.
    expect(r.flags["design.enabled"]).toBe(true);
  });

  it("a kill switch can target one install only", async () => {
    await storePrefs({
      autoEnroll: false,
      enabled: ["memory.enabled"],
      disabled: [],
    });
    const snapshot: FlagSnapshot = {
      configs: [
        gateOn,
        boolConfig("kill.memory.enabled", true, [
          {
            propertyName: "install.key",
            operator: "PROP_IS_ONE_OF",
            valueToMatch: { type: "string_list", value: ["inst-a"] },
          },
        ]),
      ],
    };
    resetFlagsMemoryCache();
    const a = await hostedFlags(HOSTED({ INSTALL_ID: "inst-a" }), snapshot);
    expect(a.flags["memory.enabled"]).toBe(false);
    resetFlagsMemoryCache();
    const b = await hostedFlags(HOSTED({ INSTALL_ID: "inst-b" }), snapshot);
    expect(b.flags["memory.enabled"]).toBe(true);
  });

  it("a kill switch set false changes nothing", async () => {
    await storePrefs({
      autoEnroll: false,
      enabled: ["memory.enabled"],
      disabled: [],
    });
    const r = await hostedFlags(HOSTED(), {
      configs: [gateOn, boolConfig("kill.memory.enabled", false)],
    });
    expect(r.flags["memory.enabled"]).toBe(true);
  });

  it("FLAG_OVERRIDES beats a kill switch", async () => {
    const r = await hostedFlags(
      HOSTED({ FLAG_OVERRIDES: "slides.enabled=true" }),
      { configs: [gateOn, boolConfig("kill.slides.enabled", true)] },
    );
    expect(r.flags["slides.enabled"]).toBe(true);
    expect(r.source["slides.enabled"]).toBe("operator");
  });

  it("a Quonfig true turns a flag on with no opt-in, as a rollout", async () => {
    const r = await hostedFlags(HOSTED(), {
      configs: [gateOn, boolConfig("artifacts.streams", true)],
    });
    expect(r.flags["artifacts.streams"]).toBe(true);
    expect(r.source["artifacts.streams"]).toBe("rollout");
  });

  it("with labs.early_access off in Quonfig, stored opt-ins are ignored", async () => {
    await storePrefs({
      autoEnroll: true,
      enabled: ["slides.enabled"],
      disabled: [],
    });
    const r = await hostedFlags(HOSTED(), {
      configs: [boolConfig("labs.early_access", false)],
    });
    expect(r.flags["slides.enabled"]).toBe(false);
  });

  it.each(["analytics.mcp_tracking", "docs.enabled"] as const)(
    "an opt-in never turns on internal flag %s",
    async (key) => {
      await storePrefs({
        autoEnroll: true,
        enabled: [key],
        disabled: [],
      });
      const r = await hostedFlags(HOSTED(), { configs: [gateOn] });
      expect(r.flags[key]).toBe(false);
    },
  );

  it("fails closed when Quonfig is unreachable: no opt-ins apply", async () => {
    await storePrefs({
      autoEnroll: true,
      enabled: ["slides.enabled"],
      disabled: [],
    });
    const down = (async () => new Response("no", { status: 503 })) as never;
    const r = await runtimeFlagsDetailed(
      HOSTED({ FLAG_OVERRIDES: "labs.early_access=true" }),
      OWNER_USER,
      undefined,
      { fetchImpl: down, cache: fakeCache(), allowStale: false },
    );
    expect(r.flags["slides.enabled"]).toBe(false);
  });
});

describe("hosted: the API with a kill switch", () => {
  it("hides a killed flag from GET and refuses to enable it or a dependent", async () => {
    const e = HOSTED();
    const snapshot: FlagSnapshot = {
      configs: [
        boolConfig("labs.early_access", true),
        boolConfig("kill.slides.enabled", true),
      ],
    };
    // Warm this isolate's snapshot so the API reads it (no network in tests).
    await hostedFlags(e, snapshot);
    const v = await view(await api(app, PATH, owner, {}, e));
    expect(v.features.map((f) => f.key)).not.toContain("slides.enabled");
    expect(v.features.map((f) => f.key)).toContain("slides.manual_edit");
    for (const key of ["slides.enabled", "slides.manual_edit"]) {
      const r = await patch(owner, { flags: { [key]: true } }, e);
      expect(r.status, key).toBe(400);
    }
  });
});

describe("PostHog: labs_flag_toggled", () => {
  const fetchSpy = vi.fn();
  let held: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => void held.push(p) };
  beforeEach(() => {
    held = [];
    fetchSpy.mockReset();
    fetchSpy.mockResolvedValue(new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchSpy);
  });
  afterEach(() => vi.unstubAllGlobals());

  const posthogEnv = (over: Record<string, unknown> = {}) =>
    E({
      FLAG_OVERRIDES: "labs.early_access=true",
      HOSTED: "1",
      POSTHOG_KEY: "phc_test",
      INSTALL_ID: "inst123",
      ...over,
    });

  it("sends one privacy-safe event per changed flag, with no PII", async () => {
    await patchEarlyAccess(
      posthogEnv(),
      OWNER_USER,
      { autoEnroll: true, flags: { "slides.manual_edit": true } },
      userActor(ownerId),
      ctx,
    );
    await Promise.all(held);
    const bodies = fetchSpy.mock.calls.map((c) =>
      JSON.parse(c[1].body as string),
    );
    expect(bodies.map((b) => b.event)).toEqual([
      "labs_flag_toggled",
      "labs_flag_toggled",
      "labs_flag_toggled",
    ]);
    const props = bodies.map((b) => ({
      flagKey: b.properties.flagKey,
      enabled: b.properties.enabled,
      autoEnroll: b.properties.autoEnroll,
    }));
    expect(props).toEqual([
      { flagKey: "slides.enabled", enabled: true, autoEnroll: true },
      { flagKey: "slides.manual_edit", enabled: true, autoEnroll: true },
      { flagKey: null, enabled: true, autoEnroll: true },
    ]);
    const raw = JSON.stringify(bodies);
    expect(raw).not.toContain(ownerId);
    expect(raw).not.toContain("o@x.com");
    expect(raw).not.toContain(`ea-owner-${tag}`);
    for (const b of bodies) expect(b.distinct_id).toBe("inst123");
  });

  it("sends nothing without a PostHog key, or when nothing changed", async () => {
    await patchEarlyAccess(
      posthogEnv({ POSTHOG_KEY: undefined }),
      OWNER_USER,
      { flags: { "design.enabled": true } },
      userActor(ownerId),
      ctx,
    );
    await Promise.all(held);
    expect(fetchSpy).not.toHaveBeenCalled();
    await patchEarlyAccess(
      posthogEnv(),
      OWNER_USER,
      { flags: { "design.enabled": true } },
      userActor(ownerId),
      ctx,
    );
    await Promise.all(held);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
