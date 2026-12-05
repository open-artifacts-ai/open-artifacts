import { normalizeEmail } from "@oa/auth-core";
import {
  type AccessChangePreview,
  type FolderShareInput,
  type Member,
  newId,
  type Role,
  type Share,
  type ShareRole,
} from "@oa/shared";
import { and, asc, eq } from "drizzle-orm";
import {
  type Caller,
  callerOf,
  capOfCaller,
  planOfMember,
  RANK_ROLE,
  roleRankQuery,
  sharingCaller,
  suspendedMember,
} from "../auth/authz.js";
import { authConfig } from "../auth/config.js";
import { capOf, isCommenterRole, orgCan } from "../auth/policy.js";
import { isSealedKind } from "../auth/sealed.js";
import { isTeammateRow } from "../auth/teammates.js";
import { featuresOf } from "../billing/features.js";
import { requireTeamPlan } from "../billing/plan.js";
import { shareRows, users } from "../db/schema.js";
import { stmt } from "../db/stmt.js";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import { logWarn } from "../log.js";
import { withRevokeDrain } from "../runtime/revoke-outbox.js";
import { audit, userActor } from "../services/audit.js";
import { outsideAddress, outsideSharingOn } from "../services/outside.js";
import { guestRecipients, shareReach } from "../services/reach.js";
import { MAX_SHARES, removeGuestIfUnshared } from "../services/shares.js";
import {
  type ConfirmOp,
  confirmInApp,
  countSubtreeSize,
  folderShareEffectSql,
  folderTooLarge,
  isPreviewStaleError,
  isWideningShareChange,
  previewStale,
  storePreviewAndSign,
  summarizeEffect,
  verifyConfirmToken,
  verifyEffectStmts,
} from "./confirm-effect.js";
import { pageDb } from "./db.js";
import { type FolderAccess, type FolderRow, folderLevel } from "./folders.js";

/**
 * #1499 slice 1, PR 4: Folder sharing (`GET/PUT /api/v1/folders/:id/shares` and
 * `DELETE /api/v1/folders/:id/shares/:email`).
 *
 * Contract: docs/design/share-row.md "The share row", "Who can do what with
 * folders", "Previews and confirmation", "Size bounds", "Revocation" and
 * "The sealed folder".
 */

type Ctx = Pick<ExecutionContext, "waitUntil"> | undefined;

const spacesOn = (env: Env): boolean => featuresOf(env).includes("spaces");
const notFound = () => new ApiError("not_found", "Not found");
const ownerOnly = () =>
  new ApiError(
    "folder_add_owner_only",
    "Only the owner of My Artifacts can share its folders",
  );
const spaceForbidden = () =>
  new ApiError("space_forbidden", "You can't share folders in this space");
const sealedRefusal = () =>
  new ApiError("sealed_folder", "A sealed folder cannot be shared");

const IS_USER = "select 1 as x from users where email = ? limit 1";
const GUEST_ID = "select id from users where email = ? and role = 'guest'";
const REACTIVATE_GUEST =
  "update users set status = 'active', guest_lapsed = 0, status_changed_at = ?2 where email = ?1 and role = 'guest' and status = 'removed' and guest_lapsed = 1 and erase_claimed_at is null";

const lapseAudit = (
  env: Env,
  guestId: string,
  actorId: string,
): D1PreparedStatement =>
  audit(env, "user.status", { type: "user", id: guestId }, userActor(actorId), {
    detail: { status: "active", cause: "share" },
    when: { sql: "changes() > 0", args: [] },
  });

type Frag = { sql: string; params: unknown[] };
const isFrag = (v: unknown): v is Frag =>
  typeof v === "object" && v !== null && "sql" in v && "params" in v;

function q(strings: TemplateStringsArray, ...vals: unknown[]): Frag {
  let sql = strings[0] ?? "";
  const params: unknown[] = [];
  vals.forEach((v, i) => {
    if (isFrag(v)) {
      sql += v.sql;
      params.push(...v.params);
    } else {
      sql += "?";
      params.push(v);
    }
    sql += strings[i + 1] ?? "";
  });
  return { sql, params };
}

const rawFrag = (sql: string): Frag => ({ sql, params: [] });
const prepFrag = (env: Env, f: Frag): D1PreparedStatement =>
  env.DB.prepare(f.sql).bind(...f.params);

/**
 * In-SQL share authority recheck: active, non-restricted, non-capped-guest
 * caller who either owns the personal space or holds Manager (rank 3) in the
 * shared space.
 */
function shareRightFrag(
  env: Env,
  who: Caller,
  userId: string,
  spaceId: string,
): Frag {
  const r = roleRankQuery(env, who, spaceId);
  const rank: Frag = { sql: r.sql, params: r.params };
  const guestOk = authConfig(env).guestsReadOnly
    ? "and au.role <> 'guest'"
    : "";
  const actor = q`exists (select 1 from users au where au.id = ${userId} and au.status = 'active'
    and au.restricted_manual = 0 and au.restricted_sync = 0 ${rawFrag(guestOk)})`;
  return q`(${actor} and ((exists (select 1 from spaces sp where sp.id = ${spaceId} and sp.kind = 'personal' and sp.deleted_at is null) and ${spaceId} = ${userId})
    or (exists (select 1 from spaces sp where sp.id = ${spaceId} and sp.kind = 'shared' and sp.deleted_at is null) and ${rank} >= 3)))`;
}

/**
 * Authorizes folder share / unshare per docs/design/share-row.md:
 * - Rule 11: 404 when caller has no level on the folder (or trashed, or shared
 *   space with spaces feature off).
 * - Share authority: owner in My Artifacts (else 403 folder_add_owner_only),
 *   Manager in a shared space (else 403 space_forbidden). Plan cap is lifted
 *   for share/unshare (sharing is free); suspension refuses share, allows
 *   unshare.
 * - Sealed folder: 403 sealed_folder (after access check).
 */
async function authorizeFolderShare(
  env: Env,
  user: Member,
  folderId: string,
  action: "share" | "unshare",
): Promise<{ who: Caller; access: FolderAccess; folder: FolderRow }> {
  const base = callerOf(user);
  const who = sharingCaller(base, action);
  const access = await folderLevel(env, who, folderId);
  if (!access) throw notFound();
  if (!access.personal && !spacesOn(env)) throw notFound();
  if (access.folder.deletedAt !== null) throw notFound();

  const cap = capOfCaller(who);
  if (access.personal) {
    if (access.folder.spaceId !== user.id) throw ownerOnly();
    if (cap !== null && cap !== "plan") throw ownerOnly();
  } else {
    const r = roleRankQuery(env, who, access.folder.spaceId);
    const row = await env.DB.prepare(`select ${r.sql} as rank`)
      .bind(...r.params)
      .first<{ rank: number }>();
    const rank = row?.rank ?? 0;
    const role = RANK_ROLE[rank] ?? null;
    const ok =
      rank >= 3 &&
      orgCan(user, "space.publish", {
        spaceRole: role,
        cap: cap === "plan" ? null : cap,
      });
    if (!ok) throw spaceForbidden();
  }

  if (isSealedKind(access.folder.kind)) throw sealedRefusal();
  return { who, access, folder: access.folder };
}

const toShare = (r: {
  email: string;
  role: string;
  createdAt: number;
}): Share => ({
  email: r.email,
  role: r.role as ShareRole,
  createdAt: new Date(r.createdAt).toISOString(),
});

/**
 * GET /api/v1/folders/:id/shares — lists direct email share rows on the folder
 * (same shape as GET /api/v1/artifacts/:id/shares).
 */
export async function listFolderShares(
  env: Env,
  user: Member,
  folderId: string,
): Promise<Share[]> {
  await authorizeFolderShare(env, user, folderId, "share");
  // page-read-ok: after authorizeFolderShare; lists the folder's direct email share rows
  const rows = await pageDb(env)
    .select({
      email: shareRows.granteeId,
      role: shareRows.role,
      createdAt: shareRows.createdAt,
      orgRole: users.role,
      uid: users.id,
      ustatus: users.status,
      rm: users.restrictedManual,
      rs: users.restrictedSync,
    })
    .from(shareRows)
    .leftJoin(users, eq(users.email, shareRows.granteeId))
    .where(
      and(
        eq(shareRows.resourceKind, "folder"),
        eq(shareRows.resourceId, folderId),
        eq(shareRows.granteeKind, "email"),
      ),
    )
    .orderBy(asc(shareRows.createdAt), asc(shareRows.granteeId))
    .limit(MAX_SHARES);

  const isGuest = guestRecipients(env);
  const cfg = authConfig(env);
  const viewOnly = (r: (typeof rows)[number]) =>
    r.orgRole !== null &&
    capOf(
      {
        role: r.orgRole as Role,
        restrictedManual: (r.rm ?? 0) !== 0,
        restrictedSync: (r.rs ?? 0) !== 0,
      },
      cfg,
    ) !== null;

  return Promise.all(
    rows.map(async (r) => ({
      ...toShare(r),
      ...((await isGuest(r.email, r.orgRole)) ? { guest: true } : {}),
      ...(viewOnly(r) && !isCommenterRole(r.role as ShareRole)
        ? { viewOnly: true }
        : {}),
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
}

/**
 * PUT /api/v1/folders/:id/shares — create or update an email share row on a
 * folder.
 * - Widening writes (new share, or role change that adds a capability in any
 *   cap state) require a two-step preview -> confirmToken flow and an
 *   interactive browser session to commit (403 `confirm_in_app` for PAT/OAuth),
 *   and are bounded to WIDEN_MAX_PAGES / WIDEN_MAX_FOLDERS.
 * - Narrowing role changes (editor->viewer, commenter->viewer) commit directly
 *   without a token, size bound, or browser-session restriction (and support
 *   optional `preview: true`).
 * - Every actual role replacement writes the grantee to `revoke_outbox` before
 *   mutating, in the same D1 batch, and uses compare-and-set on the old role
 *   (409 `preview_stale` on race).
 */
export async function putFolderShare(
  env: Env,
  user: Member,
  folderId: string,
  input: FolderShareInput,
  opts: { interactive: boolean },
  ctx?: Ctx,
): Promise<AccessChangePreview | Share> {
  const { who, folder } = await authorizeFolderShare(
    env,
    user,
    folderId,
    "share",
  );
  // Same check order as putShare: no new shares under suspension, valid email,
  // not self, shareReach, outside_sharing_off.
  if (suspendedMember(user)) requireTeamPlan(planOfMember(user));
  const email = normalizeEmail(input.email);
  if (!email) throw new ApiError("bad_request", "Invalid email");
  if (email === normalizeEmail(user.email))
    throw new ApiError("bad_request", "Cannot share with yourself");
  await shareReach(env, email);
  if (
    outsideAddress(env, email) &&
    !(await stmt(env.DB, IS_USER).bind(email).first()) &&
    !(await outsideSharingOn(env))
  ) {
    throw new ApiError(
      "outside_sharing_off",
      "Sharing with people outside is off. An owner can turn it on in Settings, Sharing.",
    );
  }

  const nextRole: ShareRole = input.role ?? "editor";
  const existing = await env.DB.prepare(
    `select id, role, created_at as createdAt from share_rows
     where resource_kind = 'folder' and resource_id = ? and grantee_kind = 'email' and grantee_id = ?`,
  )
    .bind(folderId, email)
    .first<{ id: string; role: ShareRole; createdAt: number }>();

  // Unchanged role: writes nothing (no outbox entry, no audit row).
  if (existing && existing.role === nextRole) {
    return toShare({
      email,
      role: existing.role,
      createdAt: existing.createdAt,
    });
  }

  const widening = isWideningShareChange(existing?.role ?? null, nextRole);
  const now = Date.now();
  const right = shareRightFrag(env, who, user.id, folder.spaceId);

  if (widening) {
    // 200-row cap check before previewing or committing a new share.
    if (!existing) {
      const cnt = await env.DB.prepare(
        "select count(*) as n from share_rows where resource_kind = 'folder' and resource_id = ?",
      )
        .bind(folderId)
        .first<{ n: number }>();
      if ((cnt?.n ?? 0) >= MAX_SHARES) {
        throw new ApiError(
          "bad_request",
          `At most ${MAX_SHARES} shares per folder`,
        );
      }
    }

    const size = await countSubtreeSize(env, folderId, folder.spaceId);
    if (size.overBound) throw folderTooLarge();

    const op: ConfirmOp = {
      action: "folder.share",
      actorId: user.id,
      itemId: folderId,
      sourceId: folder.spaceId,
      destinationId: folder.spaceId,
      granteeKind: "email",
      granteeId: email,
      role: nextRole,
    };
    const effectFrag = folderShareEffectSql({
      folderId,
      spaceId: folder.spaceId,
      email,
      nextRole,
    });

    // Step 1: Preview (no confirmToken). Accepts every credential.
    if (!input.confirmToken) {
      return storePreviewAndSign(env, op, effectFrag, now);
    }

    // Step 2: Commit (requires browser session + valid confirmToken).
    if (!opts.interactive) throw confirmInApp();
    const { tokenId, opHash } = await verifyConfirmToken(
      env,
      input.confirmToken,
      op,
      now,
    );

    const rowId = existing?.id ?? newId();
    const verify = verifyEffectStmts(env, tokenId, opHash, effectFrag, now);
    const shareAuditStmt = audit(
      env,
      "folder.share",
      { type: "folder", id: folderId },
      userActor(user.id),
      {
        spaceId: folder.spaceId,
        detail: { role: nextRole, shareId: rowId },
        detailSql: {
          sql: `case
            when exists (select 1 from users where email = ?)
              then json_object('granteeUserId', (select id from users where email = ?))
            else '{}'
          end`,
          args: [email, email],
        },
        when: { sql: "changes() > 0", args: [] },
      },
    );

    let written: { email: string; role: string; createdAt: number } | undefined;
    try {
      if (existing) {
        const res = await withRevokeDrain(env, ctx, () =>
          env.DB.batch<{ email: string; role: string; createdAt: number }>([
            ...verify,
            prepFrag(
              env,
              q`insert into revoke_outbox (id, kind, target_id, reason, created_at)
                select lower(hex(randomblob(16))), 'user', u.id, 'folder share role changed', ${now}
                from users u where u.email = ${email}
                  and exists (select 1 from share_rows sr where sr.id = ${existing.id} and sr.role = ${existing.role})
                  and exists (select 1 from folders f where f.id = ${folderId} and f.deleted_at is null and f.kind = 'normal')
                  and ${right}`,
            ),
            prepFrag(
              env,
              q`update share_rows set role = ${nextRole}
                where id = ${existing.id} and role = ${existing.role}
                  and exists (select 1 from folders f where f.id = ${folderId} and f.deleted_at is null and f.kind = 'normal')
                  and ${right}
                returning grantee_id as email, role, created_at as createdAt`,
            ),
            shareAuditStmt,
          ]),
        );
        written = res[3]?.results[0];
      } else {
        const res = await env.DB.batch<{
          email: string;
          role: string;
          createdAt: number;
        }>([
          ...verify,
          prepFrag(
            env,
            q`insert into share_rows (id, resource_kind, resource_id, grantee_kind, grantee_id, role, created_by, created_at)
              select ${rowId}, 'folder', ${folderId}, 'email', ${email}, ${nextRole}, ${user.id}, ${now}
              where (select count(*) from share_rows where resource_kind = 'folder' and resource_id = ${folderId}) < ${MAX_SHARES}
                and not exists (select 1 from share_rows where resource_kind = 'folder' and resource_id = ${folderId} and grantee_kind = 'email' and grantee_id = ${email})
                and exists (select 1 from folders f where f.id = ${folderId} and f.deleted_at is null and f.kind = 'normal')
                and ${right}
              returning grantee_id as email, role, created_at as createdAt`,
          ),
          shareAuditStmt,
        ]);
        written = res[2]?.results[0];
      }
    } catch (e) {
      if (isPreviewStaleError(e)) throw previewStale();
      throw e;
    }
    if (!written) {
      const cnt = await env.DB.prepare(
        "select count(*) as n from share_rows where resource_kind = 'folder' and resource_id = ?",
      )
        .bind(folderId)
        .first<{ n: number }>();
      if (!existing && (cnt?.n ?? 0) >= MAX_SHARES) {
        throw new ApiError(
          "bad_request",
          `At most ${MAX_SHARES} shares per folder`,
        );
      }
      throw previewStale();
    }

    // Reactivate a lapsed guest on a new folder share (same rule as putShare).
    if (!existing) {
      const guest = await stmt(env.DB, GUEST_ID)
        .bind(email)
        .first<{ id: string }>();
      if (guest) {
        await env.DB.batch([
          stmt(env.DB, REACTIVATE_GUEST).bind(email, Date.now()),
          lapseAudit(env, guest.id, user.id),
        ]);
      }
    }

    return toShare(written);
  }

  // Narrowing role change (editor->viewer or commenter->viewer):
  // never needs a token, size bound, or browser session.
  if (!existing) throw previewStale();
  if (input.preview === true) {
    const size = await countSubtreeSize(env, folderId, folder.spaceId);
    if (size.overBound) {
      return summarizeEffect([], {
        confirmToken: null,
        expiresAt: null,
        overBound: true,
      });
    }
    const effectFrag = folderShareEffectSql({
      folderId,
      spaceId: folder.spaceId,
      email,
      nextRole,
    });
    const { results } = await env.DB.prepare(effectFrag.sql)
      .bind(...effectFrag.params)
      .all<{
        principal: string;
        resource_kind: "artifact" | "folder" | "account" | "delivery";
        resource_id: string;
        before: string;
        after: string;
      }>();
    return summarizeEffect(results, { confirmToken: null, expiresAt: null });
  }

  const [, updRes] = await withRevokeDrain(env, ctx, () =>
    env.DB.batch<{ email: string; role: string; createdAt: number }>([
      prepFrag(
        env,
        q`insert into revoke_outbox (id, kind, target_id, reason, created_at)
          select lower(hex(randomblob(16))), 'user', u.id, 'folder share narrowed', ${now}
          from users u where u.email = ${email}
            and exists (select 1 from share_rows sr where sr.id = ${existing.id} and sr.role = ${existing.role})
            and exists (select 1 from folders f where f.id = ${folderId} and f.deleted_at is null and f.kind = 'normal')
            and ${right}`,
      ),
      prepFrag(
        env,
        q`update share_rows set role = ${nextRole}
          where id = ${existing.id} and role = ${existing.role}
            and exists (select 1 from folders f where f.id = ${folderId} and f.deleted_at is null and f.kind = 'normal')
            and ${right}
          returning grantee_id as email, role, created_at as createdAt`,
      ),
      audit(
        env,
        "folder.share",
        { type: "folder", id: folderId },
        userActor(user.id),
        {
          spaceId: folder.spaceId,
          detail: { role: nextRole, shareId: existing.id },
          detailSql: {
            sql: `case
              when exists (select 1 from users where email = ?)
                then json_object('granteeUserId', (select id from users where email = ?))
              else '{}'
            end`,
            args: [email, email],
          },
          when: { sql: "changes() > 0", args: [] },
        },
      ),
    ]),
  );

  const written = updRes?.results[0];
  if (!written) throw previewStale();
  return toShare(written);
}

/**
 * DELETE /api/v1/folders/:id/shares/:email — removes a direct folder share row.
 * Narrowing write: no token, no size bound, accepts every credential, allowed
 * under plan cap and suspension. Captures grantee into `revoke_outbox` before
 * deleting, drains, and lapses an unshared guest.
 */
export async function deleteFolderShare(
  env: Env,
  user: Member,
  folderId: string,
  rawEmail: string,
  ctx?: Ctx,
): Promise<void> {
  const { who, folder } = await authorizeFolderShare(
    env,
    user,
    folderId,
    "unshare",
  );
  const email = normalizeEmail(rawEmail);
  if (!email) throw notFound();

  const now = Date.now();
  const right = shareRightFrag(env, who, user.id, folder.spaceId);

  const [, delRes] = await withRevokeDrain(env, ctx, () =>
    env.DB.batch<{ id: string }>([
      prepFrag(
        env,
        q`insert into revoke_outbox (id, kind, target_id, reason, created_at)
          select lower(hex(randomblob(16))), 'user', u.id, 'folder share revoked', ${now}
          from users u where u.email = ${email}
            and exists (select 1 from share_rows sr where sr.resource_kind = 'folder' and sr.resource_id = ${folderId} and sr.grantee_kind = 'email' and sr.grantee_id = ${email})
            and exists (select 1 from folders f where f.id = ${folderId} and f.deleted_at is null and f.kind = 'normal')
            and ${right}`,
      ),
      prepFrag(
        env,
        q`delete from share_rows
          where resource_kind = 'folder' and resource_id = ${folderId}
            and grantee_kind = 'email' and grantee_id = ${email}
            and exists (select 1 from folders f where f.id = ${folderId} and f.deleted_at is null and f.kind = 'normal')
            and ${right}
          returning id`,
      ),
      audit(
        env,
        "folder.unshare",
        { type: "folder", id: folderId },
        userActor(user.id),
        {
          spaceId: folder.spaceId,
          detail: {},
          detailSql: {
            sql: `case
              when exists (select 1 from users where email = ?)
                then json_object('granteeUserId', (select id from users where email = ?))
              else '{}'
            end`,
            args: [email, email],
          },
          when: { sql: "changes() > 0", args: [] },
        },
      ),
    ]),
  );

  if (!delRes?.results.length) throw notFound();

  const log = { folderId, actorId: user.id };
  await removeGuestIfUnshared(env, email, log, ctx).catch((err) =>
    logWarn("guest_cleanup_failed", err, {
      ...log,
      reason: err instanceof ApiError ? err.code : "error",
    }),
  );
}
