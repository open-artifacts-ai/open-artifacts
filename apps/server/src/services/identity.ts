import { googleEvidenceStrong, inDomains, normalizeEmail } from "@oa/auth-core";
import {
  type AuthMethod,
  type Member,
  newId,
  type Role,
  type SignInMethod,
  SignInMethodProviderSchema,
  type SignInMethodRemoved,
  type SignInMethods,
} from "@oa/shared";
import { logAuth } from "../auth/audit.js";
import {
  callerOf,
  capOfCaller,
  inviteTtlDays,
  isAdminRow,
  managesAdmins,
} from "../auth/authz.js";
import {
  type AuthConfig,
  codesAvailable,
  type IdentityProvider,
} from "../auth/config.js";
import { holdsLiveGrantRaw } from "../auth/grants.js";
import { isGuestRole, orgCan } from "../auth/policy.js";
import {
  isLinkOnlyProvider,
  type LinkOnlyProvider,
  providerGeneration,
} from "../auth/provider-sessions.js";
import type { VerifiedIdentity } from "../auth/providers/types.js";
import { authProviders } from "../auth/sign-in.js";
import { stmt } from "../db/stmt.js";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import { requireCompletedIdentityResetGrants } from "../mcp/oauth-receipts.js";
import { revokeUserLive } from "../runtime/revoke.js";
import { audit, inviteAcceptAudit, signInAudit, userActor } from "./audit.js";
import { directoryAllowsLinkedSignIn } from "./directory.js";
import { moveUserEmail } from "./email-move.js";
import { outsiderLoginOff } from "./outside.js";
import {
  readSeatLimit,
  SEAT_OK_SQL,
  seatLimitAllows,
  seatLimitRefused,
} from "./seat-limit.js";
import {
  getUserWithEpoch,
  identityLinkStmts,
  inviteLoginName,
  toMember,
} from "./users.js";

// Admission and account linking for direct sign-in (P2). identities
// (provider, subject) is the only link; email links an existing ACTIVE row at
// most once, never a removed or suspended one.

export type AdmitResult =
  | { ok: true; user: Member; sessionEpoch?: number }
  | {
      ok: false;
      reason:
        | "tenant"
        | "identity_conflict"
        | "removed"
        | "no_access"
        /** Weak evidence for a first link to an existing row: the code step (slice 2) is not built, so refused. */
        | "needs_code"
        /** A never-signed-in invited row past its window (30 days, 7 for an admin). */
        | "invite_expired"
        /** #2580: a new member by the domain join, past its seat limit. */
        | "seat_limit";
    };

type UserRow = {
  id: string;
  email: string;
  name: string;
  displayName: string | null;
  role: string;
  lastSeenAt: number | null;
  status: string;
};

const USER_COLS =
  "u.id, u.email, u.name, u.display_name as displayName, u.role, u.last_seen_at as lastSeenAt, u.status";

const BY_SUBJECT = `select ${USER_COLS}, u.session_epoch as sessionEpoch from identities i join users u on u.id = i.user_id
  where i.provider = ?1 and i.subject = ?2 limit 1`;
// subject: the row's link for THIS provider (?2), so another provider's link
// is never an identity_conflict.
const BY_EMAIL = `select ${USER_COLS}, u.invited_at as invitedAt, (select subject from identities i where i.user_id = u.id and i.provider = ?2) as subject
  from users u where u.email = ?1 limit 1`;

const AN_OWNER = "select 1 as x from users where role = 'owner' limit 1";

const member = (r: UserRow) => toMember(r as Parameters<typeof toMember>[0]);

const logDrift = () => logAuth({ evt: "email_drift", outcome: "kept" });

/**
 * Google and Access keep today's admission (#3087). Any other provider is
 * link-only: it signs in by a linked subject, and otherwise only reaches an
 * existing active row through the emailed code. It never creates a row,
 * promotes a guest, becomes the owner, or follows email drift.
 */
const linkOnly = (p: IdentityProvider): boolean =>
  p !== "google" && p !== "access";

/** Synced user denied by customer_mismatch: link-only logins cannot break-glass. */
const MISMATCH_BOUND_SQL = `(exists (select 1 from directory_state where key = 'sync.state' and value = 'customer_mismatch')
  and exists (select 1 from identities i where i.user_id = users.id and i.provider = 'google' and i.directory_bound = 1))`;

/** Name, last-seen and owner role on sign-in; never a guest's role (#2590). */
async function touch(
  env: Env,
  row: UserRow,
  id: VerifiedIdentity,
  now: number,
  opts?: { expectedEpoch?: number },
): Promise<Member | null> {
  const isLink = linkOnly(id.provider);
  // An email-bound identity never becomes the owner (#2520).
  // Nor does a link-only provider's.
  const owner = id.bound || isLink ? "" : normalizeEmail(env.OWNER_EMAIL ?? "");
  // The role is kept from the row's CURRENT role, in SQL, never written back
  // from the read above: an admin demotion racing this sign-in sticks (P3 T6).
  // No login path changes a guest's role (#2590): only an admin's invite makes
  // a member, a listed domain or not.
  // OWNER_EMAIL becomes owner only while no owner row exists (one owner).
  // An active row only: a user who stopped being active mid-sign-in matches
  // no row, gets no auth.signin row, and is refused (null). The admission
  // and its audit row commit together.
  const [, res] = await env.DB.batch<UserRow>([
    // Before the update below, which sets last_seen_at (invite.accept reads it).
    inviteAcceptAudit(env, row.id),
    stmt(
      env.DB,
      `update users set last_seen_at = ?1, name = coalesce(?2, name),
         display_name = case when invited_at is not null and last_seen_at is null and ?5 is not null then null else display_name end,
         role = case when ?4 = 1 and not exists (select 1 from users where role = 'owner') then 'owner'
                     else role end
       where id = ?3 and status = 'active'
         and (?6 is null or session_epoch = ?6)
         and (?7 = 0 or not ${MISMATCH_BOUND_SQL})
       returning id, email, name, display_name as displayName, role, last_seen_at as lastSeenAt, status`,
    ).bind(
      now,
      id.name,
      row.id,
      owner && row.email === owner ? 1 : 0,
      inviteLoginName(id.name, row.email),
      opts?.expectedEpoch ?? null,
      isLink ? 1 : 0,
    ),
    signInAudit(env, row.id, id.provider, id.tenant, {
      sql: "changes() > 0",
      args: [],
    }),
  ]);
  const out = res?.results[0];
  return out ? member(out) : null;
}

/**
 * Moves a linked user to their new verified address when nobody else has it,
 * with their shares (moveUserEmail: a freed address inherits nothing).
 */
async function followDrift(
  env: Env,
  row: UserRow,
  email: string,
  id: VerifiedIdentity,
): Promise<UserRow> {
  if (email === row.email) return row;
  // Only strong evidence for the NEW address moves a row, and never an
  // email-bound identity: otherwise a login whose hd is not a listed domain
  // (or a consumer account on a work address) could walk a row onto another
  // address, in-domain ones included (#2520 M1, Axe 4). The user keeps
  // their old address and still signs in by subject.
  if (id.bound || !googleEvidenceStrong(email, true, id.hd ?? id.tenant)) {
    logDrift();
    return row;
  }
  // Never onto OWNER_EMAIL: drift must not hand anyone the owner address
  // (moveUserEmail refuses it too).
  try {
    const out = await moveUserEmail(env, row.id, row.email, email);
    if (out) return out;
  } catch {
    // A concurrent insert took the address: keep the old one.
  }
  logDrift();
  return row;
}

/**
 * Admits a verified Google identity:
 * 1. The tenant (hd) must still be a verified domain (no domains: no check).
 * 2. Linked (provider, subject): that user, unless not active (removed);
 *    follow email drift when the new address is free.
 * 3. Unlinked: an existing row with the email must be active (else removed)
 *    and have no other Google link (else identity_conflict); a new row needs
 *    join = member or OWNER_EMAIL (else no_access). Created and linked in one
 *    race-safe batch (identityLinkStmts).
 * Any other provider (linkOnly) skips rules 1 and 3 and drift: see
 * admitLinkOnly.
 * A guest promoted to member here is safe: hd proves domain membership. With
 * no domains (no tenant) a guest stays a guest: nothing proves membership.
 */
export async function admit(
  env: Env,
  cfg: AuthConfig,
  raw: VerifiedIdentity,
  now = Date.now(),
): Promise<AdmitResult> {
  // No domains: there is no tenant, whatever the token said.
  // An email-bound identity has no tenant, whatever else it carries.
  const id: VerifiedIdentity =
    cfg.domains.length === 0 || raw.bound ? { ...raw, tenant: null } : raw;
  if (linkOnly(id.provider)) return admitLinkOnly(env, id, now);
  if (!id.bound && !googleTenantOk(cfg, id.tenant))
    return { ok: false, reason: "tenant" };
  const email = normalizeEmail(id.email);
  if (!email) return { ok: false, reason: "no_access" };

  const linked = await stmt(env.DB, BY_SUBJECT)
    .bind(id.provider, id.subject)
    .first<UserRow>();
  if (linked) {
    if (linked.status !== "active") return { ok: false, reason: "removed" };
    // A guest a share made, with no share left: no way in (#2590).
    if (
      (await unsharedGuest(env, linked)) ||
      (isGuestRole(linked.role as Role) &&
        (await outsiderLoginOff(env, linked.id, linked.email)))
    )
      return { ok: false, reason: "no_access" };
    return admitted(
      await touch(env, await followDrift(env, linked, email, id), id, now),
    );
  }

  const existing = await stmt(env.DB, BY_EMAIL).bind(email, id.provider).first<
    UserRow & {
      subject: string | null;
      invitedAt: number | null;
    }
  >();
  if (existing && existing.status !== "active")
    return { ok: false, reason: "removed" };
  if (existing?.subject) return { ok: false, reason: "identity_conflict" };
  if (
    existing &&
    ((await unsharedGuest(env, existing)) ||
      (isGuestRole(existing.role as Role) &&
        (await outsiderLoginOff(env, existing.id, existing.email))))
  )
    return { ok: false, reason: "no_access" };
  if (existing) {
    // A pending invite (invited_at set, never signed in) lapses; a re-invite
    // refreshes it. Rows nobody invited (directory sync, share guests) never do.
    // A colleague whose token hd is a listed domain, with join = member, is
    // not blocked by a lapsed non-admin invite: the domain path would admit
    // them anyway, so the row links as that path would (the strong-evidence
    // check below still applies). An admin's lapsed invite always holds.
    const domainJoins =
      Boolean(id.tenant) &&
      cfg.domainJoin === "member" &&
      !isAdminRow(existing.role);
    if (!domainJoins && inviteLapsed(existing, now))
      return { ok: false, reason: "invite_expired" };
    // First link of this Google account to an existing row (invited, code-only
    // member or admin, guest): only strong evidence links directly (#2520
    // M1). Weak evidence needs the emailed code, which slice 2 builds; until
    // then it is refused. The token's hd, never the address, decides.
    if (
      !id.emailVerified ||
      !googleEvidenceStrong(email, true, id.hd ?? id.tenant)
    )
      return { ok: false, reason: "needs_code" };
  }
  // OWNER_EMAIL is special only while no owner exists; then normal join rules.
  const isOwner =
    email === normalizeEmail(env.OWNER_EMAIL ?? "") &&
    !(await stmt(env.DB, AN_OWNER).first());
  // No row: a bound identity (#2520) never creates a member or the owner,
  // whatever AUTH_DOMAIN_JOIN says. Nor does an address no join rule admits.
  // Either way a live share to the exact address makes a GUEST (#2590), on
  // strong evidence only (weak: needs_code; no share: no_access). A guest
  // stays a guest, a listed domain or not.
  let role: Role = isOwner ? "owner" : "member";
  if (!existing && (id.bound || !googleNewRowOk(cfg, isOwner))) {
    if (!(await stmt(env.DB, SHARED).bind(email).first()))
      return { ok: false, reason: "no_access" };
    // The owner's switch (#2590): off ends share-made guests' logins.
    if (await outsiderLoginOff(env, null, email))
      return { ok: false, reason: "no_access" };
    if (
      !id.emailVerified ||
      !googleEvidenceStrong(email, true, id.hd ?? id.tenant)
    )
      return { ok: false, reason: "needs_code" };
    role = "guest";
  }
  // #2580: a new member made by the domain join (no row, not the owner)
  // stops at the seat limit: read first, then enforced again in the insert
  // itself (SEAT_OK_SQL), so two joins can't both take the last seat.
  // Invites, guests and existing rows never do.
  const joining = !existing && role === "member";
  const refuse = async (limit: number | null): Promise<AdmitResult> => {
    // A refusal always has a saved limit; null never refuses (no limit).
    if (limit !== null) await seatLimitRefused(env, email, limit, now);
    return { ok: false, reason: "seat_limit" };
  };
  if (joining) {
    const seats = await seatLimitAllows(env);
    if (!seats.ok) return refuse(seats.limit);
  }

  // An invited row (never seen) accepts its invite here: the audit statement
  // goes first, while last_seen_at is still null (the link sets it).
  const lead = existing ? [inviteAcceptAudit(env, existing.id)] : [];
  const results = await env.DB.batch<UserRow & { subject: string | null }>([
    ...lead,
    ...identityLinkStmts(env, {
      provider: id.provider,
      email,
      name: id.name,
      role,
      subject: id.subject,
      tenant: id.tenant ?? "",
      now,
      ...(joining ? { seatGuard: SEAT_OK_SQL } : {}),
    }),
  ]);
  const row = results[2 + lead.length]?.results[0];
  // The guarded insert found no seat left (a join raced for the last one).
  if (!row && joining) {
    const limit = await readSeatLimit(env);
    if (limit !== null) return refuse(limit);
  }
  if (!row) return { ok: false, reason: "no_access" };
  if (row.status !== "active") return { ok: false, reason: "removed" };
  if (row.subject !== id.subject)
    return { ok: false, reason: "identity_conflict" };
  return admitted(await touch(env, row, id, now));
}

/** Returning subjects use their stored directory identity. All first attempts
 * get the same response. Only verified provider email can create a link
 * cookie, and mailbox eligibility is evaluated by the code delivery path.
 */
async function admitLinkOnly(
  env: Env,
  id: VerifiedIdentity,
  now: number,
): Promise<AdmitResult> {
  if (
    !isLinkOnlyProvider(id.provider) ||
    !(await providerGeneration(env, id.provider))
  )
    return { ok: false, reason: "no_access" };
  const blocked = async (r: UserRow) =>
    (await unsharedGuest(env, r)) ||
    (isGuestRole(r.role as Role) &&
      (await outsiderLoginOff(env, r.id, r.email)));
  const linked = await stmt(env.DB, BY_SUBJECT)
    .bind(id.provider, id.subject)
    .first<UserRow & { sessionEpoch: number }>();
  if (linked) {
    if (linked.status !== "active") return { ok: false, reason: "removed" };
    // Refuse customer_mismatch (including a protected owner, since link-only
    // sessions cannot break-glass) and epoch drift before touching last_seen_at
    // or writing an auth.signin audit row.
    const current = await getUserWithEpoch(env, linked.id);
    if (!current || current.sessionEpoch !== linked.sessionEpoch)
      return { ok: false, reason: "no_access" };
    if (
      !(await directoryAllowsLinkedSignIn(env, current.user)) ||
      (await blocked(linked))
    )
      return { ok: false, reason: "no_access" };
    const user = await touch(env, linked, { ...id, name: null }, now, {
      expectedEpoch: linked.sessionEpoch,
    });
    // Keep the epoch observed with the subject. A racing admin reset or
    // customer_mismatch must never touch the row or issue a session.
    return user
      ? { ok: true, user, sessionEpoch: linked.sessionEpoch }
      : { ok: false, reason: "removed" };
  }
  return { ok: false, reason: "needs_code" };
}

/**
 * A guest a share made (no invite) who has no share left, and no space role:
 * they exist only through shares, so they can't log in (#2590). Normally the
 * last share's removal has deactivated them already; this is the fence.
 */
const UNSHARED = `select 1 as x from users u where u.id = ?1 and u.role = 'guest'
  and u.invited_at is null
  and not ${holdsLiveGrantRaw("u.email")}
  and not exists (select 1 from space_members sm where sm.user_id = u.id)`;
const unsharedGuest = async (env: Env, row: { id: string; role: string }) =>
  isGuestRole(row.role as Role) &&
  (await stmt(env.DB, UNSHARED).bind(row.id).first()) !== null;

/**
 * A pending invite that has lapsed: invited_at set (inviteMember only), never
 * signed in, older than 30 days (7 for an admin). The owner never lapses.
 */
export const inviteLapsed = (
  row: { role: string; invitedAt: number | null; lastSeenAt: number | null },
  now: number,
): boolean =>
  row.invitedAt !== null &&
  row.lastSeenAt === null &&
  (inviteTtlDays(row.role) ?? Infinity) * 86_400_000 < now - row.invitedAt;

/** Google admission rule 1: the tenant (hd) is a verified domain. */
export const googleTenantOk = (
  cfg: AuthConfig,
  tenant: string | null | undefined,
): boolean => cfg.domains.length === 0 || inDomains(cfg.domains, tenant);

/** Google admission rule 3: a verified identity with no user row gets one (join = member, or OWNER_EMAIL). */
export const googleNewRowOk = (cfg: AuthConfig, isOwner: boolean): boolean =>
  isOwner || (cfg.domains.length > 0 && cfg.domainJoin === "member");

/** touch's result: null (no longer active mid-sign-in) is refused, fail closed. */
const admitted = (user: Member | null): AdmitResult =>
  user ? { ok: true, user } : { ok: false, reason: "removed" };

/**
 * Why a code isn't allowed, for the log only (#2656): a fixed word, never the
 * address. bad_address: not an address. row_inactive: the row is removed or
 * suspended. linked: (link codes only, linkEligibility) the row already has a
 * link for the requested provider. invite_expired: a never-signed-in invite past its window.
 * domain_codes_off / domain_no_join: an address in the login domains with no
 * row (or a guest row there), where codes are off or a new address can't join.
 * no_share: no row and no live share. outsider_off: the owner's
 * outside-sharing switch is off.
 */
export type CodeWhy =
  | "bad_address"
  | "row_inactive"
  | "linked"
  | "invite_expired"
  | "domain_codes_off"
  | "domain_no_join"
  | "no_share"
  | "outsider_off";

export type CodeEligibility =
  | { kind: "member"; userId: string | null; role: Role }
  | { kind: "guest"; userId: string | null }
  | { kind: "none"; reason?: "invite_expired"; why: CodeWhy };

/** The user row codeRule reads, by email (?1). */
export const ELIGIBILITY = `select u.id, u.role, u.status, u.email_recycled as emailRecycled,
    u.invited_at as invitedAt, u.last_seen_at as lastSeenAt,
    exists (select 1 from identities i where i.user_id = u.id) as linked
  from users u where u.email = ?1 limit 1`;
/**
 * ELIGIBILITY for linking a `?2` identity (#3087): linked is a link for THAT
 * provider only, so a Google-linked member can add GitHub. Plain code
 * sign-in uses its own mailbox eligibility rules.
 */
const LINK_ELIGIBILITY = `select u.id, u.role, u.status, u.email_recycled as emailRecycled,
    u.invited_at as invitedAt, u.last_seen_at as lastSeenAt,
    exists (select 1 from identities i where i.user_id = u.id and i.provider = ?2) as linked
  from users u where u.email = ?1 limit 1`;
// A share on a deleted page admits nothing (#2598 N3).
// A folder row on a live folder admits too (#1499).
const SHARED = `select 1 as x where ${holdsLiveGrantRaw("?1")}`;

/**
 * Who may get an emailed code (no writes; checked at request and at verify),
 * #3184: every active row at its exact address keeps its own role (owner,
 * admin, member; a Google link doesn't matter), on any install with codes on,
 * unless its invite lapsed. Guest rows and addresses with no row as before:
 * - in a verified domain: only while domain codes are on (trial, Google
 *   off): a guest row keeps its role, a new address joins as member if
 *   join = member;
 * - outside the domains: a guest row, or a share and no row, as a guest.
 */
export async function codeEligibility(
  env: Env,
  cfg: AuthConfig,
  rawEmail: string,
): Promise<CodeEligibility> {
  const email = normalizeEmail(rawEmail);
  if (!email) return { kind: "none", why: "bad_address" };
  const row = await stmt(env.DB, ELIGIBILITY)
    .bind(email)
    .first<CodeRow & { invitedAt: number | null; lastSeenAt: number | null }>();
  // The same lapse as a Google sign-in (#2520): no code for an expired invite.
  if (row && row.status === "active" && inviteLapsed(row, Date.now()))
    return { kind: "none", reason: "invite_expired", why: "invite_expired" };
  const rule = await codeRule(cfg, email, row, async () =>
    Boolean(await stmt(env.DB, SHARED).bind(email).first()),
  );
  // The owner's switch (#2590): off ends share-made guests' logins by code too.
  if (
    rule.kind === "guest" &&
    (await outsiderLoginOff(env, rule.userId, email))
  )
    return { kind: "none", why: "outsider_off" };
  return rule;
}

/**
 * Who may get a code to LINK a `provider` account that admit() refused with
 * needs_code (#2590 G2, #3087): the person proved the account, the code
 * proves the mailbox. An active, unlapsed row with no link for this provider
 * (another provider's link doesn't block it) (invited member or admin, or a
 * guest); or, for Google only, no row and a live share (a guest row is made
 * at verify). Never a removed or suspended row, a guest left with no share,
 * or a row that already has a link for this provider. No write; checked at
 * request and verify.
 */
export async function linkEligibility(
  env: Env,
  rawEmail: string,
  provider: IdentityProvider,
): Promise<CodeEligibility> {
  const email = normalizeEmail(rawEmail);
  if (!email) return { kind: "none", why: "bad_address" };
  const row = await stmt(env.DB, LINK_ELIGIBILITY)
    .bind(email, provider)
    .first<CodeRow & { invitedAt: number | null; lastSeenAt: number | null }>();
  if (!row) {
    // A link-only provider never creates a row, not even a share's guest.
    if (linkOnly(provider)) return { kind: "none", why: "no_share" };
    if (!(await stmt(env.DB, SHARED).bind(email).first()))
      return { kind: "none", why: "no_share" };
    return (await outsiderLoginOff(env, null, email))
      ? { kind: "none", why: "outsider_off" }
      : { kind: "guest", userId: null };
  }
  if (row.status !== "active" || row.emailRecycled || !row.id)
    return { kind: "none", why: "row_inactive" };
  if (row.linked) return { kind: "none", why: "linked" };
  if (inviteLapsed(row, Date.now()))
    return { kind: "none", reason: "invite_expired", why: "invite_expired" };
  if (await unsharedGuest(env, { id: row.id, role: row.role }))
    return { kind: "none", why: "no_share" };
  if (isGuestRole(row.role)) {
    if (await outsiderLoginOff(env, row.id, email))
      return { kind: "none", why: "outsider_off" };
    return { kind: "guest", userId: row.id };
  }
  return { kind: "member", userId: row.id, role: row.role };
}

/** The user row codeRule reads: role, status, and whether any identity is linked. */
export type CodeRow = {
  id: string | null;
  role: Role;
  status: string;
  /** A mailbox reassigned by Workspace no longer identifies this row. */
  emailRecycled?: number;
  /** Read for linkEligibility; codeRule ignores it (#3184). */
  linked: number | boolean;
};

/**
 * codeEligibility's rule for a normalized `email` and its row (null: none);
 * `shared` is asked only for an address outside the domains with no row.
 * Also judges a row about to exist (an invite) in services/reach.ts, so the
 * rule lives in one place.
 */
export async function codeRule(
  cfg: AuthConfig,
  email: string,
  row: CodeRow | null,
  shared: () => Promise<boolean>,
): Promise<CodeEligibility> {
  if (row && (row.status !== "active" || row.emailRecycled))
    return { kind: "none", why: "row_inactive" };
  // #3184: a code proves the mailbox of the row's exact address, so any
  // owner, admin or member row signs in by code as itself, linked or not,
  // in the domains or out, Google on or off.
  if (row && !isGuestRole(row.role))
    return { kind: "member", userId: row.id, role: row.role };
  const domain = email.slice(email.lastIndexOf("@") + 1);
  if (inDomains(cfg.domains, domain)) {
    if (!cfg.domainCodes) return { kind: "none", why: "domain_codes_off" };
    if (row) return { kind: "member", userId: row.id, role: row.role };
    return cfg.domainJoin === "member"
      ? { kind: "member", userId: null, role: "member" }
      : { kind: "none", why: "domain_no_join" };
  }
  if (row) return { kind: "guest", userId: row.id };
  return (await shared())
    ? { kind: "guest", userId: null }
    : { kind: "none", why: "no_share" };
}

/**
 * The member's Google link, never the owner's, and an admin's only when the
 * actor is the owner (?3 = 1). The predicate every reset statement shares, so
 * a role change between the check and the batch can't slip past it.
 */
const TARGET_OK = `u.role <> 'owner' and (u.role <> 'admin' or ?3 = 1)`;
const RESETTABLE = `exists (select 1 from identities i join users u on u.id = i.user_id
  where i.provider = ?4 and u.id = ?1 and ${TARGET_OK})`;
/**
 * An owner or admin: only the owner may act on one (#475). Checked by role,
 * never by link, so a refusal doesn't reveal whether they are linked.
 */
const ADMIN_TARGET =
  "select 1 from users where id = ?1 and role in ('owner', 'admin')";

/**
 * Admin action (owner or admin; 404 for anyone else): removes a member's
 * Google link so their next Google sign-in links afresh (clears an
 * identity_conflict). Provider-aware (#3087): it resets `provider`'s link
 * only (Google by default, the members route's only caller today); another
 * provider's link stays, and only a Google reset sets google_relink. Never
 * the owner's link; 404 when there is none. An
 * admin's link only by the (uncapped) owner: an admin acting on an admin or
 * the owner gets 403 owner_only whether or not they are linked (it would
 * sign a peer admin out, #475), also when the target was promoted between
 * the check and the batch.
 * One D1 transaction revokes their PATs, ends their sessions and deletes the
 * link, each gated on the same predicate, so all happen or none do. OAuth
 * grants (KV) are revoked first, once the link is known to be resettable, so
 * a KV failure leaves nothing half done. A recycled address
 * that re-links inherits no credential. The row is marked google_relink, so
 * directory sync relinks this same user by email (applyUsers) rather than
 * deleting it as a recycled address.
 */
export async function resetIdentity(
  env: Env,
  actor: Member,
  userId: string,
  ctx?: Pick<ExecutionContext, "waitUntil">,
  /** The link to reset; Google by default (the members route's only caller). */
  provider: IdentityProvider = "google",
): Promise<void> {
  if (!orgCan(actor, "members.manage", { cap: capOfCaller(callerOf(actor)) }))
    throw new ApiError("not_found", "Not found");
  const owner = managesAdmins(actor) ? 1 : 0;
  // An owner or admin the actor may not act on is 403 owner_only, linked or
  // not; anything else not resettable stays a 404.
  const refuse = async (): Promise<never> => {
    if (!owner) {
      const admin = await stmt(env.DB, ADMIN_TARGET).bind(userId).first();
      if (admin)
        throw new ApiError(
          "owner_only",
          "Only the owner can reset an admin's Google link",
        );
    }
    throw new ApiError("not_found", "Not found");
  };
  const row = await stmt(env.DB, `select ${RESETTABLE} as ok`)
    .bind(userId, null, owner, provider)
    .first<{ ok: number }>();
  if (!row?.ok) await refuse();
  // Grants (KV) BEFORE the batch, unlike removeMember and setUserStatus, and
  // only once the role precheck above passed, so an owner or admin target
  // is refused before KV is touched. Here the user stays active and nothing
  // in D1 cuts off their grants, so a KV failure after the batch would leave
  // live grants with no retry path (the link is already gone). Revoking first
  // is idempotent and a failure leaves D1 untouched, so the admin can retry.
  // The only race left (a promotion between the precheck and the batch)
  // costs the target a forced reconnect, nothing more.
  const proof = await requireCompletedIdentityResetGrants(env, {
    userId,
    actorId: actor.id,
    provider,
  });
  // The cleanup receipt is not actor authority. Recheck the original target
  // predicate, current administrator and exact captured link in every member.
  const resetAuditId = newId();
  const resettable = (
    epoch: "?7" | "?7+1",
  ) => `${RESETTABLE} and exists(select 1 from settings where key=?5 and value=?6)
    and exists(select 1 from identities i join users u on u.id=i.user_id
      join users a on a.id=?10 and a.role in ('owner','admin') and a.status='active'
        and a.erased_at is null and a.guest_lapsed=0
      where u.id=?1 and u.role<>'owner' and (u.role<>'admin' or a.role='owner')
        and u.session_epoch=${epoch} and i.provider=?4 and i.subject=?8 and i.created_at=?9)`;
  const proofArgs = [
    proof.key,
    proof.value,
    proof.epoch,
    proof.subject,
    proof.created,
    actor.id,
  ];
  const preResettable = resettable("?7");
  // Only this invocation's successful exact-E update may authorize the
  // post-E+1 members. A stale E+1 at batch entry cannot borrow that phase.
  const postResettable = `${resettable("?7+1")} and exists(select 1 from audit_events where id=?11 and action='identity.reset' and actor_id=?10 and target_type='user' and target_id=?1)`;
  const results = await env.DB.batch([
    stmt(
      env.DB,
      `update tokens set revoked_at = ?2 where user_id = ?1 and revoked_at is null and ${preResettable}`,
    ).bind(userId, Date.now(), owner, provider, ...proofArgs),
    // Main gateway grants are separate D1 authority. Close known and unseen
    // grants under the same exact pre-reset actor/link/epoch predicate.
    stmt(
      env.DB,
      `update gateway_grants set revoked_at=?2 where user_id=?1 and revoked_at is null and ${preResettable}`,
    ).bind(userId, Date.now(), owner, provider, ...proofArgs),
    stmt(
      env.DB,
      `insert into settings(key,value) select 'gateway_revoked:'||?1,cast(?2 as text)
       where ${preResettable}
       on conflict(key) do update set value=cast(max(cast(settings.value as integer),cast(excluded.value as integer)) as text)`,
    ).bind(userId, Date.now(), owner, provider, ...proofArgs),
    stmt(
      env.DB,
      // google_relink: the next directory users page relinks this row by
      // email (applyUsers), never deleting it as a recycled address. Never
      // on an erased row (#1204): its address is gone, so the reset only
      // frees that Google account to come back as a new, empty person.
      // google_relink is Google's (directory sync): another provider's reset
      // leaves it as it is.
      `update users set session_epoch = session_epoch + 1,
        google_relink = case when ?4 <> 'google' then google_relink
                             when erased_at is null then 1 else 0 end
        where id = ?1 and ${preResettable}`,
    ).bind(userId, null, owner, provider, ...proofArgs),
    // Directly after the session_epoch update (gated on RESETTABLE): audited
    // only when that update changed the row, i.e. the reset happens.
    audit(
      env,
      "identity.reset",
      { type: "user", id: userId },
      userActor(actor.id),
      {
        id: resetAuditId,
        detail: { provider },
        when: { sql: "changes() > 0", args: [] },
      },
    ),
    // #1291: bus machines go with the PATs. Before the link delete below:
    // RESETTABLE reads that link, so after it this would match nothing.
    stmt(
      env.DB,
      `update bus_machines set revoked_at = ?2 where user_id = ?1 and revoked_at is null and ${postResettable}`,
    ).bind(userId, Date.now(), owner, provider, ...proofArgs, resetAuditId),
    stmt(
      env.DB,
      `delete from identities where provider = ?4
       and user_id = (select u.id from users u where u.id = ?1 and ${TARGET_OK}) and ${postResettable} returning 1`,
    ).bind(userId, null, owner, provider, ...proofArgs, resetAuditId),
  ]);
  // results[6]: the link delete's returning row.
  if (!results[6]?.results.length) await refuse();
  // Sessions and tokens are gone: their live sockets close now (P3 T7).
  // The existing positive retired control remains durable work for the fixed
  // maintenance reopen stage after this newer epoch. No hidden local budget
  // or inline second invocation; sockets still close at the original boundary.
  await revokeUserLive(env, userId, "identity reset", ctx);
}

// ------------------------------------------------ Me › Sign-in methods (#3087 slice 7)
//
// Every way a person can sign in on an instance, and whether it counts:
//
// | Way in              | Usable when                                                        | Removable from Me          |
// |---------------------|--------------------------------------------------------------------|----------------------------|
// | Google link         | Google is configured (cfg.google)                                  | yes, unless directory-bound |
// | Directory-bound     | as Google; it carries the Workspace binding every linked sign-in   | no: 409 directory_managed  |
// |   Google link       |   is checked against (directoryAllowsLinkedSignIn, #3774)          |   (admin reset only)       |
// | Microsoft, GitHub,  | the provider has a sign-in entry point (LINK_ONLY_SIGN_IN, none    | yes                        |
// |   Apple link        |   yet) and its generation is set (switched on, #3774)              |                            |
// | Access link row     | Access is offered (AUTH_PROVIDERS has access)                      | yes                        |
// | Access, no row      | Access is offered and this person has signed in with it: the       | no (nothing to remove)     |
// |                     |   current session, or an auth.signin audit row, within 30 days     |                            |
// | Email code          | codes are offered and can be sent (hosted: Turnstile configured,   | no (not a link)            |
// |                     |   as the code request requires) and codeEligibility allows them;   |                            |
// |                     |   after a removal, also as if the removed link were gone           |                            |
// | Passkey             | never: passkeys approve actions (#2263), they do not sign in       | n/a                        |
// | dev / test sessions | never: dev and test environments only                              | n/a                        |
//
// A removal must leave at least one usable way in other than the removed link.

/**
 * Link-only providers with a sign-in entry point (a start route and a
 * callback). Each is usable only when both configured in env and enabled
 * (generation set in settings or env default).
 */
const LINK_ONLY_SIGN_IN: readonly LinkOnlyProvider[] = [
  "microsoft",
  "github",
  "apple",
];

/** Evidence of an Access sign-in counts this long (auth.signin audit rows). */
export const ACCESS_EVIDENCE_MS = 30 * 86_400_000;

const REMOVABLE_PROVIDERS: ReadonlySet<string> = new Set<IdentityProvider>([
  "google",
  "microsoft",
  "github",
  "apple",
  "access",
]);

/** The cookie session a request came with: what list and remove need from it. */
export type MethodsSession = {
  /** SessionPayload.p (or "pat"); null when not a cookie session. */
  method: AuthMethod | null;
  /** The session's epoch, checked again in the removal itself. */
  epoch?: number | null;
  /** A link-only session's provider generation (SessionPayload.g). */
  generation?: string | null;
};

/**
 * Whether a link to `provider` can sign in now (see the table above).
 * Link-only providers read their generation from `gens`.
 */
function linkUsable(
  cfg: AuthConfig,
  provider: string,
  gens: ReadonlyMap<string, string | null>,
): boolean {
  if (provider === "google") return cfg.google !== null;
  if (provider === "access") return cfg.providers.has("access");
  return (
    isLinkOnlyProvider(provider) &&
    LINK_ONLY_SIGN_IN.includes(provider) &&
    cfg[provider] !== null &&
    Boolean(gens.get(provider))
  );
}

/** The SQL twin of linkUsable for another link of user ?1 than provider ?2 (?3: always-on usable providers, ?9: configured link-only providers, ?10: env-default link-only providers, JSON). */
const USABLE_OTHER_LINK = `exists (select 1 from identities i2
  where i2.user_id = ?1 and i2.provider <> ?2
    and (i2.provider in (select value from json_each(?3))
      or (i2.provider in (select value from json_each(?9))
        and (coalesce((select value from settings
            where key = 'auth.provider-generation.' || i2.provider), '') <> ''
          or (i2.provider in (select value from json_each(?10))
            and not exists (select 1 from settings
              where key = 'auth.provider-generation.' || i2.provider))))))`;

/** Email-code eligibility of `user` now (codeEligibility), or as if their links were gone. */
async function emailUsable(
  env: Env,
  cfg: AuthConfig,
  user: Member,
  asIfUnlinked: boolean,
): Promise<boolean> {
  if (!codesAvailable(env, cfg)) return false;
  if ((await codeEligibility(env, cfg, user.email)).kind === "none")
    return false;
  if (!asIfUnlinked) return true;
  const email = normalizeEmail(user.email);
  if (!email) return false;
  const row = await stmt(env.DB, ELIGIBILITY)
    .bind(email)
    .first<CodeRow & { invitedAt: number | null; lastSeenAt: number | null }>();
  if (row?.status !== "active") return false;
  if (inviteLapsed(row, Date.now())) return false;
  const rule = await codeRule(
    cfg,
    email,
    { ...row, linked: false },
    async () => false,
  );
  if (rule.kind === "none") return false;
  if (
    rule.kind === "guest" &&
    ((await unsharedGuest(env, { id: user.id, role: row.role })) ||
      (await outsiderLoginOff(env, rule.userId, email)))
  )
    return false;
  return true;
}

/** Whether `user` has signed in with Access: this session, or a recent auth.signin row. */
async function accessEvidence(
  env: Env,
  user: Member,
  session: MethodsSession,
  now: number,
): Promise<boolean> {
  if (session.method === "access") return true;
  return Boolean(
    await stmt(
      env.DB,
      `select 1 as x from audit_events where action = 'auth.signin'
        and target_id = ?1 and at >= ?2
        and json_extract(detail, '$.provider') = 'access' limit 1`,
    )
      .bind(user.id, now - ACCESS_EVIDENCE_MS)
      .first(),
  );
}

type Method = SignInMethod & { bound: boolean };

/**
 * #3087 slice 7: every way `user` can sign in on this instance (the table
 * above), for both the list and the removal. `without`: the link being
 * removed, so the result is what would remain (email judged as if unlinked).
 */
export async function signInMethodsFor(
  env: Env,
  cfg: AuthConfig,
  user: Member,
  session: MethodsSession,
  without?: string,
  now = Date.now(),
): Promise<Method[]> {
  const { results: links } = await stmt(
    env.DB,
    `select provider, created_at as createdAt, directory_bound as bound
       from identities where user_id = ?1 order by created_at asc, provider asc`,
  )
    .bind(user.id)
    .all<{ provider: string; createdAt: number; bound: number }>();
  const gens = new Map<string, string | null>();
  for (const l of links)
    if (isLinkOnlyProvider(l.provider))
      gens.set(l.provider, await providerGeneration(env, l.provider));
  const current =
    session.method === "code"
      ? "email"
      : SignInMethodProviderSchema.safeParse(session.method).data;
  const out: Method[] = [];
  for (const l of links) {
    if (l.provider === without) continue;
    const provider = SignInMethodProviderSchema.safeParse(l.provider);
    if (!provider.success) continue;
    const usable = linkUsable(cfg, l.provider, gens);
    out.push({
      provider: provider.data,
      linkedAt: new Date(l.createdAt).toISOString(),
      current: current === provider.data,
      usable,
      removable: l.bound !== 1,
      bound: l.bound === 1,
    });
  }
  if (
    !out.some((m) => m.provider === "access") &&
    cfg.providers.has("access") &&
    (await accessEvidence(env, user, session, now))
  )
    out.push({
      provider: "access",
      linkedAt: null,
      current: current === "access",
      usable: true,
      removable: false,
      bound: false,
    });
  if (await emailUsable(env, cfg, user, without !== undefined))
    out.push({
      provider: "email",
      linkedAt: null,
      current: current === "email",
      usable: true,
      removable: false,
      bound: false,
    });
  return out;
}

/** GET R.meSignInMethods: signInMethodsFor, as the API shows it. */
export async function listSignInMethods(
  env: Env,
  cfg: AuthConfig,
  user: Member,
  session: MethodsSession,
): Promise<SignInMethods> {
  const methods = await signInMethodsFor(env, cfg, user, session);
  return { methods: methods.map(({ bound: _b, ...m }) => m) };
}

const lastMethod = () =>
  new ApiError("conflict", "You cannot remove your only sign-in method", {
    reason: "last_method",
  });
const directoryManaged = () =>
  new ApiError(
    "conflict",
    "Your organization manages this Google sign-in. Ask an admin to change it.",
    { reason: "directory_managed" },
  );

/**
 * Removes one link for the caller only (#3087 slice 7). Refused with 409
 * `directory_managed` for a directory-bound Google link, and 409
 * `last_method` unless signInMethodsFor(without: provider) keeps a usable
 * way in. The delete re-checks at commit what it can: the link unbound, the
 * session still current (epoch, and a link-only session's generation), and
 * the remaining way in (another usable link, or the account unchanged since
 * the email and Access checks). One D1 batch deletes the row, bumps
 * `users.session_epoch` (every browser session ends) and writes
 * `auth.method_removed` (provider only, never the subject). The route also
 * requires a fresh sign-in (requireFreshReauth), as #3774's settings do.
 */
export async function removeSignInMethod(
  env: Env,
  cfg: AuthConfig,
  user: Member,
  session: MethodsSession,
  rawProvider: string,
  ctx?: Pick<ExecutionContext, "waitUntil">,
): Promise<SignInMethodRemoved> {
  if (!REMOVABLE_PROVIDERS.has(rawProvider))
    throw new ApiError("not_found", "Not found");
  const provider = rawProvider as IdentityProvider;
  if (typeof session.epoch !== "number")
    throw new ApiError("not_found", "Not found");

  const all = await signInMethodsFor(env, cfg, user, session);
  const target = all.find((m) => m.provider === provider && m.linkedAt);
  if (!target) throw new ApiError("not_found", "Not found");
  if (target.bound) throw directoryManaged();
  const rest = (
    await signInMethodsFor(env, cfg, user, session, provider)
  ).filter((m) => m.usable);
  if (rest.length === 0) throw lastMethod();
  // A way in that is not another link (email code, Access evidence) holds
  // only while the account is as it was read: same address, still active,
  // same epoch (any role or status change bumps it).
  const accountKept = rest.some(
    (m) => m.provider === "email" || (m.provider === "access" && !m.linkedAt),
  );
  const always = JSON.stringify(
    [
      ...(cfg.google ? ["google"] : []),
      ...(cfg.providers.has("access") ? ["access"] : []),
    ].filter((p) => p !== provider),
  );
  const configuredLinkOnly = JSON.stringify(
    LINK_ONLY_SIGN_IN.filter((p) => p !== provider && cfg[p] !== null),
  );
  const envDefaultLinkOnly = JSON.stringify(
    LINK_ONLY_SIGN_IN.filter(
      (p) => p !== provider && cfg[p] !== null && cfg.providers.has(p),
    ),
  );
  const sessionGen =
    isLinkOnlyProvider(session.method ?? "") && session.generation
      ? session.generation
      : null;

  const results = await env.DB.batch([
    stmt(
      env.DB,
      `delete from identities
       where user_id = ?1 and provider = ?2 and directory_bound = 0
         and exists (select 1 from users u where u.id = ?1 and u.status = 'active'
           and u.session_epoch = ?5 and u.email = ?6)
         and (?7 is null
           or (?7 = 'env' and not exists (select 1 from settings
             where key = 'auth.provider-generation.' || ?8))
           or coalesce((select value from settings
             where key = 'auth.provider-generation.' || ?8), '') = ?7)
         and (?4 = 1 or ${USABLE_OTHER_LINK})
       returning 1`,
    ).bind(
      user.id,
      provider,
      always,
      accountKept ? 1 : 0,
      session.epoch,
      user.email,
      sessionGen,
      session.method,
      configuredLinkOnly,
      envDefaultLinkOnly,
    ),
    // There is no per-provider session epoch; bumping users.session_epoch ends
    // all of the user's browser sessions (including the caller's own).
    stmt(
      env.DB,
      "update users set session_epoch = session_epoch + 1 where id = ?1 and changes() > 0",
    ).bind(user.id),
    audit(
      env,
      "auth.method_removed",
      { type: "user", id: user.id },
      userActor(user.id),
      {
        detail: { provider },
        when: { sql: "changes() > 0", args: [] },
      },
    ),
  ]);

  if (!results[0]?.results.length) {
    const now = await stmt(
      env.DB,
      `select i.directory_bound as bound, u.session_epoch as epoch
         from identities i join users u on u.id = i.user_id
        where i.user_id = ?1 and i.provider = ?2 limit 1`,
    )
      .bind(user.id, provider)
      .first<{ bound: number; epoch: number }>();
    if (!now) throw new ApiError("not_found", "Not found");
    if (now.bound === 1) throw directoryManaged();
    // The session ended while this request ran (another removal, an admin
    // reset, a role or status change): it changes nothing more.
    const genNow =
      sessionGen !== null
        ? await providerGeneration(env, session.method as LinkOnlyProvider)
        : null;
    if (now.epoch !== session.epoch || genNow !== sessionGen)
      throw new ApiError("unauthorized", "Your session ended. Sign in again.");
    throw lastMethod();
  }

  // Sessions ended by the epoch bump: close live sockets now (P3 T7).
  await revokeUserLive(env, user.id, "sign-in method removed", ctx);
  return { signedOut: true };
}

/** What the MCP gateway verified about a person (props v1), as admission reads it. */
export type GatewayIdentity = {
  method: "google" | "email";
  /** Normalized (auth-core normalizeEmail). */
  email: string;
  /** Google subject: set exactly when method is google. */
  sub: string | null;
  /** Google hd claim, or null. */
  hd: string | null;
};

export type GatewayAdmit =
  | { ok: true; createdAt: number }
  | {
      ok: false;
      reason: `policy:${string}`;
    };

const GATEWAY_ROW = `select id, role, status, created_at as createdAt, invited_at as invitedAt,
    last_seen_at as lastSeenAt
  from users where id = ?1 limit 1`;
const GOOGLE_LINK_OF_USER =
  "select 1 as x from identities where user_id = ?1 and provider = 'google' limit 1";

/**
 * Admission parity for a call that came through the MCP gateway (cloud #849
 * Slice 3): the same rules this install's own login applies, re-run on every
 * call for the EXISTING row `user`. The platform's index is a pointer, never
 * authority. It never creates or links a row and never touches last_seen_at.
 * A refusal is `policy:<word>`; the word is a fixed category, never an address.
 */
export async function admitGatewayIdentity(
  env: Env,
  cfg: AuthConfig,
  ident: GatewayIdentity,
  user: { id: string },
  now = Date.now(),
): Promise<GatewayAdmit> {
  const refuse = (word: string): GatewayAdmit => ({
    ok: false,
    reason: `policy:${word}`,
  });
  // Offered by this install now (config only, like the login page).
  if (!offeredMethod(env, ident.method)) return refuse("method_not_offered");
  const row = await stmt(env.DB, GATEWAY_ROW).bind(user.id).first<{
    id: string;
    role: string;
    status: string;
    createdAt: number;
    invitedAt: number | null;
    lastSeenAt: number | null;
  }>();
  if (!row) return refuse("no_access");
  if (ident.method === "google") {
    if (!googleTenantOk(cfg, ident.hd)) return refuse("tenant");
    const linked = await stmt(env.DB, BY_SUBJECT)
      .bind("google", ident.sub ?? "")
      .first<UserRow>();
    if (linked) {
      if (linked.id !== user.id) return refuse("identity_conflict");
    } else {
      // A first link would need this install's own login: a gateway call
      // never links, so a row that already has a Google link is a conflict.
      if (await stmt(env.DB, GOOGLE_LINK_OF_USER).bind(user.id).first())
        return refuse("identity_conflict");
      if (!googleEvidenceStrong(ident.email, true, ident.hd))
        return refuse("needs_code");
    }
  } else {
    const code = await codeEligibility(env, cfg, ident.email);
    if (code.kind === "none") return refuse(code.why);
  }
  if (inviteLapsed(row, now)) return refuse("invite_expired");
  return { ok: true, createdAt: row.createdAt };
}

const offeredMethod = (env: Env, method: "google" | "email"): boolean =>
  authProviders(env).providers.some((p) => p.id === method);
