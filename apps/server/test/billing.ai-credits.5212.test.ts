// Hosted Built-in Agents credit ledger, per-plan monthly allowances, atomic
// reservations/settlement, burst rate limits, BillingGate prepaid top-ups
// ($10/$24) + confirmed-grant sync idempotency, auto-reload monthly caps,
// flag-off fail-closed 404, self-hosted bypass, and zero infra names in
// user-facing copy (#5212, #5216, #5413).
import { env } from "cloudflare:workers";
import { publicFromPkcs8, verifyRequest } from "@oa/auth-core";
import {
  BILLING_GATE_ROUTES,
  type BillingGateProps,
  passBillingGate,
} from "@oa/broker-core/billing-gate";
import {
  AI_CREDIT_PACKS,
  AI_MODEL_CREDIT_WEIGHTS,
  AiCreditsSyncResponseSchema,
  AiCreditsViewSchema,
  type BillingConfirmedAiTopup,
  HOSTED_AI_DEFAULT_MODEL,
  HOSTED_AI_FLAG,
  MICRO_USD_PER_AI_CREDIT,
  microUsdToCredits,
  newId,
  R,
  STATUS_FOR,
} from "@oa/shared";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  BYO_HARNESS_HINT,
  calculateTurnCostMicroUsd,
  createHostedAiMeter,
  creditPrepaidTopUp,
  evaluateAutoReload,
  monthlyAllowanceForPlan,
  monthlyCreditsForPlan,
  updateAutoReloadConfig,
} from "../src/ai/credits.js";
import { personalAiCredits } from "../src/ai/personal-credits.js";
import { createPat } from "../src/auth/pat.js";
import {
  ingestConfirmedAiTopups,
  syncAutoReloadToBilling,
} from "../src/billing/ai-credits-sync.js";
import type { Env } from "../src/env.js";
import { ApiError } from "../src/http/errors.js";
import { getUserWithEpoch } from "../src/services/users.js";
import { TEST_BROKER_KEY } from "./auth-helpers.js";
import { cachePlan, clearBilling, send } from "./billing-helpers.js";
import { login } from "./helpers.js";

const tag = newId().slice(0, 6).toLowerCase();
/** Valid BillingGate install ID (`i` + 11 lowercase alphanumerics). */
const INSTALL = `iaicr${tag}`.slice(0, 12).padEnd(12, "0");
const APP_HOST = "credits.open-artifacts-staging.app";

const DEC_2026 = Date.UTC(2026, 11, 19, 12, 0, 0);
const JAN_2027 = Date.UTC(2027, 0, 2, 12, 0, 0);

function hostedEnv(over: Record<string, unknown> = {}): Env {
  return {
    ...(env as object),
    HOSTED: "1",
    INSTALL_ID: INSTALL,
    BROKER_SIGNING_KEY: TEST_BROKER_KEY,
    FEATURES: "spaces,content_revocation",
    TIER: "free",
    FLAG_OVERRIDES: `${HOSTED_AI_FLAG}=true`,
    ...over,
  } as unknown as Env;
}

function selfHostedEnv(over: Record<string, unknown> = {}): Env {
  return hostedEnv({ HOSTED: undefined, ...over });
}

interface GateCallRecord {
  method: string;
  path: string;
  installHeader: string | null;
  appHostHeader: string | null;
  body: Record<string, unknown> | null;
  status: number;
}

/**
 * Private `oa-<p>-billing` test double behind the REAL `passBillingGate`
 * (`@oa/broker-core/billing-gate`). Verifies Ed25519 signatures and gate
 * headers (`x-oa-gate-install`, `x-oa-gate-app-host`) just like production.
 */
function realAiBillingGate(install = INSTALL, appHost = APP_HOST) {
  const state = {
    grants: [] as BillingConfirmedAiTopup[],
    calls: [] as GateCallRecord[],
    down: false,
    notFoundRoutes: new Set<string>(),
    lastAutoReload: null as Record<string, unknown> | null,
  };
  let pubKey: Promise<string> | null = null;

  const billingWorker = {
    async fetch(req: Request): Promise<Response> {
      const path = new URL(req.url).pathname;
      const installHeader = req.headers.get("x-oa-gate-install");
      const appHostHeader = req.headers.get("x-oa-gate-app-host");

      if (state.down) throw new Error("Network connection lost");
      if (state.notFoundRoutes.has(path)) {
        state.calls.push({
          method: req.method,
          path,
          installHeader,
          appHostHeader,
          body: null,
          status: 404,
        });
        return new Response("not found", { status: 404 });
      }

      if (req.method === "GET") {
        if (path === "/ai/topups") {
          state.calls.push({
            method: "GET",
            path,
            installHeader,
            appHostHeader,
            body: null,
            status: 200,
          });
          return Response.json({ grants: state.grants });
        }
        if (path === "/tier") {
          state.calls.push({
            method: "GET",
            path,
            installHeader,
            appHostHeader,
            body: null,
            status: 200,
          });
          return Response.json({
            tier: "solo",
            status: "active",
            trialEndsAt: null,
            graceUntil: null,
            version: 1,
            asOf: Date.now(),
          });
        }
        return new Response("nf", { status: 404 });
      }

      const text = await req.text();
      pubKey ??= publicFromPkcs8(TEST_BROKER_KEY);
      const ok = await verifyRequest(
        await pubKey,
        path,
        req.headers.get("x-oa-kid") ?? "",
        text,
        req.headers.get("x-oa-sig") ?? "",
      );
      const body = JSON.parse(text) as Record<string, unknown>;
      if (!ok) {
        state.calls.push({
          method: "POST",
          path,
          installHeader,
          appHostHeader,
          body,
          status: 401,
        });
        return Response.json({ error: "bad_signature" }, { status: 401 });
      }

      if (path === "/ai/topup-checkout") {
        const pack = Number(body.packUsd);
        state.calls.push({
          method: "POST",
          path,
          installHeader,
          appHostHeader,
          body,
          status: 200,
        });
        return Response.json({
          url: `https://checkout.stripe.com/c/pay/cs_gate_pack_${pack}`,
          sessionId: `cs_gate_pack_${pack}`,
        });
      }

      if (path === "/ai/auto-reload") {
        // Mirror open-artifacts-cloud POST /ai/auto-reload: reject retired packUsd (5 | 20)
        // with 400 bad_pack even when enabled === false.
        if (body.packUsd !== 10 && body.packUsd !== 24) {
          state.calls.push({
            method: "POST",
            path,
            installHeader,
            appHostHeader,
            body,
            status: 400,
          });
          return Response.json({ error: "bad_pack" }, { status: 400 });
        }
        state.lastAutoReload = body;
        state.calls.push({
          method: "POST",
          path,
          installHeader,
          appHostHeader,
          body,
          status: 200,
        });
        return Response.json({ ok: true, enabled: Boolean(body.enabled) });
      }

      return new Response("nf", { status: 404 });
    },
  };

  const gateProps: BillingGateProps = { installId: install, appHost };
  const gate = {
    fetch: (req: Request) =>
      passBillingGate(req, gateProps, {
        BILLING: billingWorker as unknown as Fetcher,
      }),
  };

  return { state, props: { BILLING: gate } };
}

async function clearAiCredits() {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM ai_credit_ledger"),
    env.DB.prepare("DELETE FROM ai_credit_reservations"),
    env.DB.prepare("DELETE FROM ai_credit_allowances"),
    env.DB.prepare("DELETE FROM ai_credit_accounts"),
  ]);
}

let owner: { cookie: string; userId: string };
let admin: { cookie: string; userId: string };
let member: { cookie: string; userId: string };
let ownerPat: string;

beforeAll(async () => {
  owner = await login(`aicred-owner-${tag}@a.com`, "owner");
  admin = await login(`aicred-admin-${tag}@a.com`, "admin");
  member = await login(`aicred-member-${tag}@a.com`, "member");
  const pat = await createPat(hostedEnv(), owner.userId, `aicred-${tag}`);
  ownerPat = pat.token;
});

beforeEach(async () => {
  vi.useFakeTimers();
  vi.setSystemTime(DEC_2026);
  await clearBilling();
  await clearAiCredits();
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  await clearBilling();
  await clearAiCredits();
});

describe("tariff table and integer micro-USD arithmetic", () => {
  it("computes exact micro-USD costs for @cf/deepseek-ai/deepseek-v4.1-flash-1214", () => {
    // $0.30 / 1M input = 300_000 micro-USD
    expect(
      calculateTurnCostMicroUsd(HOSTED_AI_DEFAULT_MODEL, {
        inputTokens: 1_000_000,
        cachedInputTokens: 0,
        outputTokens: 0,
      }).costMicroUsd,
    ).toBe(300_000);

    // $0.006 / 1M cached input = 6_000 micro-USD
    expect(
      calculateTurnCostMicroUsd(HOSTED_AI_DEFAULT_MODEL, {
        inputTokens: 1_000_000,
        cachedInputTokens: 1_000_000,
        outputTokens: 0,
      }).costMicroUsd,
    ).toBe(6_000);

    // $1.20 / 1M output = 1_200_000 micro-USD
    expect(
      calculateTurnCostMicroUsd(HOSTED_AI_DEFAULT_MODEL, {
        inputTokens: 0,
        cachedInputTokens: 0,
        outputTokens: 1_000_000,
      }).costMicroUsd,
    ).toBe(1_200_000);

    // Realistic mixed turn: 10k uncached input (3_000) + 5k cached (30) + 2k output (2_400) = 5_430
    expect(
      calculateTurnCostMicroUsd(HOSTED_AI_DEFAULT_MODEL, {
        inputTokens: 15_000,
        cachedInputTokens: 5_000,
        outputTokens: 2_000,
      }).costMicroUsd,
    ).toBe(5_430);

    // Zero tokens = 0 micro-USD; tiny non-zero rounds up to 1 micro-USD (never 0)
    expect(
      calculateTurnCostMicroUsd(HOSTED_AI_DEFAULT_MODEL, {
        inputTokens: 0,
        cachedInputTokens: 0,
        outputTokens: 0,
      }).costMicroUsd,
    ).toBe(0);
    expect(
      calculateTurnCostMicroUsd(HOSTED_AI_DEFAULT_MODEL, {
        inputTokens: 1,
        cachedInputTokens: 0,
        outputTokens: 0,
      }).costMicroUsd,
    ).toBe(1);
  });

  it("supports configurable marginBps and extensible Phase 2 model tariffs", () => {
    expect(
      calculateTurnCostMicroUsd(
        HOSTED_AI_DEFAULT_MODEL,
        { inputTokens: 0, outputTokens: 100_000 }, // 120_000 base
        { marginBps: 500 },
      ).costMicroUsd,
    ).toBe(126_000);

    const frontier = {
      "anthropic/claude-sonnet-4": {
        model: "anthropic/claude-sonnet-4",
        tariffVersion: "2026-12-19-p2",
        inputMicroUsdPerMillion: 3_000_000,
        cachedInputMicroUsdPerMillion: 300_000,
        outputMicroUsdPerMillion: 15_000_000,
        defaultReserveMicroUsd: 50_000,
      },
    };
    expect(
      calculateTurnCostMicroUsd(
        "anthropic/claude-sonnet-4",
        { inputTokens: 20_000, cachedInputTokens: 10_000, outputTokens: 1_000 },
        { extraTariffs: frontier },
      ).costMicroUsd,
    ).toBe(30_000 + 3_000 + 15_000);

    expect(() =>
      calculateTurnCostMicroUsd("unknown/model", {
        inputTokens: 10,
        outputTokens: 10,
      }),
    ).toThrow(ApiError);
  });

  it("maps per-plan monthly included allowances and integer AI credits accurately (Offer v2 #5413)", () => {
    expect(MICRO_USD_PER_AI_CREDIT).toBe(5_000);
    expect(monthlyAllowanceForPlan("free")).toBe(50_000);
    expect(monthlyAllowanceForPlan("trial")).toBe(50_000);
    expect(monthlyAllowanceForPlan("solo")).toBe(1_000_000);
    expect(monthlyAllowanceForPlan("team", 1)).toBe(2_000_000);
    expect(monthlyAllowanceForPlan("team", 3)).toBe(6_000_000);
    expect(monthlyAllowanceForPlan("business", 1)).toBe(5_000_000);
    expect(monthlyAllowanceForPlan("business", 4)).toBe(20_000_000);

    // Locked integer credit mapping: 10 Free / 200 Solo / 400 Team / 1,000 Business
    expect(monthlyCreditsForPlan("free")).toBe(10);
    expect(monthlyCreditsForPlan("trial")).toBe(10);
    expect(monthlyCreditsForPlan("solo")).toBe(200);
    expect(monthlyCreditsForPlan("team", 1)).toBe(400);
    expect(monthlyCreditsForPlan("team", 3)).toBe(1_200);
    expect(monthlyCreditsForPlan("business", 1)).toBe(1_000);
    expect(monthlyCreditsForPlan("business", 4)).toBe(4_000);

    // Prepaid packs: 1,500 credits ($10) / 4,000 credits ($24); model weights 1/1/4/8
    expect(
      AI_CREDIT_PACKS.map((p) => [p.packUsd, p.packCredits, p.creditMicroUsd]),
    ).toEqual([
      [10, 1_500, 7_500_000],
      [24, 4_000, 20_000_000],
    ]);
    expect(AI_MODEL_CREDIT_WEIGHTS).toEqual({
      deepseek: 1,
      luna: 1,
      terra: 4,
      sonnet: 8,
    });
    expect(microUsdToCredits(4_999)).toBe(0);
    expect(microUsdToCredits(5_000)).toBe(1);
    expect(microUsdToCredits(7_500_000)).toBe(1_500);
  });

  it("never mentions internal infrastructure names in user-facing copy (#5216)", () => {
    const forbidden = /\b(cloudflare|workers ai|d1|r2)\b/i;
    expect(BYO_HARNESS_HINT).not.toMatch(forbidden);
    for (const pack of AI_CREDIT_PACKS) {
      expect(pack.label).not.toMatch(forbidden);
    }
  });
});

describe("meter consumption, cycle reset, concurrency, and burst limits", () => {
  it("consumes included monthly allowance before prepaid rollover and preserves prepaid across monthly resets", async () => {
    const E = hostedEnv({ TIER: "free" });
    const meter = createHostedAiMeter(E);

    const topup = await creditPrepaidTopUp(E, {
      packUsd: 10,
      idempotencyKey: "billing:session:cs_cycle_test_1",
      userId: owner.userId,
      now: DEC_2026,
    });
    expect(topup.credited).toBe(true);
    expect(topup.prepaidBalanceMicroUsd).toBe(7_500_000);

    // Turn 1: 100k input tokens = 30_000 micro-USD (entirely from $0.05 included)
    const r1 = await meter.reserveTurn({
      userId: owner.userId,
      now: DEC_2026,
      tierOverride: "free",
    });
    expect(r1.unmetered).toBe(false);
    const s1 = await meter.settleTurn({
      reservationId: r1.reservationId,
      model: HOSTED_AI_DEFAULT_MODEL,
      usage: { inputTokens: 100_000, cachedInputTokens: 0, outputTokens: 0 },
      now: DEC_2026 + 1_000,
    });
    expect(s1.costMicroUsd).toBe(30_000);
    expect(s1.includedDeductedMicroUsd).toBe(30_000);
    expect(s1.prepaidDeductedMicroUsd).toBe(0);

    // Turn 2: 100k input + 25k output = 60_000 micro-USD -> 20_000 included + 40_000 prepaid
    const r2 = await meter.reserveTurn({
      userId: owner.userId,
      now: DEC_2026 + 2_000,
      tierOverride: "free",
    });
    const s2 = await meter.settleTurn({
      reservationId: r2.reservationId,
      model: HOSTED_AI_DEFAULT_MODEL,
      usage: {
        inputTokens: 100_000,
        cachedInputTokens: 0,
        outputTokens: 25_000,
      },
      now: DEC_2026 + 3_000,
    });
    expect(s2.costMicroUsd).toBe(60_000);
    expect(s2.includedDeductedMicroUsd).toBe(20_000);
    expect(s2.prepaidDeductedMicroUsd).toBe(40_000);

    // Idempotent settlement replay does not double-deduct
    const s2Replay = await meter.settleTurn({
      reservationId: r2.reservationId,
      model: HOSTED_AI_DEFAULT_MODEL,
      usage: {
        inputTokens: 100_000,
        cachedInputTokens: 0,
        outputTokens: 25_000,
      },
      now: DEC_2026 + 4_000,
    });
    expect(s2Replay.duplicate).toBe(true);
    expect(s2Replay.ledgerId).toBe(s2.ledgerId);

    const decSnap = await meter.getBalance({
      now: DEC_2026 + 5_000,
      tierOverride: "free",
    });
    expect(decSnap.periodKey).toBe("2026-12");
    expect(decSnap.includedRemainingMicroUsd).toBe(0);
    expect(decSnap.prepaidBalanceMicroUsd).toBe(7_460_000);

    // Next billing month (2027-01): included resets to 50_000 (non-rollover),
    // prepaid stays 7_460_000 untouched!
    const janSnap = await meter.getBalance({
      now: JAN_2027,
      tierOverride: "free",
    });
    expect(janSnap.periodKey).toBe("2027-01");
    expect(janSnap.monthlyAllowanceMicroUsd).toBe(50_000);
    expect(janSnap.includedUsedMicroUsd).toBe(0);
    expect(janSnap.includedRemainingMicroUsd).toBe(50_000);
    expect(janSnap.prepaidBalanceMicroUsd).toBe(7_460_000);
    expect(janSnap.availableMicroUsd).toBe(7_510_000);
  });

  it("does not roll over unused included allowance into the next month", async () => {
    const E = hostedEnv({ TIER: "solo" });
    const meter = createHostedAiMeter(E);
    const dec = await meter.getBalance({ now: DEC_2026, tierOverride: "solo" });
    expect(dec.includedRemainingMicroUsd).toBe(1_000_000);

    const jan = await meter.getBalance({ now: JAN_2027, tierOverride: "solo" });
    expect(jan.monthlyAllowanceMicroUsd).toBe(1_000_000);
    expect(jan.includedRemainingMicroUsd).toBe(1_000_000);
    expect(jan.prepaidBalanceMicroUsd).toBe(0);
  });

  it("rejects exhausted balance with 402 hosted_ai_credits_exhausted and never lets concurrent reservations drain negative", async () => {
    const E = hostedEnv({ TIER: "free" });
    const meter = createHostedAiMeter(E, {
      rateLimits: {
        maxConcurrentPerUser: 10,
        maxConcurrentPerWorkspace: 10,
        maxTurnsPerUserPerWindow: 20,
        maxTurnsPerWorkspacePerWindow: 20,
      },
    });

    const attempts = await Promise.allSettled(
      Array.from({ length: 5 }, () =>
        meter.reserveTurn({
          userId: owner.userId,
          estimatedMicroUsd: 25_000,
          now: DEC_2026,
          tierOverride: "free",
        }),
      ),
    );

    const succeeded = attempts.filter((a) => a.status === "fulfilled");
    const failed = attempts.filter((a) => a.status === "rejected");
    expect(succeeded).toHaveLength(2);
    expect(failed).toHaveLength(3);

    const forbidden = /\b(cloudflare|workers ai|d1|r2)\b/i;
    for (const f of failed) {
      expect(f.reason).toBeInstanceOf(ApiError);
      const err = f.reason as ApiError;
      expect(err.code).toBe("hosted_ai_credits_exhausted");
      expect(STATUS_FOR[err.code]).toBe(402);
      expect(err.message).not.toMatch(forbidden);
      expect(err.details).toMatchObject({
        remainingMicroUsd: 0,
        prepaidCredits: 0,
        totalRemainingCredits: 0,
        canTopUp: true,
        canUpgrade: true,
      });
    }

    // Settle both reservations for 30_000 each (60_000 total > 50_000 balance):
    // balance clamps cleanly at 0 (never negative!).
    const [resA, resB] = succeeded.map((s) => s.value);
    const [setA, setB] = await Promise.all([
      meter.settleTurn({
        reservationId: resA.reservationId,
        model: HOSTED_AI_DEFAULT_MODEL,
        usage: { inputTokens: 100_000, outputTokens: 0 },
        now: DEC_2026 + 500,
      }),
      meter.settleTurn({
        reservationId: resB.reservationId,
        model: HOSTED_AI_DEFAULT_MODEL,
        usage: { inputTokens: 100_000, outputTokens: 0 },
        now: DEC_2026 + 500,
      }),
    ]);

    expect(setA.chargedMicroUsd + setB.chargedMicroUsd).toBe(50_000);
    expect(setA.shortfallMicroUsd + setB.shortfallMicroUsd).toBe(10_000);

    const after = await meter.getBalance({
      now: DEC_2026 + 1_000,
      tierOverride: "free",
    });
    expect(after.includedUsedMicroUsd).toBe(50_000);
    expect(after.includedRemainingMicroUsd).toBe(0);
    expect(after.includedRemainingCredits).toBe(0);
    expect(after.prepaidBalanceMicroUsd).toBe(0);
    expect(after.availableMicroUsd).toBe(0);
    expect(after.totalRemainingCredits).toBe(0);

    // Post-settlement exhaustion reports 0 includedRemainingCredits and 0 totalRemainingCredits
    await expect(
      meter.reserveTurn({
        userId: owner.userId,
        now: DEC_2026 + 2_000,
        tierOverride: "free",
      }),
    ).rejects.toMatchObject({
      code: "hosted_ai_credits_exhausted",
      details: {
        remainingMicroUsd: 0,
        includedRemainingCredits: 0,
        prepaidCredits: 0,
        totalRemainingCredits: 0,
      },
    });
  });

  it("releases cancelled reservations and expires stale reservations without sleeps", async () => {
    const E = hostedEnv({ TIER: "free" });
    const meter = createHostedAiMeter(E, {
      rateLimits: { reservationTtlMs: 30_000 },
    });

    const r1 = await meter.reserveTurn({
      userId: owner.userId,
      estimatedMicroUsd: 50_000,
      now: DEC_2026,
      tierOverride: "free",
    });
    expect(
      (await meter.getBalance({ now: DEC_2026, tierOverride: "free" }))
        .availableMicroUsd,
    ).toBe(0);

    const rel = await meter.releaseTurn(r1.reservationId, DEC_2026 + 1_000);
    expect(rel.released).toBe(true);
    expect(
      (
        await meter.getBalance({
          now: DEC_2026 + 1_000,
          tierOverride: "free",
        })
      ).availableMicroUsd,
    ).toBe(50_000);
    expect(r1.expiresAt).toBe(DEC_2026 + 30_000);

    // Default TTL stays 180s for short/sync turns; per-turn ttlMs clamps to 1s..660s (#5427).
    const defaultMeter = createHostedAiMeter(E);
    const d1 = await defaultMeter.reserveTurn({
      userId: owner.userId,
      estimatedMicroUsd: 1_000,
      now: DEC_2026 + 2_000,
      tierOverride: "free",
    });
    expect(d1.expiresAt).toBe(DEC_2026 + 2_000 + 180_000);
    const d2 = await defaultMeter.reserveTurn({
      userId: owner.userId,
      estimatedMicroUsd: 1_000,
      now: DEC_2026 + 2_000,
      ttlMs: 660_000,
      tierOverride: "free",
    });
    expect(d2.expiresAt).toBe(DEC_2026 + 2_000 + 660_000);
    const d3 = await defaultMeter.reserveTurn({
      userId: owner.userId,
      estimatedMicroUsd: 1_000,
      now: DEC_2026 + 2_000,
      ttlMs: 9_999_999,
      tierOverride: "free",
    });
    expect(d3.expiresAt).toBe(DEC_2026 + 2_000 + 660_000);
    await defaultMeter.releaseTurn(d1.reservationId, DEC_2026 + 3_000);
    await defaultMeter.releaseTurn(d2.reservationId, DEC_2026 + 3_000);
    await defaultMeter.releaseTurn(d3.reservationId, DEC_2026 + 3_000);
    const dLow = await defaultMeter.reserveTurn({
      userId: owner.userId,
      estimatedMicroUsd: 1_000,
      now: DEC_2026 + 2_000,
      ttlMs: 5,
      tierOverride: "free",
    });
    expect(dLow.expiresAt).toBe(DEC_2026 + 2_000 + 1_000);
    await defaultMeter.releaseTurn(dLow.reservationId, DEC_2026 + 3_000);

    await meter.reserveTurn({
      userId: owner.userId,
      estimatedMicroUsd: 50_000,
      now: DEC_2026 + 2_000,
      tierOverride: "free",
    });
    const r3 = await meter.reserveTurn({
      userId: owner.userId,
      estimatedMicroUsd: 5_000,
      now: DEC_2026 + 35_000,
      tierOverride: "free",
    });
    expect(r3.reservationId).toBeTruthy();
  });

  it("enforces per-user and per-workspace concurrency and burst rate limits", async () => {
    const E = hostedEnv({ TIER: "business" });
    const meter = createHostedAiMeter(E, {
      rateLimits: {
        maxConcurrentPerUser: 1,
        maxConcurrentPerWorkspace: 2,
        maxTurnsPerUserPerWindow: 2,
        maxTurnsPerWorkspacePerWindow: 3,
        windowMs: 60_000,
      },
    });

    const u1r1 = await meter.reserveTurn({
      userId: owner.userId,
      now: DEC_2026,
      tierOverride: "business",
    });
    await expect(
      meter.reserveTurn({
        userId: owner.userId,
        now: DEC_2026 + 100,
        tierOverride: "business",
      }),
    ).rejects.toMatchObject({
      code: "rate_limited",
      details: { scope: "user", reason: "concurrent_limit" },
    });

    const u2r1 = await meter.reserveTurn({
      userId: admin.userId,
      now: DEC_2026 + 200,
      tierOverride: "business",
    });
    await expect(
      meter.reserveTurn({
        userId: member.userId,
        now: DEC_2026 + 300,
        tierOverride: "business",
      }),
    ).rejects.toMatchObject({
      code: "rate_limited",
      details: { scope: "workspace", reason: "concurrent_limit" },
    });

    await meter.releaseTurn(u1r1.reservationId, DEC_2026 + 400);
    await meter.releaseTurn(u2r1.reservationId, DEC_2026 + 400);
    const u1r2 = await meter.reserveTurn({
      userId: owner.userId,
      now: DEC_2026 + 500,
      tierOverride: "business",
    });
    await meter.releaseTurn(u1r2.reservationId, DEC_2026 + 600);

    await expect(
      meter.reserveTurn({
        userId: owner.userId,
        now: DEC_2026 + 700,
        tierOverride: "business",
      }),
    ).rejects.toMatchObject({
      code: "rate_limited",
      details: { scope: "user", reason: "burst_limit" },
    });

    const afterWindow = await meter.reserveTurn({
      userId: owner.userId,
      now: DEC_2026 + 61_000,
      tierOverride: "business",
    });
    expect(afterWindow.reservationId).toBeTruthy();
  });

  it("bypasses metering completely on self-hosted installs (HOSTED unset)", async () => {
    const E = selfHostedEnv();
    const meter = createHostedAiMeter(E);
    expect(meter.isMetered()).toBe(false);

    const res = await meter.reserveTurn({
      userId: owner.userId,
      now: DEC_2026,
    });
    expect(res.unmetered).toBe(true);
    expect(res.reservationId).toBeNull();

    const settled = await meter.settleTurn({
      reservationId: res.reservationId,
      model: HOSTED_AI_DEFAULT_MODEL,
      usage: { inputTokens: 100_000, outputTokens: 50_000 },
      now: DEC_2026 + 100,
    });
    expect(settled.unmetered).toBe(true);
    expect(settled.chargedMicroUsd).toBe(0);

    const ledgerCount = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM ai_credit_ledger",
    ).first<{ n: number }>();
    expect(ledgerCount?.n).toBe(0);
  });

  it("meters slow TTL-expired reservations on settleTurn, rejects released reservations, and fails closed on empty reservationId on hosted", async () => {
    const E = hostedEnv({ TIER: "solo" });
    const meter = createHostedAiMeter(E, {
      rateLimits: { reservationTtlMs: 30_000 },
    });

    // Empty or null reservationId on hosted MUST fail closed (400 bad_request), never bypass
    await expect(
      meter.settleTurn({
        reservationId: null,
        model: HOSTED_AI_DEFAULT_MODEL,
        usage: { inputTokens: 10_000, outputTokens: 2_000 },
        now: DEC_2026,
      }),
    ).rejects.toMatchObject({ code: "bad_request" });
    await expect(
      meter.settleTurn({
        reservationId: "   ",
        model: HOSTED_AI_DEFAULT_MODEL,
        usage: { inputTokens: 10_000, outputTokens: 2_000 },
        now: DEC_2026,
      }),
    ).rejects.toMatchObject({ code: "bad_request" });

    // Start slow turn and let its reservation expire past TTL
    const slow = await meter.reserveTurn({
      userId: owner.userId,
      estimatedMicroUsd: 10_000,
      now: DEC_2026,
      tierOverride: "solo",
    });
    // Trigger sweep by reserving another turn after TTL
    const next = await meter.reserveTurn({
      userId: admin.userId,
      estimatedMicroUsd: 5_000,
      now: DEC_2026 + 35_000,
      tierOverride: "solo",
    });
    const slowRow = await env.DB.prepare(
      "SELECT state FROM ai_credit_reservations WHERE id = ?1",
    )
      .bind(slow.reservationId)
      .first<{ state: string }>();
    expect(slowRow?.state).toBe("expired");

    // Slow turn finishes and settles: MUST still deduct usage and mark settled!
    const settledSlow = await meter.settleTurn({
      reservationId: slow.reservationId,
      model: HOSTED_AI_DEFAULT_MODEL,
      usage: { inputTokens: 100_000, outputTokens: 0 }, // 30_000 micro-USD
      now: DEC_2026 + 36_000,
    });
    expect(settledSlow.duplicate).toBe(false);
    expect(settledSlow.chargedMicroUsd).toBe(30_000);
    expect(settledSlow.includedDeductedMicroUsd).toBe(30_000);

    // Replaying settleTurn on the now-settled reservation is idempotent
    const replaySlow = await meter.settleTurn({
      reservationId: slow.reservationId,
      model: HOSTED_AI_DEFAULT_MODEL,
      usage: { inputTokens: 100_000, outputTokens: 0 },
      now: DEC_2026 + 37_000,
    });
    expect(replaySlow.duplicate).toBe(true);
    expect(replaySlow.ledgerId).toBe(settledSlow.ledgerId);

    // Released reservations are still refused on settleTurn (409 conflict)
    await meter.releaseTurn(next.reservationId, DEC_2026 + 38_000);
    await expect(
      meter.settleTurn({
        reservationId: next.reservationId,
        model: HOSTED_AI_DEFAULT_MODEL,
        usage: { inputTokens: 10_000, outputTokens: 0 },
        now: DEC_2026 + 39_000,
      }),
    ).rejects.toMatchObject({ code: "conflict" });
  });

  it("grants 0 paid-tier monthly allowance on lapsed/suspended/payment_failed/solo_unpaid/trial_ended plans and refuses reserveTurn when suspended", async () => {
    const E = hostedEnv({ TIER: "team" });
    const meter = createHostedAiMeter(E);

    // 1. Suspended Team plan: 0 monthly allowance, and reserveTurn refused even WITH prepaid credits!
    await creditPrepaidTopUp(E, {
      packUsd: 10,
      idempotencyKey: "billing:session:cs_suspended_prepaid",
      now: DEC_2026,
    });
    await cachePlan(
      {
        tier: "team",
        status: "suspended",
        trialEndsAt: null,
        graceUntil: null,
        version: 1,
      },
      DEC_2026,
      E,
    );
    const suspSnap = await meter.getBalance({ now: DEC_2026 });
    expect(suspSnap.monthlyAllowanceMicroUsd).toBe(0);
    expect(suspSnap.includedCredits).toBe(0);
    await expect(
      meter.reserveTurn({ userId: owner.userId, now: DEC_2026 }),
    ).rejects.toMatchObject({
      code: "plan_read_only",
      details: { reason: "suspended" },
    });

    // 2. Lapsed Team plan: 0 monthly allowance, prepaid balance remains usable
    await cachePlan(
      {
        tier: "team",
        status: "lapsed",
        trialEndsAt: null,
        graceUntil: null,
        version: 2,
      },
      DEC_2026 + 1_000,
      E,
    );
    const lapsedSnap = await meter.getBalance({ now: DEC_2026 + 1_000 });
    expect(lapsedSnap.monthlyAllowanceMicroUsd).toBe(0);
    expect(lapsedSnap.includedRemainingMicroUsd).toBe(0);
    expect(lapsedSnap.prepaidBalanceMicroUsd).toBe(7_500_000);
    const lapsedRes = await meter.reserveTurn({
      userId: owner.userId,
      now: DEC_2026 + 1_000,
    });
    await meter.releaseTurn(lapsedRes.reservationId, DEC_2026 + 1_100);

    // 3. past_due past graceUntil (payment_failed) -> 0 monthly allowance
    await cachePlan(
      {
        tier: "business",
        status: "past_due",
        trialEndsAt: null,
        graceUntil: DEC_2026,
        version: 3,
      },
      DEC_2026 + 2_000,
      E,
    );
    expect(
      (await meter.getBalance({ now: DEC_2026 + 2_000 }))
        .monthlyAllowanceMicroUsd,
    ).toBe(0);

    // 4. Lapsed Solo (solo_unpaid) -> 0 monthly allowance
    await cachePlan(
      {
        tier: "solo",
        status: "lapsed",
        trialEndsAt: null,
        graceUntil: null,
        version: 4,
      },
      DEC_2026 + 3_000,
      E,
    );
    expect(
      (await meter.getBalance({ now: DEC_2026 + 3_000 }))
        .monthlyAllowanceMicroUsd,
    ).toBe(0);

    // 5. Trial ended (trialEndsAt: null) -> 0 monthly allowance
    await cachePlan(
      {
        tier: "trial",
        status: "active",
        trialEndsAt: null,
        graceUntil: null,
        version: 5,
      },
      DEC_2026 + 4_000,
      E,
    );
    expect(
      (await meter.getBalance({ now: DEC_2026 + 4_000 }))
        .monthlyAllowanceMicroUsd,
    ).toBe(0);

    // 6. Returning to active Solo restores the 200-credit ($1.00) monthly allowance
    await cachePlan(
      {
        tier: "solo",
        status: "active",
        trialEndsAt: null,
        graceUntil: null,
        version: 6,
      },
      DEC_2026 + 5_000,
      E,
    );
    const restored = await meter.getBalance({ now: DEC_2026 + 5_000 });
    expect(restored.monthlyAllowanceMicroUsd).toBe(1_000_000);
    expect(restored.includedCredits).toBe(200);
  });

  it("enforces default $0-overage hard spend cap on all paid tiers (solo, team, business)", async () => {
    const E = hostedEnv();
    const meter = createHostedAiMeter(E);
    for (const tier of ["solo", "team", "business"] as const) {
      await clearAiCredits();
      const snap = await meter.getBalance({
        now: DEC_2026,
        tierOverride: tier,
      });
      expect(snap.autoReload.enabled).toBe(false);
      expect(snap.prepaidBalanceMicroUsd).toBe(0);

      // Exhaust the exact monthly included allowance
      await env.DB.prepare(
        "UPDATE ai_credit_allowances SET used_micro_usd = granted_micro_usd WHERE scope_id = 'workspace'",
      ).run();

      // Next turn fails closed with 402 hosted_ai_credits_exhausted ($0 overage)
      await expect(
        meter.reserveTurn({
          userId: owner.userId,
          now: DEC_2026 + 1_000,
          tierOverride: tier,
        }),
      ).rejects.toMatchObject({ code: "hosted_ai_credits_exhausted" });
    }
  });
});

describe("feature flag fail-closed, authz, and BillingGate prepaid top-ups & auto-reload", () => {
  it("returns 404 on all AI credit endpoints when agents.hosted_ai flag is OFF", async () => {
    const offEnv = hostedEnv({ FLAG_OVERRIDES: undefined });
    const g = realAiBillingGate();

    expect(
      (await send(g.props, R.billingAiCredits, owner.cookie, { e: offEnv }))
        .status,
    ).toBe(404);
    expect(
      (
        await send(g.props, R.billingAiCreditsCheckout, owner.cookie, {
          method: "POST",
          body: { packUsd: 10 },
          e: offEnv,
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await send(g.props, R.billingAiCreditsSync, owner.cookie, {
          method: "POST",
          body: {},
          e: offEnv,
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await send(g.props, R.billingAiCreditsAutoReload, owner.cookie, {
          method: "PATCH",
          body: { enabled: false },
          e: offEnv,
        })
      ).status,
    ).toBe(404);
  });

  it("hides AI credit billing endpoints on self-hosted installs even with flag ON", async () => {
    const self = selfHostedEnv();
    const g = realAiBillingGate();

    expect(
      (await send(g.props, R.billingAiCredits, owner.cookie, { e: self }))
        .status,
    ).toBe(404);
    expect(
      (
        await send(g.props, R.billingAiCreditsCheckout, owner.cookie, {
          method: "POST",
          body: { packUsd: 10 },
          e: self,
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await send(g.props, R.billingAiCreditsSync, owner.cookie, {
          method: "POST",
          body: {},
          e: self,
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await send(g.props, R.billingAiCreditsAutoReload, owner.cookie, {
          method: "PATCH",
          body: { enabled: false },
          e: self,
        })
      ).status,
    ).toBe(404);
  });

  it("enforces owner/admin interactive session authz (including under plan cap) and refuses members and PATs", async () => {
    const E = hostedEnv({ TIER: "solo" });
    const g = realAiBillingGate();
    await cachePlan(
      {
        tier: "solo",
        status: "active",
        trialEndsAt: null,
        graceUntil: null,
        version: 1,
      },
      DEC_2026,
      E,
    );

    const ownerRes = await send(g.props, R.billingAiCredits, owner.cookie, {
      e: E,
    });
    expect(ownerRes.status).toBe(200);
    const view = AiCreditsViewSchema.parse(await ownerRes.json());
    expect(view.planTier).toBe("solo");
    expect(view.monthlyAllowanceMicroUsd).toBe(1_000_000);
    expect(view.prepaidBalanceMicroUsd).toBe(0);
    expect(view.includedCredits).toBe(200);
    expect(view.includedRemainingCredits).toBe(200);
    expect(view.prepaidCredits).toBe(0);
    expect(view.totalRemainingCredits).toBe(200);
    expect(view.modelCreditWeights).toEqual({
      deepseek: 1,
      luna: 1,
      terra: 4,
      sonnet: 8,
    });
    expect(view.packs.map((p) => p.packCredits)).toEqual([1_500, 4_000]);

    const adminRes = await send(g.props, R.billingAiCredits, admin.cookie, {
      e: E,
    });
    expect(adminRes.status).toBe(200);

    expect(
      (await send(g.props, R.billingAiCredits, member.cookie, { e: E })).status,
    ).toBe(404);
    expect(
      (await send(g.props, R.billingAiCredits, ownerPat, { e: E })).status,
    ).toBe(404);
    expect(
      (await send(g.props, R.billingAiCredits, null, { e: E })).status,
    ).toBe(401);
  });

  it("routes $10 and $24 prepaid top-up checkout through real BillingGate with appHost and fails closed on 404/unavailable", async () => {
    expect(BILLING_GATE_ROUTES.GET).toContain("/ai/topups");
    expect(BILLING_GATE_ROUTES.POST).toContain("/ai/topup-checkout");
    expect(BILLING_GATE_ROUTES.POST).toContain("/ai/auto-reload");

    const E = hostedEnv();
    const g = realAiBillingGate();

    // No BillingGate bound -> fail closed 503 billing_unavailable
    const noGate = await send({}, R.billingAiCreditsCheckout, owner.cookie, {
      method: "POST",
      body: { packUsd: 10 },
      e: E,
    });
    expect(noGate.status).toBe(503);

    // Invalid (retired $5) pack -> 400 bad_request
    const badPack = await send(
      g.props,
      R.billingAiCreditsCheckout,
      owner.cookie,
      {
        method: "POST",
        body: { packUsd: 5 },
        e: E,
      },
    );
    expect(badPack.status).toBe(400);

    // Billing returns 404 (not yet deployed on oa-<p>-billing) -> fail closed 503
    g.state.notFoundRoutes.add("/ai/topup-checkout");
    const unready = await send(
      g.props,
      R.billingAiCreditsCheckout,
      owner.cookie,
      {
        method: "POST",
        body: { packUsd: 10 },
        e: E,
      },
    );
    expect(unready.status).toBe(503);
    g.state.notFoundRoutes.delete("/ai/topup-checkout");

    // $10 and $24 checkout pass real BillingGate with x-oa-gate-install + x-oa-gate-app-host
    const res10 = await send(
      g.props,
      R.billingAiCreditsCheckout,
      owner.cookie,
      {
        method: "POST",
        body: { packUsd: 10 },
        e: E,
      },
    );
    expect(res10.status).toBe(200);
    expect(await res10.json()).toEqual({
      url: "https://checkout.stripe.com/c/pay/cs_gate_pack_10",
      sessionId: "cs_gate_pack_10",
      packUsd: 10,
      creditMicroUsd: 7_500_000,
      packCredits: 1_500,
    });

    const res24 = await send(
      g.props,
      R.billingAiCreditsCheckout,
      owner.cookie,
      {
        method: "POST",
        body: { packUsd: 24 },
        e: E,
      },
    );
    expect(res24.status).toBe(200);
    expect(await res24.json()).toEqual({
      url: "https://checkout.stripe.com/c/pay/cs_gate_pack_24",
      sessionId: "cs_gate_pack_24",
      packUsd: 24,
      creditMicroUsd: 20_000_000,
      packCredits: 4_000,
    });

    const checkoutCalls = g.state.calls.filter(
      (c) => c.path === "/ai/topup-checkout" && c.status === 200,
    );
    expect(checkoutCalls).toHaveLength(2);
    expect(checkoutCalls[0]?.installHeader).toBe(INSTALL);
    expect(checkoutCalls[0]?.appHostHeader).toBe(APP_HOST);
    expect(checkoutCalls[0]?.body).toMatchObject({
      install: INSTALL,
      packUsd: 10,
      amountCents: 1000,
      creditMicroUsd: 7_500_000,
    });
    expect(checkoutCalls[1]?.body).toMatchObject({
      install: INSTALL,
      packUsd: 24,
      amountCents: 2400,
      creditMicroUsd: 20_000_000,
    });
  });

  it("idempotently syncs confirmed $10 and $24 top-up grants from BillingGate GET /ai/topups without double-crediting and fails closed on 404/down", async () => {
    const E = hostedEnv();
    const g = realAiBillingGate();

    // Fail closed on explicit sync when BillingGate returns 404 or is down
    g.state.notFoundRoutes.add("/ai/topups");
    const sync404 = await send(g.props, R.billingAiCreditsSync, owner.cookie, {
      method: "POST",
      body: {},
      e: E,
    });
    expect(sync404.status).toBe(503);

    // Read path GET /api/v1/billing/ai-credits degrades gracefully to local balance
    const viewDuring404 = await send(
      g.props,
      R.billingAiCredits,
      owner.cookie,
      {
        e: E,
      },
    );
    expect(viewDuring404.status).toBe(200);
    g.state.notFoundRoutes.delete("/ai/topups");

    // Billing confirms a $10 pack (7.5M micro-USD) and a $24 pack (20M micro-USD)
    g.state.grants = [
      {
        grantId: "gr_10_1",
        packUsd: 10,
        creditMicroUsd: 7_500_000,
        sessionId: "cs_confirmed_10_1",
        eventId: "evt_confirmed_10_1",
        userId: owner.userId,
        createdAt: DEC_2026,
      },
      {
        grantId: "gr_24_1",
        packUsd: 24,
        creditMicroUsd: 20_000_000,
        sessionId: "cs_confirmed_24_1",
        eventId: "evt_confirmed_24_1",
        userId: owner.userId,
        createdAt: DEC_2026 + 1_000,
      },
    ];

    const firstSync = await send(
      g.props,
      R.billingAiCreditsSync,
      owner.cookie,
      {
        method: "POST",
        body: {},
        e: E,
      },
    );
    expect(firstSync.status).toBe(200);
    expect(AiCreditsSyncResponseSchema.parse(await firstSync.json())).toEqual({
      synced: true,
      appliedCount: 2,
      duplicateCount: 0,
      creditedMicroUsd: 27_500_000,
      prepaidBalanceMicroUsd: 27_500_000,
    });

    // Replaying sync (even with a different grantId referencing the same sessionId) NEVER double-credits!
    g.state.grants.push({
      grantId: "gr_10_duplicate_event",
      packUsd: 10,
      creditMicroUsd: 7_500_000,
      sessionId: "cs_confirmed_10_1",
      eventId: "evt_confirmed_10_replay",
      userId: owner.userId,
      createdAt: DEC_2026 + 2_000,
    });
    const replaySync = await send(
      g.props,
      R.billingAiCreditsSync,
      owner.cookie,
      {
        method: "POST",
        body: {},
        e: E,
      },
    );
    expect(replaySync.status).toBe(200);
    expect(AiCreditsSyncResponseSchema.parse(await replaySync.json())).toEqual({
      synced: true,
      appliedCount: 0,
      duplicateCount: 3,
      creditedMicroUsd: 0,
      prepaidBalanceMicroUsd: 27_500_000,
    });

    // Mismatched creditMicroUsd vs packUsd is rejected/ignored (never over-credits)
    const badGrant = await ingestConfirmedAiTopups(
      E,
      [
        {
          grantId: "gr_tampered",
          packUsd: 10,
          creditMicroUsd: 10_000_000,
        },
      ],
      { now: DEC_2026 + 3_000 },
    );
    expect(badGrant.appliedCount).toBe(0);
    expect(badGrant.prepaidBalanceMicroUsd).toBe(27_500_000);
  });

  it("accepts mixed grandfathered legacy ($5/$20) and Offer v2 ($10/$24) confirmed grants in one GET /ai/topups sync while checkout stays $10/$24 only", async () => {
    const E = hostedEnv();
    const g = realAiBillingGate();

    // Checkout still rejects retired $5 and $20 packs
    for (const retired of [5, 20]) {
      const res = await send(
        g.props,
        R.billingAiCreditsCheckout,
        owner.cookie,
        {
          method: "POST",
          body: { packUsd: retired },
          e: E,
        },
      );
      expect(res.status).toBe(400);
    }

    // Confirmed grant sync accepts legacy $5/$20 alongside Offer v2 $10/$24
    g.state.grants = [
      {
        grantId: "gr_legacy_5",
        packUsd: 5,
        creditMicroUsd: 5_000_000,
        sessionId: "cs_legacy_5",
        userId: owner.userId,
        createdAt: DEC_2026,
      },
      {
        grantId: "gr_legacy_20",
        packUsd: 20,
        creditMicroUsd: 20_000_000,
        sessionId: "cs_legacy_20",
        userId: owner.userId,
        createdAt: DEC_2026 + 1_000,
      },
      {
        grantId: "gr_v2_10",
        packUsd: 10,
        creditMicroUsd: 7_500_000,
        sessionId: "cs_v2_10",
        userId: owner.userId,
        createdAt: DEC_2026 + 2_000,
      },
      {
        grantId: "gr_v2_24",
        packUsd: 24,
        creditMicroUsd: 20_000_000,
        sessionId: "cs_v2_24",
        userId: owner.userId,
        createdAt: DEC_2026 + 3_000,
      },
    ];
    const mixedSync = await send(
      g.props,
      R.billingAiCreditsSync,
      owner.cookie,
      {
        method: "POST",
        body: {},
        e: E,
      },
    );
    expect(mixedSync.status).toBe(200);
    expect(AiCreditsSyncResponseSchema.parse(await mixedSync.json())).toEqual({
      synced: true,
      appliedCount: 4,
      duplicateCount: 0,
      creditedMicroUsd: 52_500_000,
      prepaidBalanceMicroUsd: 52_500_000,
    });
  });

  it("syncs auto-reload preferences through BillingGate, enforces mandatory monthly purchase cap in billed USD, and fails closed on 404/unavailable", async () => {
    const E = hostedEnv();
    const g = realAiBillingGate();

    // Enabling without monthlyCapMicroUsd -> 400
    const noCap = await send(
      g.props,
      R.billingAiCreditsAutoReload,
      owner.cookie,
      {
        method: "PATCH",
        body: { enabled: true, packUsd: 10, thresholdMicroUsd: 1_000_000 },
        e: E,
      },
    );
    expect(noCap.status).toBe(400);

    // Cap smaller than pack ($20 cap for $24 pack) -> 400
    const smallCap = await send(
      g.props,
      R.billingAiCreditsAutoReload,
      owner.cookie,
      {
        method: "PATCH",
        body: {
          enabled: true,
          packUsd: 24,
          thresholdMicroUsd: 1_000_000,
          monthlyCapMicroUsd: 20_000_000,
        },
        e: E,
      },
    );
    expect(smallCap.status).toBe(400);

    // BillingGate returns 404 -> fails closed 503 and does NOT persist locally
    g.state.notFoundRoutes.add("/ai/auto-reload");
    const gate404 = await send(
      g.props,
      R.billingAiCreditsAutoReload,
      owner.cookie,
      {
        method: "PATCH",
        body: {
          enabled: true,
          packUsd: 10,
          thresholdMicroUsd: 1_000_000,
          monthlyCapMicroUsd: 24_000_000,
        },
        e: E,
      },
    );
    expect(gate404.status).toBe(503);
    g.state.notFoundRoutes.delete("/ai/auto-reload");

    // Valid config syncs to BillingGate POST /ai/auto-reload and persists locally
    const okCfg = await send(
      g.props,
      R.billingAiCreditsAutoReload,
      owner.cookie,
      {
        method: "PATCH",
        body: {
          enabled: true,
          packUsd: 10,
          thresholdMicroUsd: 1_000_000,
          monthlyCapMicroUsd: 24_000_000,
        },
        e: E,
      },
    );
    expect(okCfg.status).toBe(200);
    expect(await okCfg.json()).toEqual({
      enabled: true,
      thresholdMicroUsd: 1_000_000,
      packUsd: 10,
      monthlyCapMicroUsd: 24_000_000,
      monthlySpentMicroUsd: 0,
      monthlyPeriodKey: "2026-12",
    });
    expect(g.state.lastAutoReload).toMatchObject({
      install: INSTALL,
      enabled: true,
      packUsd: 10,
      thresholdMicroUsd: 1_000_000,
      monthlyCapMicroUsd: 24_000_000,
    });

    // Two $10 auto-reloads succeed ($20 billed <= $24 cap, 15M creditMicroUsd granted)
    const ar1 = await creditPrepaidTopUp(E, {
      packUsd: 10,
      kind: "auto_reload",
      idempotencyKey: "billing:grant:ar_1",
      now: DEC_2026,
    });
    expect(ar1.credited).toBe(true);
    const ar2 = await creditPrepaidTopUp(E, {
      packUsd: 10,
      kind: "auto_reload",
      idempotencyKey: "billing:grant:ar_2",
      now: DEC_2026 + 1_000,
    });
    expect(ar2.credited).toBe(true);
    expect(ar2.prepaidBalanceMicroUsd).toBe(15_000_000);

    // Third $10 auto-reload in the same month is REFUSED ($30 billed > $24 cap,
    // even though credit value 22.5M < 24M!)
    await expect(
      creditPrepaidTopUp(E, {
        packUsd: 10,
        kind: "auto_reload",
        idempotencyKey: "billing:grant:ar_3",
        now: DEC_2026 + 2_000,
      }),
    ).rejects.toMatchObject({
      code: "conflict",
      details: { reason: "auto_reload_cap_reached" },
    });

    const rec = evaluateAutoReload({
      prepaidBalanceMicroUsd: 500_000,
      autoReload: {
        enabled: true,
        thresholdMicroUsd: 1_000_000,
        packUsd: 10,
        monthlyCapMicroUsd: 24_000_000,
        monthlySpentMicroUsd: 20_000_000,
        monthlyPeriodKey: "2026-12",
      },
    });
    expect(rec.shouldReload).toBe(false);
    expect(rec.reason).toBe("monthly_cap_reached");
    expect(rec.creditMicroUsd).toBe(7_500_000);

    // Next UTC month (2027-01): monthly cap resets and auto-reload works again
    const arJan = await creditPrepaidTopUp(E, {
      packUsd: 10,
      kind: "auto_reload",
      idempotencyKey: "billing:grant:ar_jan_1",
      now: JAN_2027,
    });
    expect(arJan.credited).toBe(true);
    expect(arJan.prepaidBalanceMicroUsd).toBe(22_500_000);

    // Disabling auto-reload blocks further initiated auto-reloads
    await updateAutoReloadConfig(
      E,
      { enabled: false },
      { now: JAN_2027 + 1_000 },
    );
    await expect(
      creditPrepaidTopUp(E, {
        packUsd: 10,
        kind: "auto_reload",
        idempotencyKey: "billing:grant:ar_jan_2",
        now: JAN_2027 + 2_000,
      }),
    ).rejects.toMatchObject({
      code: "conflict",
      details: { reason: "auto_reload_disabled" },
    });

    // Confirmed paid auto-reload + top-up grants from trusted BillingGate GET /ai/topups
    // STILL ingest idempotently without aborting sync (even while local auto-reload is off
    // or a backdated Dec grant arrives after Jan), and NEVER roll auto_reload_month backwards!
    g.state.grants = [
      {
        grantId: "gr_paid_ar_backdated_dec",
        packUsd: 10,
        creditMicroUsd: 7_500_000,
        kind: "auto_reload",
        sessionId: "cs_paid_ar_dec_backdated",
        createdAt: DEC_2026 + 5_000,
      },
      {
        grantId: "gr_paid_topup_after_ar",
        packUsd: 10,
        creditMicroUsd: 7_500_000,
        kind: "prepaid_topup",
        sessionId: "cs_paid_topup_after_ar",
        createdAt: JAN_2027 + 3_000,
      },
    ];
    const syncAfterDisable = await send(
      g.props,
      R.billingAiCreditsSync,
      owner.cookie,
      {
        method: "POST",
        body: {},
        e: E,
      },
    );
    expect(syncAfterDisable.status).toBe(200);
    expect(
      AiCreditsSyncResponseSchema.parse(await syncAfterDisable.json()),
    ).toEqual({
      synced: true,
      appliedCount: 2,
      duplicateCount: 0,
      creditedMicroUsd: 15_000_000,
      prepaidBalanceMicroUsd: 37_500_000,
    });

    // auto_reload_month MUST NOT have rolled backwards to 2026-12!
    const accRow = await env.DB.prepare(
      "SELECT auto_reload_month, auto_reload_month_spent_micro_usd FROM ai_credit_accounts WHERE scope_id = 'workspace'",
    ).first<{
      auto_reload_month: string | null;
      auto_reload_month_spent_micro_usd: number;
    }>();
    expect(accRow?.auto_reload_month).toBe("2027-01");
    expect(accRow?.auto_reload_month_spent_micro_usd).toBe(10_000_000);

    // Re-enabling auto-reload in Jan with $24 cap still sees the $10 already spent in Jan from ledger
    // (cannot bypass monthly cap by interleaving a backdated Dec grant!).
    await updateAutoReloadConfig(
      E,
      { enabled: true, packUsd: 10, monthlyCapMicroUsd: 24_000_000 },
      { now: JAN_2027 + 4_000 },
    );
    const arJan2 = await creditPrepaidTopUp(E, {
      packUsd: 10,
      kind: "auto_reload",
      idempotencyKey: "billing:grant:ar_jan_cap_2",
      now: JAN_2027 + 5_000,
    });
    expect(arJan2.credited).toBe(true);
    await expect(
      creditPrepaidTopUp(E, {
        packUsd: 10,
        kind: "auto_reload",
        idempotencyKey: "billing:grant:ar_jan_cap_3",
        now: JAN_2027 + 6_000,
      }),
    ).rejects.toMatchObject({
      code: "conflict",
      details: { reason: "auto_reload_cap_reached" },
    });
  });

  it.each([
    { legacyPack: 5 as const, reconsentPack: 10 as const, label: "$5" },
    { legacyPack: 20 as const, reconsentPack: 24 as const, label: "$20" },
  ])(
    "fails closed on legacy $label auto-reload rows without silently remapping to ten dollars (#5420)",
    async ({ legacyPack, reconsentPack }) => {
      const E = hostedEnv();
      const g = realAiBillingGate();

      // Seed a pre-Offer-v2 enabled auto-reload row directly in D1 (preserved by 0125).
      await env.DB.prepare(
        `INSERT INTO ai_credit_accounts (
          scope_id, prepaid_balance_micro_usd,
          auto_reload_enabled, auto_reload_threshold_micro_usd,
          auto_reload_pack_usd, auto_reload_monthly_cap_micro_usd,
          auto_reload_month, auto_reload_month_spent_micro_usd, updated_at
        ) VALUES ('workspace', 200000, 1, 1000000, ?1, 24000000, '2026-12', 0, ?2)`,
      )
        .bind(legacyPack, DEC_2026)
        .run();

      // (a) Read path surfaces legacy row as paused/requiring pack selection, NEVER $10 enabled.
      const readRes = await send(g.props, R.billingAiCredits, owner.cookie, {
        e: E,
      });
      expect(readRes.status).toBe(200);
      const readView = AiCreditsViewSchema.parse(await readRes.json());
      expect(readView.autoReload).toEqual({
        enabled: false,
        thresholdMicroUsd: 1_000_000,
        packUsd: legacyPack,
        monthlyCapMicroUsd: 24_000_000,
        monthlySpentMicroUsd: 0,
        monthlyPeriodKey: "2026-12",
        requiresPackSelection: true,
      });

      // (b) Trigger / settlement path fails closed and never charges a remapped $10 pack.
      const recFromView = evaluateAutoReload({
        prepaidBalanceMicroUsd: 200_000,
        autoReload: readView.autoReload,
      });
      expect(recFromView).toMatchObject({
        shouldReload: false,
        packUsd: legacyPack,
        creditMicroUsd: 0,
        reason: "legacy_pack_requires_reconsent",
      });
      const recDirectEnabled = evaluateAutoReload({
        prepaidBalanceMicroUsd: 200_000,
        autoReload: {
          ...readView.autoReload,
          enabled: true,
        },
      });
      expect(recDirectEnabled).toMatchObject({
        shouldReload: false,
        packUsd: legacyPack,
        creditMicroUsd: 0,
        reason: "legacy_pack_requires_reconsent",
      });

      const meter = createHostedAiMeter(E);
      const reservation = await meter.reserveTurn({
        userId: owner.userId,
        model: HOSTED_AI_DEFAULT_MODEL,
        now: DEC_2026 + 1_000,
      });
      const settlement = await meter.settleTurn({
        reservationId: reservation.reservationId,
        model: HOSTED_AI_DEFAULT_MODEL,
        usage: { inputTokens: 1_000, outputTokens: 500 },
        now: DEC_2026 + 2_000,
      });
      expect(settlement.autoReload).toMatchObject({
        shouldReload: false,
        packUsd: legacyPack,
        creditMicroUsd: 0,
        reason: "legacy_pack_requires_reconsent",
      });

      await expect(
        creditPrepaidTopUp(E, {
          packUsd: 10,
          kind: "auto_reload",
          idempotencyKey: `legacy-ar-charge-10-${legacyPack}`,
          now: DEC_2026 + 3_000,
        }),
      ).rejects.toMatchObject({
        code: "conflict",
        details: { reason: "auto_reload_legacy_pack", packUsd: legacyPack },
      });
      await expect(
        creditPrepaidTopUp(E, {
          packUsd: legacyPack,
          kind: "auto_reload",
          idempotencyKey: `legacy-ar-charge-own-${legacyPack}`,
          now: DEC_2026 + 3_100,
        }),
      ).rejects.toMatchObject({
        code: "conflict",
        details: { reason: "auto_reload_legacy_pack", packUsd: legacyPack },
      });

      // Defense in depth: syncAutoReloadToBilling rejects legacy packUsd directly
      // (both enabled: true and enabled: false) before hitting BillingGate.
      for (const enabled of [true, false]) {
        await expect(
          syncAutoReloadToBilling(
            { ...E, ...g.props } as unknown as Env,
            {
              enabled,
              thresholdMicroUsd: 1_000_000,
              packUsd: legacyPack as 10,
              monthlyCapMicroUsd: 24_000_000,
              userId: owner.userId,
            },
            DEC_2026 + 3_200,
          ),
        ).rejects.toMatchObject({
          code: "bad_request",
          details: {
            path: "packUsd",
            reason: "legacy_pack_requires_reconsent",
          },
        });
      }

      // Confirmed already-paid legacy auto_reload grant ingestion (enforceAutoReloadCap: false)
      // STILL succeeds idempotently even while the account holds a retired pack.
      const paidLegacyGrant = await ingestConfirmedAiTopups(
        E,
        [
          {
            grantId: `gr_paid_legacy_ar_${legacyPack}`,
            packUsd: legacyPack,
            creditMicroUsd: legacyPack * 1_000_000,
            kind: "auto_reload",
            sessionId: `cs_paid_legacy_ar_${legacyPack}`,
            userId: owner.userId,
            createdAt: DEC_2026 + 3_300,
          },
        ],
        { now: DEC_2026 + 3_300 },
      );
      expect(paidLegacyGrant.appliedCount).toBe(1);
      expect(paidLegacyGrant.creditedMicroUsd).toBe(legacyPack * 1_000_000);

      // (c) PATCH omitting packUsd while enabling/keeping enabled returns 400 and never calls BillingGate.
      const callsBefore = g.state.calls.length;
      const enableWithoutPack = await send(
        g.props,
        R.billingAiCreditsAutoReload,
        owner.cookie,
        {
          method: "PATCH",
          body: { enabled: true, monthlyCapMicroUsd: 24_000_000 },
          e: E,
        },
      );
      expect(enableWithoutPack.status).toBe(400);
      expect(g.state.calls.length).toBe(callsBefore);
      await expect(
        updateAutoReloadConfig(
          E,
          { enabled: true, monthlyCapMicroUsd: 24_000_000 },
          { now: DEC_2026 + 3_500 },
        ),
      ).rejects.toMatchObject({
        code: "bad_request",
        details: { path: "packUsd", reason: "legacy_pack_requires_reconsent" },
      });

      // Explicit legacy packUsd in PATCH is also rejected with 400.
      const enableWithLegacyPack = await send(
        g.props,
        R.billingAiCreditsAutoReload,
        owner.cookie,
        {
          method: "PATCH",
          body: {
            enabled: true,
            packUsd: legacyPack,
            monthlyCapMicroUsd: 24_000_000,
          },
          e: E,
        },
      );
      expect(enableWithLegacyPack.status).toBe(400);
      expect(g.state.calls.length).toBe(callsBefore);

      // (d) PATCH { enabled: false } succeeds cleanly: sends wire-valid packUsd: 10
      // to BillingGate (which rejects 5/20 with 400 bad_pack) while preserving the
      // retired packUsd in tenant D1 and API responses.
      const disableRes = await send(
        g.props,
        R.billingAiCreditsAutoReload,
        owner.cookie,
        {
          method: "PATCH",
          body: { enabled: false },
          e: E,
        },
      );
      expect(disableRes.status).toBe(200);
      expect(await disableRes.json()).toEqual({
        enabled: false,
        thresholdMicroUsd: 1_000_000,
        packUsd: legacyPack,
        monthlyCapMicroUsd: 24_000_000,
        monthlySpentMicroUsd: legacyPack * 1_000_000,
        monthlyPeriodKey: "2026-12",
        requiresPackSelection: true,
      });
      expect(g.state.lastAutoReload).toMatchObject({
        enabled: false,
        packUsd: 10,
      });
      const afterDisableRow = await env.DB.prepare(
        "SELECT auto_reload_enabled, auto_reload_pack_usd FROM ai_credit_accounts WHERE scope_id = 'workspace'",
      ).first<{ auto_reload_enabled: number; auto_reload_pack_usd: number }>();
      expect(afterDisableRow).toEqual({
        auto_reload_enabled: 0,
        auto_reload_pack_usd: legacyPack,
      });

      // (e) PATCH with explicit current packUsd re-consents cleanly and clears requiresPackSelection.
      const reconsentRes = await send(
        g.props,
        R.billingAiCreditsAutoReload,
        owner.cookie,
        {
          method: "PATCH",
          body: {
            enabled: true,
            packUsd: reconsentPack,
            monthlyCapMicroUsd: 24_000_000,
          },
          e: E,
        },
      );
      expect(reconsentRes.status).toBe(200);
      expect(await reconsentRes.json()).toEqual({
        enabled: true,
        thresholdMicroUsd: 1_000_000,
        packUsd: reconsentPack,
        monthlyCapMicroUsd: 24_000_000,
        monthlySpentMicroUsd: legacyPack * 1_000_000,
        monthlyPeriodKey: "2026-12",
      });
      expect(g.state.lastAutoReload).toMatchObject({
        enabled: true,
        packUsd: reconsentPack,
        monthlyCapMicroUsd: 24_000_000,
      });
      const afterReconsentRow = await env.DB.prepare(
        "SELECT auto_reload_enabled, auto_reload_pack_usd FROM ai_credit_accounts WHERE scope_id = 'workspace'",
      ).first<{ auto_reload_enabled: number; auto_reload_pack_usd: number }>();
      expect(afterReconsentRow).toEqual({
        auto_reload_enabled: 1,
        auto_reload_pack_usd: reconsentPack,
      });

      // After explicit re-consent, auto-reload works normally for the chosen Offer v2 pack
      // (use next month so the confirmed legacy grant above does not exhaust the $24 Dec cap).
      const reloaded = await creditPrepaidTopUp(E, {
        packUsd: reconsentPack,
        kind: "auto_reload",
        idempotencyKey: `legacy-reconsented-${legacyPack}-${reconsentPack}`,
        now: JAN_2027 + 4_000,
      });
      expect(reloaded.credited).toBe(true);
    },
  );

  it("disables a legacy $5 row with a $5 monthly cap cleanly across wire-valid BillingGate sync (#5420)", async () => {
    const E = hostedEnv();
    const g = realAiBillingGate();

    await env.DB.prepare(
      `INSERT INTO ai_credit_accounts (
        scope_id, prepaid_balance_micro_usd,
        auto_reload_enabled, auto_reload_threshold_micro_usd,
        auto_reload_pack_usd, auto_reload_monthly_cap_micro_usd,
        auto_reload_month, auto_reload_month_spent_micro_usd, updated_at
      ) VALUES ('workspace', 200000, 1, 1000000, 5, 5000000, '2026-12', 0, ?1)`,
    )
      .bind(DEC_2026)
      .run();

    const readRes = await send(g.props, R.billingAiCredits, owner.cookie, {
      e: E,
    });
    expect(readRes.status).toBe(200);
    const readView = AiCreditsViewSchema.parse(await readRes.json());
    expect(readView.autoReload).toEqual({
      enabled: false,
      thresholdMicroUsd: 1_000_000,
      packUsd: 5,
      monthlyCapMicroUsd: 5_000_000,
      monthlySpentMicroUsd: 0,
      monthlyPeriodKey: "2026-12",
      requiresPackSelection: true,
    });

    const disableRes = await send(
      g.props,
      R.billingAiCreditsAutoReload,
      owner.cookie,
      {
        method: "PATCH",
        body: { enabled: false },
        e: E,
      },
    );
    expect(disableRes.status).toBe(200);
    expect(await disableRes.json()).toEqual({
      enabled: false,
      thresholdMicroUsd: 1_000_000,
      packUsd: 5,
      monthlyCapMicroUsd: 5_000_000,
      monthlySpentMicroUsd: 0,
      monthlyPeriodKey: "2026-12",
      requiresPackSelection: true,
    });
    expect(g.state.lastAutoReload).toMatchObject({
      enabled: false,
      packUsd: 10,
      monthlyCapMicroUsd: 5_000_000,
    });
    const row = await env.DB.prepare(
      "SELECT auto_reload_enabled, auto_reload_pack_usd, auto_reload_monthly_cap_micro_usd FROM ai_credit_accounts WHERE scope_id = 'workspace'",
    ).first<{
      auto_reload_enabled: number;
      auto_reload_pack_usd: number;
      auto_reload_monthly_cap_micro_usd: number;
    }>();
    expect(row).toEqual({
      auto_reload_enabled: 0,
      auto_reload_pack_usd: 5,
      auto_reload_monthly_cap_micro_usd: 5_000_000,
    });
  });
});

describe("per-member Team and Business limits (#5579)", () => {
  beforeEach(async () => {
    // Test login creates the row but does not mark its first real sign-in.
    await env.DB.prepare("UPDATE users SET last_seen_at=? WHERE id IN (?, ?)")
      .bind(DEC_2026, owner.userId, member.userId)
      .run();
  });
  const enabled = () =>
    hostedEnv({
      TIER: "team",
      FLAG_OVERRIDES: "agents.hosted_ai=true,ai.member_credits=true",
    });
  const meter = () => createHostedAiMeter(enabled());
  const hold = (
    userId: string,
    estimatedMicroUsd = 9_000_000,
    now = DEC_2026,
  ) =>
    meter().reserveTurn({
      userId,
      estimatedMicroUsd,
      now,
      tierOverride: "team",
      seatCountOverride: 2,
    });
  const debit = (
    reservationId: string | null,
    inputTokens = 20_000_000,
    now = DEC_2026,
    E = enabled(),
  ) =>
    createHostedAiMeter(E).settleTurn({
      reservationId,
      model: HOSTED_AI_DEFAULT_MODEL,
      usage: { inputTokens, cachedInputTokens: 0, outputTokens: 0 },
      now,
    });
  const fund = async (assigned: number) => {
    await creditPrepaidTopUp(enabled(), {
      packUsd: 10,
      userId: owner.userId,
      idempotencyKey: "billing:session:member",
      now: DEC_2026,
    });
    await env.DB.prepare(
      "INSERT INTO ai_credit_allocations(scope_id,user_id,remaining_micro_usd,revision,updated_at) VALUES ('workspace',?,?,?,?)",
    )
      .bind(member.userId, assigned, newId(), DEC_2026)
      .run();
  };
  const denial = {
    code: "hosted_ai_credits_exhausted",
    details: {
      canTopUp: false,
      prepaidBalanceMicroUsd: 0,
      remainingMicroUsd: 0,
    },
  };

  it.each(["reserved", "partial", "workspace", "empty"] as const)(
    "identifies a %s continuation refusal without taking a partial hold",
    async (reason) => {
      const a = await hold(
        member.userId,
        reason === "partial" ? 1999999 : 2000000,
      );
      if (reason === "empty") await debit(a.reservationId);
      if (reason === "workspace") {
        await meter().releaseTurn(a.reservationId, DEC_2026);
        await env.DB.prepare(
          "UPDATE ai_credit_allowances SET used_micro_usd=granted_micro_usd",
        ).run();
      }
      await expect(
        meter().reserveTurn({
          userId: member.userId,
          estimatedMicroUsd: 200,
          tierOverride: "team",
          seatCountOverride: 2,
          now: DEC_2026,
          continuation: true,
        }),
      ).rejects.toMatchObject({ reason });
      expect(
        await env.DB.prepare(
          "SELECT COUNT(*) AS n FROM ai_credit_reservations",
        ).first("n"),
      ).toBe(1);
      if (reason === "partial")
        expect((await hold(member.userId, 200)).reservedMicroUsd).toBe(1);
    },
  );

  it.each([
    [100, "partial"],
    [200, "workspace"],
  ] as const)(
    "distinguishes %i personal units from a workspace ceiling of 50",
    async (left, reason) => {
      await hold(member.userId, 2000000 - left);
      await env.DB.prepare(
        "UPDATE ai_credit_allowances SET used_micro_usd=granted_micro_usd-?",
      )
        .bind(2000000 - left + 50)
        .run();
      await expect(
        meter().reserveTurn({
          userId: member.userId,
          estimatedMicroUsd: 200,
          now: DEC_2026,
          continuation: true,
        }),
      ).rejects.toMatchObject({ reason });
    },
  );

  it("a stale hold does not mask a lapsed monthly allowance", async () => {
    await hold(member.userId, 100);
    const e = enabled();
    await cachePlan(
      {
        tier: "team",
        status: "lapsed",
        trialEndsAt: null,
        graceUntil: null,
        version: 2,
      },
      DEC_2026,
      e,
    );
    for (const userId of [member.userId, owner.userId])
      await expect(
        createHostedAiMeter(e).reserveTurn({
          userId,
          estimatedMicroUsd: 200,
          now: DEC_2026 + 1,
          continuation: true,
        }),
      ).rejects.toMatchObject({ reason: "prepaid" });
  });

  it("leaves pooled partial reservations unchanged for continuations with member limits off", async () => {
    const legacy = createHostedAiMeter({
      ...enabled(),
      FLAG_OVERRIDES: "agents.hosted_ai=true,ai.member_credits=false",
    });
    const request = {
      now: DEC_2026,
      tierOverride: "team",
      seatCountOverride: 2,
    } as const;
    await legacy.reserveTurn({
      ...request,
      userId: owner.userId,
      estimatedMicroUsd: 3999999,
    });
    const held = await legacy.reserveTurn({
      ...request,
      userId: member.userId,
      estimatedMicroUsd: 200,
      continuation: true,
    });
    expect(held.reservedMicroUsd).toBe(1);
  });

  describe("prepaid shortfalls during shared spending", () => {
    const pooled = () =>
      createHostedAiMeter(hostedEnv()).reserveTurn({
        userId: owner.userId,
        estimatedMicroUsd: 1,
        tierOverride: "team",
        seatCountOverride: 2,
        now: DEC_2026,
      });
    const setBalance = async (value: number) => {
      await env.DB.prepare(
        "UPDATE ai_credit_accounts SET prepaid_balance_micro_usd=? WHERE scope_id='workspace'",
      )
        .bind(value)
        .run();
    };
    const split = async (first: number, second: number) => {
      await fund(second);
      await env.DB.prepare(
        "INSERT INTO ai_credit_allocations(scope_id,user_id,remaining_micro_usd,revision,updated_at) VALUES ('workspace',?,?,?,?)",
      )
        .bind(owner.userId, first, newId(), DEC_2026)
        .run();
    };
    const balances = async () => {
      const row = await env.DB.prepare(`SELECT
          (SELECT remaining_micro_usd FROM ai_credit_allocations WHERE scope_id='workspace' AND user_id=?1) AS owner,
          (SELECT remaining_micro_usd FROM ai_credit_allocations WHERE scope_id='workspace' AND user_id=?2) AS member,
          prepaid_balance_micro_usd AS pool
        FROM ai_credit_accounts WHERE scope_id='workspace'`)
        .bind(owner.userId, member.userId)
        .first<{ owner: number; member: number; pool: number }>();
      if (!row) throw new Error("Missing credit account");
      return row;
    };

    it.each(["prepaid_topup", "auto_reload"] as const)(
      "uses sync time for an expired hold and the original purchase date for %s",
      async (kind) => {
        await split(3_750_000, 3_750_000);
        const pending = await hold(member.userId, 3_000_000);
        const now = (pending.expiresAt as number) + 1;
        await setBalance(1_000_000);
        const createdAt = DEC_2026 - 60000;
        await ingestConfirmedAiTopups(
          enabled(),
          [{ grantId: "delayed", kind, packUsd: 10, createdAt }],
          { now },
        );
        expect(await balances()).toEqual({
          owner: 500_000,
          member: 500_000,
          pool: 8_500_000,
        });
        expect(
          await env.DB.prepare(
            "SELECT MIN(updated_at) FROM ai_credit_allocations",
          ).first("MIN(updated_at)"),
        ).toBe(now);
        expect(
          await env.DB.prepare(
            "SELECT created_at FROM ai_credit_ledger WHERE idempotency_key='billing:grant:delayed'",
          ).first("created_at"),
        ).toBe(createdAt);
      },
    );

    it("never revives a released seat's expired hold during delayed grant ingestion", async () => {
      await split(3_750_000, 3_750_000);
      const pending = await hold(member.userId, 3_000_000);
      const now = (pending.expiresAt as number) + 1;
      // The unspent share, including the expired hold, was reassigned.
      await env.DB.prepare(
        "UPDATE ai_credit_allocations SET remaining_micro_usd=0,revision='released' WHERE user_id=?",
      )
        .bind(member.userId)
        .run();
      await env.DB.prepare(
        "UPDATE ai_credit_allocations SET remaining_micro_usd=7500000 WHERE user_id=?",
      )
        .bind(owner.userId)
        .run();
      await ingestConfirmedAiTopups(
        enabled(),
        [{ grantId: "backdated", packUsd: 10, createdAt: DEC_2026 }],
        { now },
      );
      expect(await balances()).toEqual({
        owner: 7_500_000,
        member: 0,
        pool: 15_000_000,
      });
    });

    it("does not expire a live hold when a grant has a later purchase date", async () => {
      await split(3_250_000, 4_250_000);
      const pending = await hold(member.userId, 3_000_000);
      await setBalance(3_500_000);
      await ingestConfirmedAiTopups(
        enabled(),
        [
          {
            grantId: "ahead",
            packUsd: 10,
            createdAt: (pending.expiresAt as number) + 1,
          },
        ],
        { now: DEC_2026 },
      );
      expect(await balances()).toEqual({
        owner: 1_250_000,
        member: 2_250_000,
        pool: 11_000_000,
      });
    });

    it.each([null, 250_000])(
      "protects only backed holds when the member's remaining allocation is %s",
      async (left) => {
        await split(3_750_000, 3_750_000);
        await hold(member.userId, 3_000_000);
        // Erasure removes the allocation. A smaller active allocation can
        // back at most its remaining amount. Neither case is a released seat.
        if (left === null)
          await env.DB.prepare(
            "DELETE FROM ai_credit_allocations WHERE user_id=?",
          )
            .bind(member.userId)
            .run();
        else
          await env.DB.prepare(
            "UPDATE ai_credit_allocations SET remaining_micro_usd=? WHERE user_id=?",
          )
            .bind(left, member.userId)
            .run();
        await setBalance(3_750_000 + (left ?? 0));
        await creditPrepaidTopUp(enabled(), {
          packUsd: 10,
          idempotencyKey: "paid:orphan",
          now: DEC_2026,
        });
        expect(await balances()).toEqual({
          owner: 3_750_000,
          member: left,
          pool: 11_250_000 + (left ?? 0),
        });
      },
    );

    it("uses unassigned funds first and does not invalidate fully backed allocations", async () => {
      await split(2_000_000, 3_000_000);
      const snapshot = async () =>
        (
          await env.DB.prepare(
            "SELECT * FROM ai_credit_allocations WHERE scope_id='workspace' ORDER BY user_id",
          ).all()
        ).results;
      const before = await snapshot();
      const turn = await pooled();
      await debit(turn.reservationId);
      expect(await balances()).toEqual({
        owner: 2_000_000,
        member: 3_000_000,
        pool: 5_500_000,
      });
      expect(await snapshot()).toEqual(before);
    });

    it("reduces unequal shares atomically on pooled overrun and keeps the reduced amounts after reactivation", async () => {
      await split(4_500_000, 3_000_000);
      const turn = await pooled();
      const result = await Promise.all([
        debit(turn.reservationId),
        debit(turn.reservationId),
      ]);
      expect(result.filter((r) => r.duplicate)).toHaveLength(1);
      expect(await balances()).toEqual({
        owner: 3_300_000,
        member: 2_200_000,
        pool: 5_500_000,
      });
      expect((await hold(member.userId)).reservedMicroUsd).toBe(2_200_000);
      expect((await hold(owner.userId)).reservedMicroUsd).toBe(3_300_000);
    });

    it("protects the included and prepaid parts of an active reservation and scales only its free share", async () => {
      await split(3_250_000, 4_250_000);
      const pending = await hold(member.userId, 3_000_000);
      const turn = await pooled();
      expect(await debit(turn.reservationId)).toMatchObject({
        includedDeductedMicroUsd: 2_000_000,
        prepaidDeductedMicroUsd: 4_000_000,
      });
      expect(await balances()).toEqual({
        owner: 1_250_000,
        member: 2_250_000,
        pool: 3_500_000,
      });
      expect(await debit(pending.reservationId, 10_000_000)).toMatchObject({
        includedDeductedMicroUsd: 2_000_000,
        prepaidDeductedMicroUsd: 1_000_000,
      });
      expect(await balances()).toEqual({
        owner: 1_250_000,
        member: 1_250_000,
        pool: 2_500_000,
      });
    });

    it("keeps a departed member's reservation backed without reviving the released share", async () => {
      await split(4_500_000, 3_000_000);
      const pending = await hold(member.userId, 3_000_000);
      await env.DB.prepare(
        "UPDATE ai_credit_allocations SET remaining_micro_usd=0,revision='released' WHERE user_id=?",
      )
        .bind(member.userId)
        .run();
      const turn = await pooled();
      expect(await debit(turn.reservationId, 50_000_000)).toMatchObject({
        prepaidDeductedMicroUsd: 6_500_000,
        shortfallMicroUsd: 6_500_000,
      });
      expect(await balances()).toEqual({
        owner: 0,
        member: 0,
        pool: 1_000_000,
      });
      expect(
        (await debit(pending.reservationId, 10_000_000)).chargedMicroUsd,
      ).toBe(3_000_000);
      expect(await balances()).toEqual({ owner: 0, member: 0, pool: 0 });
    });

    it.each(["prepaid_topup", "auto_reload"] as const)(
      "reduces 300 assigned credits to 240 before crediting %s, leaving every new credit unassigned",
      async (kind) => {
        const unit = MICRO_USD_PER_AI_CREDIT;
        await split(150 * unit, 150 * unit);
        await setBalance(240 * unit);
        const deposit = () =>
          creditPrepaidTopUp(hostedEnv(), {
            kind,
            packUsd: 10,
            enforceAutoReloadCap: false,
            idempotencyKey: "paid:shortfall",
            now: DEC_2026,
          });
        const result = await Promise.all([deposit(), deposit()]);
        expect(result.filter((r) => r.credited)).toHaveLength(1);
        expect(await balances()).toEqual({
          owner: 120 * unit,
          member: 120 * unit,
          pool: 240 * unit + 7_500_000,
        });
      },
    );

    it("does not protect cancelled or expired holds, or redistribute on a failed grant", async () => {
      await split(3_750_000, 3_750_000);
      const a = await hold(member.userId, 3_000_000);
      await meter().releaseTurn(a.reservationId, DEC_2026);
      const b = await hold(owner.userId, 4_000_000);
      const later = (b.expiresAt as number) + 1;
      await setBalance(1_000_000);
      await expect(
        creditPrepaidTopUp(enabled(), {
          kind: "auto_reload",
          packUsd: 10,
          idempotencyKey: "disabled:shortfall",
          now: later,
        }),
      ).rejects.toMatchObject({ details: { reason: "auto_reload_disabled" } });
      expect(await balances()).toEqual({
        owner: 3_750_000,
        member: 3_750_000,
        pool: 1_000_000,
      });
      await creditPrepaidTopUp(enabled(), {
        packUsd: 10,
        idempotencyKey: "paid:expired",
        now: later,
      });
      expect(await balances()).toEqual({
        owner: 500_000,
        member: 500_000,
        pool: 8_500_000,
      });
    });

    it.each([
      [5, 3, 7],
      [4_100_000_003, 5_200_000_009, 8_123_456_789],
    ])(
      "conserves every micro-USD with weights %i and %i and balance %i",
      async (a, b, pool) => {
        await split(a, b);
        await setBalance(pool);
        await creditPrepaidTopUp(enabled(), {
          packUsd: 10,
          idempotencyKey: "paid:rounding",
          now: DEC_2026,
        });
        const ownerFirst = owner.userId < member.userId;
        const first = Number(
          (BigInt(ownerFirst ? a : b) * BigInt(pool)) / BigInt(a + b),
        );
        expect(await balances()).toEqual({
          owner: ownerFirst ? first : pool - first,
          member: ownerFirst ? pool - first : first,
          pool: pool + 7_500_000,
        });
      },
    );
  });

  it("isolates seats and unassigned funds, even for an owner or a late replay after flag rollback", async () => {
    await fund(150000);
    const a = await hold(owner.userId);
    expect(a.reservedMicroUsd).toBe(2000000);
    await expect(hold(owner.userId)).rejects.toMatchObject(denial);
    const b = await hold(member.userId);
    expect(b.reservedMicroUsd).toBe(2150000);
    expect(
      await debit(a.reservationId, 20000000, DEC_2026, hostedEnv()),
    ).toMatchObject({
      includedDeductedMicroUsd: 2000000,
      prepaidDeductedMicroUsd: 0,
      shortfallMicroUsd: 4000000,
    });
    expect(await debit(b.reservationId)).toMatchObject({
      includedDeductedMicroUsd: 2000000,
      prepaidDeductedMicroUsd: 150000,
    });
    expect((await debit(b.reservationId)).duplicate).toBe(true);
    await expect(hold(member.userId)).rejects.toMatchObject(denial);
    expect(
      await env.DB.prepare(
        "SELECT remaining_micro_usd FROM ai_credit_allocations",
      ).first("remaining_micro_usd"),
    ).toBe(0);
    expect(
      await env.DB.prepare(
        "SELECT prepaid_balance_micro_usd FROM ai_credit_accounts",
      ).first("prepaid_balance_micro_usd"),
    ).toBe(7350000);
  });

  it("protects concurrent holds against overrun, expiry, cancellation and repeated settlement", async () => {
    const [a, b] = await Promise.all([
      hold(member.userId, 1500000),
      hold(member.userId, 1500000),
    ]);
    expect(a.reservedMicroUsd + b.reservedMicroUsd).toBe(2000000);
    const used = await debit(a.reservationId);
    expect(used.chargedMicroUsd).toBe(a.reservedMicroUsd);
    await meter().releaseTurn(b.reservationId, DEC_2026);
    await expect(debit(b.reservationId)).rejects.toMatchObject({
      code: "conflict",
    });
    const late = await hold(member.userId);
    expect(late.reservedMicroUsd).toBe(b.reservedMicroUsd);
    const later = (late.expiresAt as number) + 1;
    const fresh = await hold(member.userId, 9000000, later);
    expect(
      (await debit(late.reservationId, 20000000, later)).chargedMicroUsd,
    ).toBe(0);
    expect(
      (await debit(fresh.reservationId, 20000000, later)).chargedMicroUsd,
    ).toBe(b.reservedMicroUsd);
  });

  it("retains pooled spend across activation, plan changes and departure, then renews in UTC", async () => {
    const pooled = await createHostedAiMeter(hostedEnv()).reserveTurn({
      userId: member.userId,
      estimatedMicroUsd: 6000000,
      tierOverride: "team",
      seatCountOverride: 2,
    });
    expect(pooled.reservedMicroUsd).toBe(4000000);
    await debit(pooled.reservationId, 5000000);
    const team = await hold(member.userId);
    expect(team.reservedMicroUsd).toBe(500000);
    await meter().releaseTurn(team.reservationId);
    const business = await meter().reserveTurn({
      userId: member.userId,
      estimatedMicroUsd: 6000000,
      tierOverride: "business",
      seatCountOverride: 2,
    });
    expect(business.reservedMicroUsd).toBe(3500000);
    await meter().releaseTurn(business.reservationId);
    const restrict = (value: number) =>
      env.DB.prepare("UPDATE users SET restricted_manual=? WHERE id=?")
        .bind(value, member.userId)
        .run();
    await restrict(1);
    try {
      await expect(hold(member.userId)).rejects.toMatchObject(denial);
    } finally {
      await restrict(0);
    }
    expect((await hold(member.userId)).reservedMicroUsd).toBe(500000);
    expect(
      (await hold(member.userId, 9000000, JAN_2027)).reservedMicroUsd,
    ).toBe(2000000);
  });

  it("uses the live paid seat count and refuses never signed-in users", async () => {
    await expect(
      meter().reserveTurn({ userId: admin.userId }),
    ).rejects.toMatchObject(denial);
    expect(
      (
        await meter().reserveTurn({
          userId: member.userId,
          estimatedMicroUsd: 5000000,
        })
      ).reservedMicroUsd,
    ).toBe(2000000);
    expect(
      (
        await meter().reserveTurn({
          userId: owner.userId,
          estimatedMicroUsd: 5000000,
        })
      ).reservedMicroUsd,
    ).toBe(2000000);
  });

  it("keeps background spends bounded and does not restore an assignment on top-up", async () => {
    await fund(100000);
    const a = await hold(member.userId, 3000);
    expect(
      await meter().settleTurn({
        reservationId: a.reservationId,
        model: HOSTED_AI_DEFAULT_MODEL,
        usage: { inputTokens: 100000, cachedInputTokens: 0, outputTokens: 0 },
        limitToReservation: true,
      }),
    ).toMatchObject({ chargedMicroUsd: 3000, shortfallMicroUsd: 27000 });
    const b = await hold(member.userId);
    expect(b.reservedMicroUsd).toBe(2097000);
    expect((await debit(b.reservationId)).chargedMicroUsd).toBe(2097000);
    await creditPrepaidTopUp(enabled(), {
      packUsd: 10,
      userId: member.userId,
      idempotencyKey: "billing:session:member2",
    });
    await expect(hold(member.userId)).rejects.toMatchObject(denial);
  });

  it("honors the live prepaid ceiling if funds fall before settlement", async () => {
    await fund(100000);
    const a = await hold(member.userId);
    await env.DB.prepare(
      "UPDATE ai_credit_accounts SET prepaid_balance_micro_usd = 50000",
    ).run();
    const result = await debit(a.reservationId);
    expect(result.prepaidDeductedMicroUsd).toBe(50000);
    expect(
      await env.DB.prepare(
        "SELECT remaining_micro_usd FROM ai_credit_allocations",
      ).first("remaining_micro_usd"),
    ).toBe(50000);
    await expect(hold(member.userId)).rejects.toMatchObject(denial);
  });

  it("fails closed during a flag outage instead of granting workspace spend", async () => {
    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => new Response(null, { status: 503 }));
    const unavailable = hostedEnv({
      TIER: "business",
      QUONFIG_SDK_KEY: "test-member-flag-outage",
      FLAG_OVERRIDES: undefined,
    });
    await expect(
      createHostedAiMeter(unavailable).reserveTurn({ userId: owner.userId }),
    ).rejects.toMatchObject({ code: "ai_unavailable" });
    expect(fetch).toHaveBeenCalled();
    expect(
      await env.DB.prepare("SELECT count(*) FROM ai_credit_reservations").first(
        "count(*)",
      ),
    ).toBe(0);
  });

  it.each(["solo", "free", "trial"] as const)(
    "preserves the shared %s path and skips metering off hosted",
    async (tier) => {
      const a = await meter().reserveTurn({
        userId: admin.userId,
        estimatedMicroUsd: 9000000,
        tierOverride: tier,
      });
      expect(a.reservedMicroUsd).toBe(monthlyAllowanceForPlan(tier));
      const local = await createHostedAiMeter(
        selfHostedEnv({
          TIER: "team",
          FLAG_OVERRIDES: "ai.member_credits=true",
        }),
      ).reserveTurn({ userId: admin.userId });
      expect(local.unmetered).toBe(true);
    },
  );

  it("only exposes personal balances, preserves fractional holds and makes a read side-effect free", async () => {
    const e = enabled();
    const view = async (cookie: string) => {
      const response = await send({}, R.myAiCredits, cookie, { e });
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toContain("no-store");
      return response.json();
    };
    expect(await view(member.cookie)).toEqual({
      periodKey: "2026-12",
      resetsAt: Date.UTC(2027, 0, 1),
      monthlyAllowanceMicroUsd: 2000000,
      includedRemainingMicroUsd: 2000000,
      assignedMicroUsd: 0,
      reservedMicroUsd: 0,
      availableMicroUsd: 2000000,
      workspaceLimited: false,
    });
    expect(
      await env.DB.prepare("SELECT COUNT(*) AS n FROM ai_credit_ledger").first(
        "n",
      ),
    ).toBe(0);
    await fund(12500);
    const alice = await hold(member.userId, 5001);
    expect(await view(member.cookie)).toMatchObject({
      availableMicroUsd: 2007499,
      assignedMicroUsd: 12500,
      reservedMicroUsd: 5001,
    });
    expect(await view(owner.cookie)).toMatchObject({
      availableMicroUsd: 2000000,
      assignedMicroUsd: 0,
      reservedMicroUsd: 0,
    });
    await meter().releaseTurn(alice.reservationId);
    expect(await view(member.cookie)).toMatchObject({
      availableMicroUsd: 2012500,
      reservedMicroUsd: 0,
    });
    expect((await send({}, R.myAiCredits, ownerPat, { e })).status).toBe(404);
    for (const over of [
      { HOSTED: undefined },
      { TIER: "free" },
      { FLAG_OVERRIDES: "agents.hosted_ai=true" },
      { FLAG_OVERRIDES: "ai.member_credits=true" },
    ]) {
      expect(
        (
          await send({}, R.myAiCredits, member.cookie, {
            e: hostedEnv({ ...e, ...over }),
          })
        ).status,
      ).toBe(404);
    }
    vi.setSystemTime(JAN_2027);
    const renewed = await login(`rollover-${newId()}@example.com`, "member");
    await env.DB.prepare("UPDATE users SET last_seen_at=? WHERE id=?")
      .bind(JAN_2027, renewed.userId)
      .run();
    expect(await view(renewed.cookie)).toMatchObject({
      periodKey: "2027-01",
      assignedMicroUsd: 0,
      resetsAt: Date.UTC(2027, 1, 1),
    });
  });
  it("hides private balances from outside, unbilled and stale sessions", async () => {
    const e = enabled();
    for (const over of [
      { AUTH_DOMAINS: "other.example.com" },
      { TIER: "solo" },
      { TIER: "trial" },
    ]) {
      const res = await send({}, R.myAiCredits, member.cookie, {
        e: hostedEnv({ ...e, ...over }),
      });
      expect(res.status).toBe(404);
    }
    const live = await getUserWithEpoch(e, member.userId, { cookie: true });
    if (!live) throw Error("missing user");
    await expect(
      personalAiCredits(e, live.user, live.sessionEpoch + 1),
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(
      personalAiCredits(
        hostedEnv({ ...e, FLAG_OVERRIDES: "ai.member_credits=true" }),
        live.user,
        live.sessionEpoch,
      ),
    ).rejects.toMatchObject({ code: "not_found" });
    const invite = await login(newId() + "@example.com", "member");
    expect((await send({}, R.myAiCredits, invite.cookie, { e })).status).toBe(
      404,
    );
    const pending = await getUserWithEpoch(e, invite.userId, { cookie: true });
    if (!pending) throw Error("missing invitee");
    await env.DB.prepare(
      "UPDATE users SET last_seen_at=?, erase_claimed_at=? WHERE id=?",
    )
      .bind(Date.now(), Date.now(), invite.userId)
      .run();
    await expect(
      personalAiCredits(e, pending.user, pending.sessionEpoch),
    ).rejects.toMatchObject({ code: "not_found" });
  });
  it("honors explicit overrides during a flag outage but never falls back to a pooled balance", async () => {
    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => new Response(null, { status: 503 }));
    const e = hostedEnv({
      ...enabled(),
      QUONFIG_SDK_KEY: "credit-view-outage",
    });
    expect((await send({}, R.myAiCredits, member.cookie, { e })).status).toBe(
      200,
    );
    const unavailable = hostedEnv({
      ...e,
      FLAG_OVERRIDES: undefined,
      QUONFIG_SDK_KEY: "credit-view-unavailable",
    });
    const response = await send({}, R.myAiCredits, member.cookie, {
      e: unavailable,
    });
    expect([404, 503]).toContain(response.status);
    expect(await response.text()).not.toContain("availableMicroUsd");
    expect(fetch).toHaveBeenCalled();
  });
  it("shows a business member's allowance and hides it on suspension", async () => {
    const e = hostedEnv({ ...enabled(), TIER: "business" });
    const ok = await send({}, R.myAiCredits, member.cookie, { e });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({
      monthlyAllowanceMicroUsd: 5000000,
    });
    await cachePlan(
      {
        tier: "business",
        status: "suspended",
        trialEndsAt: null,
        graceUntil: null,
        version: 1,
      },
      DEC_2026,
      e,
    );
    expect((await send({}, R.myAiCredits, member.cookie, { e })).status).toBe(
      404,
    );
  });
  it("shows a workspace ceiling without exposing the workspace balance", async () => {
    await meter().getBalance();
    await env.DB.prepare(
      "UPDATE ai_credit_allowances SET used_micro_usd=granted_micro_usd",
    ).run();
    const response = await send({}, R.myAiCredits, member.cookie, {
      e: enabled(),
    });
    expect(await response.json()).toMatchObject({
      workspaceLimited: true,
      includedRemainingMicroUsd: 2000000,
      availableMicroUsd: 0,
    });
  });
  it("a lapsed team can spend only explicitly assigned prepaid", async () => {
    const e = enabled();
    await fund(25000);
    await cachePlan(
      {
        tier: "team",
        status: "lapsed",
        trialEndsAt: null,
        graceUntil: null,
        version: 2,
      },
      DEC_2026,
      e,
    );
    const response = await send({}, R.myAiCredits, member.cookie, { e });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      monthlyAllowanceMicroUsd: 0,
      availableMicroUsd: 25000,
    });
    const service = createHostedAiMeter(e);
    await expect(
      service.reserveTurn({ userId: owner.userId }),
    ).rejects.toMatchObject(denial);
    expect(
      (
        await service.reserveTurn({
          userId: member.userId,
          estimatedMicroUsd: 50000,
        })
      ).reservedMicroUsd,
    ).toBe(25000);
  });
  it("keeps earlier Business debits across a Team downgrade", async () => {
    const paid = await meter().reserveTurn({
      userId: member.userId,
      tierOverride: "business",
      seatCountOverride: 2,
    });
    expect(
      (await debit(paid.reservationId, 10000000)).includedDeductedMicroUsd,
    ).toBe(3000000);
    await expect(hold(member.userId)).rejects.toMatchObject(denial);
    expect((await hold(owner.userId)).reservedMicroUsd).toBe(2000000);
  });
});
