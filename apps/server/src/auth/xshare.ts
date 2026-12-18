import type { Role } from "@oa/shared";
import { stmt } from "../db/stmt.js";
import type { Env } from "../env.js";
import { isTeammateRow } from "./teammates.js";

/** Only active, unrestricted local members who actually signed in.
 * A pending invite, guest or former member can never be a receiving identity. */
export async function sharingMember(
  env: Env,
  identity: { uid: string } | { email: string },
) {
  const row = await stmt(
    env.DB,
    `select id,email,role,status,session_epoch as epoch from users
  where ${"uid" in identity ? "id" : "email"}=? and status='active' and role in ('owner','member','admin')
  and last_seen_at is not null and erased_at is null and restricted_manual=0 and restricted_sync=0`,
  )
    .bind("uid" in identity ? identity.uid : identity.email)
    .first<{
      id: string;
      email: string;
      role: Role;
      status: string;
      epoch: number;
    }>();
  return row && isTeammateRow(env, row) ? row : null;
}

export const personKey = (issuer: string, email: string) =>
  JSON.stringify([issuer, email]);

/** Origin and exact-domain blocks can also be installed by an admin. */
export async function sharingPolicy(
  env: Env,
  uid: string,
  issuer: string,
  email: string | null,
) {
  const rows = await stmt(
    env.DB,
    `select decision from xshare_policy
 where (scope=?1 or (scope='*' and decision='block')) and
 ((kind='person' and subject=?2) or (kind='origin' and subject=?3)
   or (kind='domain' and subject in (?4,?5)))`,
  )
    .bind(
      uid,
      email && personKey(issuer, email),
      issuer,
      new URL(issuer).hostname,
      email?.split("@")[1] ?? null,
    )
    .all<{ decision: string }>();
  const decisions = new Set(rows.results.map((v) => v.decision));
  return {
    blocked: decisions.has("block"),
    trusted: !!email && decisions.has("trust"),
    network: !!email && decisions.has("network"),
  };
}
