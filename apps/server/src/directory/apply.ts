import { normalizeEmail } from "@oa/auth-core";
import type { AuditReason } from "@oa/shared";
import { authConfig } from "../auth/config.js";
import { stmt } from "../db/stmt.js";
import type { Env } from "../env.js";
import { logInfo, logWarn } from "../log.js";
import {
  isPendingPostCutoffGrantDemand,
  requireCompletedPostCutoffGrantDemand,
} from "../mcp/oauth-receipts.js";
import { revokeUserLive, revokeUsersLive } from "../runtime/revoke.js";
import { type AuditActor, audit } from "../services/audit.js";
import {
  moveUserEmail,
  type RecycledAddress,
  sameGoogleHolderSql,
} from "../services/email-move.js";
import { inBackground } from "../services/follows.js";
import { deliverGroupMentions } from "../services/inbox-items.js";
import {
  blockRecycledOwnerEmail,
  placeholder,
  reviveFromSync,
  SYSTEM_ACTOR,
  setUserStatus,
} from "../services/members.js";
import { RESTRICTED_SYNC_CASE } from "../services/restriction.js";
import { bindPage } from "./binding.js";
import type { GoogleUser } from "./google.js";

// Applying directory state (P3 T14). Everything here matches users through
// identities('google', directory id), never by email:
// - applyGroupDiff: a synced group's member diff (install user ids). One D1
//   batch writes the group's flattened directory_members rows, the members'
//   restricted_sync flags, and their space_members(source = 'sync') rows in
//   every space that maps this group (the max over that space's own
//   group_mappings). Every-space mappings are joined at read time and never
//   expanded into rows. Only rows that change are written. The users whose
//   synced role dropped (per space or Every space) and those newly capped
//   have their sockets closed, always, once the batch committed.
// - applyUsers: a page of directory users (listing, Reports re-read or
//   sign-in): deletion, suspension, unsuspension, the revival of a row sync
//   removed (same directory id, active again), a new primary address (shares follow the person), and a recycled
//   address. A confirmed deletion releases the address only after removing
//   the previous user's access. Protected owners keep their subject and
//   block the recycled mailbox. Admin resets (google_relink) relink by email.

/** Throws when a reset landed since the caller started (DirectorySync). */
export type Guard = () => void;
type Ctx = Pick<ExecutionContext, "waitUntil">;
const noGuard: Guard = () => {};

const rank = (c: string) =>
  `(case ${c} when 'manager' then 3 when 'editor' then 2 when 'viewer' then 1 else 0 end)`;
const roleOf = (r: string) =>
  `(case ${r} when 3 then 'manager' when 2 then 'editor' else 'viewer' end)`;

// ?1 group id, ?2 touched user ids (JSON), ?3 now.
const IN_U = "(select value from json_each(?2))";
const SPACES_OF = "(select space_id from group_mappings where group_id = ?1)";
/** The synced role a space_members row should hold now (null: none). */
const WANT = `(select max(${rank("gm.role")}) from group_mappings gm
  join directory_members dm on dm.group_id = gm.group_id
  where gm.space_id = space_members.space_id and dm.user_id = space_members.user_id)`;

/**
 * Only while the group is still a target: a walk or sign-in diff that
 * outlived an unmapping never brings its rows back (spaces.ts
 * DROP_UNTARGETED).
 */
export const ADD_MEMBERS = `insert or ignore into directory_members (group_id, user_id, gen)
  select ?1, value, ?3 from json_each(?2)
  where exists (select 1 from users where id = value)
    and (exists (select 1 from group_mappings where group_id = ?1)
      or exists (select 1 from org_group_mappings where group_id = ?1)
      or exists (select 1 from restricted_groups where group_id = ?1))`;
export const REMOVE_MEMBERS = `delete from directory_members
  where group_id = ?1 and user_id in (select value from json_each(?2))`;
/** restricted_sync recomputed for the listed users; returns those that changed. */
const RESTRICTED_FOR_USERS = `update users set restricted_sync = ${RESTRICTED_SYNC_CASE}
  where id in (select value from json_each(?1))
    and restricted_sync <> ${RESTRICTED_SYNC_CASE}
  returning id, restricted_sync as r`;
const SYNC_DROP = `delete from space_members
  where source = 'sync' and user_id in ${IN_U} and space_id in ${SPACES_OF}
    and ${WANT} is null
  returning user_id`;
const SYNC_LOWER = `update space_members set role = ${roleOf(WANT)}
  where source = 'sync' and user_id in ${IN_U} and space_id in ${SPACES_OF}
    and ${WANT} < ${rank("role")}
  returning user_id`;
const SYNC_RAISE = `update space_members set role = ${roleOf(WANT)}
  where source = 'sync' and user_id in ${IN_U} and space_id in ${SPACES_OF}
    and ${WANT} > ${rank("role")}`;
const SYNC_ADD = `insert into space_members (space_id, user_id, role, source, created_at)
  select gm.space_id, dm.user_id, ${roleOf(`max(${rank("gm.role")})`)}, 'sync', ?3
  from group_mappings gm
  join directory_members dm on dm.group_id = gm.group_id
  join users u on u.id = dm.user_id
  where gm.space_id in ${SPACES_OF} and dm.user_id in ${IN_U}
    and u.status <> 'removed'
    and not exists (select 1 from space_members x where x.space_id = gm.space_id
      and x.user_id = dm.user_id and x.source = 'sync')
  group by gm.space_id, dm.user_id`;
/** Each listed user's Every-space rank (only users with one). */
const ORG_RANK = `select dm.user_id as id, max(${rank("om.role")}) as r
  from directory_members dm join org_group_mappings om on om.group_id = dm.group_id
  where dm.user_id in (select value from json_each(?1)) group by dm.user_id`;
/** Owners and admins joining group ?1 while it is restricted: logged, skipped. */
const UNRESTRICTABLE = `select id from users
  where id in (select value from json_each(?2)) and role in ('owner', 'admin')
    and exists (select 1 from restricted_groups where group_id = ?1)
    and not exists (select 1 from directory_members dm
      where dm.group_id = ?1 and dm.user_id = users.id)`;

export type GroupDiffOpts = {
  /** Statements committed first in the same batch (DirectorySync's audits). */
  pre?: D1PreparedStatement[];
  /** Re-checked right before the batch. */
  guard?: Guard;
  now?: number;
  ctx?: Ctx;
};

/** Users per applyGroupDiff batch: a big diff never makes one huge batch. */
export const DIFF_CHUNK = 200;

/**
 * Applies one synced group's member diff (install user ids), DIFF_CHUNK
 * users per D1 batch (`pre` joins the first), and closes the sockets of
 * everyone each committed batch narrowed or newly capped. Resolves to the
 * narrowed (a per-space or Every-space role dropped) and the capped. A
 * failure after some batches committed leaves a smaller diff for the next
 * sweep (each batch is idempotent).
 */
export async function applyGroupDiff(
  env: Env,
  groupId: string,
  added: string[],
  removed: string[],
  actor: AuditActor,
  o: GroupDiffOpts = {},
): Promise<{ narrowed: string[]; capped: string[] }> {
  const guard = o.guard ?? noGuard;
  if (!added.length && !removed.length) {
    if (o.pre?.length) {
      guard();
      await env.DB.batch(o.pre);
    }
    return { narrowed: [], capped: [] };
  }
  const now = o.now ?? Date.now();
  const narrowed: string[] = [];
  const capped: string[] = [];
  const all = [
    ...added.map((id) => [id, true] as const),
    ...removed.map((id) => [id, false] as const),
  ];
  for (let i = 0; i < all.length; i += DIFF_CHUNK) {
    const part = all.slice(i, i + DIFF_CHUNK);
    const out = await applyChunk(
      env,
      groupId,
      part.filter((x) => x[1]).map((x) => x[0]),
      part.filter((x) => !x[1]).map((x) => x[0]),
      actor,
      i === 0 ? (o.pre ?? []) : [],
      guard,
      now,
      o.ctx,
    );
    narrowed.push(...out.narrowed);
    capped.push(...out.capped);
  }
  if (added.length)
    await inBackground(o.ctx, deliverGroupMentions(env, groupId));
  return { narrowed, capped };
}

/**
 * One batch of applyGroupDiff (at most DIFF_CHUNK users), then the sockets
 * of the users it narrowed or capped close.
 */
async function applyChunk(
  env: Env,
  groupId: string,
  added: string[],
  removed: string[],
  actor: AuditActor,
  pre: D1PreparedStatement[],
  guard: Guard,
  now: number,
  ctx?: Ctx,
): Promise<{ narrowed: string[]; capped: string[] }> {
  const touched = JSON.stringify([...new Set([...added, ...removed])]);
  const addJson = JSON.stringify(added);
  const remJson = JSON.stringify(removed);
  // Read first: owners and admins joining a restricted group are logged.
  const skip = added.length
    ? (
        await stmt(env.DB, UNRESTRICTABLE)
          .bind(groupId, addJson)
          .all<{ id: string }>()
      ).results.map((r) => r.id)
    : [];
  const org = removed.length > 0;
  const head = pre.length + (org ? 1 : 0);
  guard();
  const out = await env.DB.batch([
    ...pre,
    ...(org ? [stmt(env.DB, ORG_RANK).bind(remJson)] : []),
    stmt(env.DB, ADD_MEMBERS).bind(groupId, addJson, now),
    stmt(env.DB, REMOVE_MEMBERS).bind(groupId, remJson),
    stmt(env.DB, RESTRICTED_FOR_USERS).bind(touched),
    stmt(env.DB, SYNC_DROP).bind(groupId, touched),
    stmt(env.DB, SYNC_LOWER).bind(groupId, touched),
    stmt(env.DB, SYNC_RAISE).bind(groupId, touched),
    stmt(env.DB, SYNC_ADD).bind(groupId, touched, now),
    ...(org ? [stmt(env.DB, ORG_RANK).bind(remJson)] : []),
    ...skip.map((id) =>
      audit(env, "directory.sync", { type: "user", id }, actor, {
        detail: { skipped: "restrict_admin", groupId },
      }),
    ),
  ]);
  const rows = <T>(i: number) => (out[i]?.results ?? []) as T[];
  const capped = rows<{ id: string; r: number }>(head + 2)
    .filter((x) => x.r === 1)
    .map((x) => x.id);
  const narrowed = new Set<string>();
  for (const i of [head + 3, head + 4])
    for (const r of rows<{ user_id: string }>(i)) narrowed.add(r.user_id);
  if (org) {
    const after = new Map(
      rows<{ id: string; r: number }>(head + 7).map((x) => [x.id, x.r]),
    );
    for (const b of rows<{ id: string; r: number }>(pre.length))
      if ((after.get(b.id) ?? 0) < b.r) narrowed.add(b.id);
  }
  if (skip.length)
    logInfo("directory_restrict_admin_skipped", { n: skip.length });
  // Never guarded: the batch committed, so its socket closes always follow.
  await revokeUsersLive(
    env,
    [...narrowed, ...capped],
    "directory group change",
    ctx,
  );
  return { narrowed: [...narrowed], capped };
}

// ------------------------------------------------------------ users

/**
 * Each listed directory user's install row (by identity) and the row now
 * holding its primary address: that row's Google subject, and whether it is
 * a pure invite (active, never signed in, no identity of any provider).
 */
const ROWS = `select json_extract(j.value, '$.id') as sub,
    u.id as uid, u.email, u.status, u.email_recycled as recycled,
    exists(select 1 from settings n where n.key='directory:owner-offboard:'||hex(cast(u.id as blob))||':'||u.session_epoch
      and json_extract(n.value,'$.state')='pending') as ownerNoticePending,
    h.id as hid, h.role = 'owner' as howner, h.status as hstatus, h.removed_by_sync as hsync,
    (select hi.subject from identities hi where hi.provider = 'google' and hi.user_id = h.id) as hsub,
    h.google_relink as hrelink,
    (h.status = 'active' and h.last_seen_at is null
      and not exists (select 1 from identities hx where hx.user_id = h.id)) as hinvite
  from json_each(?1) j
  left join identities i on i.provider = 'google' and i.subject = json_extract(j.value, '$.id')
  left join users u on u.id = i.user_id
  left join users h on h.email = json_extract(j.value, '$.email')`;

// The deletion treatment, gated on the row now being removed (never the
// owner): the shares the user holds, their memberships, then the address.
// Shares are keyed by address only, and every address change re-keys them
// (services/email-move.ts), so the shares a user holds are exactly those on
// their current address. Recheck the holder here too: a stale directory
// lookup must not erase the shares of a different, manually removed account.
const GONE = `exists (select 1 from users where id = ?1 and status = 'removed' and role <> 'owner'
  and (?2 is null or ${sameGoogleHolderSql("?2", "?3")}))`;
const DROP_SHARES = `delete from shares where ${GONE}
  and email = (select email from users where id = ?1)`;
// #1499: and their email grants on folders, so the freed address inherits none.
const DROP_ROWS = `delete from share_rows where ${GONE}
  and grantee_kind = 'email'
  and grantee_id = (select lower(trim(email)) from users where id = ?1)`;
const DROP_MEMBERSHIPS = `delete from space_members where user_id = ?1 and ${GONE}`;
const PLACEHOLDER = `update users set email = ?4, email_recycled = 0 where id = ?1 and email <> ?4 and ${GONE}`;
const RECLAIMED = `update users set email_recycled = 0
  where id = ?1 and email = ?2 and status = 'active' and email_recycled = 1
    and exists (select 1 from identities where provider = 'google' and user_id = ?1 and subject = ?3)`;
/**
 * An admin reset the link of the row at the address (?5): that same row
 * takes the directory user's id (?2). As LINK_BY_EMAIL, never onto a row
 * that has a Google identity; never a removed row.
 */
const RELINK = `insert or ignore into identities
  (provider, subject, tenant, user_id, created_at, directory_bound)
  select 'google', ?2, ?3, ?1, ?4, 1
  where exists (select 1 from users where id = ?1 and email = ?5
      and google_relink = 1 and status <> 'removed' and role <> 'owner' and email_recycled = 0)
    and not exists (select 1 from identities
      where provider = 'google' and user_id = ?1)`;
/** The relink consumed: only once the row holds that identity. */
const RELINKED = `update users set google_relink = 0 where id = ?1 and google_relink = 1
  and exists (select 1 from identities where provider = 'google' and subject = ?2 and user_id = ?1)`;
/** A pure invite at the address (?5) becomes the directory user's row. */
const LINK_INVITE = `insert or ignore into identities
  (provider, subject, tenant, user_id, created_at, directory_bound)
  select 'google', ?2, ?3, ?1, ?4, 1
  where exists (select 1 from users where id = ?1 and email = ?5
      and status = 'active' and role <> 'owner' and email_recycled = 0 and last_seen_at is null)
    and not exists (select 1 from identities where user_id = ?1)`;

export type ApplyUsersOpts = {
  /** The binding's domain (the identity tenant for created rows). */
  tenant: string;
  guard?: Guard;
  ctx?: Ctx;
  /**
   * users.get by directory id: null when Google no longer has the user. Used
   * when a new id shows up behind an address an old row holds, to tell a
   * renamed old user from a deleted one.
   */
  lookup?: (id: string) => Promise<GoogleUser | null>;
};

type Row = {
  sub: string;
  uid: string | null;
  email: string | null;
  status: string | null;
  recycled: number | null;
  ownerNoticePending: number;
  hid: string | null;
  howner: number | null;
  hsub: string | null;
  hstatus: string | null;
  hsync: number | null;
  hinvite: number | null;
  hrelink: number | null;
};

/** One directory user (the plan's applyUser); `run` names the pass in logs. */
export function applyUser(
  env: Env,
  u: GoogleUser,
  run: string,
  o: ApplyUsersOpts,
): Promise<void> {
  logInfo("directory_apply_user", { run });
  return applyUsers(env, [u], o);
}

/**
 * Applies a page of directory users by identity. Reads once; writes only
 * for the users whose install row has to change, so a steady listing writes
 * nothing. Suspensions and deletions are never held, and apply by id even
 * when the listed address is unusable.
 */
export async function applyUsers(
  env: Env,
  page: GoogleUser[],
  o: ApplyUsersOpts,
): Promise<void> {
  const guard = o.guard ?? noGuard;
  if (!page.length) return;
  const list = page.map((u) => ({
    u,
    email: normalizeEmail(u.primaryEmail) || null,
  }));
  const { results } = await stmt(env.DB, ROWS)
    .bind(JSON.stringify(list.map((x) => ({ id: x.u.id, email: x.email }))))
    .all<Row>();
  const bySub = new Map(results.map((r) => [r.sub, r]));
  const domains = new Set(authConfig(env).domains);
  let pendingCutoff: unknown;
  for (const { u, email } of list) {
    const r = bySub.get(u.id);
    if (!r) continue;
    try {
      const holder = r.hid;
      const collision =
        !!email &&
        !!holder &&
        holder !== r.uid &&
        r.hsub !== u.id &&
        !u.deleted &&
        !u.suspended &&
        domains.has(email.slice(email.lastIndexOf("@") + 1));
      // A replacement may be a new user or an existing member whose primary
      // address changed. Resolve an owner collision before following that move.
      if (
        collision &&
        r.hsub &&
        (!r.uid || r.howner || (r.hstatus === "removed" && r.hsync === 1))
      ) {
        if (!o.lookup) continue;
        const old = await o.lookup(r.hsub);
        if (old && old.id !== r.hsub) continue;
        const recycled = { email, subject: r.hsub };
        if (old && !old.deleted && r.hstatus !== "removed") {
          const oldEmail = normalizeEmail(old.primaryEmail);
          // A contradictory or malformed listing is not a deletion.
          if (!oldEmail || oldEmail === email) continue;
          const moved = await changeEmail(env, holder, email, oldEmail, guard);
          if (!moved && r.howner) {
            guard();
            await env.DB.batch(blockRecycledOwnerEmail(env, holder, recycled));
          }
        } else {
          await deleteUser(
            env,
            holder,
            "directory_new_id",
            guard,
            o.ctx,
            recycled,
          );
        }
      }
      if (r.uid) {
        await applyLinked(env, u, email, r as Row & { uid: string }, guard, o);
        continue;
      }
      if (!collision) continue;
      let readmit: { sub: string; previousUserId: string } | undefined;
      if (!r.hsub) {
        // No previous subject to verify. Never relink or evict an owner
        // solely because a directory entry has their address.
        if (r.howner) {
          logWarn("directory_unlinked_owner_address");
          continue;
        }
        // No Google link. An admin reset it (google_relink): the same person,
        // relinked by email, keeping their id, shares and spaces.
        if (r.hrelink && r.hstatus !== "removed") {
          guard();
          await env.DB.batch([
            stmt(env.DB, RELINK).bind(
              holder,
              u.id,
              o.tenant,
              Date.now(),
              email,
            ),
            stmt(env.DB, RELINKED).bind(holder, u.id),
          ]);
          logInfo("directory_relinked_after_reset");
          continue;
        }
        // A pure invite (never signed in) is this person's
        // row: link it. A row with sign-in history is a recycled address:
        // the deletion treatment, so nothing is inherited.
        if (r.hinvite) {
          guard();
          await stmt(env.DB, LINK_INVITE)
            .bind(holder, u.id, o.tenant, Date.now(), email)
            .run();
          continue;
        }
        await deleteUser(env, holder, "directory_new_id", guard, o.ctx);
        // A removed person's address (an admin removal sync can't match by
        // id): the fresh row below is their re-admission, audited (#1146).
        if (r.hstatus === "removed" && r.hsync === 0)
          readmit = { sub: u.id, previousUserId: holder };
      }
      // T12's bindPage creates a fresh member and identity only if the
      // address was released. A protected owner's row still holds it.
      guard();
      await bindPage(env, [u], {
        tenant: o.tenant,
        allowEmail: false,
        ctx: o.ctx,
        guard,
        readmit,
      });
    } catch (error) {
      // A committed per-user cutoff awaiting OAuth cleanup must not block
      // suspending or revoking the remaining independent users on this page;
      // rethrow after the loop so SyncEngine still holds the cursor until
      // every user has a positive completion receipt.
      if (isPendingPostCutoffGrantDemand(error)) {
        pendingCutoff ??= error;
        continue;
      }
      throw error;
    }
  }
  if (pendingCutoff !== undefined) throw pendingCutoff;
}

async function applyLinked(
  env: Env,
  u: GoogleUser,
  email: string | null,
  r: Row & { uid: string },
  guard: Guard,
  o: ApplyUsersOpts,
) {
  if (u.deleted) {
    if (r.status !== "removed" || r.email !== placeholder(r.uid))
      await deleteUser(env, r.uid, "directory_delete", guard, o.ctx);
    else
      await requireCompletedPostCutoffGrantDemand(env, {
        userId: r.uid,
        purpose: "status",
      });
    return;
  }
  // A removed row is never renamed. Only a row directory sync removed
  // (removed_by_sync) comes back, and only when Google lists this same
  // directory id (matched through its identity, so never a new account
  // reusing the address) active again: the restore rules, the address taken
  // back while no other row holds it (reviveFromSync).
  if (r.status === "removed") {
    if (u.suspended || !email) return;
    if (r.hid && r.hid !== r.uid) {
      // Another row took the address after sync removed this one: it can't
      // come back (and Restore is directory_managed), so say so, not silence.
      // Audited once per holder (#1145). The way back is the admin's call:
      // remove, then erase the holder, and the next sync revives this row.
      if (await removedBySync(env, r.uid)) {
        logWarn("directory_revive_blocked", undefined, { userId: r.uid });
        guard();
        await audit(
          env,
          "user.revive_blocked",
          { type: "user", id: r.uid },
          { kind: "sync", id: null },
          {
            detail: { holderUserId: r.hid },
            when: { sql: REVIVE_BLOCKED_NEW, args: [r.uid, r.uid, r.hid] },
          },
        ).run();
      }
      return;
    }
    guard();
    if (await reviveFromSync(env, r.uid, u.id, email, o.ctx))
      logInfo("directory_revived");
    return;
  }
  if (u.suspended && r.status === "active") {
    guard();
    await setUserStatus(
      env,
      r.uid,
      "suspended",
      "directory_suspend",
      SYSTEM_ACTOR,
      o.ctx,
    );
  } else if (!u.suspended && r.status === "suspended") {
    guard();
    await setUserStatus(
      env,
      r.uid,
      "active",
      "directory_unsuspend",
      SYSTEM_ACTOR,
      o.ctx,
    );
  }
  if (u.suspended && r.status === "suspended") {
    if (r.ownerNoticePending) {
      // A prior invocation committed the cutoff but could not yet send.
      // Resume through the same current-status/positive-receipt/live-close
      // boundary; never deliver from this directory snapshot alone.
      guard();
      await setUserStatus(
        env,
        r.uid,
        "suspended",
        "directory_suspend",
        SYSTEM_ACTOR,
        o.ctx,
      );
    } else
      await requireCompletedPostCutoffGrantDemand(env, {
        userId: r.uid,
        purpose: "status",
      });
  }
  if (email && r.email && r.email !== email)
    await changeEmail(env, r.uid, r.email, email, guard);
  else if (r.recycled && !u.suspended && email) {
    // The original subject has reclaimed its mailbox.
    guard();
    await stmt(env.DB, RECLAIMED).bind(r.uid, email, u.id).run();
  }
}

/**
 * The deletion treatment: removed (setUserStatus), then in one batch the
 * shares the user holds (their current address's), every space membership
 * (sync and manual) and the address itself (a placeholder), then the
 * sockets close. The guarded write preserves exempt owners, and cleanup skips them.
 */
export async function deleteUser(
  env: Env,
  uid: string,
  why: AuditReason,
  guard: Guard,
  ctx?: Ctx,
  recycled?: RecycledAddress,
): Promise<void> {
  guard();
  await setUserStatus(env, uid, "removed", why, SYSTEM_ACTOR, ctx, {
    recycled,
  });
  const holder = [uid, recycled?.email ?? null, recycled?.subject ?? null];
  const [, , , released] = await env.DB.batch([
    stmt(env.DB, DROP_SHARES).bind(...holder),
    stmt(env.DB, DROP_ROWS).bind(...holder),
    stmt(env.DB, DROP_MEMBERSHIPS).bind(...holder),
    stmt(env.DB, PLACEHOLDER).bind(...holder, placeholder(uid)),
  ]);
  if (released?.meta.changes)
    await revokeUserLive(env, uid, "directory delete", ctx);
}

/** A new primary address: the shared move (shares follow the person). */
async function changeEmail(
  env: Env,
  uid: string,
  from: string,
  to: string,
  guard: Guard,
): Promise<boolean> {
  guard();
  if (await moveUserEmail(env, uid, from, to)) return true;
  logWarn("directory_email_taken");
  return false;
}

/**
 * No user.revive_blocked yet for this row and holder since the row's last
 * status change, so a steady listing writes one row, not one per pass.
 * Bounded by audit_events_at_idx. Plain `?` (appended to the insert's own
 * binds): args [row, row, holder].
 */
const REVIVE_BLOCKED_NEW = `not exists (select 1 from audit_events
  where at >= coalesce((select status_changed_at from users where id = ?), 0)
    and action = 'user.revive_blocked' and target_type = 'user'
    and target_id = ? and json_extract(detail, '$.holderUserId') = ?)`;

/** Whether directory sync removed this row (users.removed_by_sync). */
async function removedBySync(env: Env, id: string) {
  return !!(await env.DB.prepare(
    "select 1 from users where id = ? and removed_by_sync = 1",
  )
    .bind(id)
    .first());
}
