import type {
  DomainUnprovenDetails,
  LoginSettingsPut,
  Member,
} from "@oa/shared";
import { planOfMember } from "../auth/authz.js";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import { userActor } from "./audit.js";
import { firstUnproven, loginEditable, soloPlan } from "./login.js";
import { applyLoginChange } from "./login-apply.js";
import { ensureSeatLimit, setSeatLimit } from "./seat-limit.js";

/** Whether sign-in domains are a setting here; self-host has server config. */
export const platformLoginDomains = (env: Env): boolean => env.HOSTED === "1";

/** Every domain must be the verified Workspace domain `hd` (#2520). */
export function requireProvenDomains(
  domains: readonly string[],
  hd: string | null | undefined,
): void {
  const domain = firstUnproven(domains, hd);
  if (domain === null) return;
  const details: DomainUnprovenDetails = { domain };
  throw new ApiError(
    "domain_unproven",
    "Log in with Google as someone on that domain to add it.",
    details,
  );
}

/**
 * The owner's sign-in domain change, for Settings and for an approved
 * configuration Ask (#5431). The caller has already checked login.manage and
 * a fresh login; `hd` is that login's verified Workspace domain.
 */
export async function changeLoginDomains(
  env: Env,
  user: Member,
  hd: string | null | undefined,
  body: LoginSettingsPut,
): Promise<void> {
  requireProvenDomains(body.domains, hd);
  if (soloPlan(planOfMember(user)) || !loginEditable(env))
    throw new ApiError(
      "apply_pending",
      "This instance can't apply a login change yet; try again later.",
    );
  // #2580: turning the join on stores its seat limit BEFORE the platform
  // is asked, so the join can never go live without it, even when the
  // platform accepts and the answer is lost (login_unavailable). The
  // owner's number, or the default (members + 10) when none is sent and
  // none is stored. It stays stored whatever the platform answers: the
  // limit only acts while the join is on, and a retry sends it again.
  if (body.autoJoin) {
    if (body.seatLimit !== undefined)
      await setSeatLimit(env, body.seatLimit, userActor(user.id));
    else await ensureSeatLimit(env);
  }
  // Hosted with the platform's gate: it applies the change (a redeploy in
  // about a minute). Fails closed: a refusal is its reason, no answer is
  // login_unavailable, and nothing else changes here either way.
  await applyLoginChange(env, {
    ownerUserId: user.id,
    hd: (hd ?? "").toLowerCase(),
    domains: body.domains,
    autoJoin: body.autoJoin,
  });
}
