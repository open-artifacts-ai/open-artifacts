import { normalizeEmail } from "@oa/auth-core";
import { newId } from "@oa/shared";
import { authConfig } from "../auth/config.js";
import { stmt } from "../db/stmt.js";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import { logInfo, logWarn } from "../log.js";
import { isPendingPostCutoffGrantDemand } from "../mcp/oauth-receipts.js";
import { audit } from "../services/audit.js";
import { SYSTEM_ACTOR, setUserStatus } from "../services/members.js";
import { type GoogleUser, listUsers } from "./google.js";
import { putInitial, readInitial } from "./store.js";

// The initial binding (P3 T12): once the owner confirms the connect (R.directoryConfirm), a full users.list links
// every directory user to an install user through identities('google', id)
// (directory_bound = 1), creating the user row when none exists. Email
// matching is allowed in this one pass only (binding.initial.done): every
// later pass (T13/T14) matches by directory id alone, so a recycled address
// never inherits an old row.
// - A user row matched by email is linked only when its address is in
//   AUTH_DOMAINS (checked in the plan and again in SQL) and it has no Google
//   identity yet (an address already bound to another Google id stays put).
//   An out-of-domain row (a guest's secondary address, say) is never linked.
// - New rows are created only for active users whose address is in
//   AUTH_DOMAINS (the sign-in allow-list), as members. While any restricted
//   group exists they start restricted (fail closed) until a reconcile has
//   read the groups: its finish recomputes restricted_sync for everyone
//   (sync.ts RESTRICTED_ALL), lifting those in no restricted group.
// - A linked user who is suspended in Google is suspended here
//   (suspensions always apply), through setUserStatus (sessions, tokens,
//   grants and sockets revoked).
// - Bounded per request: INITIAL_PAGES pages of 500; the cursor is kept for
//   T13 to finish (afterDirectoryConnect).

export const INITIAL_PAGES = 4;
/** Suspended linked users read per statement; bindPage loops until none are left. */
export const SUSPEND_BATCH = 25;
const SYNC_ACTOR = { kind: "sync", id: null } as const;

const ID = "json_extract(j.value, '$.id')";
const EMAIL = "json_extract(j.value, '$.email')";

/** Already linked through the directory id: mark it bound and backfill empty tenant. */
const MARK_BOUND = `update identities
  set directory_bound = 1,
      tenant = case when tenant = '' then ?2 else tenant end
  where provider = 'google' and directory_bound = 0
    and subject in (select ${ID} from json_each(?1) j)`;

/**
 * Email match (initial pass only): in-domain addresses only (?4 is
 * AUTH_DOMAINS, belt and braces over the plan's filter), never onto a user
 * with a Google identity or a confirmed recycled address.
 */
const LINK_BY_EMAIL = `insert or ignore into identities
  (provider, subject, tenant, user_id, created_at, directory_bound)
  select 'google', ${ID}, ?2, u.id, ?3, 1
  from json_each(?1) j join users u on u.email = ${EMAIL}
  where u.email_recycled = 0 and substr(u.email, instr(u.email, '@') + 1)
          in (select value from json_each(?4))
    and not exists (select 1 from identities i
                    where i.provider = 'google' and i.subject = ${ID})
    and not exists (select 1 from identities i
                    where i.provider = 'google' and i.user_id = u.id)`;

/**
 * New rows for unknown directory users (the trigger adds the personal
 * space). An existing address is never reused here: without the email pass,
 * T14's new-id rule decides what happens to it.
 * Rows are created whatever AUTH_DOMAIN_JOIN says (invite-only included):
 * the manager's ruling (#564). Connecting the directory is the owner's
 * opt-in, and the confirm step shows how many members it will add.
 */
const CREATE_USERS = `insert or ignore into users
  (id, email, name, role, created_at, status, restricted_sync)
  select json_extract(j.value, '$.uid'), ${EMAIL},
         json_extract(j.value, '$.name'), 'member', ?2, 'active',
         (select exists (select 1 from restricted_groups))
  from json_each(?1) j
  where not exists (select 1 from users u where u.email = ${EMAIL})
    and not exists (select 1 from identities i
                    where i.provider = 'google' and i.subject = ${ID})`;

/** The identities of the rows CREATE_USERS just wrote. */
const LINK_CREATED = `insert or ignore into identities
  (provider, subject, tenant, user_id, created_at, directory_bound)
  select 'google', ${ID}, ?2, u.id, ?3, 1
  from json_each(?1) j join users u on u.id = json_extract(j.value, '$.uid')
  where not exists (select 1 from identities i
                    where i.provider = 'google' and i.subject = ${ID})`;

/** Active install users bound to a suspended directory user, or suspended
 * former owners with a pending offboard notice. Ordered by user_id for
 * keyset pagination so pending rows cannot starve later active users. */
const SUSPENDED_LINKED = `select distinct i.user_id id from identities i
  join users u on u.id = i.user_id
  where i.provider = 'google' and (u.status = 'active' or (u.status='suspended' and exists
    (select 1 from settings n where n.key='directory:owner-offboard:'||hex(cast(u.id as blob))||':'||u.session_epoch
      and json_extract(n.value,'$.state')='pending')))
    and i.subject in (select value from json_each(?1))
    and i.user_id > ?2
  order by i.user_id
  limit ${SUSPEND_BATCH}`;

const domainOf = (email: string) => email.slice(email.lastIndexOf("@") + 1);

/**
 * The Worker-side work for one page (no I/O): normalized addresses, the
 * in-domain ones email matching may link, the rows to create (in-domain,
 * active, with fresh ids) and the suspended ids.
 */
export function planPage(domains: ReadonlySet<string>, page: GoogleUser[]) {
  const all: { id: string; email: string }[] = [];
  const link: { id: string; email: string }[] = [];
  const create: { id: string; email: string; uid: string; name: string }[] = [];
  const suspended: string[] = [];
  for (const u of page) {
    const email = normalizeEmail(u.primaryEmail);
    if (!email) continue;
    all.push({ id: u.id, email });
    const inDomain = domains.has(domainOf(email));
    if (inDomain) link.push({ id: u.id, email });
    if (u.suspended) suspended.push(u.id);
    else if (inDomain)
      create.push({
        id: u.id,
        email,
        uid: newId(),
        name: email.slice(0, email.indexOf("@")),
      });
  }
  return { all, link, create, suspended };
}

/**
 * user.readmitted_by_sync for the row this batch creates for `readmit.sub`
 * (its fresh id only exists once CREATE_USERS and LINK_CREATED wrote it), so
 * a batch that creates nothing writes nothing. Ids only, never the address.
 */
function readmitAudit(
  env: Env,
  create: { id: string; uid: string }[],
  readmit?: { sub: string; previousUserId: string },
): D1PreparedStatement[] {
  const row = readmit && create.find((c) => c.id === readmit.sub);
  if (!readmit || !row) return [];
  return [
    audit(
      env,
      "user.readmitted_by_sync",
      { type: "user", id: row.uid },
      SYNC_ACTOR,
      {
        detail: { previousUserId: readmit.previousUserId },
        when: {
          sql: "exists (select 1 from identities where provider = 'google' and subject = ? and user_id = ?)",
          args: [readmit.sub, row.uid],
        },
      },
    ),
  ];
}

/** Links (and creates) one page of directory users in one batch. */
export async function bindPage(
  env: Env,
  page: GoogleUser[],
  o: {
    tenant: string;
    allowEmail: boolean;
    ctx?: Pick<ExecutionContext, "waitUntil">;
    /** Re-checked before every write (DirectorySync's reset epoch). */
    guard?: () => void;
    /**
     * A removed row's address handed to directory user `sub` (applyUsers,
     * #1146): the row created for it in this batch is audited
     * user.readmitted_by_sync (actor sync, detail { previousUserId }).
     */
    readmit?: { sub: string; previousUserId: string };
  },
): Promise<void> {
  const guard = o.guard ?? (() => {});
  const domains = authConfig(env).domains;
  const { all, link, create, suspended } = planPage(new Set(domains), page);
  if (all.length === 0) return;
  const now = Date.now();
  const allJson = JSON.stringify(all);
  const createJson = JSON.stringify(create);
  guard();
  await env.DB.batch([
    stmt(env.DB, MARK_BOUND).bind(allJson, o.tenant),
    ...(o.allowEmail && link.length
      ? [
          stmt(env.DB, LINK_BY_EMAIL).bind(
            JSON.stringify(link),
            o.tenant,
            now,
            JSON.stringify(domains),
          ),
        ]
      : []),
    ...(create.length
      ? [
          stmt(env.DB, CREATE_USERS).bind(createJson, now),
          stmt(env.DB, LINK_CREATED).bind(createJson, o.tenant, now),
          ...readmitAudit(env, create, o.readmit),
        ]
      : []),
  ]);
  if (suspended.length === 0) return;
  // Every suspended linked user on the page, in batches ordered by user_id
  // with a keyset cursor so rows that remain pending (e.g. a suspended former
  // owner whose offboard notice awaits OAuth cutoff completion) cannot fill
  // every batch and starve later active users on the same page.
  const ids = JSON.stringify(suspended);
  let after = "";
  let pendingCutoff: unknown;
  for (let i = 0; i <= Math.ceil(suspended.length / SUSPEND_BATCH); i++) {
    const { results } = await stmt(env.DB, SUSPENDED_LINKED)
      .bind(ids, after)
      .all<{ id: string }>();
    if (results.length === 0) break;
    after = results[results.length - 1]?.id ?? after;
    for (const r of results) {
      guard();
      try {
        await setUserStatus(
          env,
          r.id,
          "suspended",
          "directory_suspend",
          SYSTEM_ACTOR,
          o.ctx,
        );
      } catch (error) {
        if (isPendingPostCutoffGrantDemand(error)) {
          pendingCutoff ??= error;
          continue;
        }
        throw error;
      }
    }
    if (results.length < SUSPEND_BATCH) break;
  }
  if (pendingCutoff !== undefined) throw pendingCutoff;
  // A previous attempt may already have applied the status cutoff before
  // returning pending. Do not advance this Google page past its durable work.
  const pending = await env.DB.prepare(`select 1 from settings s
    join users u on case when json_valid(s.value) then json_extract(s.value,'$.cutoff.id') else null end=u.id
    join identities i on i.user_id=u.id and i.provider='google'
    where s.key>='oauth:cutoff-demand:' and s.key<'oauth:cutoff-demand;'
      and i.subject in (select value from json_each(?)) limit 1`)
    .bind(ids)
    .first();
  if (pending)
    throw new ApiError(
      "storage_unavailable",
      "Directory cleanup is still pending. Try again.",
    );
}

/**
 * The initial binding pass for `customerId`, up to INITIAL_PAGES pages.
 * Resolves to the pass state left behind: done, or a cursor for T13.
 * A Google failure keeps the cursor (the binding itself is already stored).
 */
export async function initialBinding(
  env: Env,
  token: string,
  customerId: string,
  tenant: string,
  ctx?: Pick<ExecutionContext, "waitUntil">,
): Promise<{ done: boolean; cursor: string | null }> {
  const prior = await readInitial(env);
  // Email matching only while the first pass has never completed.
  const allowEmail = !prior.done;
  let cursor = prior.done ? null : prior.cursor;
  let done = false;
  try {
    for (let i = 0; i < INITIAL_PAGES; i++) {
      const page = await listUsers(token, customerId, {
        pageToken: cursor ?? undefined,
      });
      await bindPage(env, page.users, { tenant, allowEmail, ctx });
      cursor = page.nextPageToken;
      if (!cursor) {
        done = true;
        break;
      }
    }
  } catch (e) {
    logWarn("directory_initial_binding", e);
  }
  const state = { done: done || prior.done, cursor: done ? null : cursor };
  await putInitial(env, state).run();
  logInfo("directory_initial_binding", { done: state.done });
  return state;
}

// One bounded owned tenant-retirement frame; the existing alarm continues it.
export { retireTenant } from "./retire.js";
