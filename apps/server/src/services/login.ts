// Login for invited people (#2520): the ways in for one address, and the
// login settings (domains, joining rule) with the owner's proof of a domain.
import { normalizeEmail } from "@oa/auth-core";
import type { InviteReach, LoginSettings, Role } from "@oa/shared";
import { loginEditableProp, loginGate } from "../auth/broker-transport.js";
import { authConfig } from "../auth/config.js";
import { providerGenerations } from "../auth/provider-sessions.js";
import type { EffectivePlan } from "../billing/plan.js";
import { memberCount } from "../billing/seats.js";
import { stmt } from "../db/stmt.js";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import { loginApplying } from "./login-apply.js";
import { USER_NOTICE_PREFIX } from "./notices.js";
import { inviteReach, type Reach, waysOf } from "./reach.js";
import { readSeatLimit } from "./seat-limit.js";

const REMOVED =
  "select role, status_changed_at as at from users where email = ?1 and status = 'removed' limit 1";

/**
 * InviteReach for one address: the ways in as the row an invite would create
 * (`role`), and `removed` when the address belongs to a removed person.
 * `email` must be normalized.
 */
export async function reachFor(
  env: Env,
  email: string,
  role: Role = "member",
): Promise<{ reach: InviteReach; raw: Reach }> {
  const raw = await inviteReach(env, email, role);
  const gone = await stmt(env.DB, REMOVED)
    .bind(email)
    .first<{ role: string; at: number | null }>();
  return {
    raw,
    reach: {
      ways: waysOf(raw),
      ...(gone
        ? { removed: { at: new Date(gone.at ?? 0).toISOString() } }
        : {}),
    },
  };
}

/** GET R.memberReach: `email` is the raw query value. */
export async function reachForQuery(
  env: Env,
  raw: string,
): Promise<InviteReach> {
  const email = normalizeEmail(raw);
  if (!email) throw new ApiError("bad_request", "Invalid email");
  return (await reachFor(env, email)).reach;
}

const SEEN = "login_first_invite";
// Under the per-user notice prefix, which the install-wide settings read skips.
const seenKey = (userId: string) => `${USER_NOTICE_PREFIX}${userId}:${SEEN}`;

export async function markFirstInviteSeen(
  env: Env,
  userId: string,
): Promise<void> {
  await stmt(
    env.DB,
    "insert into settings (key, value) values (?1, ?2) on conflict (key) do nothing",
  )
    .bind(seenKey(userId), String(Date.now()))
    .run();
}

/**
 * Whether the instance may apply a login-settings change itself (#2520): a
 * hosted install whose invocation carries the platform's LOGIN gate AND its
 * LOGIN_EDITABLE prop set to true (#2802). The gate alone isn't enough: opt-outs
 * ride it too, so the platform binds it everywhere. Self-host sets them in
 * setup; without the gate or the prop nothing can be applied (PUT answers 409
 * apply_pending without calling the gate, GET says editable: false).
 */
export const loginEditable = (env: Env): boolean =>
  env.HOSTED === "1" && loginGate() !== null && loginEditableProp();

/** Hosted Solo (or the pre-Solo free tier): login settings never apply there. */
export const soloPlan = (plan: EffectivePlan | null | undefined): boolean =>
  plan?.tier === "solo" || plan?.tier === "free";

/** GET R.loginSettings. `userId` is the caller. */
export async function loginSettings(
  env: Env,
  userId: string,
  hd: string | null = null,
  plan: EffectivePlan | null = null,
): Promise<LoginSettings> {
  const cfg = authConfig(env);
  // Solo: no login domains, no joining; the owner can't change that.
  const solo = soloPlan(plan);
  const domains = solo ? [] : [...cfg.domains];
  const [seen, joined, seatLimit, members, gens] = await Promise.all([
    stmt(env.DB, "select 1 as x from settings where key = ?1")
      .bind(seenKey(userId))
      .first(),
    domains.length === 0
      ? Promise.resolve({ n: 0 })
      : stmt(
          env.DB,
          `select count(*) as n from users where status = 'active'
            and lower(substr(email, instr(email, '@') + 1)) in (select value from json_each(?1))`,
        )
          .bind(JSON.stringify(domains))
          .first<{ n: number }>(),
    readSeatLimit(env),
    memberCount(env),
    providerGenerations(env),
  ]);
  return {
    domains,
    autoJoin: !solo && cfg.domainJoin === "member",
    editable: !solo && loginEditable(env),
    ...(!solo &&
    (await loginApplying(env, {
      domains,
      autoJoin: cfg.domainJoin === "member",
    }))
      ? { applying: true as const }
      : {}),
    provable: hd ? hd.toLowerCase() : null,
    joined: joined?.n ?? 0,
    firstInviteSeen: seen !== null,
    seatLimit,
    members,
    providers: {
      microsoft: {
        configured: cfg.microsoft !== null,
        enabled: Boolean(gens.microsoft),
      },
      github: {
        configured: cfg.github !== null,
        enabled: Boolean(gens.github),
      },
      apple: {
        configured: cfg.apple !== null,
        enabled: Boolean(gens.apple),
      },
    },
  };
}

/**
 * The first domain in `domains` that isn't the verified tenant (hd) of the
 * owner's fresh login, or null when every one is proven (an empty list is).
 */
export function firstUnproven(
  domains: readonly string[],
  tenant: string | null | undefined,
): string | null {
  const t = tenant?.toLowerCase();
  return domains.find((d) => !t || d.trim().toLowerCase() !== t) ?? null;
}
