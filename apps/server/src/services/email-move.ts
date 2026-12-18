import { normalizeEmail } from "@oa/auth-core";
import { LEGACY_COMMENT } from "../db/share-role.js";
import { stmt } from "../db/stmt.js";
import type { Env } from "../env.js";

// The one way a user's address changes (P3 T14; manager ruling on #592):
// shares follow the person. `shares` is keyed by address only (no user_id
// column; invites are shares), so in the same batch as the move every share
// on the old address is re-keyed to the new one, the higher role winning on
// a conflict. Every share write is gated on the row having moved and on
// nobody holding the old address, so a freed address inherits nothing and a
// stale read never re-keys a new holder's shares. Callers: sign-in drift
// (services/identity.ts followDrift) and directory sync (directory/apply.ts).
// Two other writes set users.email: the deletion treatment's placeholder,
// which drops the address's shares in its own batch, and a sync revive
// taking back a released address (services/members.ts reviveFromSync). Both
// refuse OWNER_EMAIL, as this does.

/** Recheck both facts after the directory lookup, including in the role audit.
 * A concurrent rename or relink invalidates the old subject's deletion. */
export type RecycledAddress = { email: string; subject: string };
export const sameGoogleHolderSql = (email: string, subject: string) =>
  `(users.email = ${email} and exists (select 1 from identities i
    where i.provider = 'google' and i.user_id = users.id and i.subject = ${subject}))`;

const MOVE = `update users set email = ?2, email_recycled = 0
  where id = ?1 and email = ?3 and status <> 'removed'
    and not exists (select 1 from users where email = ?2)
  returning id, email, name, display_name as displayName, role, last_seen_at as lastSeenAt, status`;
const MOVED = `exists (select 1 from users where id = ?1 and email = ?2)
  and not exists (select 1 from users where email = ?3)`;
// page-read-ok: system an address change re-keys the address's own rows; emits nothing
const COPY_SHARES = `insert into shares (artifact_id, email, role, can_comment, created_by, created_at)
  select artifact_id, ?2, role, max(can_comment, ${LEGACY_COMMENT}), created_by, created_at from shares
  where email = ?3 and ${MOVED}
  on conflict (artifact_id, email) do update set
    role = case when excluded.role = 'editor' then 'editor' else shares.role end,
    can_comment = max(shares.can_comment, excluded.can_comment)
  where (shares.role <> 'editor' and excluded.role = 'editor')
    or shares.can_comment < excluded.can_comment`;
const DROP_OLD_SHARES = `delete from shares where email = ?3 and ${MOVED}`;
// #1499: the address's email grants on folders (share_rows) follow the person
// exactly as page shares do, in the same batch: re-keyed to the new address,
// the higher role winning a conflict, the old address's rows dropped. Without
// this a reassigned address would keep the former holder's folder grant.
const ROLE_RANK = (c: string) =>
  `(case ${c} when 'editor' then 3 when 'commenter' then 2 else 1 end)`;
// page-read-ok: system an address change re-keys the address's own folder rows; emits nothing
const COPY_ROWS = `insert into share_rows (id, resource_kind, resource_id, grantee_kind, grantee_id, role, created_by, created_at)
  select lower(hex(randomblob(16))), resource_kind, resource_id, 'email', lower(trim(?2)), role, created_by, created_at from share_rows
  where grantee_kind = 'email' and grantee_id = lower(trim(?3)) and ${MOVED}
  on conflict (resource_kind, resource_id, grantee_kind, grantee_id) do update set role = excluded.role
  where ${ROLE_RANK("excluded.role")} > ${ROLE_RANK("share_rows.role")}`;
const DROP_OLD_ROWS = `delete from share_rows where grantee_kind = 'email' and grantee_id = lower(trim(?3)) and ${MOVED}`;

export type MovedRow = {
  id: string;
  email: string;
  name: string;
  displayName: string | null;
  role: string;
  lastSeenAt: number | null;
  status: string;
};

/**
 * Moves user `uid` from `from` to `to`, with their shares, in one batch.
 * Never onto OWNER_EMAIL (no path may hand anyone the owner address).
 * Resolves to the moved row, or null when it did not move (the address is
 * taken, the row is removed or no longer at `from`). The person's access
 * only stays or widens.
 */
export async function moveUserEmail(
  env: Env,
  uid: string,
  from: string,
  to: string,
): Promise<MovedRow | null> {
  if (to === from || to === normalizeEmail(env.OWNER_EMAIL ?? "")) return null;
  // page-read-ok: system an address change re-keys and deletes the address's own rows; emits nothing
  const out = await env.DB.batch([
    stmt(env.DB, MOVE).bind(uid, to, from),
    // Preserve grants at either address before retiring their compatibility
    // records. Only destination shares overlapped by this move are touched.
    stmt(
      env.DB,
      `update shares set can_comment = 1 where email = ?2 and role = 'viewer'
      and ${LEGACY_COMMENT} and artifact_id in (select artifact_id from shares where email = ?3)
      and ${MOVED}`,
    ).bind(uid, to, from),
    stmt(env.DB, COPY_SHARES).bind(uid, to, from),
    stmt(
      env.DB,
      `delete from legacy_viewer_comments where email = ?2
      and artifact_id in (select artifact_id from shares where email = ?3)
      and ${MOVED}`,
    ).bind(uid, to, from),
    stmt(env.DB, DROP_OLD_SHARES).bind(uid, to, from),
    stmt(env.DB, COPY_ROWS).bind(uid, to, from),
    stmt(env.DB, DROP_OLD_ROWS).bind(uid, to, from),
  ]);
  return (out[0]?.results[0] as MovedRow | undefined) ?? null;
}
