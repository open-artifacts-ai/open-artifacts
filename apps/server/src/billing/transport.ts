import { keyId, publicFromPkcs8, signRequest } from "@oa/auth-core";
import {
  billingGate,
  GATE_HEADER,
  isStaleStubError,
} from "../auth/broker-transport.js";
import type { Env } from "../env.js";
import { BoundedMemo } from "../util/bounded-memo.js";

// The install's calls to oa-<p>-billing, through the platform's BillingGate
// (ctx.props.BILLING, #849) and nothing else: no binding, no HTTPS. The gate
// stamps this install's id; billing reads and writes only that row.
//
// GET /tier is unsigned. Every POST carries the install assertion: the body
// is `{ install, ts, ...fields }`, signed with BROKER_SIGNING_KEY over
// requestTranscript(path, kid, exact body text) (broker-core signRequest,
// the redeem scheme), sent as x-oa-kid and x-oa-sig. Billing refuses a bad,
// stale or foreign signature with 401 bad_signature and writes nothing.

/** The gate forwards only the path; billing never reads this host. */
export const BILLING_ORIGIN = "https://billing.oa.internal";

export const TIER_PATH = "/tier";
export const TRIAL_PATH = "/trial/start";
export const USAGE_PATH = "/usage";
export const SEATS_PATH = "/seats";
/** Platform adds these billing routes against packages/billing-core (pending). */
export const CHECKOUT_PATH = "/checkout";
export const PORTAL_PATH = "/portal";
/** Hosted AI prepaid credit top-up & auto-reload routes through BillingGate (#5212). */
export const AI_TOPUP_CHECKOUT_PATH = "/ai/topup-checkout";
export const AI_TOPUPS_PATH = "/ai/topups";
export const AI_AUTO_RELOAD_PATH = "/ai/auto-reload";

/**
 * The billing refusal codes a caller may act on from a 400: the month itself
 * is bad, or (billing from before #2580) a body key it does not know.
 */
export const BILLING_REFUSAL_CODES = ["bad_month"] as const;
/** Only /checkout and /seats read a 400 bad_body (a key billing from before #2580 doesn't know). */
const BAD_BODY_PATHS: readonly string[] = [CHECKOUT_PATH, SEATS_PATH];
export type BillingRefusalCode =
  | (typeof BILLING_REFUSAL_CODES)[number]
  | "bad_body";
/** Billing's 409 from POST /portal when the install has no Stripe customer. */
export const NO_CUSTOMER_CODE = "no_customer" as const;
/** Billing's 409 from POST /checkout when the install already pays. */
export const SUBSCRIPTION_EXISTS_CODE = "subscription_exists" as const;
/**
 * Billing's 409 from POST /checkout and /ai/topup-checkout when the offer's
 * quote expired or no longer matches (#5702). Nothing was created or charged.
 */
export const QUOTE_MISMATCH_CODE = "quote_mismatch" as const;
type RefusalCode =
  | BillingRefusalCode
  | typeof NO_CUSTOMER_CODE
  | typeof SUBSCRIPTION_EXISTS_CODE
  | typeof QUOTE_MISMATCH_CODE;
/** The 409 codes each path may answer; any other 409 stays a plain failure. */
const CONFLICTS: Partial<Record<string, readonly RefusalCode[]>> = {
  [PORTAL_PATH]: [NO_CUSTOMER_CODE],
  [CHECKOUT_PATH]: [SUBSCRIPTION_EXISTS_CODE, QUOTE_MISMATCH_CODE],
  [AI_TOPUP_CHECKOUT_PATH]: [QUOTE_MISMATCH_CODE],
};

/** Nothing reached billing, or it answered with a failure we can't act on. */
export class BillingUnavailableError extends Error {
  constructor(
    /** A fixed category, safe to log: no_gate, unconfigured, gate_refused, stale, network, retry, http_<status>, bad_answer. */
    public why: string,
    /**
     * Billing's own error code, set only for a non-gate 400 (BILLING_REFUSAL_CODES) or a
     * 409 listed for the path (CONFLICTS) whose small JSON body is exactly
     * that code; else unset.
     */
    public code?: RefusalCode,
  ) {
    super(`billing unavailable: ${why}`);
    this.name = "BillingUnavailableError";
  }
}

const kids = new BoundedMemo<string>();
const kidOf = async (signingKey: string): Promise<string> => {
  const hit = kids.get(signingKey);
  if (hit !== undefined) return hit;
  const k = await keyId(await publicFromPkcs8(signingKey));
  kids.set(signingKey, k);
  return k;
};

/** The install id and signing key, or BillingUnavailableError("unconfigured"). */
function identity(env: Env): { install: string; key: string } {
  const install = env.INSTALL_ID?.trim();
  const key = env.BROKER_SIGNING_KEY?.trim();
  if (!install || !key) throw new BillingUnavailableError("unconfigured");
  return { install, key };
}

/**
 * The signed POST for `path`: the exact body text, its kid and signature.
 * Exported for tests (the mock gate verifies it as billing does).
 */
export async function signedBillingRequest(
  env: Env,
  path: string,
  fields: Record<string, unknown>,
  now: number,
): Promise<Request> {
  const { install, key } = identity(env);
  const text = JSON.stringify({ install, ts: now, ...fields });
  const kid = await kidOf(key);
  return new Request(`${BILLING_ORIGIN}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-oa-kid": kid,
      "x-oa-sig": await signRequest(key, path, kid, text),
    },
    body: text,
    redirect: "manual",
  });
}

/** A 503 whose small JSON body is billing's { error: "retry" }. Reads the body. */
async function isRetry(res: Response): Promise<boolean> {
  try {
    const t = await res.text();
    if (t.length > 256) return false;
    const j = JSON.parse(t) as { error?: unknown } | null;
    return j?.error === "retry";
  } catch {
    return false;
  }
}

/**
 * The allowlisted billing code from a small JSON body ({ error }), or
 * undefined (unparseable, oversized or any other code). Reads the body.
 */
async function refusalCode(
  res: Response,
  allowed: readonly RefusalCode[],
): Promise<RefusalCode | undefined> {
  try {
    const t = await res.text();
    if (t.length > 256) return undefined;
    const j = JSON.parse(t) as { error?: unknown } | null;
    return allowed.find((c) => c === j?.error);
  } catch {
    return undefined;
  }
}

/**
 * One call through the gate: the JSON answer of a 2xx, else
 * BillingUnavailableError. Never logs a body, header or URL.
 */
export async function billingCall(
  env: Env,
  path: string,
  fields: Record<string, unknown> | null,
  now: number,
): Promise<unknown> {
  const gate = billingGate();
  if (!gate) throw new BillingUnavailableError("no_gate");
  const req =
    fields === null
      ? new Request(`${BILLING_ORIGIN}${path}`, {
          method: "GET",
          redirect: "manual",
        })
      : await signedBillingRequest(env, path, fields, now);
  let res: Response;
  try {
    res = await gate.fetch(req);
  } catch (e) {
    throw new BillingUnavailableError(
      isStaleStubError(e) ? "stale" : "network",
    );
  }
  if (!res.ok) {
    const refused = res.headers.get(GATE_HEADER) === "1";
    // Billing's 503 { error: "retry" }: Stripe still has the same
    // idempotent request in progress (Platform #858). The caller may resend
    // the same signed body once.
    if (!refused && res.status === 503 && (await isRetry(res)))
      throw new BillingUnavailableError("retry");
    // A 400's bad_month, or a 409 the path may answer: nothing else.
    const allowed =
      refused || res.status === 400
        ? refused
          ? []
          : BAD_BODY_PATHS.includes(path)
            ? ([...BILLING_REFUSAL_CODES, "bad_body"] as const)
            : BILLING_REFUSAL_CODES
        : res.status === 409
          ? (CONFLICTS[path] ?? [])
          : [];
    const code = allowed.length ? await refusalCode(res, allowed) : undefined;
    await res.body?.cancel().catch(() => {});
    throw new BillingUnavailableError(
      refused ? "gate_refused" : `http_${res.status}`,
      code,
    );
  }
  try {
    return await res.json();
  } catch {
    throw new BillingUnavailableError("bad_answer");
  }
}
