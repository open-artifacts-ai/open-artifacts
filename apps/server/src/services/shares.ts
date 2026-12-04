import { normalizeEmail } from "@oa/auth-core";
import {
  type InheritedShare,
  type InheritedShares,
  type Member,
  newId,
  type Role,
  type Share,
  type ShareRecipient,
  type ShareResult,
  type ShareRole,
  viewerPath,
} from "@oa/shared";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import {
  accessOf,
  accessQuery,
  assertAction,
  authorize,
  callerOf,
  planOfMember,
  sharingCaller,
  suspendedMember,
} from "../auth/authz.js";
import { authConfig, type SignInProvider } from "../auth/config.js";
import { ancestorLevelsQuery, openedAncestors } from "../auth/folders.js";
import { holdsLiveGrantRaw } from "../auth/grants.js";
import { capOf, isCommenterRole } from "../auth/policy.js";
import { isTeammateRow } from "../auth/teammates.js";
import { requireTeamPlan } from "../billing/plan.js";
import { getDb } from "../db/client.js";
import {
  artifacts,
  folderPaths,
  folders,
  shareRows,
  shares,
  users,
} from "../db/schema.js";
import {
  LEGACY_COMMENT,
  SHARE_ROLE_CASE,
  shareRoleSql,
  storedShare,
} from "../db/share-role.js";
import { stmt } from "../db/stmt.js";
import { EmailSkipped, emailEnabled, sendEmail } from "../email/send.js";
import {
  addressHash,
  keyedAddressHash,
  optoutUrl,
  signOptoutToken,
} from "../email/share-optout.js";
import {
  outsideShareEmail,
  senderName,
  shareEmail,
} from "../email/templates.js";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import { logError, logInfo, logWarn } from "../log.js";
import { revokeAllGrants } from "../mcp/oauth-api.js";
import { closeRuntimeSockets, revokeUserLive } from "../runtime/revoke.js";
import { audit, userActor } from "./audit.js";
import { apiFormat } from "./doc-format.js";
import { pausedUntil, recordShareEmail } from "./email-events.js";
import { inBackground } from "./follows.js";
import {
  hostedOptoutOn,
  OptoutUnavailableError,
  optoutHash,
  optoutPlatform,
  platformUnsubscribeUrl,
} from "./hosted-optout.js";
import { deliverSharedMentions, recordShareItem } from "./inbox-items.js";
import { getSettings } from "./members.js";
import { outsideAddress, outsideSharingOn } from "./outside.js";
import { guestRecipients, shareReach } from "./reach.js";
import { memberIdOfEmail } from "./teammates.js";

export const MAX_SHARES = 200;

/**
 * What a guest's share comes to, in words. Copy only: access is decided in
 * src/auth. A stored editor gets edit back if they become a member.
 */
const GUEST_LINE: Record<ShareRole, string> = {
  viewer: "They're a guest, so they can only view.",
  commenter: "They're a guest, so they can view and comment.",
  editor: "Editor once they join the team. Until then, they can only view.",
};
export const guestShareLine = (s: { role: ShareRole }): string =>
  GUEST_LINE[s.role];

const toShare = (r: {
  email: string;
  role: string;
  createdAt: number;
}): Share => ({
  email: r.email,
  role: r.role as ShareRole,
  createdAt: new Date(r.createdAt).toISOString(),
});

const ownerOnly = (
  env: Env,
  user: Member,
  id: string,
  action: "share" | "unshare" = "share",
) => authorize(env, callerOf(user), id, action).then((r) => r.artifact);

/** The longest address a share row holds, and a share row id (email-move.ts mints 32 hex). */
const CURSOR_MAX_ADDRESS = 254;
const CURSOR_MAX_ID = 32;
// The largest valid tuple, `{"e":"<address>","i":"<id>"}`, is 15 bytes of JSON
// plus the two fields at up to 4 UTF-8 bytes a character (a quote or backslash
// in an address escapes to two more); base64url takes 4 characters for 3 bytes.
const CURSOR_MAX_LENGTH = Math.ceil(
  ((CURSOR_MAX_ADDRESS * 6 + CURSOR_MAX_ID + 15) * 4) / 3,
);

/** The cursor of the inherited list: the last row's address and share row id. */
const encodeInhCursor = (c: { e: string; i: string }): string => {
  let bin = "";
  for (const b of new TextEncoder().encode(JSON.stringify(c)))
    bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};
function decodeInhCursor(s: string): { e: string; i: string } {
  const bad = () =>
    new ApiError("bad_request", "Invalid cursor", {
      path: "cursor",
      reason: "invalid",
    });
  if (!/^[A-Za-z0-9_-]+$/.test(s) || s.length > CURSOR_MAX_LENGTH) throw bad();
  try {
    const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/"));
    const c = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(
        Uint8Array.from(bin, (ch) => ch.charCodeAt(0)),
      ),
    ) as { e?: unknown; i?: unknown } | null;
    if (
      c &&
      typeof c === "object" &&
      typeof c.e === "string" &&
      c.e.length > 0 &&
      c.e.length <= CURSOR_MAX_ADDRESS &&
      typeof c.i === "string" &&
      /^[A-Za-z0-9_-]{1,32}$/.test(c.i)
    )
      return { e: c.e, i: c.i };
  } catch {
    // fall through
  }
  throw bad();
}

/**
 * Every email grant a page inherits from the live folders above it in its own
 * space (#1499), read-only: ONE ENTRY PER SHARE ROW (address, role, source
 * folder), never merged with a direct share or with another folder's row, so
 * removing a direct share can never hide a path that still grants access.
 * They are listed apart from the page's own shares (listShares), which the
 * dashboard's role selector and Remove act on.
 *
 * ONE D1 batch (one snapshot, nothing commits inside it) reads the page and
 * the caller's current share authority over it, the grants of the folders
 * above its CURRENT location, and the caller's level on each source folder. A
 * revoked Manager, a move or a new grant between those reads cannot leave
 * rows read for authority the caller no longer holds, or for another place.
 * 404 when the caller may not share the page.
 *
 * Each folder holds at most MAX_SHARES rows (the writers' bound), so the whole
 * set is bounded by depth times that; it is paged with a keyset cursor
 * (address, row id), MAX_SHARES a page, with no cut before any dedup. The
 * source folder is named only when the viewer can open it (rule 10): any
 * other grant carries no `from`, whatever the hidden folder is.
 */
export async function inheritedShares(
  env: Env,
  user: Member,
  artifactId: string,
  cursor?: string,
): Promise<InheritedShares> {
  const after = cursor === undefined ? null : decodeInhCursor(cursor);
  const caller = sharingCaller(callerOf(user), "share");
  const db = getDb(env);
  // page-read-ok: after-authorize one D1 batch: accessQuery (the sharing caller's Access, 404 unless the owner or manager can share), then the ancestors' grants and levels, all single-snapshot; the source folder is named only when the viewer can open it
  const [access, grants, ancestors] = await db.batch([
    accessQuery(env, caller, artifactId),
    db
      .select({
        rowId: shareRows.id,
        email: shareRows.granteeId,
        role: shareRows.role,
        createdAt: shareRows.createdAt,
        folderId: shareRows.resourceId,
        folderName: folders.name,
      })
      .from(artifacts)
      .innerJoin(folderPaths, eq(folderPaths.folderId, artifacts.folderId))
      .innerJoin(
        folders,
        and(
          eq(folders.id, folderPaths.ancestorId),
          isNull(folders.deletedAt),
          eq(folders.spaceId, artifacts.spaceId),
        ),
      )
      .innerJoin(
        shareRows,
        and(
          eq(shareRows.resourceKind, "folder"),
          eq(shareRows.resourceId, folderPaths.ancestorId),
          eq(shareRows.granteeKind, "email"),
        ),
      )
      .where(
        and(
          eq(artifacts.id, artifactId),
          // The page's own folder must be live and in its space.
          sql`exists (select 1 from folders pf where pf.id = ${artifacts.folderId}
            and pf.deleted_at is null and pf.space_id = ${artifacts.spaceId})`,
          after
            ? sql`(${shareRows.granteeId}, ${shareRows.id}) > (${after.e}, ${after.i})`
            : undefined,
        ),
      )
      .orderBy(asc(shareRows.granteeId), asc(shareRows.id))
      .limit(MAX_SHARES + 1),
    ancestorLevelsQuery(env, caller, artifactId),
  ]);
  const r = accessOf(caller, access, {});
  if (!r) throw new ApiError("not_found", "Not found");
  assertAction(caller, r, "share");
  const opened = openedAncestors(caller, ancestors);
  const rows = grants.slice(0, MAX_SHARES);
  const last = rows[rows.length - 1];
  return {
    inherited: rows.map((g) => ({
      email: g.email,
      role: g.role as ShareRole,
      createdAt: new Date(g.createdAt).toISOString(),
      ...(opened.has(g.folderId)
        ? { from: { id: g.folderId, name: g.folderName } }
        : {}),
    })),
    nextCursor:
      grants.length > MAX_SHARES && last
        ? encodeInhCursor({ e: last.email, i: last.rowId })
        : null,
  };
}

/** GET R.shares?inherited=1 (the share authority only, as the direct list). */
export function listInheritedShares(
  env: Env,
  user: Member,
  id: string,
  cursor?: string,
): Promise<InheritedShares> {
  return inheritedShares(env, user, id, cursor);
}

export async function listShares(
  env: Env,
  user: Member,
  id: string,
): Promise<Share[]> {
  await ownerOnly(env, user, id);
  // page-read-ok: after-authorize after ownerOnly (authorize share); lists the page's own rows
  const rows = await getDb(env)
    .select({
      email: shares.email,
      role: shareRoleSql<ShareRole>(),
      createdAt: shares.createdAt,
      orgRole: users.role,
      uid: users.id,
      ustatus: users.status,
      rm: users.restrictedManual,
      rs: users.restrictedSync,
    })
    .from(shares)
    .leftJoin(users, eq(users.email, shares.email))
    .where(eq(shares.artifactId, id))
    .orderBy(asc(shares.createdAt), asc(shares.email))
    .limit(MAX_SHARES);
  const isGuest = guestRecipients(env);
  const cfg = authConfig(env);
  // Access's own cap (capOf), so a member who can only view says so. Never
  // why: a row has no user, or no cap, and the field is absent.
  const viewOnly = (r: (typeof rows)[number]) =>
    r.orgRole !== null &&
    capOf(
      {
        role: r.orgRole as Role,
        // Fail closed, as getUser reads them: any non-zero flag restricts.
        restrictedManual: (r.rm ?? 0) !== 0,
        restrictedSync: (r.rs ?? 0) !== 0,
      },
      cfg,
    ) !== null;
  const directShares = await Promise.all(
    rows.map(async (r) => ({
      ...toShare(r),
      ...((await isGuest(r.email, r.orgRole)) ? { guest: true } : {}),
      ...(viewOnly(r) && !isCommenterRole(r.role) ? { viewOnly: true } : {}),
      // #2577: the id of an existing team member; none for an outsider or a guest.
      memberId:
        r.uid !== null &&
        r.orgRole !== null &&
        isTeammateRow(env, {
          role: r.orgRole,
          status: r.ustatus ?? "",
          email: r.email,
        })
          ? r.uid
          : null,
    })),
  );
  return directShares;
}

/**
 * artifact.share / artifact.unshare for the change's batch, placed right
 * after it: written only when that statement changed a row. Stores ids only
 * (grantee user id, or the share's rowid for an outside address), never an
 * email address.
 */
const shareAudit = (
  env: Env,
  action: "artifact.share" | "artifact.unshare",
  user: Member,
  artifact: { id: string; spaceId: string | null },
  detail: Record<string, unknown>,
  detailSql?: { sql: string; args: unknown[] },
) =>
  audit(
    env,
    action,
    { type: "artifact", id: artifact.id },
    userActor(user.id),
    {
      spaceId: artifact.spaceId,
      detail,
      ...(detailSql ? { detailSql } : {}),
      when: { sql: "changes() > 0", args: [] },
    },
  );

// page-read-ok: writer putShare's no-change test on the page's own row, after authorize(share)
const SAME_SHARE = `SELECT email, ${SHARE_ROLE_CASE} AS role, created_at AS createdAt FROM shares WHERE artifact_id = ? AND email = ? AND role = ? AND can_comment = ?`;
const OPTED_OUT =
  "select 1 as x from email_optouts where address_hash in (?1, ?2)";
// Any keyed opt-out row ("k1:..."): a range on the primary key, so it is indexed.
const KEYED_ROW_EXISTS =
  "select 1 as x from email_optouts where address_hash >= 'k1:' and address_hash < 'k1;' limit 1";
const IS_USER = "select 1 as x from users where email = ? limit 1";
// Only a lapsed guest (removed by the last-share cleanup): an admin or
// directory removal clears guest_lapsed and stays removed (P3 T6).
const REACTIVATE_GUEST =
  "update users set status = 'active', guest_lapsed = 0, status_changed_at = ?2 where email = ?1 and role = 'guest' and status = 'removed' and guest_lapsed = 1 and erase_claimed_at is null";

/**
 * user.status for a guest lapsing (last share gone) or coming back (a new
 * share), right after that statement in its batch: written only when the
 * statement changed the row. The actor is the member whose share change
 * caused it. No reason (AuditReason has none for shares); ids only.
 */
const lapseAudit = (
  env: Env,
  guestId: string,
  status: "removed" | "active",
  actorId: string | null,
) =>
  audit(
    env,
    "user.status",
    { type: "user", id: guestId },
    actorId === null ? { kind: "system", id: null } : userActor(actorId),
    {
      detail: { status, cause: status === "removed" ? "last_share" : "share" },
      when: { sql: "changes() > 0", args: [] },
    },
  );

/**
 * Upsert (owner-only). Sharing only ever adds access; see accessLevel.
 * A new share with a non-member is emailed a link (best effort).
 */
export async function putShare(
  env: Env,
  user: Member,
  id: string,
  s: { email: string; role?: ShareRole },
  ctx?: Pick<ExecutionContext, "waitUntil">,
): Promise<ShareResult> {
  const artifact = await ownerOnly(env, user, id);
  // Sharing is free on every payment plan and lock (a mechanism to make OA
  // viral). A suspension is an operator's stop, not a payment state: no new
  // shares under it, for anyone.
  if (suspendedMember(user)) requireTeamPlan(planOfMember(user));
  const email = normalizeEmail(s.email);
  if (!email) throw new ApiError("bad_request", "Invalid email");
  if (email === normalizeEmail(user.email))
    throw new ApiError("bad_request", "Cannot share with yourself");
  const reach = await shareReach(env, email);
  const guest = await guestRecipients(env)(email, reach.role);
  const role = s.role ?? "editor";
  const stored = storedShare(role);
  // #2590: with the owner's switch off, no new share to an address outside
  // the instance (no user row here). A person already in stays shareable.
  if (
    outsideAddress(env, email) &&
    !(await stmt(env.DB, IS_USER).bind(email).first()) &&
    !(await outsideSharingOn(env))
  )
    throw new ApiError(
      "outside_sharing_off",
      "Sharing with people outside is off. An owner can turn it on in Settings, Sharing.",
    );
  const now = Date.now();
  // One atomic statement: a new email is inserted only while under the cap;
  // updating an existing share bypasses it, and the same role is a no-op.
  // The audit row rides in the same batch, written only when the upsert
  // changed a row (a share refused at the cap, or a re-share at the same
  // role, writes none).
  // page-read-ok: writer writes the page's own share row after authorize(share)
  const [, res] = await env.DB.batch<{
    email: string;
    role: string;
    createdAt: number;
  }>([
    // Materialize a preserved grant before the upsert compares roles so that
    // a repeated Commenter grant stays a no-op and a Viewer downgrade is audited.
    env.DB.prepare(`UPDATE shares SET can_comment = 1
      WHERE artifact_id = ? AND email = ? AND role = 'viewer' AND can_comment = 0 AND ${LEGACY_COMMENT}`).bind(
      id,
      email,
    ),
    env.DB.prepare(
      `INSERT INTO shares (artifact_id, email, role, can_comment, created_by, created_at, share_id)
       SELECT ?1, ?2, ?3, ?7, ?4, ?5, ?8
       WHERE (SELECT count(*) FROM shares WHERE artifact_id = ?1) < ?6
          OR EXISTS (SELECT 1 FROM shares WHERE artifact_id = ?1 AND email = ?2)
       ON CONFLICT (artifact_id, email) DO UPDATE SET
         role = excluded.role,
         can_comment = excluded.can_comment,
         share_id = coalesce(shares.share_id, excluded.share_id)
         WHERE shares.role <> excluded.role OR shares.can_comment <> excluded.can_comment
       RETURNING email, ${SHARE_ROLE_CASE} AS role, created_at AS createdAt`,
    ).bind(
      id,
      email,
      stored.role,
      user.id,
      now,
      MAX_SHARES,
      stored.canComment,
      newId(),
    ),
    shareAudit(
      env,
      "artifact.share",
      user,
      artifact,
      { role },
      {
        sql: `case
          when exists (select 1 from users where email = ?)
            then json_object('granteeUserId', (select id from users where email = ?))
          else json_object(
            'shareRowId', (select rowid from shares where artifact_id = ? and email = ?),
            'shareId', (select share_id from shares where artifact_id = ? and email = ?)
          )
        end`,
        args: [email, email, id, email, id, email],
      },
    ),
    env.DB.prepare(
      "DELETE FROM legacy_viewer_comments WHERE artifact_id = ? AND email = ?",
    ).bind(id, email),
  ]);
  // No row back: unchanged (already at this role) or refused at the cap.
  const row =
    res?.results[0] ??
    (await stmt(env.DB, SAME_SHARE)
      .bind(id, email, stored.role, stored.canComment)
      .first<{ email: string; role: string; createdAt: number }>());
  if (!row)
    throw new ApiError(
      "bad_request",
      `At most ${MAX_SHARES} shares per artifact`,
    );
  // An update keeps the original created_at, so this is a new share.
  const created = row.createdAt === now;
  // A changed share at viewer is a downgrade from editor: the sockets opened
  // as editor close, and the artifact's DO refuses accepts authorized before
  // it (P3 T7). Not the person's presence: their other artifacts are unaffected.
  if (res?.results[0] && !created && role !== "editor")
    await closeRuntimeSockets(env, [id], "share narrowed", ctx);
  // A guest deactivated when their last share went comes back on a new one
  // (same row: their history and name are intact). After the insert, so a
  // concurrent cleanup either sees this share or is undone here.
  // Audited (user.status, active) in the same batch, only when it happened.
  if (created) {
    const guest = await stmt(env.DB, GUEST_ID)
      .bind(email)
      .first<{ id: string }>();
    if (guest)
      await env.DB.batch([
        stmt(env.DB, REACTIVATE_GUEST).bind(email, Date.now()),
        lapseAudit(env, guest.id, "active", user.id),
      ]);
  }
  // #2512 S2: a member the page is shared with sees it in their inbox.
  if (created)
    await inBackground(
      ctx,
      recordShareItem(env, {
        artifactId: id,
        title: artifact.title,
        email,
        sharer: user.id,
        sharerName: senderName(user),
        createdAt: row.createdAt,
      }),
    );
  const memberId = await memberIdOfEmail(env, row.email);
  if (memberId)
    await inBackground(ctx, deliverSharedMentions(env, id, memberId));
  // Review item 37: whether they can sign in at all (an in-domain
  // non-member on an invite-only install can't); the share stands either way.
  return {
    ...toShare(row),
    memberId,
    ...(guest ? { guest: true } : {}),
    ...(await emailed(created, () =>
      emailShare(env, user, artifact, email, role, reach),
    )),
    ...(reach.recipient ? { recipient: reach.recipient } : {}),
    // The list the share email names (reach.ts), so the UI and email agree.
    signInMethods: reach.methods,
    // The ways in, [] when nothing admits them (#2590).
    reach: { ways: reach.ways },
  };
}

/** ShareResult's emailed and, when a limit refused it, notEmailed. */
async function emailed(
  created: boolean,
  send: () => Promise<{
    emailed: boolean;
    notEmailed?: NonNullable<ShareResult["notEmailed"]>;
    limit?: number;
    pausedUntil?: string;
  }>,
): Promise<
  Pick<ShareResult, "emailed" | "notEmailed" | "limit" | "pausedUntil">
> {
  if (!created) return { emailed: false };
  const r = await send();
  return {
    emailed: r.emailed,
    ...(r.notEmailed ? { notEmailed: r.notEmailed } : {}),
    ...(r.limit !== undefined ? { limit: r.limit } : {}),
    ...(r.pausedUntil ? { pausedUntil: r.pausedUntil } : {}),
  };
}

/** Outside shares emailed per member per UTC day (#2590). */
export const OUTSIDE_EMAILS_PER_MEMBER_PER_DAY = 20;
/**
 * Outside share emails per instance per UTC day, and during a trial (the
 * issue gives no numbers: 100 and 20).
 */
export const OUTSIDE_EMAILS_PER_INSTANCE_PER_DAY = 100;
export const OUTSIDE_EMAILS_PER_INSTANCE_PER_DAY_TRIAL = 20;

async function emailShare(
  env: Env,
  user: Member,
  artifact: {
    id: string;
    title: string;
    format: string;
    doc: number;
  },
  email: string,
  role: ShareRole,
  /** The methods that admit the recipient and, with none, why (shareReach). */
  reach: { methods: SignInProvider[]; recipient?: ShareRecipient },
): Promise<{
  emailed: boolean;
  notEmailed?: NonNullable<ShareResult["notEmailed"]>;
  limit?: number;
  pausedUntil?: string;
}> {
  if (!emailEnabled(env)) return { emailed: false };
  // Set once we know the address is outside: every non-send that isn't a cap
  // then reads "skipped" (#2716), so a sharer can't tell an opt-out from a send
  // failure or a platform outage. The log keeps the real reason.
  let outsideAddr = false;
  try {
    const [member, settings] = await Promise.all([
      stmt(env.DB, IS_USER).bind(email).first(),
      getSettings(env),
    ]);
    if (member) return { emailed: false };
    // An outside address gets the outside email (plain template, a capped
    // title, no URL-like sender text) on every install. The daily limits are
    // hosted's: a self-hosted install sends it, without limits. Anyone else (a login domain's address) gets the normal share
    // email, with its role line, as on main.
    const outside = outsideAddress(env, email);
    outsideAddr = outside;
    // "Don't email me again": an address that opted out gets no outside share
    // email (#2590). Across hosted would be a call to the platform here.
    // The plain SHA-256 row still counts (rows from before #2820 stay), and
    // with INSTALL_OPTOUT_KEY the keyed one too (a null binds as no match).
    const optOutHash = outside ? await addressHash(email) : null;
    const keyedHash = outside ? await keyedAddressHash(env, email) : null;
    // Fail closed (#2820): keyed rows exist but this invocation has no usable
    // key, so it can't tell who opted out. Send nothing rather than email
    // someone who did. One indexed read, only on this no-key path.
    if (
      outside &&
      keyedHash === null &&
      (await stmt(env.DB, KEYED_ROW_EXISTS).first()) !== null
    ) {
      logError(
        env.INSTALL_OPTOUT_KEY?.trim()
          ? "optout_key_invalid"
          : "optout_key_missing",
      );
      return { emailed: false, notEmailed: "skipped" };
    }
    if (
      optOutHash &&
      (await stmt(env.DB, OPTED_OUT).bind(optOutHash, keyedHash).first())
    ) {
      // The sharer is not told a recipient opted out (that choice is the
      // recipient's): the result says "skipped", as for any other non-send to
      // an outside address that isn't a cap; the log has the reason.
      logInfo("share_email_skipped", {
        reason: "recipient_opted_out",
        artifactId: artifact.id,
      });
      return { emailed: false, notEmailed: "skipped" };
    }
    // Hosted, once the platform has switched it on (#2652): the platform's
    // list is the source of truth and is asked before every outside email,
    // once the daily limits have passed (a refused email never spends a
    // mint); no answer, or a mint refused over its daily cap, means no email
    // (fail closed). The link is the platform's own unsubscribe page,
    // carrying the token it minted for this email.
    const hostedWide = outside && hostedOptoutOn(env);
    const skip = (reason: string): never => {
      logInfo("share_email_skipped", { reason, artifactId: artifact.id });
      throw new EmailSkipped(reason);
    };
    const platformLink = async (): Promise<string> => {
      const h1 = await optoutHash(env, email);
      if (!h1) return skip("optout_unconfigured");
      try {
        if (await optoutPlatform.impl.check(env, h1))
          return skip("platform_opted_out");
        const token = await optoutPlatform.impl.mint(env, h1);
        const url = platformUnsubscribeUrl(env, token);
        return url ?? skip("optout_unconfigured");
      } catch (e) {
        if (e instanceof EmailSkipped) throw e;
        logWarn("optout_platform_failed", e, { artifactId: artifact.id });
        const why = e instanceof OptoutUnavailableError ? e.why : "";
        return skip(
          why === "capped"
            ? "optout_mint_capped"
            : why === "timeout"
              ? "optout_timeout"
              : "optout_unavailable",
        );
      }
    };
    const localOptOutUrl =
      outside && !hostedWide
        ? optoutUrl(env.APP_HOST, await signOptoutToken(env, email))
        : "";
    const hosted = env.HOSTED === "1";
    // No user row. An outside address (#2590) gets the outside email, under
    // its own daily limits (apart from the usual ones; the share is saved
    // whatever they say). Anyone else (an address at a login domain, an
    // Access install) gets the normal share email, with its role line.
    // A bounce or complaint on this member's earlier outside share email
    // pauses them for 7 days (#2650): the share is saved, nothing is sent, and
    // the sharer is told only "skipped".
    const paused = outside ? await pausedUntil(env, user.id) : null;
    if (paused !== null) {
      logInfo("share_email_skipped", {
        reason: "sender_paused",
        artifactId: artifact.id,
      });
      // The sender's own pause, never which recipient bounced.
      return {
        emailed: false,
        notEmailed: "sender_paused",
        pausedUntil: new Date(paused).toISOString(),
      };
    }
    const day = new Date().toISOString().slice(0, 10);
    const trial = planOfMember(user)?.tier === "trial";
    const outcome: {
      limited?: boolean;
      reason?: string;
      skipped?: boolean;
      messageId?: string;
    } = {};
    const sent = await sendEmail(
      env,
      user.id,
      email,
      async () =>
        outside
          ? outsideShareEmail({
              inviter: senderName(user),
              senderEmail: normalizeEmail(user.email) ?? user.email,
              instance: settings.name,
              recipient: email,
              appHost: env.APP_HOST,
              title: artifact.title,
              path: viewerPath(artifact.id),
              signIn: reach.methods,
              cantSignIn: reach.recipient?.reason,
              optOutUrl: hostedWide ? await platformLink() : localOptOutUrl,
              hostedWide,
            })
          : shareEmail({
              inviter: senderName(user),
              instance: settings.name,
              recipient: email,
              appHost: env.APP_HOST,
              title: artifact.title,
              path: viewerPath(artifact.id),
              format: apiFormat(artifact.format, artifact.doc),
              role,
              signIn: reach.methods,
              cantSignIn: reach.recipient?.reason,
            }),
      {
        kind: "share",
        artifactId: artifact.id,
        instance: settings.name,
        replyTo: normalizeEmail(user.email) ?? undefined,
        outcome,
        extraCaps: !(outside && hosted)
          ? []
          : [
              {
                cap: [
                  `email:out:u:${user.id}`,
                  OUTSIDE_EMAILS_PER_MEMBER_PER_DAY,
                  day,
                ],
                reason: "member_limit",
              },
              {
                cap: [
                  "email:out:*",
                  trial
                    ? OUTSIDE_EMAILS_PER_INSTANCE_PER_DAY_TRIAL
                    : OUTSIDE_EMAILS_PER_INSTANCE_PER_DAY,
                  day,
                ],
                reason: "instance_limit",
              },
            ],
      },
    );
    if (sent) {
      // Which member sent it, so a bounce or complaint can pause them.
      if (outside && outcome.messageId)
        await recordShareEmail(env, outcome.messageId, user.id).catch((e) =>
          logWarn("share_email_record_failed", e),
        );
      return { emailed: true };
    }
    if (outcome.skipped) return { emailed: false, notEmailed: "skipped" };
    // A failed or timed-out send to an outside address reads like an opt-out.
    if (!outcome.limited)
      return outside
        ? { emailed: false, notEmailed: "skipped" }
        : { emailed: false };
    // The number a member_limit or instance_limit refusal hit, for the page.
    if (outcome.reason === "member_limit")
      return {
        emailed: false,
        notEmailed: "member_limit",
        limit: OUTSIDE_EMAILS_PER_MEMBER_PER_DAY,
      };
    if (outcome.reason === "instance_limit")
      return {
        emailed: false,
        notEmailed: "instance_limit",
        limit: trial
          ? OUTSIDE_EMAILS_PER_INSTANCE_PER_DAY_TRIAL
          : OUTSIDE_EMAILS_PER_INSTANCE_PER_DAY,
      };
    return { emailed: false, notEmailed: "limit" };
  } catch {
    return outsideAddr
      ? { emailed: false, notEmailed: "skipped" }
      : { emailed: false };
  }
}

export async function deleteShare(
  env: Env,
  user: Member,
  id: string,
  email: string,
  ctx?: Pick<ExecutionContext, "waitUntil">,
): Promise<void> {
  const artifact = await ownerOnly(env, user, id, "unshare");
  const e = normalizeEmail(email);
  if (!e) throw new ApiError("not_found", "Not found");
  const [out] = await env.DB.batch([
    stmt(
      env.DB,
      "DELETE FROM shares WHERE artifact_id = ? AND email = ? RETURNING email",
    ).bind(id, e),
    shareAudit(
      env,
      "artifact.unshare",
      user,
      artifact,
      {},
      {
        sql: `case
          when exists (select 1 from users where email = ?)
            then json_object('granteeUserId', (select id from users where email = ?))
          else '{}'
        end`,
        args: [e, e],
      },
    ),
  ]);
  if (!out?.results.length) throw new ApiError("not_found", "Not found");
  // Closes the artifact's sockets and records the change in its DO, so a
  // socket authorized before it is refused on accept (P3 T7). Not the
  // person's presence: their sockets on other artifacts are unaffected.
  await closeRuntimeSockets(env, [id], "share revoked", ctx);
  // Best effort: the share is already gone, and that is what the caller asked.
  // A guest left with no share is deactivated, which revokes their presence.
  const log = { artifactId: id, actorId: user.id };
  await removeGuestIfUnshared(env, e, log, ctx).catch((err) =>
    logWarn("guest_cleanup_failed", err, {
      ...log,
      reason: err instanceof ApiError ? err.code : "error",
    }),
  );
}

// Every statement re-checks "still a guest, still no share, still in no
// space" itself, so the batch is atomic against a concurrent promotion,
// putShare or space grant. A guest who holds a space role (the API or
// directory sync added them) keeps their account when their last share goes
// (review item 18).
const UNSHARED_GUEST = `email = ?1 AND role = 'guest' AND invited_at IS NULL AND NOT ${holdsLiveGrantRaw("?1", { trashedPages: true })} AND NOT EXISTS (SELECT 1 FROM space_members sm WHERE sm.user_id = users.id)`;
const GUEST_ID = "select id from users where email = ? and role = 'guest'";
const DEACTIVATE_GUEST = `UPDATE users SET status = 'removed', guest_lapsed = 1, status_changed_at = ?2,
   session_epoch = session_epoch + 1
   WHERE ${UNSHARED_GUEST} AND status = 'active' RETURNING id`;
const DELETE_GUEST_TOKENS = `DELETE FROM tokens WHERE user_id IN
   (SELECT id FROM users WHERE ${UNSHARED_GUEST} AND status = 'removed')`;

/**
 * A guest exists only through shares: once the last share to their address
 * goes, the guest is deactivated (status 'removed', sessions ended, PATs and
 * OAuth grants revoked). The row stays, so the versions they authored and
 * their display name are kept; a new share reactivates it (putShare).
 *
 * Also run by a folder's trash and purge for the addresses that lost a row
 * (services/folders.ts); `actorId` null is the system (the cron's purge).
 *
 * Follow-up: a guest whose only shares are on trashed artifacts should run
 * this same cleanup.
 */
export async function removeGuestIfUnshared(
  env: Env,
  email: string,
  log: { artifactId?: string; folderId?: string; actorId: string | null },
  ctx?: Pick<ExecutionContext, "waitUntil">,
): Promise<void> {
  const guest = await stmt(env.DB, GUEST_ID)
    .bind(email)
    .first<{ id: string }>();
  if (!guest) return;
  const [deactivated] = await env.DB.batch<{ id: string }>([
    stmt(env.DB, DEACTIVATE_GUEST).bind(email, Date.now()),
    // Directly after the deactivation: audited only when it happened.
    lapseAudit(env, guest.id, "removed", log.actorId),
    stmt(env.DB, DELETE_GUEST_TOKENS).bind(email),
  ]);
  const id = deactivated?.results[0]?.id;
  if (!id) return;
  // Their live sockets close now (P3 T7); never throws.
  await revokeUserLive(env, id, "guest removed", ctx);
  // OAuth grants live in KV, outside the batch.
  await revokeAllGrants(env, id);
  logInfo("guest_removed", log);
}
