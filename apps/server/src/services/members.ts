import { normalizeEmail } from "@oa/auth-core";
import {
  type AuditReason,
  INVITE_UNREACHABLE_MESSAGE,
  type InviteUnreachableDetails,
  type LoginWay,
  type Member,
  type MemberInvite,
  type MemberInviteResult,
  type MemberOwnsArtifactsDetails,
  type MemberPatch,
  type MemberRemovedDetails,
  type MemberStatus,
  orderSignInMethods,
  type Role,
  type Settings,
  type SettingsPatch,
} from "@oa/shared";
import {
  and,
  asc,
  eq,
  inArray,
  isNotNull,
  isNull,
  notInArray,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { assistant } from "../ai/assistant-stub.js";
import { deleteAssistantAvatarForUser } from "../ai/personalization.js";
import { isGuestInvite, managesAdmins, planOfMember } from "../auth/authz.js";
import { authConfig, type SignInProvider } from "../auth/config.js";
import { signInviteLink } from "../auth/invite-link.js";
import { isGuestRole, isInstanceOwner, isOrgAdmin } from "../auth/policy.js";
import {
  billingContactId,
  canOffboardOwnerSql,
  configuredOwnerEmail,
  contactIdSql,
  pinBillingContact,
} from "../billing/contact.js";
import {
  billingOn,
  effectivePlan,
  planError,
  requireTeamPlan,
} from "../billing/plan.js";
import { startTrialAnswer } from "../billing/store.js";
import { getDb } from "../db/client.js";
import { shares, tokens, users } from "../db/schema.js";
import { stmt } from "../db/stmt.js";
import { alertOwnerOffboarded } from "../directory/alert.js";
import { readBinding } from "../directory/store.js";
import { emailEnabled, sendEmail } from "../email/send.js";
import { inviteEmail, senderName } from "../email/templates.js";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import { logWarn } from "../log.js";
import { revokeAllGrants } from "../mcp/oauth-api.js";
import { untouchedWelcomeSql } from "../onboarding/untouched.js";
import {
  checkNothingLeft,
  deleteLibraryThreadPictures,
  drainRecallDeletes,
  ERASE_ASK_FOLLOWS_SQL,
  ERASE_USER_WORDS_SQL,
  notSealedSql,
  purgeSealed as purgeSealedImpl,
  SEALED_PURGE_LIMITS,
  type SealedPurgeLimits,
} from "../page-reads/index.js";
import {
  closeRuntimeSockets,
  MAX_CLOSE,
  revokeFanoutCap,
  revokeUserLive,
  revokeUsersLive,
} from "../runtime/revoke.js";
import { purgeNow } from "./artifacts.js";
import {
  type AuditActor,
  audit,
  inviteCreateAuditByEmail,
  userActor,
} from "./audit.js";
import { wipeUserBus } from "./bus.js";
import { type RecycledAddress, sameGoogleHolderSql } from "./email-move.js";
import { revokeUserGithubFollows } from "./github.js";
import { v10Screens } from "./invite-page.js";
import { memberIndexReady } from "./member-index.js";
import { invitedByKey, purgeSeededWelcome } from "./onboarding.js";
import { OUTSIDE_SHARING_KEY, outsideSharingOn } from "./outside.js";
import { inviteReach, waysOf } from "./reach.js";
import {
  IDENTITIES_SQL,
  identitiesOf,
  MEMBER_EXTRAS_COLS,
  type MemberExtrasRow,
  RESTRICTED_GROUPS_SQL,
  RESTRICTED_SYNC_FOR_USER,
  restrictionOf,
} from "./restriction.js";
import { directoryMode } from "./spaces.js";
import { insertUser, toMember } from "./users.js";

/** A guest with a live artifact in their personal space (notices' guestOwners); Memory (a sealed folder's pages) does not count: an admin is not told it is there. */
const GUEST_OWNS_SQL = `(users.role = 'guest' and exists (select 1 from artifacts a
  where a.space_id = users.id and a.owner_id = users.id and a.deleted_at is null
    and ${notSealedSql("a")}))`;

/**
 * Member.transferable: a suspended or removed person (any status but active,
 * as statusOf reads it) with any artifact in their personal space, trash
 * included. The same rows transferSummary counts (DEPARTED_COUNTS in
 * services/spaces.ts), on the same indexes, as an exists per row.
 */
const TRANSFERABLE_SQL = `(users.status <> 'active' and (
  exists (select 1 from artifacts a where a.space_id = users.id and a.deleted_at is null and not ${untouchedWelcomeSql("a")} and ${notSealedSql("a")})
  or exists (select 1 from artifacts a where a.owner_id = users.id and a.deleted_at is not null and a.space_id = users.id and not ${untouchedWelcomeSql("a")} and ${notSealedSql("a")})))`;

const STATUSES: readonly MemberStatus[] = ["active", "suspended", "removed"];
/** A stored status; anything unknown reads as suspended (fail closed). */
export const statusOf = (v: unknown): MemberStatus =>
  STATUSES.includes(v as MemberStatus) ? (v as MemberStatus) : "suspended";

/**
 * GET R.members?status= : members whose status (as statusOf reads it) is one
 * of `statuses`, default active. On every install (any sign-in mode) every
 * row carries status, identities and restriction, read in the same query
 * (no per-member round trip).
 */
export async function listMembers(
  env: Env,
  statuses: readonly MemberStatus[] = ["active"],
): Promise<Member[]> {
  if (!statuses.length) return [];
  const conds: SQL[] = [inArray(users.status, [...statuses])];
  // An unknown stored value reads as suspended (statusOf).
  if (statuses.includes("suspended"))
    conds.push(notInArray(users.status, [...STATUSES]));
  // An erased person (#1204) is listed nowhere: the audit log is the record.
  const where = and(or(...conds), isNull(users.erasedAt));
  const order = [asc(users.createdAt), asc(users.id)] as const;
  // In the list's own query: a row needs no request of its own.
  const owns = sql<number>`${sql.raw(GUEST_OWNS_SQL)}`;
  const flag = (r: { owns: number; transferable: number }) => ({
    ...(r.owns ? { personalArtifacts: true } : {}),
    ...(r.transferable ? { transferable: true } : {}),
  });
  const managed = await directoryManagedOf(env);
  const contact = billingOn(env) ? await billingContactId(env) : null;
  const rows = await getDb(env)
    .select({
      id: users.id,
      email: users.email,
      name: users.name,
      displayName: users.displayName,
      handle: users.handle,
      role: users.role,
      lastSeenAt: users.lastSeenAt,
      status: users.status,
      rm: users.restrictedManual,
      groups: sql<string | null>`${sql.raw(RESTRICTED_GROUPS_SQL)}`,
      idents: sql<string | null>`${sql.raw(IDENTITIES_SQL)}`,
      owns,
      transferable: sql<number>`${sql.raw(TRANSFERABLE_SQL)}`,
      // A target-row fact for directoryManaged (the owner is never synced
      // away), read in SQL: role checks stay in src/auth (authz-lint).
      isOwner: sql<number>`(users.role = 'owner')`,
    })
    .from(users)
    .where(where)
    .orderBy(...order);
  return rows.map((r) => ({
    ...toMember(r),
    status: statusOf(r.status),
    identities: identitiesOf(r),
    restriction: restrictionOf(r),
    ...flag(r),
    ...(r.isOwner && contact === r.id ? { billingContact: true } : {}),
    ...(managed(r) ? { directoryManaged: true } : {}),
  }));
}

/**
 * Member.directoryManaged (#1146): whether removing this row can be undone
 * by directory sync. While sync manages the install (syncManages), a listing
 * that finds a Workspace account at the address of a row with no Google
 * identity gives that row the deletion treatment and creates a new, active
 * row there (directory/apply.ts applyUsers), audited user.readmitted_by_sync.
 * Only for an address in AUTH_DOMAINS (applyUsers skips the rest), never the
 * owner (skipped too) and never a row already removed. A Google-linked row
 * stays removed: sync matches it by id and revives only its own removals.
 * Whether Workspace lists the address is Google's to say; this is the
 * install's side of it.
 */
async function directoryManagedOf(env: Env) {
  if (!(await syncManages(env))) return () => false;
  const domains = new Set(authConfig(env).domains);
  return (
    r: MemberExtrasRow & { email: string; status: string; isOwner: number },
  ) =>
    !r.isOwner &&
    statusOf(r.status) !== "removed" &&
    domains.has(r.email.slice(r.email.lastIndexOf("@") + 1)) &&
    !identitiesOf(r).includes("google");
}

/** One user's hosted Member fields by id (?1): read back with hostedFields. */
export const HOSTED_FIELDS = `select users.status, ${MEMBER_EXTRAS_COLS} from users where users.id = ?1`;

/** `m` with status, identities and restriction from a HOSTED_FIELDS row (as GET R.members rows carry them). */
export function hostedFields(
  m: Member,
  r: ({ status: string } & MemberExtrasRow) | undefined,
): Member {
  if (!r) return m;
  return {
    ...m,
    status: statusOf(r.status),
    identities: identitiesOf(r),
    restriction: restrictionOf(r),
  };
}

const EXISTING =
  "select id, status, guest_lapsed as guestLapsed, removed_by_sync as removedBySync from users where email = ?1 limit 1";

/**
 * Directory sync decides this install's removals: Google sync is on and a
 * Workspace is connected (the live binding and token, what sync itself needs).
 * Without them nothing syncs, so a directory removal is an admin's to undo.
 */
async function syncManages(env: Env): Promise<boolean> {
  if (directoryMode(env) !== "google") return false;
  const { binding, sealed } = await readBinding(env);
  return !!binding && !!sealed;
}

const directoryManaged = () =>
  new ApiError(
    "directory_managed",
    "Directory sync removed this member; restore them in Google Workspace",
  );
/** users.email once the directory's deletion treatment released the address. */
export const placeholder = (id: string) => `removed+${id}@invalid`;
const addressReleased = () =>
  new ApiError(
    "conflict",
    "This person's Google Workspace account was deleted, so they can't be restored. Invite them instead.",
  );
/** An erased person (#1204): never restored. */
const erasedMember = () =>
  new ApiError("member_erased", "This person was erased. Invite them instead.");

const eraseInProgress = () =>
  new ApiError(
    "erase_in_progress",
    "Erasing this account has begun, so it can't be restored. Erase again to finish.",
  );

const guestLapsed = () =>
  new ApiError(
    "guest_lapsed",
    "This guest left when their last share went; share an artifact with them to bring them back",
  );

/**
 * The 409 for an address that already has a row: guest_lapsed for a lapsed
 * guest (a new share brings them back; restore would refuse),
 * directory_managed for a directory removal while sync manages this install
 * (syncManages; sync revives them when their Workspace account is restored),
 * member_removed
 * (details { userId }, so the caller can offer R.memberRestore) when that
 * row is otherwise removed, else conflict "Already a member".
 */
async function existingConflict(env: Env, email: string): Promise<never> {
  const r = await stmt(env.DB, EXISTING).bind(email).first<{
    id: string;
    status: string;
    guestLapsed: number;
    removedBySync: number;
  }>();
  if (r && statusOf(r.status) === "removed") {
    if (r.guestLapsed !== 0) throw guestLapsed();
    // Restore would refuse it too: Google Workspace brings them back.
    if (r.removedBySync && (await syncManages(env))) throw directoryManaged();
    const details: MemberRemovedDetails = { userId: r.id };
    throw new ApiError(
      "member_removed",
      "This person was removed. Restore them instead.",
      details,
    );
  }
  throw new ApiError("conflict", "Already a member");
}

/**
 * Hosted billing, a free instance whose trial never ran: an invite or a
 * restore passes only if the trial starts. Billing unreachable (no gate, a
 * non-2xx, a bad answer): 503 billing_unavailable. Billing answers with a
 * plan that is still locked (the trial was already used): that plan's
 * refusal (403 plan_required, with details). Billing answers with an
 * unlocked plan (a paid tier): it passes.
 */
async function requireTrialStarted(env: Env): Promise<void> {
  const now = Date.now();
  const answer = await startTrialAnswer(env, now);
  if (!answer)
    throw new ApiError(
      "billing_unavailable",
      "Billing is unavailable; try again",
    );
  const lock = effectivePlan(answer, null, undefined, now).lock;
  if (lock) throw planError(lock);
}

/** A re-invite's email goes out at most once per address in this window. */
const REINVITE_COOLDOWN_MS = 600_000;

/**
 * Pre-creates the user row, then emails the invitee (best effort).
 * 400 on an invalid (non-ASCII) email, 409 if it exists (guest_lapsed for
 * a lapsed guest, member_removed with { userId } when that member was
 * otherwise removed, else conflict), 400
 * invite_unreachable (nothing created) when no sign-in method this install
 * offers could ever admit the address (review item 11). When only Google
 * might (an address outside AUTH_DOMAINS), the invite stands and the result
 * carries signIn { status: "uncertain" }. The email names only the methods
 * that admit the address.
 */
export async function inviteMember(
  env: Env,
  inviter: Member,
  input: MemberInvite,
): Promise<MemberInviteResult> {
  return (await inviteMemberOutcome(env, inviter, input)).result;
}

/**
 * inviteMember, and whether it was a re-invite (#2520): an active row that
 * was invited and never signed in keeps its row, gets a fresh invited_at and
 * the email again; the route answers 200 instead of 201. Every other existing
 * row is still a 409.
 */
export async function inviteMemberOutcome(
  env: Env,
  inviter: Member,
  input: MemberInvite,
): Promise<{ result: MemberInviteResult; reinvited: boolean }> {
  const email = normalizeEmail(input.email);
  if (!email) throw new ApiError("bad_request", "Invalid email");
  const reach = await inviteReach(env, email, input.role);
  const ways = waysOf(reach);
  if (reach.methods.length === 0 && !reach.googleUncertain) {
    // An existing row is still a 409 (conflict), not a 400.
    const there = await stmt(env.DB, EXISTING).bind(email).first<{
      status: string;
    }>();
    if (there && statusOf(there.status) !== "removed")
      await existingConflict(env, email);
    const details: InviteUnreachableDetails = {
      field: "email",
      reason: reach.inDomain ? "no_sign_in_method" : "outside_domains",
    };
    throw new ApiError(
      "invite_unreachable",
      INVITE_UNREACHABLE_MESSAGE[details.reason],
      details,
    );
  }
  // A removed person (#2520): inviting them restores them as a fresh invite.
  const gone = await stmt(env.DB, EXISTING).bind(email).first<{
    id: string;
    status: string;
  }>();
  if (gone && statusOf(gone.status) === "removed") {
    // At most the role asked for: a guest invite restores a guest; a member
    // invite restores a member (a guest row stays a guest); never an admin.
    const restored = await restoreMember(
      env,
      gone.id,
      inviter,
      undefined,
      isGuestInvite(input.role) ? "guest" : undefined,
    );
    const [back] = await getDb(env).batch([
      getDb(env)
        .update(users)
        .set({
          invitedAt: sql`max(${Date.now()}, coalesce(${users.invitedAt}, 0) + 1)`,
        })
        .where(and(eq(users.id, gone.id), eq(users.status, "active")))
        .returning(),
      inviteCreateAuditByEmail(env, email, inviter.id, restored.role),
    ]);
    const row = back[0];
    if (!row) return existingConflict(env, email);
    return await invited(env, inviter, email, row, reach, ways, true, true);
  }
  // A re-invite (#2520): an invited, never-signed-in active row gets a fresh
  // invited_at and its own invite.create row (the existing role, as a first
  // invite records it); the audit commits with the update, only when it hit.
  // Atomic against the current row so concurrent/delayed writes never reuse an
  // issuance, never move invited_at backward, and only the single caller that
  // wins the 10-minute cooldown gate advances invited_at, updates invited_by,
  // and sends a replacement email (#5958).
  const prior = await stmt(
    env.DB,
    "select role, invited_at as invitedAt from users where email = ?1",
  )
    .bind(email)
    .first<{ role: string; invitedAt: number | null }>();
  const now = Date.now();
  const [updated] = await getDb(env).batch([
    getDb(env)
      .update(users)
      .set({
        invitedAt: sql`max(${now}, coalesce(${users.invitedAt}, 0) + 1)`,
        ...(input.name ? { displayName: input.name } : {}),
      })
      .where(
        and(
          eq(users.email, email),
          eq(users.status, "active"),
          isNull(users.lastSeenAt),
          isNotNull(users.invitedAt),
          sql`${now} - ${users.invitedAt} >= ${REINVITE_COOLDOWN_MS}`,
          // Same who-may-manage rule as everywhere: only the owner (or the
          // system) refreshes an admin's invite; anyone else gets the 409. Only a
          // re-invite (an existing row) needs the check.
          sql`(${prior ? adminsOk(inviter) : 1} = 1 or ${users.role} not in ('owner', 'admin'))`,
        ),
      )
      .returning(),
    inviteCreateAuditByEmail(env, email, inviter.id, prior?.role ?? input.role),
  ]);
  const refreshed = updated[0];
  // Pending invite inside the 10-minute email cooldown: preserve invited_at
  // and invited_by and suppress duplicate email, while keeping 200 + audit.
  const throttled = refreshed
    ? undefined
    : (
        await getDb(env).batch([
          getDb(env)
            .update(users)
            .set({
              invitedAt: users.invitedAt,
              ...(input.name ? { displayName: input.name } : {}),
            })
            .where(
              and(
                eq(users.email, email),
                eq(users.status, "active"),
                isNull(users.lastSeenAt),
                isNotNull(users.invitedAt),
                sql`(${prior ? adminsOk(inviter) : 1} = 1 or ${users.role} not in ('owner', 'admin'))`,
              ),
            )
            .returning(),
          inviteCreateAuditByEmail(
            env,
            email,
            inviter.id,
            prior?.role ?? input.role,
          ),
        ])
      )[0][0];
  const again = refreshed ?? throttled;
  // Hosted billing: the first invite on a free instance passes only if the
  // 30-day trial starts (signed POST /trial/start, idempotent). Billing
  // unreachable, no gate or a non-2xx: 503 billing_unavailable and no user
  // is created. An address that already exists is the usual conflict, and
  // starts nothing.
  const plan = planOfMember(inviter);
  if (plan?.trialEligible && !again) {
    if (await stmt(env.DB, EXISTING).bind(email).first())
      return existingConflict(env, email);
    await requireTrialStarted(env);
  }
  // invite.create (ids and the role, never the address) commits with the
  // row, and only when the insert made one.
  let row = again;
  if (!row) {
    const [rows] = await getDb(env).batch([
      insertUser(env, {
        email,
        name: "",
        displayName: input.name,
        role: input.role,
        createdAt: Date.now(),
        invitedAt: Date.now(),
      })
        .onConflictDoNothing({ target: users.email })
        .returning(),
      inviteCreateAuditByEmail(env, email, inviter.id, input.role),
    ]);
    row = rows[0];
  }
  if (!row) return existingConflict(env, email);
  // Only a brand-new insert or the single caller that won the atomic cooldown
  // UPDATE above may update invited_by and send an email (#5958).
  const cooledDown = !throttled;
  return invited(
    env,
    inviter,
    email,
    row,
    reach,
    ways,
    Boolean(again),
    cooledDown,
  );
}

/** The invite email and result for a row an invite just wrote or refreshed. */
async function invited(
  env: Env,
  inviter: Member,
  email: string,
  row: Parameters<typeof toMember>[0] & { invitedAt?: number | null },
  reach: Awaited<ReturnType<typeof inviteReach>>,
  ways: LoginWay[],
  reinvited: boolean,
  cooledDown: boolean,
): Promise<{ result: MemberInviteResult; reinvited: boolean }> {
  // What the email names, and the result reports: uncertain Google is still
  // named, alone when it is the only way in, or next to a code (an invited
  // member outside the domains may have no Google account).
  const signInMethods: SignInProvider[] = reach.googleUncertain
    ? orderSignInMethods([...reach.methods, "google"])
    : reach.methods;
  // #2632, #5958: who issued the active invite link; leave intact on a
  // throttled retry so a second admin cannot overwrite the delivered email's inviter.
  if (cooledDown) {
    await stmt(
      env.DB,
      `insert into settings (key, value) values (?1, ?2)
       on conflict (key) do update set value = excluded.value`,
    )
      .bind(invitedByKey(row.id), inviter.id)
      .run()
      .catch((e) =>
        logWarn("invited_by_failed", {
          code: e instanceof Error ? e.name : "error",
        }),
      );
  }
  let emailed = false;
  if (cooledDown && emailEnabled(env)) {
    const instance = (await getSettings(env).catch(() => DEFAULT_SETTINGS))
      .name;
    // #5958: the link names this specific invite issuance, so the page can name
    // the inviter and supersede older links on re-invite.
    const inviteToken =
      (await v10Screens(env)) && env.SESSION_SECRET && row.invitedAt != null
        ? await signInviteLink(env, row.id, row.invitedAt)
        : undefined;
    emailed = await sendEmail(
      env,
      inviter.id,
      email,
      () =>
        inviteEmail({
          inviteToken,
          hosted: env.HOSTED === "1",
          inviter: senderName(inviter),
          instance,
          recipient: email,
          appHost: env.APP_HOST,
          signIn: signInMethods,
          guest: isGuestRole(row.role as Role),
        }),
      {
        kind: "invite",
        replyTo: normalizeEmail(inviter.email) ?? undefined,
        instance,
      },
    );
  }
  return {
    reinvited,
    result: {
      ...toMember(row),
      emailed,
      signInMethods,
      reach: { ways },
      ...(reach.methods.length === 0
        ? {
            signIn: {
              status: "uncertain",
              reason: "outside_domains",
            } as const,
          }
        : {}),
    },
  };
}

async function getRow(env: Env, id: string) {
  const row = (
    await getDb(env).select().from(users).where(eq(users.id, id)).limit(1)
  )[0];
  if (!row) throw new ApiError("not_found", "Not found");
  return row;
}

const SYSTEM: AuditActor = { kind: "system", id: null };

/**
 * The actor of a system or directory-sync member change: may act on an org
 * owner or admin. Always passed explicitly (#475): the actor is a required
 * argument, so a forgotten one is a type error, never a fail-open default.
 */
export const SYSTEM_ACTOR: unique symbol = Symbol("oa.system-actor");
/** Who changes a member: the signed-in member (routes) or SYSTEM_ACTOR. */
export type MemberActor = Member | typeof SYSTEM_ACTOR;

/**
 * 1 when `actor` may act on an org owner or admin (#475), else 0: the flag
 * every guarded write binds. SYSTEM_ACTOR (system, directory sync) may.
 */
const adminsOk = (actor: MemberActor): 0 | 1 =>
  actor === SYSTEM_ACTOR || managesAdmins(actor) ? 1 : 0;

/** The audit actor: the member, else system (sync for directory reasons). */
const auditActor = (actor: MemberActor, why?: AuditReason): AuditActor =>
  actor === SYSTEM_ACTOR ? (why ? actorFor(why) : SYSTEM) : userActor(actor.id);

const ownerOnly = () =>
  new ApiError("owner_only", "Only the owner can manage an owner or admin");

/** Precheck: an org owner or admin target needs the owner (403 owner_only). */
function checkTarget(role: string, admins: 0 | 1): void {
  if (!admins && isOrgAdmin(role)) throw ownerOnly();
}

const GUARDED_TARGET =
  "select 1 from users where id = ?1 and role in ('owner', 'admin')";

/**
 * After a guarded write changed nothing: 403 owner_only when the target is
 * (now) an owner or admin the actor may not act on, e.g. promoted between the
 * precheck and the batch.
 */
async function raceCheck(env: Env, id: string, admins: 0 | 1): Promise<void> {
  if (admins) return;
  if (await stmt(env.DB, GUARDED_TARGET).bind(id).first()) throw ownerOnly();
}

/** A system change's audit actor: sync for directory reasons. */
function actorFor(why: AuditReason): AuditActor {
  return why.startsWith("directory_") || why.startsWith("sync_")
    ? { kind: "sync", id: null }
    : SYSTEM;
}

// One statement per status change. A removed row stays removed, and the
// last active owner and hosted billing contact stay active. Any change ends every session
// (session_epoch), so a cookie minted before a suspension never comes back.
// A lapsed guest (removed because their last share went, guest_lapsed = 1)
// can still be removed for good: that clears guest_lapsed, so a later share
// no longer revives them (putShare).
// An admin row only when ?4 = 1 (the actor may act on admins, #475).
// removed_by_sync (?5) is 1 only for a directory_* removal; every other
// change clears it, so an admin removal stays restorable.
// Evaluated by the same write that changes the target's role or status.
const OTHER_ACTIVE_OWNER = `exists (select 1 from users other
  where other.id <> ?1 and other.role = 'owner' and other.status = 'active')`;

/** In the same batch immediately before directory suspension or removal. */
export function auditDirectoryOwnerDemotion(
  env: Env,
  id: string,
  why: AuditReason,
  recycled?: RecycledAddress,
) {
  return audit(env, "user.role", { type: "user", id }, actorFor(why), {
    reason: why,
    detail: { from: "owner", to: "member" },
    when: {
      sql: `exists (select 1 from users, (select ? as target, ? as hosted, ? as ownerEmail) input
        where users.id = input.target and role = 'owner' and status = 'active'
        and ${canOffboardOwnerSql("input.target", "input.hosted", "input.ownerEmail")}
        ${recycled ? `and ${sameGoogleHolderSql("?", "?")}` : ""})`,
      args: [
        id,
        billingOn(env) ? 1 : 0,
        configuredOwnerEmail(env),
        ...(recycled ? [recycled.email, recycled.subject] : []),
      ],
    },
  });
}

// ?6 directory offboarding, ?9 voluntary departure. Only the former can
// proceed with an unresolved contact. ?10 and ?11 guard a recycled address.
const SET_STATUS = `update users set status = ?2, role = case when role = 'owner' then 'member' else role end, guest_lapsed = 0, status_changed_at = ?3,
  session_epoch = session_epoch + 1, removed_by_sync = ?5
  where id = ?1 and (?10 is null or ${sameGoogleHolderSql("?10", "?11")})
  and (role <> 'owner' or ((?6 = 1 or ?9 = 1) and status = 'active'
    and ?2 in ('removed','suspended') and ${canOffboardOwnerSql("?1", "?7", "?8", "?6")}))
  and (role <> 'admin' or ?4 = 1)
  and ((status <> ?2 and status <> 'removed')
    or (?2 = 'removed' and status = 'removed' and guest_lapsed = 1))`;
// Only an exempt owner still holds the address after SET_STATUS. A verified
// rename can also leave it occupied if the destination address is taken.
const BLOCK_RECYCLED = `update users set email_recycled = 1
  where id = ?1 and role = 'owner' and status = 'active' and email_recycled = 0
    and ${sameGoogleHolderSql("?2", "?3")}`;

/** Block mailbox-based authentication once, recording no email or subject. */
export function blockRecycledOwnerEmail(
  env: Env,
  id: string,
  address: RecycledAddress,
) {
  const reason = "directory_new_id";
  return [
    stmt(env.DB, BLOCK_RECYCLED).bind(id, address.email, address.subject),
    audit(env, "directory.sync", { type: "user", id }, actorFor(reason), {
      reason,
      detail: { skipped: "recycled_owner_address" },
      when: { sql: "changes() > 0", args: [] },
    }),
  ];
}

// Only for a deactivation, and only while the row now has that status (never
// on an unsuspend or a no-op, never the owner's PATs, an admin's only when
// ?4 = 1).
const REVOKE_PATS = `update tokens set revoked_at = ?2
  where user_id = ?1 and revoked_at is null and ?3 <> 'active'
  and exists (select 1 from users where id = ?1 and status = ?3
    and (role <> 'admin' or ?4 = 1))`;
const STATUS_OF = "select status from users where id = ?1";
// Append to each membership batch after its guarded update and audit.
// Recheck the resulting row, including when a protected owner stayed active.
// #5579. Only release earmarks when the guarded membership change
// actually leaves this member ineligible. Pending prepaid holds remain
// backed until they settle, expire or are cancelled.
export const RELEASE_CREDITS = `update ai_credit_allocations
  set remaining_micro_usd=0, revision='released'
  where user_id in (select value from json_each(?1)) and revision != 'released'
    and exists (select 1 from users u where u.id=ai_credit_allocations.user_id
      and (u.status != 'active' or u.role = 'guest' or u.restricted_manual <> 0 or u.restricted_sync <> 0))`;
export const RELEASE_RESTRICTED_CREDITS = `update ai_credit_allocations
  set remaining_micro_usd=0, revision='released'
  where revision != 'released' and exists (select 1 from users u where u.id=ai_credit_allocations.user_id
    and (u.restricted_manual <> 0 or u.restricted_sync <> 0))`;

// #1291: the same rule for bus machines, in the same batch (their tokens stop
// at the next connect; the open sockets close through revokeUserLive).
const REVOKE_MACHINES = `update bus_machines set revoked_at = ?2
  where user_id = ?1 and revoked_at is null and ?3 <> 'active'
  and exists (select 1 from users where id = ?1 and status = ?3
    and (role <> 'admin' or ?4 = 1))`;

/**
 * Sets a user's status (P3 T6). The write, the PAT revocation and the
 * user.status audit row (only when the status changed) commit in one D1
 * batch. When the user is now suspended or removed, their OAuth grants are
 * revoked (KV, after the gated batch, so a refused target keeps them) and
 * then their live sockets close
 * (revokeUserLive). Unsuspending sets the status back to active; the PATs
 * and sessions the suspension revoked stay revoked. A removed row stays
 * removed. getUser resolves only active rows, so every credential stops at
 * the next request. A removal keeps the shares addressed to their email:
 * the removed row refuses every sign-in, so none re-admits them, and they
 * stay with the row should a removal ever be restored.
 *
 * `actor` is the member acting (routes; audited as them) or SYSTEM_ACTOR
 * (system and directory sync). An admin may not suspend or remove an owner
 * or admin, 403 owner_only, enforced in the write so a promotion racing the
 * call changes nothing (#475).
 */
export async function setUserStatus(
  env: Env,
  userId: string,
  status: MemberStatus,
  why: AuditReason,
  actor: MemberActor,
  ctx?: Pick<ExecutionContext, "waitUntil">,
  extra?: {
    groupId?: string;
    interactive?: boolean;
    recycled?: RecycledAddress;
  },
): Promise<void> {
  const self = actor !== SYSTEM_ACTOR && actor.id === userId;
  if (self && status === "removed" && !extra?.interactive)
    throw new ApiError("not_found", "Not found");
  const admins = adminsOk(actor);
  const by = auditActor(actor, why);
  const recycled =
    actor === SYSTEM_ACTOR && why === "directory_new_id" && status === "removed"
      ? extra?.recycled
      : undefined;
  const offboarding =
    actor === SYSTEM_ACTOR &&
    ((why === "directory_suspend" && status === "suspended") ||
      (why === "directory_delete" && status === "removed") ||
      !!recycled);
  const leaving =
    self &&
    admins &&
    extra?.interactive &&
    why === "owner_leave" &&
    status === "removed";
  const roleAudit = offboarding
    ? [auditDirectoryOwnerDemotion(env, userId, why, recycled)]
    : [];
  const batch = await env.DB.batch([
    ...roleAudit,
    stmt(env.DB, SET_STATUS).bind(
      userId,
      status,
      Date.now(),
      admins,
      status === "removed" && why.startsWith("directory_") ? 1 : 0,
      offboarding ? 1 : 0,
      billingOn(env) ? 1 : 0,
      configuredOwnerEmail(env),
      leaving ? 1 : 0,
      recycled?.email ?? null,
      recycled?.subject ?? null,
    ),
    // Directly after the update: audited only when it changed the row.
    audit(env, "user.status", { type: "user", id: userId }, by, {
      reason: why,
      detail: {
        status,
        ...(extra?.groupId ? { groupId: extra.groupId } : {}),
      },
      when: { sql: "changes() > 0", args: [] },
    }),
    stmt(env.DB, REVOKE_PATS).bind(userId, Date.now(), status, admins),
    stmt(env.DB, STATUS_OF).bind(userId),
    stmt(env.DB, REVOKE_MACHINES).bind(userId, Date.now(), status, admins),
    stmt(env.DB, RELEASE_CREDITS).bind(JSON.stringify([userId])),
    ...(recycled ? blockRecycledOwnerEmail(env, userId, recycled) : []),
  ]);
  const out = batch.slice(roleAudit.length);
  if (!out[0]?.meta.changes) {
    await raceCheck(env, userId, admins);
    if (
      actor !== SYSTEM_ACTOR &&
      actor.id === userId &&
      why === "owner_leave" &&
      isInstanceOwner(await getRow(env, userId))
    ) {
      if (billingOn(env) && (await billingContactId(env)) === userId)
        throw new ApiError(
          "conflict",
          "You hold billing, so you can't leave yet.",
        );
      throw new ApiError("bad_request", "Another active owner must remain");
    }
  }
  const now = (out[3]?.results[0] as { status?: string } | undefined)?.status;
  if (status === "active" || now !== status) return;
  const notify = offboarding && out[0]?.meta.changes && batch[0]?.meta.changes;
  // A grant missed through KV listing lag is still refused by status_changed_at.
  // Finish both revocations, even if one fails. Always close live sockets.
  const revoked = await Promise.allSettled([
    revokeAllGrants(env, userId),
    ...(now === "removed" ? [revokeUserGithubFollows(env, userId)] : []),
  ]);
  // For an actual owner demotion, wait for the closes before starting mail.
  await revokeUserLive(env, userId, `user ${status}`, notify ? undefined : ctx);
  if (notify) await alertOwnerOffboarded(env, ctx);
  for (const result of revoked)
    if (result.status === "rejected") throw result.reason;
}

/** Org roles by rank, for the solo lock (patchMember): a higher rank is a promotion. */
const PROMOTE_RANK: Readonly<Record<string, number>> = {
  guest: 0,
  member: 1,
  admin: 2,
  owner: 3,
};

const OWNER_ACTOR = `?7 = 1 and ?3 = 1 and exists (select 1 from users actor
  where actor.id = ?4 and actor.role = 'owner' and actor.status = 'active')`;
const ROLE_TARGET = `(role <> 'owner' or ((?5 = 0 or id <> ${contactIdSql("?6")}) and id <> ?4 and ${OWNER_ACTOR}
  and ${OTHER_ACTIVE_OWNER})) and (role <> 'admin' or ?3 = 1)
  and (?2 <> 'owner' or (role <> 'guest' and status = 'active' and ${OWNER_ACTOR}))`;

// A role change ends the member's sessions (they re-sign-in with the new role).
const SET_ROLE = `update users set role = ?2, session_epoch = session_epoch + 1
  where id = ?1 and ${ROLE_TARGET}
  returning id, email, name, display_name as displayName, handle, role, last_seen_at as lastSeenAt`;

// Runs before SET_ROLE, on its new role (?2), so both share one target check.
const CLEAR_MANUAL_RESTRICTION = `update users set restricted_manual = 0
  where id = ?1 and ?2 in ('admin','owner') and restricted_manual <> 0 and ${ROLE_TARGET}`;

/**
 * Changes a member's role. `actor` is the member acting (routes; audited as
 * them) or SYSTEM_ACTOR. An admin may not change an owner's or admin's role,
 * 403 owner_only, enforced in the write so a promotion racing the call
 * changes nothing (#475).
 */
export async function patchMember(
  env: Env,
  id: string,
  patch: MemberPatch,
  actor: MemberActor,
  ctx?: Pick<ExecutionContext, "waitUntil">,
  interactive = false,
): Promise<Member> {
  const row = await getRow(env, id);
  const admins = adminsOk(actor);
  const by = auditActor(actor);
  const actorId = actor === SYSTEM_ACTOR ? null : actor.id;
  if (
    !interactive &&
    (isInstanceOwner(patch) || isInstanceOwner(row)) &&
    admins
  )
    throw new ApiError("not_found", "Not found");
  if (isInstanceOwner(patch)) {
    if (!admins || !actorId) throw ownerOnly();
    if (row.status !== "active" || isGuestRole(row.role as Role))
      throw new ApiError(
        "conflict",
        "Only an active member can become an owner",
      );
  }
  checkTarget(row.role, admins);
  if (row.role === "owner" && (actorId === null || actorId === id))
    throw new ApiError("bad_request", "This owner cannot be demoted");
  // Hosted billing, under any plan lock (free or read-only): no promotion
  // and no reactivation (a role change for someone not active). A demotion
  // or a same-role write passes: dropping people is how a team gets back to
  // free.
  const lock = actor === SYSTEM_ACTOR ? null : planOfMember(actor)?.lock;
  if (
    lock &&
    (row.status !== "active" ||
      (PROMOTE_RANK[patch.role] ?? 0) > (PROMOTE_RANK[row.role] ?? 0))
  )
    throw planError(lock);
  const db = getDb(env);
  const roleArgs = [
    id,
    patch.role,
    admins,
    actorId,
    billingOn(env) ? 1 : 0,
    configuredOwnerEmail(env),
    interactive ? 1 : 0,
  ] as const;
  const pin =
    billingOn(env) && isInstanceOwner(patch) ? [pinBillingContact(env)] : [];
  const results = await env.DB.batch([
    ...pin,
    // Owners and admins can't be restricted (ruling c): a promotion to admin
    // clears the manual flag too, audited restricted.remove when it was set.
    stmt(env.DB, CLEAR_MANUAL_RESTRICTION).bind(...roleArgs),
    audit(env, "restricted.remove", { type: "user", id }, by, {
      when: { sql: "changes() > 0", args: [] },
    }),
    // Audited as user.role in the same batch, only when the role changes.
    stmt(env.DB, SET_ROLE).bind(...roleArgs),
    audit(env, "user.role", { type: "user", id }, by, {
      detail: { from: row.role, to: patch.role },
      when: { sql: "changes() > 0 and ? <> ?", args: [row.role, patch.role] },
    }),
    // The group restriction depends on the role (never owners or admins):
    // a demoted admin in a restricted group is capped now, a promoted
    // member no longer is (P3 T9).
    stmt(env.DB, RESTRICTED_SYNC_FOR_USER).bind(id),
    stmt(env.DB, RELEASE_CREDITS).bind(JSON.stringify([id])),
  ]);
  const out = results[pin.length + 2]?.results[0] as
    | Parameters<typeof toMember>[0]
    | undefined;
  if (!out) {
    await raceCheck(env, id, admins);
    if (isInstanceOwner(row))
      throw new ApiError(
        "conflict",
        billingOn(env) && (await billingContactId(env)) === id
          ? "The billing contact must remain an owner."
          : "Ownership changed. Refresh the members list and try again.",
      );
    throw new ApiError("not_found", "Not found");
  }
  // Sessions ended above; live sockets were authorized under the old role
  // (and a raised restriction cap): close them too (P3 T7).
  await revokeUserLive(env, id, "role changed", ctx);
  // Guests can't connect agents: a demotion revokes their PATs and OAuth grants.
  // (The public role-change API excludes guests.)
  const role: string = patch.role;
  if (role === "guest") {
    await db
      .update(tokens)
      .set({ revokedAt: Date.now() })
      .where(and(eq(tokens.userId, id), isNull(tokens.revokedAt)));
    await stmt(
      env.DB,
      "update bus_machines set revoked_at = ?2 where user_id = ?1 and revoked_at is null",
    )
      .bind(id, Date.now())
      .run();
    await revokeAllGrants(env, id);
    await revokeUserGithubFollows(env, id);
  }
  return toMember(out);
}

/**
 * The member's status becomes `removed` (setUserStatus, audited
 * admin_remove), on every install. The row stays, with its authorship,
 * identities and personal space: personal artifacts wait for an admin
 * transfer (R.memberTransfer), and shared-space artifacts stay in their
 * spaces. PATs and OAuth grants are revoked and sessions end. The removed
 * row refuses every sign-in, so the shares addressed to their email are
 * kept with it and never re-admit them. Removing a lapsed guest clears
 * guest_lapsed, so a later share no longer revives them. A member directory
 * sync removed stays as they are, still 204, while sync manages the install:
 * Workspace decides, and user.sync_managed records that the admin tried.
 *
 * `actor` is the member acting (routes; audited as them) or SYSTEM_ACTOR. An
 * admin may not remove an owner or admin, 403 owner_only, enforced in the
 * write too (#475).
 */
export async function removeMember(
  env: Env,
  id: string,
  actor: MemberActor,
  ctx?: Pick<ExecutionContext, "waitUntil">,
  interactive = false,
): Promise<void> {
  const self = actor !== SYSTEM_ACTOR && actor.id === id;
  if (self && !interactive) throw new ApiError("not_found", "Not found");
  const row = await getRow(env, id);
  checkTarget(row.role, adminsOk(actor));
  if (row.role === "owner" && (actor === SYSTEM_ACTOR || actor.id !== id))
    throw new ApiError(
      "bad_request",
      "Only an owner can leave their own account",
    );
  // Belt and braces for the artifacts shared with them (best effort, capped).
  // page-read-ok: writer closes the removed member's sockets over their page shares; accessLevel rechecks every read
  const shared = await getDb(env)
    .select({ id: shares.artifactId })
    .from(shares)
    .where(eq(shares.email, row.email))
    .limit(MAX_CLOSE);
  if (statusOf(row.status) === "removed" && row.removedBySync) {
    if (await syncManages(env))
      await audit(
        env,
        "user.sync_managed",
        { type: "user", id },
        auditActor(actor),
        {
          detail: { status: "removed" },
          when: {
            sql: "exists (select 1 from users where id = ? and status = 'removed' and removed_by_sync = 1)",
            args: [id],
          },
        },
      ).run();
  }
  await setUserStatus(
    env,
    id,
    "removed",
    self && row.role === "owner" ? "owner_leave" : "admin_remove",
    actor,
    ctx,
    { interactive },
  );
  await closeRuntimeSockets(
    env,
    shared.map((r) => r.id),
    "member removed",
    ctx,
  );
}

// removed -> active, the restore rules (an admin's restore and directory
// sync's revive): a member or admin comes back as a member (never an
// admin), a guest as a guest (restricted_manual kept; RESTRICTED_SYNC_FOR_USER
// follows in the batch: an admin in a restricted group was never flagged).
// Never the owner, an admin only when ?3 = 1 (#475), never a lapsed guest (a
// share revives those). Ends every session minted before (session_epoch) and
// moves status_changed_at, so OAuth grants issued before the removal stay
// refused; their PATs were revoked at the removal and stay revoked.
const RESTORE_SET = `update users set status = 'active',
  role = case when role = 'guest' then 'guest' else 'member' end,
  guest_lapsed = 0, removed_by_sync = 0,
  status_changed_at = ?2, session_epoch = session_epoch + 1`;
const RESTORE_TARGET = `id = ?1 and status = 'removed' and guest_lapsed = 0
  and erase_claimed_at is null and role <> 'owner' and (role <> 'admin' or ?3 = 1)`;
// An admin's restore: never a directory removal while sync manages the
// install (?4 = 1), never a row whose address was released (?5, placeholder).
// ?6 = 1: restore as a guest whatever the row held (an invite that asked for
// a guest, #2520): never a higher role than was asked for.
const RESTORE = `${RESTORE_SET.replace(
  "role = case when role = 'guest' then",
  "role = case when role = 'guest' or ?6 = 1 then",
)}
  where ${RESTORE_TARGET} and (removed_by_sync = 0 or ?4 = 0) and email <> ?5`;
// Directory sync's revive: only a directory removal (removed_by_sync = 1),
// only while the row still holds Google subject ?5 (the same person, never a
// new account at a reused address), taking back its address ?4 only while no
// other row holds it.
const SYNC_REVIVE = `${RESTORE_SET}, email = ?4
  where ${RESTORE_TARGET} and removed_by_sync = 1
  and exists (select 1 from identities
    where provider = 'google' and subject = ?5 and user_id = ?1)
  and not exists (select 1 from users x where x.email = ?4 and x.id <> ?1)`;
const RESTORED = `select id, email, name, display_name as displayName, handle, role,
  last_seen_at as lastSeenAt, users.status, ${MEMBER_EXTRAS_COLS}
  from users where users.id = ?1`;

/**
 * POST R.memberRestore(id): a removed member or admin comes back active as a
 * member (never an admin), a removed guest as a guest, keeping a manual
 * restriction and their space roles (a removal leaves space_members alone);
 * the group restriction is recomputed for the role they come back with.
 * Audited user.status (admin_restore)
 * in the same batch, only when the row changed. 404 unknown; 403 owner_only
 * for an admin target unless the actor is the owner (#475); 409
 * member_active when not removed; 409 guest_lapsed for a lapsed guest; 409
 * directory_managed when directory sync removed them (users.removed_by_sync)
 * and sync manages the install (syncManages: the next sync would remove them
 * again); 409 conflict when the deletion treatment released their address;
 * 409 member_erased for an erased person (#1204: invite them instead).
 * Their old credentials stay dead: they sign in again (a kept Google identity
 * relinks the same subject).
 */
export async function restoreMember(
  env: Env,
  id: string,
  actor: Member,
  ctx?: Pick<ExecutionContext, "waitUntil">,
  /** An invite's role: "guest" restores them as a guest (never higher than asked). */
  asRole?: "guest",
): Promise<Member> {
  // Hosted billing: bringing someone back adds a person, a team feature, so
  // it takes the invite's path (a free instance whose trial never ran passes
  // only if the trial starts).
  const plan = planOfMember(actor);
  requireTeamPlan(plan, { invite: true });
  const row = await getRow(env, id);
  const admins = adminsOk(actor);
  checkTarget(row.role, admins);
  if (statusOf(row.status) !== "removed" || row.role === "owner")
    throw new ApiError("member_active", "This member isn't removed");
  if (row.erasedAt !== null) throw erasedMember();
  if (row.eraseClaimedAt !== null) throw eraseInProgress();
  if (row.guestLapsed) throw guestLapsed();
  const synced = (await syncManages(env)) ? 1 : 0;
  if (synced && row.removedBySync) throw directoryManaged();
  if (row.email === placeholder(id)) throw addressReleased();
  if (plan?.trialEligible) await requireTrialStarted(env);
  const out = await env.DB.batch([
    stmt(env.DB, RESTORE).bind(
      id,
      Date.now(),
      admins,
      synced,
      placeholder(id),
      asRole === "guest" ? 1 : 0,
    ),
    audit(env, "user.status", { type: "user", id }, userActor(actor.id), {
      reason: "admin_restore",
      detail: { status: "active" },
      when: { sql: "changes() > 0", args: [] },
    }),
    stmt(env.DB, RESTRICTED_SYNC_FOR_USER).bind(id),
    stmt(env.DB, RESTORED).bind(id),
    stmt(env.DB, RELEASE_CREDITS).bind(JSON.stringify([id])),
  ]);
  const r = out[3]?.results[0] as
    | (Parameters<typeof toMember>[0] & { status: string } & MemberExtrasRow)
    | undefined;
  if (!out[0]?.meta.changes) {
    await raceCheck(env, id, admins);
    if (!r) throw new ApiError("not_found", "Not found");
    // A directory removal that raced the read above.
    const now = await getRow(env, id);
    if (synced && statusOf(now.status) === "removed" && now.removedBySync)
      throw directoryManaged();
    if (now.erasedAt !== null) throw erasedMember();
    if (now.eraseClaimedAt !== null) throw eraseInProgress();
    if (now.email === placeholder(id)) throw addressReleased();
    throw new ApiError("member_active", "This member isn't removed");
  }
  if (!r) throw new ApiError("not_found", "Not found");
  // Belt and braces: nothing they held before survives the epoch bump.
  await revokeUserLive(env, id, "member restored", ctx);
  return hostedFields(toMember(r), r);
}

/**
 * Directory sync revives a row it removed (users.removed_by_sync): Google
 * lists the same directory user (subject `sub`) active again. The restore
 * rules (SYNC_REVIVE, the same target and SET as RESTORE): never admin,
 * restricted_manual kept, the group restriction recomputed for the role they
 * come back with, sessions minted before end, old PATs and grants stay
 * refused, and the row takes back its address. Audited user.status
 * (sync_revive, actor sync) in the same batch, only when the row changed.
 * Resolves to whether it did.
 */
export async function reviveFromSync(
  env: Env,
  id: string,
  sub: string,
  email: string,
  ctx?: Pick<ExecutionContext, "waitUntil">,
): Promise<boolean> {
  // Never onto OWNER_EMAIL, as moveUserEmail (#1160): the SQL only checks that
  // no other row holds the address, which an install with no owner row passes.
  if (normalizeEmail(email) === normalizeEmail(env.OWNER_EMAIL ?? "")) {
    logWarn("directory_revive_owner_address");
    return false;
  }
  const out = await env.DB.batch([
    stmt(env.DB, SYNC_REVIVE).bind(id, Date.now(), 1, email, sub),
    audit(env, "user.status", { type: "user", id }, actorFor("sync_revive"), {
      reason: "sync_revive",
      detail: { status: "active" },
      when: { sql: "changes() > 0", args: [] },
    }),
    stmt(env.DB, RESTRICTED_SYNC_FOR_USER).bind(id),
    stmt(env.DB, RELEASE_CREDITS).bind(JSON.stringify([id])),
  ]);
  if (!out[0]?.meta.changes) return false;
  // Belt and braces: nothing they held before survives the epoch bump.
  await revokeUserLive(env, id, "member revived", ctx);
  return true;
}

// #1204 erase. ERASABLE is every rule erase keeps, re-checked inside each
// statement of the one batch, so a revive, restore, promotion, invite or a
// late artifact that commits between the precheck and the batch makes the
// whole batch a no-op: a removed row (never the owner), an admin only when
// ?2 = 1 (#475), not yet erased, not at the owner's configured address (?3),
// and nothing left in the personal space, live or trash (one partial index
// each: artifacts_space_live_idx, artifacts_space_deleted_idx).
const ERASABLE_ROW = `status = 'removed' and role <> 'owner'
  and (role <> 'admin' or ?2 = 1) and erased_at is null and email <> ?3`;
const NOTHING_LEFT = `not exists (select 1 from artifacts
    where space_id = ?1 and deleted_at is null)
  and not exists (select 1 from artifacts
    where space_id = ?1 and deleted_at is not null)`;
// A claimed erase (erase_claimed_at): restore and revive refuse a claimed row,
// so once the claim is held nothing can bring the person back mid-purge.
const ERASABLE = `exists (select 1 from users where id = ?1 and ${ERASABLE_ROW}
    and erase_claimed_at is not null)
  and ${NOTHING_LEFT}`;
// Takes the erase before anything is purged (?4 = now). A retry keeps the
// first claim time. Changes no row unless the person is still erasable, so a
// restore that committed first leaves their pages and runtime untouched.
const ERASE_CLAIM = `update users set erase_claimed_at = coalesce(erase_claimed_at, ?4)
  where id = ?1 and ${ERASABLE_ROW}`;
// Gives the claim back when the erase refuses before it purged anything.
const ERASE_UNCLAIM = `update users set erase_claimed_at = null
  where id = ?1 and erased_at is null`;
// Shares are keyed by address only (email-move.ts): the shares a person
// holds are those on their current address, read before it changes.
// page-read-ok: writer member erase deletes held requests; emits nothing
const ERASE_WIPES = [
  `delete from shares where email = (select email from users where id = ?1)`,
  // #1499: and the email grants on folders, in the same batch.
  `delete from share_rows where grantee_kind = 'email'
    and grantee_id = (select lower(trim(email)) from users where id = ?1)`,
  `delete from space_members where user_id = ?1`,
  `delete from frozen_edits where user_id = ?1`,
  `delete from directory_members where user_id = ?1`,
  // The Google identity stays: it blocks that Google account on sync
  // (CREATE_USERS skips a known subject) and on Google sign-in until an admin
  // resets the Google link; then it comes back as a new, empty person.
  `delete from identities where user_id = ?1 and provider <> 'google'`,
  `delete from tokens where user_id = ?1`,
  // #2263: their passkeys, pending challenges and switches (the row stays, so
  // the users cascade never fires).
  `delete from passkeys where user_id = ?1`,
  `delete from pick_assertions where user_id = ?1`,
  `delete from passkey_settings where user_id = ?1`,
  `delete from notification_prefs where user_id = ?1`,
  `delete from inbox_mutes where user_id = ?1`,
  `delete from inbox_saved_filters where user_id = ?1`,
  `delete from settings where key = 'inbox:away_read:' || ?1`,
  `delete from agent_grants where user_id = ?1`,
  // #2577: requests held for or from them, and what went straight to their
  // agents: ids and times, but they name the person (the users row stays, so
  // no cascade fires).
  `delete from held_request_items where request_id in
    (select id from held_requests where (receiver_id = ?1 or sender_id = ?1))`,
  `delete from held_requests where (receiver_id = ?1 or sender_id = ?1)`,
  `delete from listed_deliveries where (receiver_id = ?1 or sender_id = ?1)`,
  // #1291: their bus machines are revoked and emptied (labels are
  // client-chosen hostnames; the token hash goes too), not deleted: the row
  // (id, last_used_at) is how revokeUserLive below finds their BusHub to
  // close its sockets. Any device code they decided goes.
  `update bus_machines set label = '', token_hash = 'erased:' || id,
    revoked_at = coalesce(revoked_at, cast(strftime('%s', 'now') as integer) * 1000)
    where user_id = ?1`,
  `delete from bus_device_codes where user_id = ?1`,
  `delete from desktop_auth_codes where user_id = ?1`,
  `delete from reserved_artifacts where user_id = ?1`,
  // #5705: the order of their recent Library searches (page IDs only).
  `delete from library_search_cursors where user_id = ?1`,
  // #5725: their rotatable personal inbound email capture address.
  `delete from email_capture_addresses where user_id = ?1`,
  // #6011: their Chrome extension offer dismissal preference.
  `delete from chrome_extension_prefs where user_id = ?1`,
  // cloud #1132: their customer-consented support access grants.
  `delete from support_access_grants where user_id = ?1`,
  // #1218: the words they gave for forgetting a memory item (the users row
  // stays, so the cascade never fires), plus memory metadata and proposals.
  `delete from memory_forgets where user_id = ?1`,
  `delete from ask_effects where actor_id = ?1`,
  `delete from memory_meta where user_id = ?1`,
  // #5643: proposals nobody decided, the titles of decided ones, and distill receipts.
  `delete from memory_distill_receipts where owner_id = ?1`,
  `delete from memory_proposals where owner_id = ?1`,
  `delete from memory_proposal_batches where owner_id = ?1`,
  ERASE_USER_WORDS_SQL,
  // #1292: their bus agent addresses (an update never fires the users
  // cascade).
  `delete from follows where user_id = ?1`,
  `delete from github_follows where user_id = ?1`,
  ERASE_ASK_FOLLOWS_SQL,
  `delete from assistant_github_grants where owner = ?1`,
  `delete from ai_credit_allocations where user_id = ?1`,
  `delete from connector_handoffs where user_id = ?1`,
  `delete from ai_turn_admissions where user_id = ?1`,
  `delete from assistant_prefs where user_id = ?1`,
  `delete from user_onboarding where user_id = ?1`,
  `delete from settings where key = 'onboarding:starter-claim:' || ?1`,
  `delete from workspace_bus_roles where user_id = ?1`,
  `delete from workspace_bus_role_sync where user_id = ?1`,
  // #5948/#6022: their Library conversation, picture links, summary, drafts and reply addresses
  // (whatever the flag says now). assistant_thread_pictures rows are drained only after R2 delete succeeds.
  `delete from assistant_thread_message_pictures where user_id = ?1`,
  `delete from assistant_thread_sends where user_id = ?1`,
  `delete from assistant_thread_messages where user_id = ?1`,
  `delete from assistant_threads where user_id = ?1`,
  `delete from github_repo_access where user_id = ?1`,
  `delete from share_notice_agents where user_id = ?1`,
  // #2536: drop ask-slot rows placed by the erased user so no user id lingers.
  `delete from artifact_ask_slots where placed_by = ?1`,
  // #4296: an erased user's old @handles no longer lead to them.
  `delete from user_handle_redirects where user_id = ?1`,
  // #3929: their Library pins (the users row stays, so no cascade fires).
  `delete from user_artifact_pins where user_id = ?1`,
  // #4363: the links they made stay (the pages' editors own them); only the
  // maker's id goes (the users row stays, so ON DELETE SET NULL never fires).
  `update artifact_attachments set attached_by = null where attached_by = ?1`,
  // #5718: Knowledge Graph Slice 1 member erasure wipes (the users row stays,
  // so ON DELETE SET NULL never fires). Null actor refs, clear matching email
  // evidence on company/person rows, and remove the erased user's email entity.
  `update artifact_links set created_by = null where created_by = ?1`,
  `update artifact_entities set created_by = null where created_by = ?1`,
  `update artifact_entities set reviewed_by = null where reviewed_by = ?1`,
  `update kg_auto_extract_rules set updated_by = null where updated_by = ?1`,
  `update artifact_entities set evidence = null where lower(trim(evidence)) = (select lower(trim(email)) from users where id = ?1)`,
  `delete from entities where canonical_key = 'email:' || (select lower(trim(email)) from users where id = ?1)`,
  // The users_personal_space trigger copied their name or address into it.
  `update spaces set name = '' where id = ?1 and kind = 'personal'`,
].map((w) => `${w} and ${ERASABLE}`);
// Last: it makes ERASABLE false (erased_at). Clearing removed_by_sync,
// guest_lapsed and google_relink means no revive, share or relink can take
// the row back; restricted_manual has nothing left to cap.
const ERASE_USER = `update users set email = ?4, name = '', display_name = null, handle = null,
  last_seen_at = null, removed_by_sync = 0, guest_lapsed = 0, google_relink = 0,
  restricted_manual = 0, session_epoch = session_epoch + 1,
  status_changed_at = ?5, erased_at = ?5
  where id = ?1 and ${ERASABLE_ROW} and erase_claimed_at is not null
  and ${NOTHING_LEFT}`;

export { SEALED_PURGE_LIMITS, type SealedPurgeLimits };

export function purgeSealed(
  env: Env,
  userId: string,
  limits: SealedPurgeLimits = SEALED_PURGE_LIMITS,
): Promise<boolean> {
  return purgeSealedImpl(env, userId, purgeNow, limits);
}

/**
 * Takes the erase of `id` (users.erase_claimed_at) before anything is purged:
 * true when this call holds the claim (a retry's too). False when the row is
 * no longer erasable (restored, erased) and nothing was purged or claimed.
 * Restore, directory revive and a lapsed guest's share revive refuse a
 * claimed row, so exactly one of a restore and the purge ever wins.
 */
export async function claimErase(
  env: Env,
  id: string,
  admins: 0 | 1,
  ownerEmail: string,
): Promise<boolean> {
  const r = await stmt(env.DB, ERASE_CLAIM)
    .bind(id, admins, ownerEmail, Date.now())
    .run();
  return (r.meta.changes ?? 0) > 0;
}

/**
 * POST R.memberErase(id) (#1204): erases a removed person with nothing a
 * transfer could move left in their personal space (their sealed folders are
 * purged first, #1499), in one guarded D1 batch (ERASE_WIPES, then
 * ERASE_USER, then the user.erased audit row only when the row changed).
 * The row id stays (authorship), with its Google identity. 404 unknown; 403
 * owner_only for an admin target unless the actor is the owner; 409
 * member_active when not removed, the owner, or the owner's configured
 * address; 409 member_owns_artifacts { live, deleted }; 409
 * erase_in_progress when a bounded purge of their sealed folders left more
 * (the claim holds, restore is refused, the retry resumes). Idempotent: an
 * erased row can retry projection and hub cleanup. The route allows only an
 * interactive cookie session; SYSTEM_ACTOR is the test hooks' people purge
 * (#2680), audited as system.
 */
export async function eraseMember(
  env: Env,
  id: string,
  actor: MemberActor,
  ctx?: Pick<ExecutionContext, "waitUntil">,
): Promise<void> {
  const row = await getRow(env, id);
  const admins = adminsOk(actor);
  checkTarget(row.role, admins);
  const ownerEmail = configuredOwnerEmail(env);
  const active = () =>
    new ApiError("member_active", "This member isn't removed");
  if (
    statusOf(row.status) !== "removed" ||
    row.role === "owner" ||
    (ownerEmail !== "" && normalizeEmail(row.email) === ownerEmail)
  )
    throw active();
  const eraseConnectors = async () => {
    if (env.ASSISTANT_AGENT && !(await assistant(env, id).eraseConnectors()))
      throw new ApiError(
        "erase_in_progress",
        "Erasing this account isn't finished. Erase again to continue.",
      );
  };
  // Idempotent, and a retry also finishes a hub wipe that failed (#1291).
  if (row.erasedAt !== null) {
    // Older erasures could leave indexed words on pages owned by others.
    await env.DB.prepare(ERASE_USER_WORDS_SQL).bind(id).run();
    if (!(await drainRecallDeletes(env, Date.now(), { member: id })))
      throw new ApiError(
        "erase_in_progress",
        "Erasing this account isn't finished. Erase again to continue.",
      );
    await eraseConnectors();
    return wipeUserBus(env, id);
  }
  // Claim first: from here a restore or revive is refused, so nothing purged
  // below can belong to a person who came back. A claim that does not take
  // means they did (or were erased): nothing was touched.
  if (!(await claimErase(env, id, admins, ownerEmail))) {
    await raceCheck(env, id, admins);
    const now = await getRow(env, id);
    if (now.erasedAt !== null) return;
    throw active();
  }
  try {
    await purgeSeededWelcome(env, id);
    await checkNothingLeft(env, id, true);
  } catch (e) {
    // Refused before any Memory was purged: a fresh claim is given back, so
    // the person can still be restored. A resumed one stays.
    if (row.eraseClaimedAt === null)
      await stmt(env.DB, ERASE_UNCLAIM).bind(id).run();
    throw e;
  }
  if (
    !(await drainRecallDeletes(env, Date.now(), { member: id })) ||
    !(await purgeSealed(env, id))
  )
    throw new ApiError(
      "erase_in_progress",
      "Erasing this account isn't finished. Erase again to continue.",
    );
  await checkNothingLeft(env, id);
  const picDrain = await deleteLibraryThreadPictures(env, id);
  if (picDrain.remaining > 0)
    throw new ApiError(
      "erase_in_progress",
      "Erasing this account isn't finished. Erase again to continue.",
    );
  await deleteAssistantAvatarForUser(env, id);
  await eraseConnectors();
  const args = [id, admins, ownerEmail, placeholder(id), Date.now()] as const;
  const out = await env.DB.batch([
    ...ERASE_WIPES.map((q) => stmt(env.DB, q).bind(...args.slice(0, 3))),
    stmt(env.DB, ERASE_USER).bind(...args),
    // Directly after the users update: audited only when it changed the row.
    // No detail: audit rows hold ids and enums only.
    audit(env, "user.erased", { type: "user", id }, auditActor(actor), {
      when: { sql: "changes() > 0", args: [] },
    }),
  ]);
  if (!out[ERASE_WIPES.length]?.meta.changes) {
    // Something committed between the precheck and the batch.
    await raceCheck(env, id, admins);
    const now = await getRow(env, id);
    if (now.erasedAt !== null) return;
    if (statusOf(now.status) !== "removed") throw active();
    await checkNothingLeft(env, id);
    throw active();
  }
  // The erase update queued their real old address for the membership index
  // (trigger member_index_upd). Where no index is kept (not hosted, or not
  // ready) nothing will ever drain it, so it must not outlive the erase; where
  // it is kept, the drain removes the address from the index and clears it.
  if (!memberIndexReady(env))
    await stmt(env.DB, "delete from member_index_outbox where email = ?1")
      .bind(row.email)
      .run();
  try {
    // Belt and braces: the removal already revoked them, and the row is
    // refused everywhere; a KV grant this misses is still refused.
    await revokeAllGrants(env, id);
  } catch (e) {
    logWarn("member_erase_revoke_grants", e);
  } finally {
    await revokeUserLive(env, id, "member erased", ctx);
    // #1291: the member's BusHub storage (hostname labels, agents, mail).
    await wipeUserBus(env, id);
  }
}

const DEFAULT_SETTINGS: Settings = {
  name: "Open Artifacts",
  defaultVisibility: "private",
};
const KEY = {
  name: "name",
  defaultVisibility: "default_visibility",
  outsideSharing: OUTSIDE_SHARING_KEY,
} as const;

// Per-user notice dismissals (services/notices.ts USER_NOTICE_PREFIX, one
// row per member who dismissed) stay out: notices.ts reads the caller's own.
const SETTINGS_ALL =
  "select key, value from settings where substr(key, 1, 12) <> 'notice_user:' and substr(key, 1, 16) <> 'gateway_revoked:'";

/** Every install-wide settings row (one prepared D1 statement); /me also
 * reads the latest-release row from it, so that costs no extra query. */
export async function getSettingsKv(env: Env): Promise<Map<string, string>> {
  const { results: rows } = await stmt(env.DB, SETTINGS_ALL).all<{
    key: string;
    value: string;
  }>();
  return new Map(rows.map((r) => [r.key, r.value]));
}

export function toSettings(kv: Map<string, string>): Settings {
  const name = kv.get(KEY.name);
  const vis = kv.get(KEY.defaultVisibility);
  return {
    name: name && name.length <= 80 ? name : DEFAULT_SETTINGS.name,
    defaultVisibility:
      vis === "private" || vis === "team"
        ? vis
        : DEFAULT_SETTINGS.defaultVisibility,
  };
}

/** Every publish and /me: one prepared D1 statement. */
export async function getSettings(env: Env): Promise<Settings> {
  return toSettings(await getSettingsKv(env));
}

/** Settings row for the hosted spaceManagerMappings flag (absent = true). */
export const SPACE_MANAGER_MAPPINGS_KEY = "space_manager_mappings";

/**
 * GET R.settings: the instance settings, plus spaceManagerMappings (default
 * true) when the spaces feature is on; absent otherwise, so self-hosted
 * installs keep today's shape.
 */
export async function settingsView(
  env: Env,
  spaces: boolean,
): Promise<Settings> {
  // The stored fact (outside.ts): the first read writes the default once.
  const outsideSharing = await outsideSharingOn(env);
  const kv = await getSettingsKv(env);
  const s: Settings = { ...toSettings(kv), outsideSharing };
  return spaces
    ? {
        ...s,
        spaceManagerMappings: kv.get(SPACE_MANAGER_MAPPINGS_KEY) !== "false",
      }
    : s;
}

// Share-made guests (a guest row nobody invited) at an address outside the
// login domains (?1: their JSON list, or [] for every address).
const OUTSIDE_GUESTS_WHERE = `role = 'guest' and invited_at is null and status = 'active'
  and lower(substr(email, instr(email, '@') + 1)) not in (select value from json_each(?1))`;
const OUTSIDE_GUESTS = `select id from users where ${OUTSIDE_GUESTS_WHERE} limit ?2`;
const END_OUTSIDE_GUESTS = `update users set session_epoch = session_epoch + 1
  where ${OUTSIDE_GUESTS_WHERE}`;

const UPSERT_SETTING = `insert into settings (key, value) values (?1, ?2)
  on conflict (key) do update set value = excluded.value`;

/**
 * Writes the patch in one batch. spaceManagerMappings is written only with
 * the spaces feature on, audited settings.space_manager_mappings in the same
 * batch and only when it changes.
 */
export async function patchSettings(
  env: Env,
  patch: SettingsPatch,
  opts: {
    spaces?: boolean;
    by?: AuditActor;
    ctx?: Pick<ExecutionContext, "waitUntil">;
  } = {},
): Promise<Settings> {
  const keys = (Object.keys(KEY) as (keyof typeof KEY)[]).filter(
    (k) => patch[k] !== undefined,
  );
  const writes: D1PreparedStatement[] = [];
  // settings.change: the keys that change, with old and new values. Name and
  // default visibility are plain instance settings, no secrets. Read before
  // the batch; the row is written only when a value differs now.
  if (keys.length) {
    const outsideSharing = await outsideSharingOn(env);
    const before: Settings = {
      ...toSettings(await getSettingsKv(env)),
      outsideSharing,
    };
    const changed = keys.filter((k) => before[k] !== patch[k]);
    if (changed.length)
      writes.push(
        audit(
          env,
          "settings.change",
          { type: "settings", id: "instance" },
          opts.by ?? SYSTEM,
          {
            detail: {
              changes: Object.fromEntries(
                changed.map((k) => [k, { from: before[k], to: patch[k] }]),
              ),
            },
          },
        ),
      );
  }
  writes.push(
    ...keys.map((k) =>
      stmt(env.DB, UPSERT_SETTING).bind(KEY[k], String(patch[k])),
    ),
  );
  const smm = patch.spaceManagerMappings;
  if (opts.spaces && smm !== undefined)
    writes.push(
      audit(
        env,
        "settings.space_manager_mappings",
        { type: "directory", id: "settings" },
        opts.by ?? SYSTEM,
        {
          detail: { spaceManagerMappings: smm },
          when: {
            sql: "coalesce((select value from settings where key = ?), 'true') <> ?",
            args: [SPACE_MANAGER_MAPPINGS_KEY, String(smm)],
          },
        },
      ),
      stmt(env.DB, UPSERT_SETTING).bind(
        SPACE_MANAGER_MAPPINGS_KEY,
        String(smm),
      ),
    );
  // #2590: turning outside sharing off ends share-made guests' sessions now
  // (their logins are refused from here on), not only their next login: the
  // epoch bump ends every session, and their live sockets close
  // (revokeUsersLive, under its fan-out cap, as the plan lock does). Past the
  // cap the rest keep no session either: the epoch bump (one UPDATE for all of
  // them) ends theirs at their next authorization; only their open sockets
  // wait for the socket TTL.
  let revoked: string[] = [];
  if (keys.includes("outsideSharing") && patch.outsideSharing === false) {
    if (await outsideSharingOn(env)) {
      const domains = JSON.stringify(authConfig(env).domains);
      const { results } = await stmt(env.DB, OUTSIDE_GUESTS)
        .bind(domains, revokeFanoutCap(env) + 1)
        .all<{ id: string }>();
      revoked = results.map((r) => r.id);
      writes.push(stmt(env.DB, END_OUTSIDE_GUESTS).bind(domains));
    }
  }
  if (writes.length) await env.DB.batch(writes);
  if (revoked.length)
    await revokeUsersLive(env, revoked, "outside sharing off", opts.ctx);
  return settingsView(env, opts.spaces === true);
}
