import { normalizeEmail } from "@oa/auth-core";
import {
  type AccessChangePreview,
  type FolderShareInput,
  type InheritedShares,
  type Member,
  newId,
  type Role,
  type Share,
  type ShareRole,
} from "@oa/shared";
import { and, asc, eq } from "drizzle-orm";
import {
  type Caller,
  callerEmail,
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
import { featuresOf, scopedPlan } from "../billing/features.js";
import { requireTeamPlan } from "../billing/plan.js";
import { shareRows, users } from "../db/schema.js";
import { stmt } from "../db/stmt.js";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import {
  GUEST_LAPSE_REASON,
  withRevokeDrain,
} from "../runtime/revoke-outbox.js";
import { audit, userActor } from "../services/audit.js";
import {
  OUTSIDE_SHARING_KEY,
  outsideAddress,
  outsideSharingOn,
} from "../services/outside.js";
import { guestRecipients, shareReach } from "../services/reach.js";
import { MAX_SHARES } from "../services/shares.js";
import {
  type ConfirmOp,
  countSubtreeSize,
  folderShareEffectSql,
  folderTooLarge,
  isFolderTooLargeError,
  isPreviewStaleError,
  isWideningShareChange,
  previewStale,
  requireInteractiveCommit,
  runEffectParts,
  storePreviewAndSign,
  summarizeEffect,
  verifyConfirmToken,
  verifyEffectStmts,
} from "./confirm-effect.js";
import { pageDb } from "./db.js";
import { type FolderAccess, type FolderRow, folderLevel } from "./folders.js";
import { holdsLiveGrantRaw } from "./grants.js";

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
const outsideOffError = () =>
  new ApiError(
    "outside_sharing_off",
    "Sharing with people outside is off. An owner can turn it on in Settings → Instance.",
  );

const IS_USER = "select 1 as x from users where email = ? limit 1";
const MAX_INHERITED_SHARES = 200;

type InhCursor = { e: string; i: string };
const encodeInhCursor = (c: InhCursor): string =>
  btoa(JSON.stringify(c))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
function decodeInhCursor(raw: string): InhCursor {
  try {
    const pad = raw.replace(/-/g, "+").replace(/_/g, "/");
    const v = JSON.parse(
      atob(pad + "=".repeat((4 - (pad.length % 4)) % 4)),
    ) as unknown;
    if (
      typeof v === "object" &&
      v !== null &&
      typeof (v as InhCursor).e === "string" &&
      typeof (v as InhCursor).i === "string"
    )
      return { e: (v as InhCursor).e, i: (v as InhCursor).i };
  } catch {
    // malformed cursor
  }
  throw new ApiError("bad_request", "Invalid cursor");
}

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
  opts?: { excludeMemory?: boolean },
): Promise<{ who: Caller; access: FolderAccess; folder: FolderRow }> {
  const base = callerOf(user);
  const who = sharingCaller(base, action);
  const access = await folderLevel(env, who, folderId);
  if (!access) throw notFound();
  if (!access.personal && !spacesOn(env)) throw notFound();
  if (access.folder.deletedAt !== null) throw notFound();
  if (opts?.excludeMemory && isSealedKind(access.folder.kind)) throw notFound();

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
  opts?: { excludeMemory?: boolean },
): Promise<Share[]> {
  await authorizeFolderShare(env, user, folderId, "share", opts);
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
 * GET /api/v1/folders/:id/shares?inherited=1 — lists email share rows inherited
 * from live strict ancestor folders above `folderId`, paginated by (email, id).
 *
 * Verifies the caller's current share authority inside the SAME D1 read
 * snapshot (and inside the inherited-rows SQL query itself) so revoking
 * Manager authority can never leak ancestor rows in a second query.
 */
export async function listFolderInheritedShares(
  env: Env,
  user: Member,
  folderId: string,
  cursor?: string,
  opts?: { excludeMemory?: boolean },
): Promise<InheritedShares> {
  const { who, access, folder } = await authorizeFolderShare(
    env,
    user,
    folderId,
    "share",
    opts,
  );
  const after = cursor === undefined ? null : decodeInhCursor(cursor);
  const right = shareRightFrag(env, who, user.id, folder.spaceId);
  const r = roleRankQuery(env, who, folder.spaceId);
  const rank: Frag = { sql: r.sql, params: r.params };
  const email = callerEmail(user);
  const afterCond = after
    ? q`and (sr.grantee_id, sr.id) > (${after.e}, ${after.i})`
    : q``;

  // page-read-ok: same-snapshot authority check + inherited ancestor rows list inside one D1 batch
  const [authRes, grantsRes] = await env.DB.batch([
    prepFrag(
      env,
      q`select
          f.deleted_at as deletedAt,
          f.kind as kind,
          case when ${right} then 1 else 0 end as hasRight,
          case when (sp.kind <> 'shared' and sp.id = ${user.id})
            or (sp.kind = 'shared' and ${rank} > 0)
            or exists (
              select 1 from folder_paths fp
              join folders af on af.id = fp.ancestor_id and af.deleted_at is null and af.space_id = f.space_id
              join share_rows sr on sr.resource_kind = 'folder' and sr.resource_id = af.id
                and sr.grantee_kind = 'email' and sr.grantee_id = ${email}
              where fp.folder_id = f.id
            )
            then 1 else 0 end as canSee
        from folders f
        join spaces sp on sp.id = f.space_id and sp.deleted_at is null
        where f.id = ${folderId} and f.space_id = ${folder.spaceId}
        limit 1`,
    ),
    prepFrag(
      env,
      q`select
          sr.id as rowId,
          sr.grantee_id as email,
          sr.role as role,
          sr.created_at as createdAt,
          sr.resource_id as folderId,
          af.name as folderName
        from folder_paths fp
        join folders tf on tf.id = fp.folder_id and tf.deleted_at is null and tf.kind = 'normal' and tf.space_id = ${folder.spaceId}
        join folders af on af.id = fp.ancestor_id and af.deleted_at is null and af.space_id = ${folder.spaceId}
        join share_rows sr on sr.resource_kind = 'folder' and sr.resource_id = fp.ancestor_id and sr.grantee_kind = 'email'
        where fp.folder_id = ${folderId}
          and fp.distance > 0
          and ${right}
          ${afterCond}
        order by sr.grantee_id asc, sr.id asc
        limit ${MAX_INHERITED_SHARES + 1}`,
    ),
  ]);

  const authRow = (
    authRes?.results as
      | {
          deletedAt: number | null;
          kind: string;
          hasRight: number;
          canSee: number;
        }[]
      | undefined
  )?.[0];
  if (!authRow || authRow.deletedAt !== null || !authRow.canSee)
    throw notFound();
  if (opts?.excludeMemory && isSealedKind(authRow.kind)) throw notFound();
  if (!authRow.hasRight) throw access.personal ? ownerOnly() : spaceForbidden();
  if (isSealedKind(authRow.kind)) throw sealedRefusal();

  const grants =
    (grantsRes?.results as
      | {
          rowId: string;
          email: string;
          role: string;
          createdAt: number;
          folderId: string;
          folderName: string;
        }[]
      | undefined) ?? [];

  const rows = grants.slice(0, MAX_INHERITED_SHARES);
  const last = rows[rows.length - 1];
  return {
    inherited: rows.map((g) => ({
      email: g.email,
      role: g.role as ShareRole,
      createdAt: new Date(g.createdAt).toISOString(),
      from: { id: g.folderId, name: g.folderName },
    })),
    nextCursor:
      grants.length > MAX_INHERITED_SHARES && last
        ? encodeInhCursor({ e: last.email, i: last.rowId })
        : null,
  };
}

/**
 * PUT /api/v1/folders/:id/shares — create or update an email share row on a
 * folder.
 * - Widening writes (new share, or role change that adds a capability in any
 *   cap state) require a two-step preview -> confirmToken flow and an
 *   interactive browser session to commit (403 `confirm_in_app` for PAT/OAuth),
 *   and are bounded to WIDEN_MAX_PAGES / WIDEN_MAX_FOLDERS inside both preview
 *   and commit D1 batches.
 * - A request carrying `confirmToken` ALWAYS validates the token and in-batch
 *   effect (never silently reclassified as a narrowing downgrade if a
 *   concurrent request granted a higher role!).
 * - Narrowing role changes without `confirmToken` (editor->viewer,
 *   commenter->viewer) commit directly without a token, size bound, or
 *   browser-session restriction (and support optional `preview: true`).
 * - Every actual role replacement writes the grantee to `revoke_outbox` before
 *   mutating, in the same D1 batch, and uses compare-and-set on the old role
 *   (409 `preview_stale` on race).
 * - New shares reactivate a lapsed guest atomically in the same D1 batch.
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
  const isOutside = outsideAddress(env, email);
  if (
    isOutside &&
    !(await stmt(env.DB, IS_USER).bind(email).first()) &&
    !(await outsideSharingOn(env))
  ) {
    throw outsideOffError();
  }

  const nextRole: ShareRole = input.role ?? "editor";
  const hasToken =
    typeof input.confirmToken === "string" && input.confirmToken.length > 0;
  const existing = await env.DB.prepare(
    `select id, role, created_at as createdAt from share_rows
     where resource_kind = 'folder' and resource_id = ? and grantee_kind = 'email' and grantee_id = ?`,
  )
    .bind(folderId, email)
    .first<{ id: string; role: ShareRole; createdAt: number }>();

  // Unchanged role (tokenless only): writes nothing (no outbox entry, no audit).
  // A token-bearing request must always validate its token & effect so a
  // concurrent grant is rejected as 409 preview_stale.
  if (existing && existing.role === nextRole && !hasToken) {
    return toShare({
      email,
      role: existing.role,
      createdAt: existing.createdAt,
    });
  }

  // Never reclassify a token-bearing confirmation as a narrowing write!
  const widening =
    hasToken || isWideningShareChange(existing?.role ?? null, nextRole);
  const now = Date.now();
  const right = shareRightFrag(env, who, user.id, folder.spaceId);
  const sizeTarget = { folderId, spaceId: folder.spaceId };
  // Recheck outside-sharing eligibility inside BOTH widening and narrowing
  // guarded writes so an owner disabling outside sharing while a write is
  // in-flight blocks pending outside recipients atomically.
  const outsideOkFrag = isOutside
    ? q`(exists (select 1 from users ou where ou.email = ${email})
        or coalesce((select st.value from settings st where st.key = ${OUTSIDE_SHARING_KEY}), 'true') = 'true')`
    : q`1 = 1`;

  if (widening) {
    // 200-row cap check before previewing or committing a new share.
    if (!existing && !hasToken) {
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

    // Bind the exact previewed direct share row state ("none" or `${id}:${role}`)
    // into the confirmation token so a concurrent insert/update cannot slip past
    // an empty effective-access delta (e.g. when a higher role is already inherited).
    const priorRow = existing ? `${existing.id}:${existing.role}` : "none";
    const op: ConfirmOp = {
      action: "folder.share",
      actorId: user.id,
      itemId: folderId,
      sourceId: folder.spaceId,
      destinationId: folder.spaceId,
      granteeKind: "email",
      granteeId: email,
      role: nextRole,
      priorRow,
    };
    const effectFrag = folderShareEffectSql({
      env,
      folderId,
      spaceId: folder.spaceId,
      email,
      nextRole,
      now,
      plan: planOfMember(user) ?? scopedPlan(),
    });

    // Step 1: Preview (no confirmToken). Accepts every credential.
    if (!hasToken) {
      return storePreviewAndSign(env, op, effectFrag, now, sizeTarget);
    }

    // Step 2: Commit (requires browser session + valid confirmToken).
    requireInteractiveCommit(opts);
    const { tokenId, opHash } = await verifyConfirmToken(
      env,
      input.confirmToken as string,
      op,
      now,
    );

    const rowId = existing?.id ?? newId();
    const verify = verifyEffectStmts(
      env,
      tokenId,
      opHash,
      effectFrag,
      now,
      sizeTarget,
    );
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
      },
    );

    // Abort the entire D1 batch if the guarded INSERT/UPDATE matched 0 rows
    // (rolling back token consumption and revoke_outbox capture).
    const abortIfZeroChanges = prepFrag(
      env,
      q`insert into confirm_effects (token_id, principal, resource_kind, resource_id, before, after, created_at)
        select '__write_aborted', '__write_aborted', '__STALE__', '__write_aborted', '', '', ${now}
        where changes() = 0`,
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
                  and ${outsideOkFrag}
                  and ${right}`,
            ),
            prepFrag(
              env,
              q`update share_rows set role = ${nextRole}
                where id = ${existing.id} and role = ${existing.role}
                  and exists (select 1 from folders f where f.id = ${folderId} and f.deleted_at is null and f.kind = 'normal')
                  and ${outsideOkFrag}
                  and ${right}
                returning grantee_id as email, role, created_at as createdAt`,
            ),
            abortIfZeroChanges,
            shareAuditStmt,
          ]),
        );
        written = res[verify.length + 1]?.results[0];
      } else {
        // Guarded guest reactivation + audit inside the SAME D1 batch as the
        // grant insert, gated on the new row existing and a live grant holding.
        const reactivateWhere = q`email = ${email}
          and role = 'guest' and status = 'removed' and guest_lapsed = 1 and erase_claimed_at is null
          and exists (select 1 from share_rows sr where sr.id = ${rowId} and sr.resource_kind = 'folder' and sr.resource_id = ${folderId})
          and ${rawFrag(holdsLiveGrantRaw("users.email"))}`;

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
                and ${outsideOkFrag}
                and ${right}
              returning grantee_id as email, role, created_at as createdAt`,
          ),
          abortIfZeroChanges,
          shareAuditStmt,
          prepFrag(
            env,
            q`insert into audit_events (id, at, actor_kind, actor_id, action, target_type, target_id, space_id, detail)
              select lower(hex(randomblob(16))), ${now}, 'user', ${user.id}, 'user.status', 'user', id, null,
                '{"status":"active","cause":"share"}'
              from users where ${reactivateWhere}`,
          ),
          prepFrag(
            env,
            q`update users set status = 'active', guest_lapsed = 0, status_changed_at = ${now}
              where ${reactivateWhere}`,
          ),
        ]);
        written = res[verify.length]?.results[0];
      }
    } catch (e) {
      if (isFolderTooLargeError(e)) throw folderTooLarge();
      if (isPreviewStaleError(e)) {
        if (
          isOutside &&
          !(await stmt(env.DB, IS_USER).bind(email).first()) &&
          !(await outsideSharingOn(env))
        ) {
          throw outsideOffError();
        }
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
        throw previewStale();
      }
      throw e;
    }
    if (!written) throw previewStale();

    return toShare(written);
  }

  // Narrowing role change (tokenless editor->viewer or commenter->viewer):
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
    const effectParts = folderShareEffectSql({
      env,
      folderId,
      spaceId: folder.spaceId,
      email,
      nextRole,
      now,
      plan: planOfMember(user) ?? scopedPlan(),
    });
    const results = await runEffectParts(env, effectParts);
    return summarizeEffect(results, { confirmToken: null, expiresAt: null });
  }

  const [, updRes] = await withRevokeDrain(
    env,
    ctx,
    () =>
      env.DB.batch<{ email: string; role: string; createdAt: number }>([
        prepFrag(
          env,
          q`insert into revoke_outbox (id, kind, target_id, reason, created_at)
            select lower(hex(randomblob(16))), 'user', u.id, 'folder share narrowed', ${now}
            from users u where u.email = ${email}
              and exists (select 1 from share_rows sr where sr.id = ${existing.id} and sr.role = ${existing.role})
              and exists (select 1 from folders f where f.id = ${folderId} and f.deleted_at is null and f.kind = 'normal')
              and ${outsideOkFrag}
              and ${right}`,
        ),
        prepFrag(
          env,
          q`update share_rows set role = ${nextRole}
            where id = ${existing.id} and role = ${existing.role}
              and exists (select 1 from folders f where f.id = ${folderId} and f.deleted_at is null and f.kind = 'normal')
              and ${outsideOkFrag}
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
    { sync: true },
  );

  const written = updRes?.results[0];
  if (!written) {
    if (
      isOutside &&
      !(await stmt(env.DB, IS_USER).bind(email).first()) &&
      !(await outsideSharingOn(env))
    ) {
      throw outsideOffError();
    }
    throw previewStale();
  }
  return toShare(written);
}

/**
 * DELETE /api/v1/folders/:id/shares/:email — removes a direct folder share row.
 * Narrowing write: no token, no size bound, accepts every credential, allowed
 * under plan cap and suspension.
 * - Captures observed `(id, role)` and guards both `revoke_outbox` capture and
 *   `DELETE` with `WHERE id = ? AND role = ?` (aborting the entire batch with
 *   409 `preview_stale` if a concurrent write changed or replaced the row).
 * - Lapses an unshared guest atomically in the same D1 batch (audit, PAT
 *   deletion, status/epoch update, and retryable `guest_lapse` outbox entry
 *   for sockets + OAuth grant revocation via `withRevokeDrain`).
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

  const existing = await env.DB.prepare(
    `select id, role from share_rows
     where resource_kind = 'folder' and resource_id = ? and grantee_kind = 'email' and grantee_id = ?`,
  )
    .bind(folderId, email)
    .first<{ id: string; role: ShareRole }>();
  if (!existing) throw notFound();

  const now = Date.now();
  const outboxOperation = newId();
  const right = shareRightFrag(env, who, user.id, folder.spaceId);

  const lapsingWhere = q`users.email = ${email}
    and users.role = 'guest' and users.status = 'active' and users.invited_at is null
    and not exists (select 1 from share_rows sr where sr.id = ${existing.id})
    and not ${rawFrag(holdsLiveGrantRaw("users.email", { trashedPages: true }))}
    and not exists (select 1 from space_members sm where sm.user_id = users.id)`;

  try {
    await withRevokeDrain(
      env,
      ctx,
      () =>
        env.DB.batch<{ id: string }>([
          prepFrag(
            env,
            q`insert into revoke_outbox (id, kind, target_id, reason, created_at)
            select lower(hex(randomblob(16))), 'user', u.id, 'folder share revoked', ${now}
            from users u where u.email = ${email}
              and exists (select 1 from share_rows sr
                where sr.id = ${existing.id} and sr.role = ${existing.role}
                  and sr.resource_kind = 'folder' and sr.resource_id = ${folderId}
                  and sr.grantee_kind = 'email' and sr.grantee_id = ${email})
              and exists (select 1 from folders f where f.id = ${folderId} and f.deleted_at is null and f.kind = 'normal')
              and ${right}`,
          ),
          prepFrag(
            env,
            q`delete from share_rows
            where id = ${existing.id} and role = ${existing.role}
              and resource_kind = 'folder' and resource_id = ${folderId}
              and grantee_kind = 'email' and grantee_id = ${email}
              and exists (select 1 from folders f where f.id = ${folderId} and f.deleted_at is null and f.kind = 'normal')
              and ${right}
            returning id`,
          ),
          // Abort the entire batch if the CAS DELETE matched 0 rows (concurrent
          // role change or row replacement) so nothing is audited or lapsed.
          prepFrag(
            env,
            q`insert into confirm_effects (token_id, principal, resource_kind, resource_id, before, after, created_at)
            select '__unshare_cas', '__cas_failed', '__STALE__', '__cas_failed', '', '', ${now}
            where changes() = 0`,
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
            },
          ),
          // Atomic guest lapse: if zero live grants remain across pages and
          // folders, enqueue retryable `guest_lapse` (sockets + OAuth grants),
          // audit, delete PATs, and bump status/session_epoch in the same batch.
          prepFrag(
            env,
            q`insert into revoke_outbox (id, kind, target_id, reason, created_at)
            select lower(hex(cast(${outboxOperation}||g.id as blob))), 'user', g.id, ${GUEST_LAPSE_REASON}, ${now}
            from (select users.id as id from users where ${lapsingWhere}) g`,
          ),
          prepFrag(
            env,
            q`insert into audit_events (id, at, actor_kind, actor_id, action, target_type, target_id, space_id, detail)
            select lower(hex(randomblob(16))), ${now}, 'user', ${user.id}, 'user.status', 'user', users.id, null,
              json_object('status','removed','cause','last_share','grantCleanup',json_object('v',1,'entry',lower(hex(cast(${outboxOperation}||users.id as blob))),'target',users.id,'key','oauth:cutoff-demand:'||hex(cast(users.id as blob))||':'||hex(cast(json_object('v',1,'purpose','outbox','cutoff',json_object('id',users.id,'epoch',users.session_epoch+1,'status','removed','changed',cast(${now} as integer),'role',users.role,'erased',users.erased_at,'guestLapsed',1)) as blob)),'value',printf('%s',json_object('v',1,'purpose','outbox','cutoff',json_object('id',users.id,'epoch',users.session_epoch+1,'status','removed','changed',cast(${now} as integer),'role',users.role,'erased',users.erased_at,'guestLapsed',1)))))
            from users where ${lapsingWhere}`,
          ),
          prepFrag(
            env,
            q`delete from tokens where user_id in (select users.id from users where ${lapsingWhere})`,
          ),
          prepFrag(
            env,
            q`update users set status = 'removed', guest_lapsed = 1, status_changed_at = ${now},
              session_epoch = session_epoch + 1
            where ${lapsingWhere}`,
          ),
        ]),
      { sync: true },
    );
  } catch (e) {
    if (isPreviewStaleError(e)) throw previewStale();
    throw e;
  }
}
