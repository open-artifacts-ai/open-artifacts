// #5711 Slice 1: what stands behind the model key API. Sealing at rest and
// key rotation, which plans may use a key, and the turn guards that hold with
// no Open Artifacts credits reserved.
import { env } from "cloudflare:workers";
import { type BillingStatus, type BillingTier, R } from "@oa/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { admitTurn, endTurn } from "../src/ai/admission.js";
import {
  admitByokTurn,
  byokEligibility,
  loadByokCredential,
  rewrapByok,
} from "../src/ai/byok.js";
import {
  type ByokContext,
  openByokKey,
  sealByokKey,
} from "../src/ai/byok-crypto.js";
import { createHostedAiMeter } from "../src/ai/credits.js";
import { storePlan } from "../src/billing/store.js";
import type { Env } from "../src/env.js";
import { ApiError } from "../src/http/errors.js";
import { clearBilling } from "./billing-helpers.js";
import {
  byokEnv,
  call,
  clearByok,
  KEY_1,
  KEY_2,
  passkeyFor,
  person,
  remove,
  save,
} from "./byok-helpers.js";
import { errOf } from "./helpers.js";

const NOW = Date.UTC(2026, 11, 23, 12);
const DAY = 86_400_000;
const API_KEY = "sk-guard-secret-value-CCCC-1x2Y";
const e = byokEnv();

beforeEach(async () => {
  await clearByok();
  await clearBilling();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await clearBilling();
});

const refusal = (p: Promise<unknown>) =>
  p.then(
    () => null,
    (x) => {
      if (!(x instanceof ApiError)) throw x;
      return { code: x.code, details: x.details, headers: x.headers };
    },
  );

describe("sealing", () => {
  const ctx: ByokContext = {
    scopeOwner: "workspace",
    provider: "custom",
    endpoint: "https://llm.example.com/v1",
  };

  it("round-trips under a fresh IV and never holds the plain key", async () => {
    const a = await sealByokKey(e, ctx, API_KEY);
    const b = await sealByokKey(e, ctx, API_KEY);
    expect(a.ciphertext).toMatch(/^1\.[A-Za-z0-9_-]+$/);
    expect(a.ciphertext).not.toBe(b.ciphertext);
    expect(await openByokKey(e, ctx, a.ciphertext)).toBe(API_KEY);
  });

  it("opens for its own install, scope, provider, endpoint and version only", async () => {
    const { ciphertext } = await sealByokKey(e, ctx, API_KEY);
    const body = ciphertext.slice(2);
    const flipped = `1.${body.slice(0, 20)}${body[20] === "A" ? "B" : "A"}${body.slice(21)}`;
    const cases: [string, Env, ByokContext, string][] = [
      ["install", byokEnv({ INSTALL_ID: "iother" }), ctx, ciphertext],
      ["scope", e, { ...ctx, scopeOwner: "user:1" }, ciphertext],
      ["provider", e, { ...ctx, provider: "openai" }, ciphertext],
      [
        "endpoint",
        e,
        { ...ctx, endpoint: "https://evil.example.com/v1" },
        ciphertext,
      ],
      ["secret", byokEnv({ BYOK_ENCRYPTION_KEY: KEY_2 }), ctx, ciphertext],
      [
        "version relabelled",
        byokEnv({ BYOK_ENCRYPTION_KEY_VERSION: "2" }),
        ctx,
        `2.${body}`,
      ],
      ["changed bytes", e, ctx, flipped],
      ["not sealed", e, ctx, "plain"],
      ["empty", e, ctx, ""],
    ];
    for (const [name, at, as, value] of cases)
      await expect(openByokKey(at, as, value), name).rejects.toThrow(
        /^byok: unreadable$/,
      );
  });

  it("reads under the previous key during a rotation and seals again without a new revision", async () => {
    const owner = await person("owner");
    const auth = await passkeyFor(owner);
    await save(e, owner, auth, {
      provider: "anthropic",
      model: "claude-opus-5-6",
      apiKey: API_KEY,
      revision: 0,
    });
    const row = () =>
      env.DB.prepare(
        "select key_ciphertext as c, key_version as v, revision from ai_byok_credentials",
      ).first<{ c: string; v: string; revision: number }>();
    const before = await row();
    expect(await rewrapByok(e)).toBe(false);
    const rotating = byokEnv({
      BYOK_ENCRYPTION_KEY: KEY_2,
      BYOK_ENCRYPTION_KEY_VERSION: "2",
      BYOK_ENCRYPTION_KEY_PREVIOUS: KEY_1,
      BYOK_ENCRYPTION_KEY_PREVIOUS_VERSION: "1",
    });
    expect((await loadByokCredential(rotating))?.apiKey).toBe(API_KEY);
    expect(await rewrapByok(rotating)).toBe(true);
    const after = await row();
    expect(after).toMatchObject({ v: "2", revision: before?.revision });
    expect(after?.c).toMatch(/^2\./);
    expect(await rewrapByok(rotating)).toBe(false);
    // The old key can go now.
    const done = byokEnv({
      BYOK_ENCRYPTION_KEY: KEY_2,
      BYOK_ENCRYPTION_KEY_VERSION: "2",
    });
    expect((await loadByokCredential(done))?.apiKey).toBe(API_KEY);
    await expect(loadByokCredential(e)).rejects.toThrow("byok: unreadable");
    // A removed key has nothing to seal again.
    await remove(done, owner, auth, 1);
    expect(await rewrapByok(rotating)).toBe(false);
  });
});

const hosted = byokEnv({ HOSTED: "1", TIER: undefined });
const plan = (
  tier: BillingTier,
  over: {
    status?: BillingStatus;
    trialEndsAt?: number | null;
    soloTrialEndsAt?: number | null;
  } = {},
) =>
  storePlan(
    hosted,
    {
      tier,
      status: "active",
      trialEndsAt: null,
      graceUntil: null,
      version: 1,
      asOf: Date.now(),
      ...over,
    },
    Date.now(),
  );

describe("which plans", () => {
  it.each<[string, Parameters<typeof plan>, string | null]>([
    ["Solo", ["solo"], null],
    ["Team", ["team"], null],
    ["Business", ["business"], null],
    [
      "Solo after its free month",
      ["solo", { soloTrialEndsAt: Date.now() - DAY }],
      null,
    ],
    ["Free", ["free"], "plan_required"],
    [
      "Team trial",
      ["trial", { trialEndsAt: Date.now() + DAY }],
      "plan_required",
    ],
    [
      "Solo in its free month",
      ["solo", { soloTrialEndsAt: Date.now() + DAY }],
      "plan_required",
    ],
    ["unpaid Solo", ["solo", { status: "lapsed" }], "plan_read_only"],
    ["lapsed Team", ["team", { status: "lapsed" }], "plan_read_only"],
    ["suspended Team", ["team", { status: "suspended" }], "plan_read_only"],
  ])("%s", async (_name, args, code) => {
    await plan(...args);
    const view = await byokEligibility(hosted);
    expect(view).toMatchObject({ eligible: code === null, tier: args[0] });
    const refused = await refusal(admitByokTurn(hosted, { userId: "u1" }));
    expect(refused?.code ?? null).toBe(code);
    if (code) expect(refused?.details).toMatchObject({ tier: args[0] });
  });

  it("is open on a self-hosted instance and closed on hosted with no plan known", async () => {
    expect(await byokEligibility(e)).toEqual({
      eligible: true,
      reason: "self_hosted",
      tier: null,
    });
    expect(await byokEligibility(hosted)).toMatchObject({
      eligible: false,
      reason: "needs_paid_plan",
    });
  });

  it("refuses to save, prompt or test on Free, and still lets a saved key go", async () => {
    const owner = await person("owner");
    const auth = await passkeyFor(owner);
    const change = {
      provider: "anthropic",
      model: "claude-opus-5-6",
      apiKey: API_KEY,
      revision: 0,
    };
    await plan("team");
    expect((await save(hosted, owner, auth, change)).status).toBe(200);
    await clearBilling();
    await plan("free");
    const fetched = vi.spyOn(globalThis, "fetch");
    const { revision: _, ...unsaved } = change;
    for (const r of [
      await call(hosted, "PUT", R.aiByok, owner, { ...change, revision: 1 }),
      await call(hosted, "POST", R.aiByokChallenge, owner, {
        action: "save",
        ...change,
        revision: 1,
      }),
      await call(hosted, "POST", R.aiByokTest, owner, unsaved),
      await call(hosted, "POST", R.aiByokTest, owner, {}),
    ]) {
      const err = await errOf(r);
      expect([r.status, err.code]).toEqual([403, "plan_required"]);
    }
    expect(fetched).not.toHaveBeenCalled();
    const shown = await call(hosted, "GET", R.aiByok, owner);
    expect(await shown.json()).toMatchObject({
      configured: true,
      eligibility: { eligible: false, reason: "needs_paid_plan", tier: "free" },
    });
    expect((await remove(hosted, owner, auth, 1)).status).toBe(200);
  });
});

describe("turn guards with no credits held", () => {
  const count = async (sql: string) =>
    (await env.DB.prepare(sql).first<{ n: number }>())?.n;
  const limited = (scope: string, reason: string) => ({
    code: "rate_limited",
    details: { scope, reason },
    headers: { "retry-after": reason === "burst_limit" ? "60" : "5" },
  });

  beforeEach(() => plan("team"));

  it("lets 3 run at once per person and 10 per workspace, and writes no credit row", async () => {
    const admit = (userId: string) =>
      admitByokTurn(hosted, { userId, now: NOW });
    const mine = await Promise.all([admit("a"), admit("a"), admit("a")]);
    expect(await refusal(admit("a"))).toEqual(
      limited("user", "concurrent_limit"),
    );
    for (const u of ["b", "b", "b", "c", "c", "c", "d"]) await admit(u);
    expect(await refusal(admit("d"))).toEqual(
      limited("workspace", "concurrent_limit"),
    );
    await endTurn(hosted, (mine[0] as { id: string }).id, NOW + 1);
    await admit("d");
    for (const t of [
      "ai_credit_reservations",
      "ai_credit_ledger",
      "ai_credit_accounts",
      "ai_credit_allowances",
    ])
      expect(await count(`select count(*) as n from ${t}`), t).toBe(0);
  });

  it("holds the caps when turns arrive together", async () => {
    const results = await Promise.all(
      Array.from({ length: 8 }, () =>
        refusal(admitByokTurn(hosted, { userId: "a", now: NOW })),
      ),
    );
    expect(results.filter((r) => r === null)).toHaveLength(3);
  });

  it("lets 20 start a minute per person and 60 per workspace", async () => {
    const turn = async (userId: string, now = NOW) =>
      endTurn(hosted, (await admitByokTurn(hosted, { userId, now })).id, now);
    for (let i = 0; i < 20; i++) await turn("a");
    expect(await refusal(turn("a"))).toEqual(limited("user", "burst_limit"));
    for (const u of ["b", "c"]) for (let i = 0; i < 20; i++) await turn(u);
    expect(await refusal(turn("d"))).toEqual(
      limited("workspace", "burst_limit"),
    );
    // The minute passes; the rows that no longer count are gone.
    await turn("a", NOW + 60_001);
    expect(await count("select count(*) as n from ai_turn_admissions")).toBe(1);
  });

  it("gives an abandoned slot back at its expiry", async () => {
    const limits = { maxConcurrentPerUser: 1 };
    const go = (now: number) =>
      admitTurn(hosted, {
        scopeId: "workspace",
        userId: "a",
        now,
        ttlMs: 5_000,
        limits,
      });
    await go(NOW);
    expect((await refusal(go(NOW + 4_999)))?.code).toBe("rate_limited");
    expect((await go(NOW + 5_000)).expiresAt).toBe(NOW + 10_000);
  });

  it("shares one set of caps with turns on Open Artifacts credits, both ways", async () => {
    const meter = createHostedAiMeter(hosted);
    const paid = () => meter.reserveTurn({ userId: "a", now: NOW });
    const own = () => admitByokTurn(hosted, { userId: "a", now: NOW });
    await paid();
    await own();
    await paid();
    expect(await refusal(own())).toEqual(limited("user", "concurrent_limit"));
    expect(await refusal(paid())).toEqual(limited("user", "concurrent_limit"));
  });

  it("stops a suspended workspace, and keeps the caps on a self-hosted one", async () => {
    await clearBilling();
    await plan("team", { status: "suspended" });
    expect(
      await refusal(admitByokTurn(hosted, { userId: "a", now: Date.now() })),
    ).toMatchObject({
      code: "plan_read_only",
      details: { tier: "team", reason: "suspended" },
    });
    for (let i = 0; i < 3; i++) await admitByokTurn(e, { userId: "a" });
    expect((await refusal(admitByokTurn(e, { userId: "a" })))?.code).toBe(
      "rate_limited",
    );
  });
});
