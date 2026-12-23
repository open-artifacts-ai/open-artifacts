// Hosted AI prepaid credit top-up & auto-reload integration over BillingGate
// (#5212).
//
// Architecture invariant (verified against open-artifacts-cloud):
// - Hosted tenant Workers NEVER hold Stripe keys or receive Stripe webhooks.
// - All Stripe Checkout creation, webhook verification, and auto-reload
//   charging live in private `oa-<p>-billing`, reached exclusively through
//   `ctx.props.BILLING` (`BillingGate`, packages/broker-core/src/billing-gate.ts).
// - Tenant D1 stores the local monthly allowance + atomic pre-flight
//   reservations + per-turn token deduction + immutable ledger (zero
//   cross-worker hop per AI turn), and idempotently ingests confirmed top-up
//   grants from `GET /ai/topups` keyed by unique grant/session ID so replays
//   never double-credit.
import {
  AI_CREDIT_PACKS,
  type AiCreditPackUsd,
  type AiCreditsAutoReloadPatch,
  type AiCreditsCheckoutResponse,
  type AiCreditsSyncResponse,
  type BillingConfirmedAiTopup,
  BillingConfirmedAiTopupsResponseSchema,
  expectedCreditMicroUsdForPackUsd,
  isAiCreditPackUsd,
} from "@oa/shared";
import { z } from "zod";
import {
  creditPrepaidTopUp,
  DEFAULT_CREDIT_SCOPE,
  getCreditBalanceSnapshot,
} from "../ai/credits.js";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import { logWarn } from "../log.js";
import { billingActive } from "./plan.js";
import {
  AI_AUTO_RELOAD_PATH,
  AI_TOPUP_CHECKOUT_PATH,
  AI_TOPUPS_PATH,
  BillingUnavailableError,
  billingCall,
  QUOTE_MISMATCH_CODE,
} from "./transport.js";

/** Stripe's hosted Checkout pages: the only URLs topup checkout hands out. */
const STRIPE_CHECKOUT_URL_RE = /^https:\/\/checkout\.stripe\.com\//;

const TopupCheckoutAnswerSchema = z.object({
  url: z.string().regex(STRIPE_CHECKOUT_URL_RE),
  sessionId: z.string().min(1).max(128).optional(),
});

const AutoReloadAckSchema = z.object({
  ok: z.boolean().optional(),
  enabled: z.boolean().optional(),
});

/** The offer a person confirmed is no longer the one billing would charge (#5702). */
export const quoteMismatch = () =>
  new ApiError(
    "quote_mismatch",
    "This offer expired. No charge was made. Refresh and confirm it again.",
  );

const billingUnavailable = () =>
  new ApiError("billing_unavailable", "Billing is unavailable; try again");

/**
 * Request a Stripe Checkout URL for a `$10` or `$24` hosted AI prepaid credit
 * pack through `BillingGate` (`POST /ai/topup-checkout`).
 * Fails closed (`503 billing_unavailable`) when BillingGate is unbound,
 * returns 404/error, or returns an unexpected URL.
 */
export async function createAiTopupCheckout(
  env: Env,
  input: {
    packUsd: AiCreditPackUsd;
    userId: string;
    scopeId?: string;
    /** The confirmed offer's quote: sent on as is, never dropped (#5702). */
    quote?: string;
    now?: number;
  },
): Promise<AiCreditsCheckoutResponse> {
  if (!billingActive(env)) {
    throw billingUnavailable();
  }
  const pack = AI_CREDIT_PACKS.find((p) => p.packUsd === input.packUsd);
  if (!pack) {
    throw new ApiError("bad_request", "Unsupported credit pack");
  }
  const now = input.now ?? Date.now();
  try {
    const raw = await billingCall(
      env,
      AI_TOPUP_CHECKOUT_PATH,
      {
        packUsd: pack.packUsd,
        amountCents: pack.amountCents,
        creditMicroUsd: pack.creditMicroUsd,
        userId: input.userId,
        scopeId: input.scopeId ?? DEFAULT_CREDIT_SCOPE,
        ...(input.quote !== undefined ? { quote: input.quote } : {}),
      },
      now,
    );
    const parsed = TopupCheckoutAnswerSchema.safeParse(raw);
    if (!parsed.success) throw new BillingUnavailableError("bad_answer");
    return {
      url: parsed.data.url,
      ...(parsed.data.sessionId ? { sessionId: parsed.data.sessionId } : {}),
      packUsd: pack.packUsd,
      creditMicroUsd: pack.creditMicroUsd,
      packCredits: pack.packCredits,
    };
  } catch (e) {
    if (e instanceof BillingUnavailableError && e.code === QUOTE_MISMATCH_CODE)
      throw quoteMismatch();
    const why = e instanceof BillingUnavailableError ? e.why : "error";
    logWarn("billing_ai_topup_checkout_failed", undefined, { why });
    throw billingUnavailable();
  }
}

/**
 * Sync auto-reload configuration to `oa-<p>-billing` through `BillingGate`
 * (`POST /ai/auto-reload`). Fails closed (`503 billing_unavailable`) when
 * BillingGate is unbound or returns 404/error.
 */
export async function syncAutoReloadToBilling(
  env: Env,
  config: {
    enabled: boolean;
    thresholdMicroUsd: number;
    packUsd: AiCreditPackUsd;
    monthlyCapMicroUsd: number;
    scopeId?: string;
    userId?: string;
  },
  now = Date.now(),
): Promise<void> {
  if (!isAiCreditPackUsd(config.packUsd)) {
    throw new ApiError(
      "bad_request",
      "Your previous auto-reload pack is retired. Select a current credit pack ($10 or $24) to enable auto-reload.",
      { path: "packUsd", reason: "legacy_pack_requires_reconsent" },
    );
  }
  if (!billingActive(env)) {
    throw billingUnavailable();
  }
  try {
    const raw = await billingCall(
      env,
      AI_AUTO_RELOAD_PATH,
      {
        enabled: config.enabled,
        thresholdMicroUsd: config.thresholdMicroUsd,
        packUsd: config.packUsd,
        monthlyCapMicroUsd: config.monthlyCapMicroUsd,
        scopeId: config.scopeId ?? DEFAULT_CREDIT_SCOPE,
        ...(config.userId ? { userId: config.userId } : {}),
      },
      now,
    );
    const parsed = AutoReloadAckSchema.safeParse(raw);
    if (!parsed.success) throw new BillingUnavailableError("bad_answer");
  } catch (e) {
    const why = e instanceof BillingUnavailableError ? e.why : "error";
    logWarn("billing_ai_auto_reload_failed", undefined, { why });
    throw billingUnavailable();
  }
}

/**
 * Compute the canonical unique idempotency key for a confirmed grant from
 * `oa-<p>-billing`. Keying on `grantId` (or `sessionId` when present) ensures
 * repeated `GET /ai/topups` syncs or webhook retries NEVER double-credit.
 */
export function topupGrantIdempotencyKey(
  grant: Pick<BillingConfirmedAiTopup, "grantId" | "sessionId">,
): string {
  return grant.sessionId
    ? `billing:session:${grant.sessionId}`
    : `billing:grant:${grant.grantId}`;
}

/**
 * Idempotently ingest a list of confirmed prepaid credit grants into tenant D1.
 * Used both by `syncConfirmedAiTopups` (via `GET /ai/topups`) and direct tests.
 */
export async function ingestConfirmedAiTopups(
  env: Env,
  grants: readonly BillingConfirmedAiTopup[],
  opts: { scopeId?: string; now?: number } = {},
): Promise<AiCreditsSyncResponse> {
  const scopeId = opts.scopeId ?? DEFAULT_CREDIT_SCOPE;
  const now = opts.now ?? Date.now();
  let appliedCount = 0;
  let duplicateCount = 0;
  let creditedMicroUsd = 0;

  for (const grant of grants) {
    const expectedMicroUsd = expectedCreditMicroUsdForPackUsd(grant.packUsd);
    const creditMicroUsd = grant.creditMicroUsd ?? expectedMicroUsd;
    if (creditMicroUsd !== expectedMicroUsd) {
      logWarn("billing_ai_topup_grant_mismatch", undefined, {
        packUsd: grant.packUsd,
      });
      continue;
    }
    // Confirmed grants from trusted BillingGate GET /ai/topups are already paid:
    // ingest them idempotently without cap-gating so paid credits are never
    // dropped and never poison ingestion of subsequent grants in the batch.
    const res = await creditPrepaidTopUp(env, {
      scopeId,
      userId: grant.userId ?? null,
      packUsd: grant.packUsd,
      creditMicroUsd,
      idempotencyKey: topupGrantIdempotencyKey(grant),
      kind: grant.kind ?? "prepaid_topup",
      enforceAutoReloadCap: false,
      metadata: {
        grantId: grant.grantId,
        ...(grant.sessionId ? { sessionId: grant.sessionId } : {}),
        ...(grant.eventId ? { eventId: grant.eventId } : {}),
      },
      now: grant.createdAt ?? now,
      reconcileNow: now,
    });
    if (res.credited) {
      appliedCount++;
      creditedMicroUsd += res.creditMicroUsd;
    } else if (res.duplicate) {
      duplicateCount++;
    }
  }

  const snap = await getCreditBalanceSnapshot(env, { scopeId, now });
  return {
    synced: true,
    appliedCount,
    duplicateCount,
    creditedMicroUsd,
    prepaidBalanceMicroUsd: snap.prepaidBalanceMicroUsd,
  };
}

/**
 * Pull confirmed prepaid top-up grants from `oa-<p>-billing` via `BillingGate`
 * (`GET /ai/topups`) and idempotently ingest them into the local tenant ledger.
 *
 * Fails closed (`503 billing_unavailable`) when `strict` is true (default) and
 * BillingGate is absent or returns 404/error. When `strict` is false (read-path
 * refresh on `GET /api/v1/billing/ai-credits`), logs a fixed category warning
 * and returns `null` so the caller still sees its local balance.
 */
export async function syncConfirmedAiTopups(
  env: Env,
  opts: { scopeId?: string; now?: number; strict?: boolean } = {},
): Promise<AiCreditsSyncResponse | null> {
  const strict = opts.strict !== false;
  const now = opts.now ?? Date.now();
  if (!billingActive(env)) {
    if (strict) throw billingUnavailable();
    return null;
  }
  try {
    const raw = await billingCall(env, AI_TOPUPS_PATH, null, now);
    const parsed = BillingConfirmedAiTopupsResponseSchema.safeParse(raw);
    if (!parsed.success) throw new BillingUnavailableError("bad_answer");
    return await ingestConfirmedAiTopups(env, parsed.data.grants, {
      scopeId: opts.scopeId,
      now,
    });
  } catch (e) {
    const why = e instanceof BillingUnavailableError ? e.why : "error";
    logWarn("billing_ai_topups_sync_failed", undefined, { why });
    if (strict) throw billingUnavailable();
    return null;
  }
}

export type { AiCreditsAutoReloadPatch };
