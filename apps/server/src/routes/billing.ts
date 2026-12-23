import {
  AI_CREDIT_AUTO_RELOAD_DEFAULTS,
  AiCreditsAutoReloadPatchSchema,
  AiCreditsCheckoutInputSchema,
  BillingCheckoutInputSchema,
  type BillingUrl,
  type BillingUsage,
  GRANDFATHERED_PRICING_FLAG,
  isAiCreditPackUsd,
  R,
} from "@oa/shared";
import { z } from "zod";
import {
  AssignCredits,
  allocationAccess,
  allocationPage,
  assignCredits,
  assignmentStatus,
} from "../ai/credit-allocations.js";
import { getAiCreditsView, updateAutoReloadConfig } from "../ai/credits.js";
import { personalAiCredits } from "../ai/personal-credits.js";
import {
  caller,
  capOfCaller,
  interactiveSession,
  planOfMember,
  requireUser,
} from "../auth/authz.js";
import { orgCan } from "../auth/policy.js";
import {
  createAiTopupCheckout,
  quoteMismatch,
  syncAutoReloadToBilling,
  syncConfirmedAiTopups,
} from "../billing/ai-credits-sync.js";
import { creatorCount, monthOf, sendUsage } from "../billing/creators.js";
import { billingActive, billingOn } from "../billing/plan.js";
import { memberCount } from "../billing/seats.js";
import { refreshPlan } from "../billing/store.js";
import {
  BillingUnavailableError,
  billingCall,
  CHECKOUT_PATH,
  NO_CUSTOMER_CODE,
  PORTAL_PATH,
  QUOTE_MISMATCH_CODE,
  SUBSCRIPTION_EXISTS_CODE,
} from "../billing/transport.js";
import { runtimeFlags } from "../flags/index.js";
import { drainBody, jsonBody } from "../http/body.js";
import { ApiError } from "../http/errors.js";
import { execCtx } from "../http/middleware.js";
import { logWarn } from "../log.js";
import type { AppType } from "./index.js";

// Self-serve billing for the org owner and admins, hosted only (the billing
// plan cap included: a locked admin can still pay; guests, restricted
// members and members never): a Stripe Checkout or Customer Portal URL from
// billing (signed POST /checkout and /portal through the BILLING gate; the
// billing Worker holds the Stripe key and passes its own URLs), and this
// month's usage report on demand. Cookie writes need X-OA-Request: 1
// (csrf()); other callers are refused by the route policy (404) and
// readOnlyCap. The answer to the dashboard is only the Stripe URL.
// Dependency: /checkout and /portal are Platform's routes (#849's gate
// allowlist); until they ship, these answer 503 billing_unavailable.

/** Stripe's hosted pages: the only URLs these routes hand out. */
const STRIPE_URL = /^https:\/\/(checkout|billing)\.stripe\.com\//;
const UrlAnswerSchema = z.object({ url: z.string().regex(STRIPE_URL) });

/** The one retry on billing's 503 retry: its backoff (tests replace `wait`). */
export const billingRetry = {
  backoffMs: 500,
  wait: (ms: number) => new Promise<void>((r) => setTimeout(r, ms)),
};

const unavailable = () =>
  new ApiError("billing_unavailable", "Billing is unavailable; try again");

/**
 * Hosted, the org owner or an admin (the plan cap included: they can always
 * pay), in an interactive cookie session (a PAT, OAuth grant or MCP agent
 * never opens Stripe or sends usage, whoever holds it, as erase and
 * directory disconnect).
 */
export function isBillingManager(c: Parameters<typeof requireUser>[0]) {
  const user = requireUser(c);
  return (
    billingActive(c.env) &&
    interactiveSession(c) &&
    orgCan(user, "billing.manage", { cap: capOfCaller(caller(c)) })
  );
}

/** isBillingManager, else 404 (route hidden). */
function requireBillingManager(c: Parameters<typeof requireUser>[0]) {
  if (!isBillingManager(c)) throw new ApiError("not_found", "Not found");
  return requireUser(c);
}

/**
 * Hosted AI credits billing routes (#5212): hosted only (HOSTED=1), org owner
 * or admin (plan cap included so they can top up), interactive cookie session
 * only (PATs, OAuth grants and MCP agents get 404). Runtime flag
 * `agents.hosted_ai` is enforced by ROUTE_POLICY before this runs.
 */
function requireHostedAiBillingManager(c: Parameters<typeof requireUser>[0]) {
  const user = requireUser(c);
  if (
    !billingOn(c.env) ||
    !interactiveSession(c) ||
    !orgCan(user, "billing.manage", { cap: capOfCaller(caller(c)) })
  )
    throw new ApiError("not_found", "Not found");
  return user;
}

async function stripeUrl(
  c: Parameters<typeof requireUser>[0],
  path: string,
  fields: Record<string, unknown>,
): Promise<BillingUrl> {
  // One `now` for both tries: the same signed body (billing's session key
  // includes ts), so a retry finds the request Stripe was still running.
  let now = Date.now();
  const call = () => billingCall(c.env, path, fields, now);
  try {
    let answer: unknown;
    try {
      try {
        answer = await call();
      } catch (e) {
        // Billing's 503 retry (Stripe 409, the same request in progress): one
        // more try after a short backoff, then billing_unavailable.
        if (!(e instanceof BillingUnavailableError) || e.why !== "retry")
          throw e;
        await billingRetry.wait(billingRetry.backoffMs);
        answer = await call();
      }
    } catch (e) {
      // Billing from before #2580 refuses a key it does not know (400
      // bad_body): once more without `members`, with a fresh ts.
      if (
        !(e instanceof BillingUnavailableError) ||
        e.why !== "http_400" ||
        e.code !== "bad_body" ||
        !("members" in fields)
      )
        throw e;
      logWarn("billing_checkout_members_refused", undefined, { route: path });
      const { members: _members, ...rest } = fields;
      const sameNow = now;
      now = Math.max(Date.now(), sameNow + 1);
      answer = await billingCall(c.env, path, rest, now);
    }
    const r = UrlAnswerSchema.safeParse(answer);
    if (!r.success) throw new BillingUnavailableError("bad_answer");
    return { url: r.data.url };
  } catch (e) {
    // A plan with no Stripe customer (provisioned or comped) has no portal:
    // a fixed 409 the dashboard can explain, not "unreachable".
    if (
      path === PORTAL_PATH &&
      e instanceof BillingUnavailableError &&
      e.why === "http_409" &&
      e.code === NO_CUSTOMER_CODE
    )
      throw new ApiError(
        "no_billing_customer",
        "This plan has no billing account, so there is no portal to open",
      );
    // Billing already takes money for this install and our cached plan may
    // be behind (#5694): read it again now, then say so.
    if (
      path === CHECKOUT_PATH &&
      e instanceof BillingUnavailableError &&
      e.why === "http_409" &&
      e.code === SUBSCRIPTION_EXISTS_CODE
    ) {
      await refreshPlan(c.env, Date.now(), { force: true, ctx: execCtx(c) });
      throw new ApiError(
        "subscription_exists",
        "Your subscription is already active.",
      );
    }
    // The confirmed price is no longer on offer (#5702): read the offers
    // again and say so. Never retried without the quote. No burst guard: a
    // read just before this one holds the refused quote.
    if (
      e instanceof BillingUnavailableError &&
      e.code === QUOTE_MISMATCH_CODE
    ) {
      await refreshPlan(c.env, Date.now(), { ctx: execCtx(c) });
      throw quoteMismatch();
    }
    const why = e instanceof BillingUnavailableError ? e.why : "error";
    logWarn("billing_url_failed", undefined, { route: path, why });
    throw unavailable();
  }
}

/**
 * `billing.grandfathered_pricing` decides whether a Checkout carries a quote
 * (#5702). Off, a body with one is refused as the unknown key it was before,
 * never charged with the quote dropped. On, a body without one is a page from
 * before the flag, or one with no offer to confirm: nothing reaches billing,
 * and the offers are read again as for a refused quote.
 */
async function requireQuote(
  c: Parameters<typeof requireUser>[0],
  quote: string | undefined,
): Promise<void> {
  const flags = await runtimeFlags(c.env, requireUser(c), execCtx(c));
  const on = flags[GRANDFATHERED_PRICING_FLAG] === true;
  if (!on && quote !== undefined)
    throw new ApiError("bad_request", "Invalid request body");
  if (on && quote === undefined) {
    await refreshPlan(c.env, Date.now(), { ctx: execCtx(c) });
    throw quoteMismatch();
  }
}

export function mountBilling(app: AppType): void {
  app.get(R.myAiCredits, async (c) => {
    const user = requireUser(c);
    const epoch = c.var.sessionEpoch;
    if (epoch == null || !interactiveSession(c))
      throw new ApiError("not_found", "Not found");
    c.header("cache-control", "private, no-store");
    return c.json(await personalAiCredits(c.env, user, epoch));
  });

  function allocationOwner(c: Parameters<typeof requireUser>[0]) {
    const user = requireHostedAiBillingManager(c);
    const epoch = c.var.sessionEpoch;
    if (
      epoch == null ||
      !orgCan(user, "billing.allocate", { cap: capOfCaller(caller(c)) })
    )
      throw new ApiError("not_found", "Not found");
    c.header("cache-control", "private, no-store");
    return { user, epoch };
  }
  app.get(R.billingAiAllocations, async (c) => {
    const actor = allocationOwner(c);
    const { after, requestId } = c.req.query();
    if (requestId !== undefined)
      return c.json({
        receipt: await assignmentStatus(c.env, actor, requestId),
      });
    return c.json(await allocationPage(c.env, actor, after));
  });
  app.post(R.billingAiAllocations, async (c) => {
    const actor = allocationOwner(c);
    await allocationAccess(c.env, actor);
    const input = await jsonBody(c, AssignCredits);
    return c.json({ receipt: await assignCredits(c.env, actor, input) });
  });

  app.post(R.billingCheckout, async (c) => {
    const user = requireBillingManager(c);
    const { tier, interval, seats, quote } = await jsonBody(
      c,
      BillingCheckoutInputSchema,
    );
    // Business is never on offer, so it has no quote to miss: it is refused below.
    if (tier !== "business" || quote !== undefined)
      await requireQuote(c, quote);
    // #2404: Business has no self-serve checkout, whatever the body says.
    // Existing Business subscriptions still use the portal.
    if (tier === "business")
      throw new ApiError(
        "business_contact_only",
        "Business is by contact only. Contact us about Business.",
      );
    // Solo prices are for a Solo instance: a Team or Business instance
    // can't buy them (409, as a state conflict, not a bad body).
    if (tier === "solo") {
      const now = planOfMember(user)?.tier;
      if (now !== "solo" && now !== "free" && now !== "trial")
        throw new ApiError(
          "conflict",
          "Solo can only be bought on a Solo or trial instance",
        );
    }
    // Team and Business bill per member (#2580): a monthly subscription
    // starts at this instance's own counts (members and creators: billing
    // picks one by its own flag). A yearly one sends the client's seats
    // unchanged, plus members; billing applies members only when per-member
    // is on. Counted here, never from the body (billing bills at least 1).
    let members: number | undefined;
    let creators: number | undefined;
    if (tier !== "solo") {
      try {
        const n = await memberCount(c.env);
        members = n;
        if (interval !== "year") {
          creators = await creatorCount(c.env, monthOf(Date.now()));
        }
      } catch (e) {
        logWarn("billing_url_failed", e, {
          route: CHECKOUT_PATH,
          why: "members",
        });
        throw unavailable();
      }
    }
    // Billing's /checkout body is { install, ts, plan } (Platform #858), plus
    // interval (month or year; required for solo), seats (yearly team or
    // business), members (team or business) and creators (monthly team or
    // business), and the confirmed offer's quote (#5702), which binds the unit price.
    return c.json(
      await stripeUrl(c, CHECKOUT_PATH, {
        plan: tier,
        ...(interval ? { interval } : {}),
        ...(seats !== undefined ? { seats } : {}),
        ...(members !== undefined ? { members } : {}),
        ...(creators !== undefined ? { creators } : {}),
        ...(quote !== undefined ? { quote } : {}),
      }),
    );
  });

  app.post(R.billingPortal, async (c) => {
    requireBillingManager(c);
    await drainBody(c);
    return c.json(await stripeUrl(c, PORTAL_PATH, {}));
  });

  app.post(R.billingUsage, async (c) => {
    requireBillingManager(c);
    await drainBody(c);
    try {
      const out: BillingUsage = await sendUsage(
        c.env,
        monthOf(Date.now()),
        Date.now(),
      );
      return c.json({ month: out.month, count: out.count });
    } catch (e) {
      const why = e instanceof BillingUnavailableError ? e.why : "error";
      logWarn("billing_usage_failed", undefined, { why });
      throw unavailable();
    }
  });

  // #5212: Hosted AI credit balance, monthly allowance, auto-reload config,
  // and BillingGate-mediated prepaid top-up checkout & confirmed-grant sync.
  // All four routes are gated behind Quonfig `agents.hosted_ai` (404 when OFF).
  app.get(R.billingAiCredits, async (c) => {
    requireHostedAiBillingManager(c);
    const limitRaw = c.req.query("limit");
    let ledgerLimit: number | undefined;
    if (limitRaw !== undefined && limitRaw !== "") {
      if (!/^[1-9]\d{0,2}$/.test(limitRaw)) {
        throw new ApiError("bad_request", "Invalid limit query parameter");
      }
      ledgerLimit = Math.min(100, Number(limitRaw));
    }
    // Best-effort sync of confirmed grants from private billing via BillingGate.
    await syncConfirmedAiTopups(c.env, { strict: false });
    return c.json(await getAiCreditsView(c.env, { ledgerLimit }));
  });

  app.post(R.billingAiCreditsCheckout, async (c) => {
    const user = requireHostedAiBillingManager(c);
    const { packUsd, quote } = await jsonBody(c, AiCreditsCheckoutInputSchema);
    await requireQuote(c, quote);
    try {
      return c.json(
        await createAiTopupCheckout(c.env, {
          packUsd,
          userId: user.id,
          ...(quote !== undefined ? { quote } : {}),
        }),
      );
    } catch (e) {
      if (e instanceof ApiError && e.code === "quote_mismatch")
        await refreshPlan(c.env, Date.now(), { ctx: execCtx(c) });
      throw e;
    }
  });

  app.post(R.billingAiCreditsSync, async (c) => {
    requireHostedAiBillingManager(c);
    await drainBody(c);
    return c.json(await syncConfirmedAiTopups(c.env, { strict: true }));
  });

  app.patch(R.billingAiCreditsAutoReload, async (c) => {
    const user = requireHostedAiBillingManager(c);
    const patch = await jsonBody(c, AiCreditsAutoReloadPatchSchema);
    const current = await getAiCreditsView(c.env);
    const currentPackUsd = current.autoReload.packUsd;
    if (
      patch.enabled &&
      patch.packUsd === undefined &&
      !isAiCreditPackUsd(currentPackUsd)
    ) {
      throw new ApiError(
        "bad_request",
        "Your previous auto-reload pack is retired. Select a current credit pack ($10 or $24) to enable auto-reload.",
        { path: "packUsd", reason: "legacy_pack_requires_reconsent" },
      );
    }
    const nextPackUsd = patch.packUsd ?? currentPackUsd;
    const nextThreshold =
      patch.thresholdMicroUsd ?? current.autoReload.thresholdMicroUsd;
    const nextMonthlyCap =
      patch.monthlyCapMicroUsd ?? current.autoReload.monthlyCapMicroUsd;
    if (patch.enabled && nextMonthlyCap < nextPackUsd * 1_000_000) {
      throw new ApiError(
        "bad_request",
        "monthlyCapMicroUsd must be at least one reload pack",
        { path: "monthlyCapMicroUsd" },
      );
    }
    // oa-<p>-billing rejects retired packUsd (5 | 20) with 400 bad_pack even when
    // enabled === false. Pass wire-valid default packUsd (10) on disable while
    // keeping tenant D1 auto_reload_pack_usd untouched at the stored legacy value.
    const wirePackUsd = isAiCreditPackUsd(nextPackUsd)
      ? nextPackUsd
      : AI_CREDIT_AUTO_RELOAD_DEFAULTS.packUsd;
    await syncAutoReloadToBilling(c.env, {
      enabled: patch.enabled,
      thresholdMicroUsd: nextThreshold,
      packUsd: wirePackUsd,
      monthlyCapMicroUsd: nextMonthlyCap,
      userId: user.id,
    });
    return c.json(
      await updateAutoReloadConfig(c.env, {
        enabled: patch.enabled,
        thresholdMicroUsd: nextThreshold,
        ...(patch.packUsd !== undefined ? { packUsd: patch.packUsd } : {}),
        monthlyCapMicroUsd: nextMonthlyCap,
      }),
    );
  });
}
