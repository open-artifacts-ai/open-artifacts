// Referral qualification, install side (cloud #883, #862): the first time the
// install's OWNER takes a real first step (publishes a page, connects an
// agent), tell the platform once, through the LoginGate (POST
// /referrals/qualify). The platform looks the owner up server-side; the body
// names no install and no owner, so one marker per install is enough.
//
// - Any 200 is final: a settled marker is kept in D1 (`settings`) and the
//   install never calls again, whatever the result (qualified,
//   already_qualified, not_referred).
// - A refusal (404 not_found while the cloud flag is off, 404 no_owner, 429,
//   5xx, a timeout) or no gate at all is never settled and never an error to
//   the user: it cools down for an hour so publishes don't hammer the gate.
// - Fire and forget, in waitUntil. It never throws and never logs a body.
import { loginGate } from "../auth/broker-transport.js";
import { isInstanceOwner } from "../auth/policy.js";
import { stmt } from "../db/stmt.js";
import type { Env } from "../env.js";
import { logWarn } from "../log.js";
import { LoginGateError, loginGateCall } from "./login-gate.js";
import { NOT_A_WELCOME, SELF_TEST } from "./onboarding.js";
import { getUser } from "./users.js";

export const REFERRAL_QUALIFY_PATH = "/referrals/qualify";
export type ReferralEvent = "published_artifact" | "connected_agent";

/** One settings row: written after any 200, never removed. Its value is the time (ms). */
export const SETTLED_KEY = "referral:qualify:settled";
/** One settings row: no call before this time (ms) after a refusal or an error. */
export const NEXT_KEY = "referral:qualify:next";
/** How long a refusal or error holds off the next attempt. */
export const COOLDOWN_MS = 60 * 60 * 1000;

/** The clock (mutable only for tests). */
export const referralClock = { now: () => Date.now() };

type Ctx = Pick<ExecutionContext, "waitUntil"> | undefined;

// Per isolate: settled never un-settles; `nextAt` is the cooldown's end.
let settled = false;
let nextAt = 0;
/** People seen not to be the owner, until the time (ms): keeps every member's request off D1. */
const notOwner = new Map<string, number>();
export const resetReferralQualifyMemo = () => {
  settled = false;
  nextAt = 0;
  notOwner.clear();
};

const SETTLE = `insert into settings (key, value) values ('${SETTLED_KEY}', ?1)
  on conflict (key) do nothing`;
const HOLD = `insert into settings (key, value) values ('${NEXT_KEY}', ?1)
  on conflict (key) do update set value = excluded.value`;
const READ = `select key, value from settings where key in ('${SETTLED_KEY}', '${NEXT_KEY}')`;
/** A real page of the owner's: not the provisioner's self-test, not the seeded Welcome. */
const REAL_PAGE = `select 1 as x from artifacts where owner_id = ?1 and deleted_at is null
  and not ${SELF_TEST} and ${NOT_A_WELCOME} limit 1`;

/** Reads the markers into memory; true when a call may be made now. */
async function open(env: Env): Promise<boolean> {
  const { results } = await stmt(env.DB, READ).all<{
    key: string;
    value: string;
  }>();
  for (const r of results) {
    if (r.key === SETTLED_KEY) {
      settled = true;
      return false;
    }
    if (r.key === NEXT_KEY) nextAt = Math.max(nextAt, Number(r.value) || 0);
  }
  return referralClock.now() >= nextAt;
}

async function run(env: Env, userId: string, event: ReferralEvent) {
  if ((notOwner.get(userId) ?? 0) > referralClock.now()) return;
  if (!(await open(env))) return;
  // Owner only: a member, a guest or an agent acting for one never qualifies.
  const user = await getUser(env, userId);
  if (!user || !isInstanceOwner(user)) {
    notOwner.set(userId, referralClock.now() + COOLDOWN_MS);
    return;
  }
  if (
    event === "published_artifact" &&
    !(await stmt(env.DB, REAL_PAGE).bind(userId).first())
  )
    return;
  // Hold before the call: a hang, a crash or a refusal all cool down, and a
  // concurrent publish in this isolate sees it.
  const until = referralClock.now() + COOLDOWN_MS;
  nextAt = until;
  try {
    await loginGateCall(env, REFERRAL_QUALIFY_PATH, { event });
  } catch (e) {
    const why =
      e instanceof LoginGateError
        ? e.why
        : e instanceof Error
          ? e.name
          : "error";
    // A 2xx whose body would not parse is still a 200: final.
    if (why !== "bad_answer") {
      // No gate (self-hosted) or no key: nothing to remember across isolates.
      if (why !== "no_gate" && why !== "unconfigured") {
        await stmt(env.DB, HOLD)
          .bind(String(until))
          .run()
          .catch(() => undefined);
        logWarn("referral_qualify_refused", undefined, { why });
      }
      return;
    }
  }
  settled = true;
  await stmt(env.DB, SETTLE).bind(String(referralClock.now())).run();
}

/**
 * Called beside the first-publish and agent-connect hooks. Synchronous and
 * cheap once settled or cooling down; otherwise the work runs in `ctx.waitUntil`.
 * Never throws and never delays the caller.
 */
export function noteReferralStep(
  env: Env,
  userId: string,
  event: ReferralEvent,
  ctx?: Ctx,
): void {
  // Self-hosted has no gate: nothing to call, nothing to read.
  if (settled || referralClock.now() < nextAt || !loginGate()) return;
  const p = run(env, userId, event).catch((e) =>
    logWarn("referral_qualify_failed", undefined, {
      why: e instanceof Error ? e.name : "error",
    }),
  );
  if (ctx) ctx.waitUntil(p);
  else void p;
}
