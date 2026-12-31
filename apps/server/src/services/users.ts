import { normalizeEmail } from "@oa/auth-core";
import { type Member, newId, type Role, type UserRef } from "@oa/shared";
import { and, eq, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { withCap, withPlan } from "../auth/authz.js";
import { authConfig, type IdentityProvider } from "../auth/config.js";
import { holdsLiveGrantRaw } from "../auth/grants.js";
import { capOf, isGuestRole } from "../auth/policy.js";
import {
  canOffboardOwnerSql,
  configuredOwnerEmail,
  contactIdSql,
} from "../billing/contact.js";
import { seedPlan } from "../billing/features.js";
import {
  billingActive,
  billingOn,
  CHECK_KEY,
  PLAN_KEY,
  planOfRaw,
} from "../billing/plan.js";
import { getDb } from "../db/client.js";
import { users } from "../db/schema.js";
import { stmt } from "../db/stmt.js";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import { handleChangeStmts } from "../page-reads/index.js";
import { publicName, readsAsAgent } from "./agent-display.js";
import { inviteAcceptAuditDrizzle, signInAuditByEmail } from "./audit.js";
import { outsiderLoginOff } from "./outside.js";
import { handleAvailability } from "./person-handles.js";

type UserRow = typeof users.$inferSelect;
type NameFields = Pick<UserRow, "email" | "name" | "displayName">;

const localPart = (email: string) => email.slice(0, email.lastIndexOf("@"));

/** The IdP name when it is a real name: not blank, not the email's local part (any case). */
export function idpName(name: string | null, email: string): string | null {
  const n = (name ?? "").trim();
  return n && n.toLowerCase() !== localPart(email).toLowerCase() ? n : null;
}

/** Only a usable provider name can replace the name an inviter supplied. */
export const inviteLoginName = (name: string | null, email: string) =>
  publicName({ name: idpName(name, email) });

/** The name to render: display name, else a real IdP name, else the full email. Never the bare local part. */
export function effectiveName(u: NameFields): string {
  return u.displayName || idpName(u.name, u.email) || u.email;
}

/**
 * A person's name for another member's agent-request screens (#2868): the
 * display name, else a real IdP name, never the email or its local part.
 * "Someone" when there is none.
 */
export function personName(u: {
  email: string;
  name: string | null;
  displayName: string | null;
}): string {
  return (
    publicName({ name: u.displayName || idpName(u.name ?? "", u.email) }) ??
    "Someone"
  );
}

/**
 * effectiveName for anyone but the user themselves: a name that reads as an
 * agent ("X's agent", set or from SSO, #1894) falls back to a real SSO name,
 * then the email.
 */
export function shownEffectiveName(u: NameFields): string {
  const n = effectiveName(u);
  if (!readsAsAgent(n)) return n;
  // The display name reads as an agent: a real SSO name still shows.
  const idp = idpName(u.name, u.email);
  return idp && !readsAsAgent(idp) ? idp : u.email;
}

/**
 * A UserRef for `caller`: anonymous callers get no email, and so no email
 * fallback for the name either (null when the user has no real name). Their
 * name also passes publicName (#851's rule, #1107): a stored name or display
 * name containing "@" (an IdP that sent the address as the name) is null.
 */
export function toUserRef(
  u: NameFields & { id: string; handle?: string | null },
  signedIn: boolean,
): UserRef {
  const handle = u.handle ?? null;
  return signedIn
    ? {
        id: u.id,
        email: u.email,
        name: shownEffectiveName(u),
        ...(handle ? { handle } : {}),
      }
    : {
        id: u.id,
        email: null,
        name: publicName({ name: u.displayName || idpName(u.name, u.email) }),
      };
}

export function toMember(
  r: Pick<
    UserRow,
    "id" | "email" | "name" | "displayName" | "role" | "lastSeenAt"
  > & { handle?: string | null },
): Member {
  const email = normalizeEmail(r.email) ?? r.email;
  return {
    id: r.id,
    email,
    name: shownEffectiveName({ ...r, email }),
    ...(r.handle !== undefined ? { handle: r.handle } : {}),
    role: r.role as Role,
    lastSeenAt:
      r.lastSeenAt == null ? null : new Date(r.lastSeenAt).toISOString(),
  };
}

const defaultName = (email: string) => email.split("@")[0] || email;

/**
 * The only way the app inserts a user (P2 seam with P3): every path that
 * creates a person (sign-in, invite, codes, dev and test hooks) goes through
 * here or through identityLinkStmts below. P3's AFTER INSERT trigger adds the
 * personal space. Returns the drizzle insert for the caller's conflict rule.
 */
export function insertUser(
  env: Env,
  u: {
    email: string;
    name: string;
    role: Role;
    createdAt: number;
    lastSeenAt?: number;
    invitedAt?: number;
    displayName?: string;
  },
) {
  return getDb(env)
    .insert(users)
    .values({ id: newId(), ...u });
}

/** First Google link for an address with a live share. Batched with the identity insert. */
export function insertSharedGuest(
  env: Env,
  id: string,
  email: string,
  now: number,
) {
  return stmt(
    env.DB,
    `insert into users(id, email, name, role, created_at)
    select ?1, ?2, ?3, 'guest', ?4 where ${holdsLiveGrantRaw("?2")}
    on conflict(email) do nothing`,
  ).bind(id, email, defaultName(email), now);
}

/**
 * #2580: a new member by the domain join through an email code, made only
 * while `seatGuard` (SEAT_OK_SQL, services/seat-limit.ts) holds: the seat
 * check and the insert are one statement, so two joins can't both take the
 * last seat. last_seen_at is set, so the row counts as billed at once. An
 * existing row (an invite made meanwhile) is left as it is.
 */
export function insertJoiningMember(
  env: Env,
  p: { email: string; name: string; now: number; seatGuard: string },
): D1PreparedStatement {
  return stmt(
    env.DB,
    `insert into users (id, email, name, role, created_at, last_seen_at)
     select ?1, ?2, ?3, 'member', ?4, ?4 where ${p.seatGuard}
     on conflict (email) do nothing`,
  ).bind(newId(), p.email, p.name, p.now);
}

/**
 * #6172: bootstraps the first owner through an email code, guarded in SQL so
 * concurrent requests can never create two owners: inserts only while no owner
 * row exists in `users` (mirroring admit()'s AN_OWNER check), and leaves any
 * existing row untouched on email conflict.
 */
export function insertBootstrapOwner(
  env: Env,
  p: { email: string; name: string; now: number },
): D1PreparedStatement {
  return stmt(
    env.DB,
    `insert into users (id, email, name, role, created_at, last_seen_at)
     select ?1, ?2, ?3, 'owner', ?4, ?4
     where not exists (select 1 from users where role = 'owner')
     on conflict (email) do nothing`,
  ).bind(newId(), p.email, p.name, p.now);
}

/**
 * First sign-in with a provider identity, race-safe in one batch: create the
 * user (or touch an active one), link (provider, sub) only to an ACTIVE row
 * with that email (never a removed or suspended one), then read back the row
 * and its link for that provider. The caller decides from the read: status
 * not active → removed; another subject → identity_conflict.
 * Always four statements, whatever the provider, so callers' result indexes
 * never shift (the read-back is [2]). Only Google may create a row; any other
 * provider's first statement only touches an existing active row (#3087). The
 * fourth consumes google_relink, for a Google link only (a no-op otherwise).
 */
export function identityLinkStmts(
  env: Env,
  p: {
    provider: IdentityProvider;
    email: string;
    name: string | null;
    role: Role;
    subject: string;
    tenant: string;
    now: number;
    /**
     * #2580: a new member by the domain join: pass SEAT_OK_SQL
     * (services/seat-limit.ts). The row is made only while a seat is left,
     * checked in the same statement; else nothing is written and the read
     * finds no row.
     */
    seatGuard?: string;
  },
): D1PreparedStatement[] {
  return [
    p.provider === "google"
      ? stmt(
          env.DB,
          // One owner: an 'owner' insert while an owner row exists becomes a member.
          `insert into users (id, email, name, role, created_at, last_seen_at) select ?1, ?2, ?3,
         case when ?4 = 'owner' and exists (select 1 from users where role = 'owner') then 'member' else ?4 end, ?5, ?5
       where ${p.seatGuard ?? "true"}
       on conflict(email) do update set last_seen_at = excluded.last_seen_at,
         name = case when users.invited_at is not null and users.last_seen_at is null and ?6 is not null then excluded.name else users.name end,
         display_name = case when users.invited_at is not null and users.last_seen_at is null and ?6 is not null then null else users.display_name end
         where users.status = 'active'`,
        ).bind(
          newId(),
          p.email,
          p.name ?? defaultName(p.email),
          p.role,
          p.now,
          inviteLoginName(p.name, p.email),
        )
      : stmt(
          env.DB,
          "update users set last_seen_at = ?1 where email = ?2 and status = 'active'",
        ).bind(p.now, p.email),
    stmt(
      env.DB,
      `insert into identities (provider, subject, tenant, user_id, created_at)
       select ?5, ?1, ?2, id, ?3 from users where email = ?4 and status = 'active' and email_recycled = 0
       on conflict do nothing`,
    ).bind(p.subject, p.tenant, p.now, p.email, p.provider),
    stmt(
      env.DB,
      `select u.id, u.email, u.name, u.display_name as displayName, u.role, u.last_seen_at as lastSeenAt,
              u.status, i.subject
       from users u left join identities i on i.user_id = u.id and i.provider = ?2
       where u.email = ?1`,
    ).bind(p.email, p.provider),
    // A Google sign-in that linked after an admin's reset consumes
    // google_relink (directory sync then finds the row by its identity).
    stmt(
      env.DB,
      `update users set google_relink = 0 where ?2 = 'google' and email = ?1 and google_relink = 1
       and exists (select 1 from identities i where i.provider = 'google' and i.user_id = users.id)`,
    ).bind(p.email, p.provider),
  ];
}

/** Insert, or on email conflict force `role` (if given) and refresh name/last_seen_at. */
/**
 * The write plus, when given, the auth.signin audit statement in one D1
 * batch: both commit or neither does.
 */
type AuditItem = ReturnType<typeof signInAuditByEmail>;

async function withAudit<T>(
  env: Env,
  q: BatchItem<"sqlite"> & PromiseLike<T>,
  auditQ: AuditItem | null,
): Promise<T> {
  if (!auditQ) return await q;
  const [out] = await getDb(env).batch([q, auditQ]);
  return out as T;
}

async function upsert(
  env: Env,
  email: string,
  name: string | null,
  role: Role,
  forceRole: boolean,
  auditQ: AuditItem | null = null,
): Promise<UserRow> {
  const now = Date.now();
  const set: Partial<UserRow> = { lastSeenAt: now };
  if (name !== null) set.name = name;
  if (forceRole) set.role = role;
  const [row] = await withAudit(
    env,
    insertUser(env, {
      email,
      name: name ?? defaultName(email),
      role,
      createdAt: now,
      lastSeenAt: now,
    })
      .onConflictDoUpdate({ target: users.email, set })
      .returning(),
    auditQ,
  );
  if (!row) throw new Error("user upsert returned no row");
  return row;
}

export async function upsertOnLogin(
  env: Env,
  email: string,
  name: string | null,
  /** Audit the sign-in (auth.signin) in the same batch as each admitting write. */
  signIn?: { provider: string },
): Promise<Member | null> {
  // Non-ASCII / malformed emails are no-access: never folded onto an account.
  const e = normalizeEmail(email);
  if (!e) return null;
  // Only the admitting writes below carry it: a refusal writes nothing.
  const auditQ = signIn ? signInAuditByEmail(env, e, signIn.provider) : null;
  const owner = normalizeEmail(env.OWNER_EMAIL ?? "");
  if (owner && e === owner) {
    // Bootstrap once. A departed or demoted founder signs in under the same
    // rules as any other existing member while another owner is active.
    const now = Date.now();
    const bootstrap = stmt(
      env.DB,
      `insert into users
      (id, email, name, role, created_at, last_seen_at)
      select ?1, ?2, ?3, 'owner', ?4, ?4
      where not exists (select 1 from users where role = 'owner' and status = 'active')
      on conflict(email) do update set role = 'owner', last_seen_at = excluded.last_seen_at,
        name = coalesce(?5, users.name) where users.status = 'active' and users.email_recycled = 0
      returning id, email, name, display_name as displayName, handle, role, last_seen_at as lastSeenAt`,
    ).bind(newId(), e, name ?? defaultName(e), now, name);
    const statements = [bootstrap];
    if (auditQ) {
      const audit = auditQ.toSQL();
      statements.push(
        stmt(env.DB, `${audit.sql} and changes() > 0`).bind(...audit.params),
      );
    }
    const [result] =
      await env.DB.batch<Parameters<typeof toMember>[0]>(statements);
    const boot = result?.results[0];
    if (boot) return toMember(boot);
  }

  const db = getDb(env);
  const existing = (
    await db.select().from(users).where(eq(users.email, e)).limit(1)
  )[0];
  if (existing) {
    // Deactivated (a guest whose last share went, or P3's sync): no sign-in.
    // A new share reactivates a guest (putShare).
    if (existing.status !== "active" || existing.emailRecycled) return null;
    // The owner's switch (#2590): off ends share-made guests' logins.
    if (
      isGuestRole(existing.role as Role) &&
      (await outsiderLoginOff(env, existing.id, e))
    )
      return null;
    const update = db
      .update(users)
      .set({
        lastSeenAt: Date.now(),
        name: name ?? undefined,
        ...(inviteLoginName(name, e)
          ? {
              displayName: sql`case when ${users.invitedAt} is not null and ${users.lastSeenAt} is null then null else ${users.displayName} end`,
            }
          : {}),
      })
      .where(
        and(
          eq(users.id, existing.id),
          eq(users.status, "active"),
          eq(users.emailRecycled, 0),
          eq(users.email, e),
        ),
      )
      .returning();
    // A never-seen row may be an invite: invite.accept goes first, while
    // last_seen_at is still null (it writes only for an invited row).
    if (existing.lastSeenAt === null) {
      const [, res] = await db.batch([
        inviteAcceptAuditDrizzle(env, existing.id),
        update,
        ...(auditQ ? [auditQ] : []),
      ]);
      const row = (res as UserRow[])[0];
      return row ? toMember(row) : null;
    }
    const [row] = await withAudit(env, update, auditQ);
    return row ? toMember(row) : null;
  }

  // A grant of either kind lets the address in: a page share (any page, as
  // before #1499), or an email row on a live folder.
  const held = await stmt(
    env.DB,
    `select ${holdsLiveGrantRaw("?1", { trashedPages: true })} as h`,
  )
    .bind(e)
    .first<{ h: number }>();
  if (!held?.h || (await outsiderLoginOff(env, null, e))) return null;
  // Concurrent first logins race on the unique email: the loser just refreshes.
  return toMember(await upsert(env, e, name, "guest", false, auditQ));
}

/** Dev-only: create or update the user with exactly this role. */
export async function upsertWithRole(
  env: Env,
  email: string,
  role: Role,
): Promise<Member> {
  const e = normalizeEmail(email);
  if (!e) throw new Error("invalid email");
  return toMember(await upsert(env, e, null, role, true));
}

const USER_COLS =
  "id, email, name, display_name as displayName, role, last_seen_at as lastSeenAt, session_epoch as sessionEpoch, restricted_manual as restrictedManual, restricted_sync as restrictedSync, status_changed_at as statusChangedAt, email_recycled as emailRecycled";

/**
 * A synced user (P3 T18): a Google identity bound to the connected directory.
 * directory_state is cleared on disconnect, so "while a directory is
 * connected" needs no binding read.
 */
const SYNCED =
  "exists (select 1 from identities i where i.user_id = users.id and i.provider = 'google' and i.directory_bound = 1)";
/**
 * The sync state, read once per statement: one directory_state PK probe
 * (no row, '' : no directory). Both checks below branch on it, so the
 * identity is read only during a mismatch or an outage. Pinned in d1-rows.
 */
const STATE = `(select coalesce((select ds.value from directory_state ds where ds.key = 'sync.state'), '') as st) d`;
/** customer_mismatch fails closed for synced users. */
const MISMATCH = `(d.st = 'customer_mismatch' and ${SYNCED})`;
/**
 * Cookie sessions only (?2 = 1) while sync is not ok: when it went
 * unhealthy, for a synced user (the 24 h browser session cap), from the
 * health row. PATs, OAuth grants and healthy installs never read it.
 */
const CAP_SINCE = `case when ?2 = 1 and d.st not in ('', 'ok') and ${SYNCED}
  then (select json_extract(h.value, '$.unhealthySince') from directory_state h where h.key = 'sync.health')
  end as capSince`;

/**
 * Hosted billing (only with the BILLING gate bound, so self-hosted and gateless
 * statements are main's): the cached plan and its read attempts, two settings PK probes in the same
 * statement. withEpoch derives the plan cap from them (billing/plan.ts).
 */
const planCols = (
  emailParam: string,
) => `, case when users.role = 'owner' then users.id is ${contactIdSql(emailParam)} else 0 end as billingContact, (select value from settings where key = '${PLAN_KEY}') as billingPlan,
  (select value from settings where key = '${CHECK_KEY}') as billingCheck`;

const userById = (
  plan: string,
  grant = "",
) => `select ${USER_COLS}, ${CAP_SINCE}${plan}${grant} from ${STATE}, users
  where id = ?1 and status = 'active' and not ${MISMATCH} limit 1`;
const grantDisabledCol = (param: string) =>
  `, exists (select 1 from agent_grants ag where ag.grant_id = ${param} and ag.user_id = users.id and ag.disabled_at is not null) as grantDisabled`;
const USER_BY_ID = userById("");
const USER_BY_ID_HOSTED = userById(planCols("?3"));
const USER_BY_ID_WITH_GRANT = userById("", grantDisabledCol("?3"));
const USER_BY_ID_HOSTED_WITH_GRANT = userById(
  planCols("?3"),
  grantDisabledCol("?4"),
);
/** Only an active owner protected from directory offboarding can recover.
 * Recheck on every request, including sessions minted before a role change. */
const mismatchOwner = (
  plan: string,
) => `select ${USER_COLS}, null as capSince${plan} from ${STATE}, users
  where id = ?1 and status = 'active' and role = 'owner' and ${MISMATCH}
    and not ${canOffboardOwnerSql("users.id", "?2", "?3")} limit 1`;
const MISMATCH_OWNER = mismatchOwner("");
const MISMATCH_OWNER_HOSTED = mismatchOwner(planCols("?3"));

type UserByIdRow = Pick<
  UserRow,
  | "id"
  | "email"
  | "name"
  | "displayName"
  | "role"
  | "lastSeenAt"
  | "sessionEpoch"
  | "restrictedManual"
  | "restrictedSync"
  | "statusChangedAt"
  | "emailRecycled"
> & {
  capSince: number | null;
  /** Hosted statements only: the settings rows (billing/plan.ts). */
  billingContact?: number;
  billingPlan?: string | null;
  billingCheck?: string | null;
  /** OAuth grant lookup only (#6135): 1 when agent_grants.disabled_at is set. */
  grantDisabled?: number;
};

export type UserWithEpoch = {
  user: Member;
  /** Internal only. Mailbox-derived credentials cannot authenticate this user. */
  emailRecycled: boolean;
  sessionEpoch: number;
  /** When status last changed (ms) or null: OAuth grants issued at or before it are refused. */
  statusChangedAt: number | null;
  /**
   * Cookie reads only: when directory sync went unhealthy (ms), for a synced
   * user; null otherwise (the 24 h browser session cap, T18).
   */
  capSince: number | null;
  /** True when the caller supplied `grantId` and that grant is paused in Settings (#6135). */
  grantDisabled: boolean;
};

function withEpoch(env: Env, row: UserByIdRow | null): UserWithEpoch | null {
  // Every request's user comes through here (session, PAT, OAuth), so the cap
  // is set once (P3's capOf: the one source authz's CAP reads). Sources: P2's
  // authConfig.guestsReadOnly and P3's restriction columns (0009).
  if (!row) return null;
  const plan = planOfRaw(env, row.billingPlan, row.billingCheck, Date.now());
  // The same statement read the plan: this invocation keeps it (no second
  // read for its features checks).
  seedPlan(plan);
  // Restrictions apply first. A hosted lock also caps co-owners unless
  // they hold billing; the separate view-only publishing rule still applies.
  const cap =
    capOf(
      {
        role: row.role as Role,
        // Fail closed: any non-zero flag restricts.
        restrictedManual: row.restrictedManual !== 0,
        restrictedSync: row.restrictedSync !== 0,
      },
      authConfig(env),
    ) ?? (plan?.lock && !row.billingContact ? "plan" : null);
  return {
    user: withPlan(withCap(toMember(row), cap), plan),
    emailRecycled: row.emailRecycled !== 0,
    sessionEpoch: row.sessionEpoch,
    statusChangedAt: row.statusChangedAt ?? null,
    capSince: typeof row.capSince === "number" ? row.capSince : null,
    grantDisabled: row.grantDisabled === 1,
  };
}

/**
 * Every authenticated request: one prepared D1 statement, no ORM mapping.
 * A deactivated user (status not 'active') resolves to null, so their session
 * cookie, PATs and OAuth tokens all stop working; so does a synced user while
 * the directory is in customer_mismatch (P3 T18). `sessionEpoch` is what a
 * session cookie's `e` must equal. `cookie` adds capSince; `grantId` checks
 * `agent_grants.disabled_at` in the same D1 statement (#6135).
 */
export async function getUserWithEpoch(
  env: Env,
  id: string,
  o: { cookie?: boolean; grantId?: string } = {},
): Promise<UserWithEpoch | null> {
  const hosted = billingActive(env);
  const query = o.grantId
    ? hosted
      ? USER_BY_ID_HOSTED_WITH_GRANT
      : USER_BY_ID_WITH_GRANT
    : hosted
      ? USER_BY_ID_HOSTED
      : USER_BY_ID;
  return withEpoch(
    env,
    await stmt(env.DB, query)
      .bind(
        id,
        o.cookie ? 1 : 0,
        ...(hosted ? [configuredOwnerEmail(env)] : []),
        ...(o.grantId ? [o.grantId] : []),
      )
      .first<UserByIdRow>(),
  );
}

/**
 * A protected owner that getUserWithEpoch refused for customer_mismatch, else
 * null. Only the break-glass routes and the Google sign-in read it (T18).
 */
export async function getMismatchOwner(
  env: Env,
  id: string,
): Promise<UserWithEpoch | null> {
  const hosted = billingActive(env);
  return withEpoch(
    env,
    await stmt(env.DB, hosted ? MISMATCH_OWNER_HOSTED : MISMATCH_OWNER)
      .bind(id, billingOn(env) ? 1 : 0, configuredOwnerEmail(env))
      .first<UserByIdRow>(),
  );
}

/**
 * Many members by id in a few D1 round trips (batches of 50 statements): the
 * same statement and rules as getUser. Missing or refused ids are absent.
 */
export async function getUsers(
  env: Env,
  ids: string[],
): Promise<Map<string, Member>> {
  const out = new Map<string, Member>();
  const hosted = billingActive(env);
  const sql = hosted ? USER_BY_ID_HOSTED : USER_BY_ID;
  const contactArgs = hosted ? [configuredOwnerEmail(env)] : [];
  for (let i = 0; i < ids.length; i += 50) {
    const chunk = ids.slice(i, i + 50);
    const res = await env.DB.batch(
      chunk.map((id) => stmt(env.DB, sql).bind(id, 0, ...contactArgs)),
    );
    chunk.forEach((id, j) => {
      const row = (res[j]?.results as UserByIdRow[] | undefined)?.[0] ?? null;
      const u = withEpoch(env, row)?.user;
      if (u) out.set(id, u);
    });
  }
  return out;
}

export async function getUser(env: Env, id: string): Promise<Member | null> {
  return (await getUserWithEpoch(env, id))?.user ?? null;
}

export type NameHiddenAs = "sso" | "email" | null;

/** null when others see the user's effective name; else what they see instead (#2277). */
export function nameHiddenAs(u: NameFields): NameHiddenAs {
  const shown = shownEffectiveName(u);
  if (shown === effectiveName(u)) return null;
  return shown === u.email ? "email" : "sso";
}

export type Profile = {
  handle: string | null;
  displayName: string | null;
  suggestedName: string | null;
  needsDisplayName: boolean;
  /** Email me about comments (#1467); on unless turned off. */
  commentEmail: boolean;
  /** #2277: what others see instead of the user's name because it reads as an agent's. */
  nameHiddenAs: NameHiddenAs;
};

function toProfile(
  r: NameFields & { commentEmail: number; handle: string | null },
): Profile {
  const suggestedName = idpName(r.name, r.email);
  return {
    displayName: r.displayName,
    handle: r.handle,
    suggestedName,
    needsDisplayName: !r.displayName && !suggestedName,
    commentEmail: r.commentEmail !== 0,
    nameHiddenAs: nameHiddenAs(r),
  };
}

const PROFILE_BY_ID = `select email, name, display_name as displayName, handle,
  comment_email as commentEmail from users where id = ?1`;

/** Me's name fields. Reuse the statement, always read the current row. */
export async function getProfile(env: Env, id: string): Promise<Profile> {
  const row = await stmt(env.DB, PROFILE_BY_ID)
    .bind(id)
    .first<NameFields & Pick<UserRow, "handle" | "commentEmail">>();
  if (!row) throw new Error("user not found");
  return toProfile(row);
}

/**
 * Sets the user's chosen name and/or comment-email flag (validated by
 * MePatchSchema, at least one); sign-in never changes the name.
 */
export async function setDisplayName(
  env: Env,
  id: string,
  patch: { displayName?: string; commentEmail?: boolean; handle?: string },
  opts?: { checkAssistantHandles?: boolean },
): Promise<{ member: Member; profile: Profile }> {
  const db = getDb(env);
  const update = db
    .update(users)
    .set({
      handle: patch.handle,
      ...(patch.displayName !== undefined
        ? { displayName: patch.displayName }
        : {}),
      ...(patch.commentEmail !== undefined
        ? { commentEmail: patch.commentEmail ? 1 : 0 }
        : {}),
    })
    .where(
      and(
        eq(users.id, id),
        patch.handle === undefined
          ? undefined
          : opts?.checkAssistantHandles
            ? sql`not exists (select 1 from users where lower(handle) = lower(${patch.handle}) and id <> ${id}) and not exists (select 1 from assistant_prefs where handle_lower = lower(${patch.handle}))`
            : sql`not exists (select 1 from users where lower(handle) = lower(${patch.handle}) and id <> ${id})`,
      ),
    )
    .returning();
  let row: typeof users.$inferSelect | undefined;
  if (patch.handle === undefined) [row] = await update;
  else {
    // #4296: in the same batch, the old handle becomes a redirect to this
    // user and any redirect for the new one goes (the live handle wins).
    const h = handleChangeStmts(env, id, patch.handle);
    const q = update.toSQL();
    const [, res] = await env.DB.batch([
      h.before,
      env.DB.prepare(q.sql).bind(...q.params),
      h.after,
    ]);
    if (res?.meta.changes)
      [row] = await db.select().from(users).where(eq(users.id, id)).limit(1);
  }
  if (!row && patch.handle)
    throw new ApiError(
      "conflict",
      `@${patch.handle} is taken`,
      await handleAvailability(env, id, patch.handle, opts),
    );
  if (!row) throw new Error("user not found");
  return { member: toMember(row), profile: toProfile(row) };
}
