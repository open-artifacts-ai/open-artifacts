import {
  type AccessChangePreview,
  type ArtifactSummary,
  IdSchema,
  type Member,
  type MoveArtifactFolderInput,
  MoveArtifactsFolderToolInputSchema,
  type MoveFolderInput,
  newId,
} from "@oa/shared";
import { z } from "zod";
import {
  type ArtifactRow,
  accessOf,
  type Caller,
  callerOf,
  capOfCaller,
  planOfMember,
  RANK_ROLE,
  roleRankQuery,
} from "../auth/authz.js";
import { isGuestRole, orgCan } from "../auth/policy.js";
import { isSealedKind, sealedKindRaw } from "../auth/sealed.js";
import { featuresOf, scopedPlan } from "../billing/features.js";
import type { Env } from "../env.js";
import { resolveMemoryAlwaysOnLimit } from "../flags/memory-limit.js";
import { ApiError } from "../http/errors.js";
import { withRevokeDrain } from "../runtime/revoke-outbox.js";
import { getSummary } from "../services/artifacts.js";
import { audit, credOf, userActor } from "../services/audit.js";
import { accessQuery, pageAccessRows } from "./authz-sql.js";
import {
  artifactMoveEffectSql,
  type ConfirmOp,
  countSubtreeSize,
  folderMoveEffectSql,
  folderTooLarge,
  isFolderTooLargeError,
  isPreviewStaleError,
  isStoredEffectFresh,
  previewStale,
  requireInteractiveCommit,
  storePreviewAndSign,
  verifyConfirmToken,
  verifyEffectStmts,
} from "./confirm-effect.js";
import { type FolderAccess, type FolderRow, folderLevel } from "./folders.js";
import {
  type FolderLifecycleRow,
  MAX_FOLDER_DEPTH,
} from "./folders-lifecycle.js";
import {
  alwaysOnOtherScope,
  alwaysOnReserveChars,
  alwaysOnScopeTotals,
  EFFECTIVE_ALWAYS_ON_SQL,
} from "./memory.js";

/**
 * #1499 slice 1, PR 4: Same-space folder move (`POST /api/v1/folders/:id/move`)
 * and same-space page-into-folder move (`POST /api/v1/artifacts/:id/folder`).
 *
 * Contract: docs/design/share-row.md "Who can do what with folders",
 * "Previews and confirmation", "The order of a move batch", "Size bounds",
 * "Revocation", "Invariants" and Leo's `same-space` pick (slice 1 moves stay
 * inside one space; cross-space folder moves come in slice 2).
 */

type Ctx = Pick<ExecutionContext, "waitUntil"> | undefined;

export type MovePreviewSnapshot = {
  spaceId: string;
  itemLabel: string;
  sourceId: string | null;
  sourcePath: string;
  destId: string | null;
  destPath: string;
  rootLabel: string | null;
};

export type MoveOpts = {
  /** Never perform a direct Memory move while preparing an approval. */
  assistantPreview?: boolean;
  interactive: boolean;
  /** Optional server-authored confirmation binding id to mark `confirmed` atomically inside the move batch. */
  confirmBindingId?: string;
  /** Receives the exact source/destination path snapshot bound into the Step 1 confirmToken. */
  onSnapshot?: (snapshot: MovePreviewSnapshot) => void;
};

const spacesOn = (env: Env): boolean => featuresOf(env).includes("spaces");
const notFound = () => new ApiError("not_found", "Not found");
const ownerOnly = () =>
  new ApiError(
    "folder_add_owner_only",
    "Only the owner of My Artifacts can move its folders",
  );
const needsShareRight = () =>
  new ApiError(
    "move_needs_share_right",
    "Moving into or out of a folder requires Manager authority in this space",
  );
const sealedRefusal = (what: string) =>
  new ApiError("sealed_folder", `A sealed folder ${what}`);
const parentInTrash = () =>
  new ApiError(
    "parent_in_trash",
    "The destination folder is in the trash. Restore it first.",
  );
const folderCycle = () =>
  new ApiError(
    "folder_cycle",
    "A folder cannot be moved into itself or one of its subfolders.",
  );
const tooDeep = () =>
  new ApiError(
    "folder_too_deep",
    `Folders can go ${MAX_FOLDER_DEPTH} levels deep.`,
  );
const nameTaken = () =>
  new ApiError(
    "folder_name_taken",
    "A folder with that name is already here. Pick another name.",
    { path: "name", reason: "taken" },
  );
const isUnique = (e: unknown): boolean =>
  /UNIQUE constraint failed/i.test(String((e as Error)?.message));

const COLS = `id, space_id as spaceId, parent_id as parentId, name, kind, depth,
  created_by as createdBy, created_at as createdAt, updated_at as updatedAt,
  deleted_at as deletedAt, deleted_via as deletedVia`;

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
 * Deterministic SQL fingerprint of a live folder's full ancestor chain
 * (root down to `folderId`: id, parent_id, hex-encoded name). Used in both
 * `ConfirmOp` and the atomic in-batch CAS check so renaming or reparenting
 * the destination (or any of its ancestors) invalidates the preview.
 */
function folderPathFingerprintFrag(folderId: string, spaceId: string): Frag {
  return q`coalesce((select group_concat(id || ':' || coalesce(parent_id, '') || ':' || hex(name), '/')
    from (select f.id, f.parent_id, f.name
          from folder_paths fp
          join folders f on f.id = fp.ancestor_id
          where fp.folder_id = ${folderId} and f.space_id = ${spaceId} and f.deleted_at is null
          order by fp.distance desc limit -1)), '')`;
}

async function folderPathFingerprint(
  env: Env,
  spaceId: string,
  folderId: string | null,
): Promise<string> {
  if (folderId === null) return "";
  // page-read-ok: destination ancestor chain fingerprint for an already-authorized mover
  const f = folderPathFingerprintFrag(folderId, spaceId);
  const row = await env.DB.prepare(`select ${f.sql} as fp`)
    .bind(...f.params)
    .first<{ fp: string }>();
  return row?.fp ?? "";
}

/**
 * Reads the top-level space label and shared space name bound into `ConfirmOp`
 * when either side of a move is the space root (`null`). Keeping the space
 * name inside the signed snapshot (and re-checking it in `casCond`) ensures a
 * concurrent space rename invalidates the preview instead of diverging from
 * the displayed breadcrumb.
 */
async function spaceRootSnapshot(
  env: Env,
  spaceId: string,
  personal: boolean,
  needsRoot: boolean,
): Promise<{ rootSpaceName: string; rootLabel: string | null }> {
  if (!needsRoot) return { rootSpaceName: "", rootLabel: null };
  if (personal) {
    return { rootSpaceName: "", rootLabel: "My Artifacts (top level)" };
  }
  // page-read-ok: shared space name snapshot for an already-authorized mover
  const sp = await env.DB.prepare(
    "select name from spaces where id = ? and kind = 'shared' and deleted_at is null",
  )
    .bind(spaceId)
    .first<{ name: string }>();
  if (!sp) throw notFound();
  return { rootSpaceName: sp.name, rootLabel: `${sp.name} (top level)` };
}

/**
 * In-SQL move authority recheck: active, non-restricted, non-capped-guest
 * caller who owns the personal space or holds Manager (rank 3) in the shared
 * space.
 */
function moveRightFrag(
  env: Env,
  who: Caller,
  userId: string,
  spaceId: string,
): Frag {
  const r = roleRankQuery(env, who, spaceId);
  const rank: Frag = { sql: r.sql, params: r.params };
  const actor = q`exists (select 1 from users au where au.id = ${userId} and au.status = 'active'
    and au.restricted_manual = 0 and au.restricted_sync = 0 and au.role <> 'guest')`;
  return q`(${actor} and ((exists (select 1 from spaces sp where sp.id = ${spaceId} and sp.kind = 'personal' and sp.deleted_at is null) and ${spaceId} = ${userId})
    or (exists (select 1 from spaces sp where sp.id = ${spaceId} and sp.kind = 'shared' and sp.deleted_at is null) and ${rank} >= 3)))`;
}

async function readFolderWithPlanLift(
  env: Env,
  who: Caller,
  user: Member,
  folderId: string,
  allowDeleted = false,
): Promise<FolderAccess | null> {
  let access = await folderLevel(env, who, folderId, { allowDeleted });
  if (!access && who.kind === "user" && who.cap === "plan") {
    const lifted = await folderLevel(env, { ...who, cap: null }, folderId, {
      allowDeleted,
    });
    if (lifted?.personal && lifted.folder.spaceId === user.id) access = lifted;
  }
  return access;
}

async function requireMoveAuthority(
  env: Env,
  who: Caller,
  user: Member,
  spaceId: string,
  personal: boolean,
): Promise<void> {
  const cap = capOfCaller(who);
  if (personal) {
    if (spaceId !== user.id) throw ownerOnly();
    // Under a plan lock, folder.file in My Artifacts is treated like the owner's own page edit.
    if (isGuestRole(user.role) || (cap !== null && cap !== "plan"))
      throw ownerOnly();
    return;
  }
  if (!spacesOn(env)) throw notFound();
  const r = roleRankQuery(env, who, spaceId);
  const row = await env.DB.prepare(`select ${r.sql} as rank`)
    .bind(...r.params)
    .first<{ rank: number }>();
  const rank = row?.rank ?? 0;
  const role = RANK_ROLE[rank] ?? null;
  const ok =
    rank >= 3 &&
    orgCan(user, "space.publish", { spaceRole: role, cap: cap ?? null });
  if (!ok) throw needsShareRight();
}

/**
 * POST /api/v1/folders/:id/move — move a folder to another parent folder (or
 * root `parentId: null`) within the SAME space.
 */
export async function moveFolder(
  env: Env,
  user: Member,
  folderId: string,
  input: MoveFolderInput,
  opts: MoveOpts,
  ctx?: Ctx,
): Promise<AccessChangePreview | FolderLifecycleRow> {
  const who = callerOf(user);
  const access = await readFolderWithPlanLift(env, who, user, folderId, false);
  if (!access) throw notFound();
  if (!access.personal && !spacesOn(env)) throw notFound();
  const folder = access.folder as FolderRow;
  if (folder.deletedAt !== null) throw notFound();

  await requireMoveAuthority(env, who, user, folder.spaceId, access.personal);
  if (isSealedKind(folder.kind)) throw sealedRefusal("cannot be moved");

  const destId = input.parentId;
  let destFolder: FolderRow | null = null;
  if (destId !== null) {
    const destAccess = await readFolderWithPlanLift(
      env,
      who,
      user,
      destId,
      true,
    );
    if (!destAccess) throw notFound();
    if (!destAccess.personal && !spacesOn(env)) throw notFound();
    destFolder = destAccess.folder as FolderRow;
    if (destFolder.spaceId !== folder.spaceId) {
      throw new ApiError(
        "bad_request",
        "Folders can only be moved within the same space",
        { path: "parentId", reason: "folder_space_mismatch" },
      );
    }
    if (isSealedKind(destFolder.kind)) throw sealedRefusal("takes nothing in");
    if (destFolder.deletedAt !== null) throw parentInTrash();
    if (destFolder.id === folder.id) throw folderCycle();
    const cyc = await env.DB.prepare(
      "select 1 as x from folder_paths where folder_id = ? and ancestor_id = ? limit 1",
    )
      .bind(destFolder.id, folder.id)
      .first();
    if (cyc) throw folderCycle();

    const heightRow = await env.DB.prepare(
      "select coalesce(max(distance), 0) as h from folder_paths where ancestor_id = ?",
    )
      .bind(folder.id)
      .first<{ h: number }>();
    const maxHeight = heightRow?.h ?? 0;
    if (destFolder.depth + 1 + maxHeight > MAX_FOLDER_DEPTH) throw tooDeep();
  }

  // No-op: already at this parent (a confirmToken issued for another source is stale).
  if (folder.parentId === destId) {
    if (input.confirmToken) throw previewStale();
    return folder as FolderLifecycleRow;
  }

  // Check sibling name collision at destination.
  const clash = await env.DB.prepare(
    `select 1 as x from folders
     where space_id = ? and coalesce(parent_id, '') = coalesce(?, '')
       and name = ? collate nocase and deleted_at is null and id <> ? limit 1`,
  )
    .bind(folder.spaceId, destId, folder.name, folder.id)
    .first();
  if (clash) throw nameTaken();

  // Size bound check (widening operation).
  const size = await countSubtreeSize(env, folder.id, folder.spaceId);
  if (size.overBound) throw folderTooLarge();

  const now = Date.now();
  const needsRoot = folder.parentId === null || destId === null;
  const [sourcePath, destPath, { rootSpaceName, rootLabel }] =
    await Promise.all([
      folderPathFingerprint(env, folder.spaceId, folder.parentId),
      folderPathFingerprint(env, folder.spaceId, destId),
      spaceRootSnapshot(env, folder.spaceId, access.personal, needsRoot),
    ]);
  const sizeTarget = { folderId: folder.id, spaceId: folder.spaceId };
  const op: ConfirmOp = {
    action: "folder.move",
    actorId: user.id,
    itemId: folder.id,
    sourceId: folder.parentId ?? "",
    destinationId: destId ?? "",
    itemName: folder.name,
    sourcePath,
    destPath,
    rootSpaceName,
  };
  const effectFrag = folderMoveEffectSql({
    env,
    ranges: size,
    folderId: folder.id,
    spaceId: folder.spaceId,
    oldParentId: folder.parentId,
    newParentId: destId,
    now,
    plan: planOfMember(user) ?? scopedPlan(),
  });

  // Step 1: Preview (no confirmToken). Accepts every credential.
  if (!input.confirmToken) {
    opts.onSnapshot?.({
      spaceId: folder.spaceId,
      itemLabel: folder.name,
      sourceId: folder.parentId,
      sourcePath,
      destId,
      destPath,
      rootLabel,
    });
    return storePreviewAndSign(env, op, effectFrag, now, sizeTarget);
  }

  // Step 2: Commit (browser session only + valid confirmToken).
  requireInteractiveCommit(opts);
  const { tokenId, opHash } = await verifyConfirmToken(
    env,
    input.confirmToken,
    op,
    now,
  );

  const right = moveRightFrag(env, who, user.id, folder.spaceId);
  const rootSpaceCond =
    !access.personal && needsRoot
      ? q`exists (select 1 from spaces sp where sp.id = ${folder.spaceId} and sp.kind = 'shared' and sp.deleted_at is null and sp.name = ${rootSpaceName})`
      : rawFrag("1 = 1");
  const sourcePathCond =
    folder.parentId === null
      ? rawFrag("1 = 1")
      : q`${folderPathFingerprintFrag(folder.parentId, folder.spaceId)} = ${sourcePath}`;
  const casCond =
    destId === null
      ? q`id = ${folder.id} and space_id = ${folder.spaceId} and parent_id is ${folder.parentId}
          and name = ${folder.name} and updated_at = ${folder.updatedAt}
          and deleted_at is null and kind = 'normal' and ${sourcePathCond} and ${rootSpaceCond} and ${right}`
      : q`id = ${folder.id} and space_id = ${folder.spaceId} and parent_id is ${folder.parentId}
          and name = ${folder.name} and updated_at = ${folder.updatedAt}
          and deleted_at is null and kind = 'normal' and ${sourcePathCond} and ${rootSpaceCond} and ${right}
          and exists (select 1 from folders p where p.id = ${destId} and p.space_id = ${folder.spaceId} and p.deleted_at is null and p.kind = 'normal')
          and ${folderPathFingerprintFrag(destId, folder.spaceId)} = ${destPath}
          and not exists (select 1 from folder_paths cyc where cyc.folder_id = ${destId} and cyc.ancestor_id = ${folder.id})
          and (select p.depth from folders p where p.id = ${destId}) + 1 + coalesce((select max(fp.distance) from folder_paths fp where fp.ancestor_id = ${folder.id}), 0) <= ${MAX_FOLDER_DEPTH}`;

  // Order of a move batch: 1. Verify (size bound + effect) -> 2. Capture ->
  // 3. Parent CAS (+ immediate abort on changes() = 0, rolling back the whole
  // batch so closure/depth/outbox/audit never execute on a failed CAS) ->
  // 4. Closure rewrite + depth update -> 5. Audit.
  const verify = verifyEffectStmts(
    env,
    tokenId,
    opHash,
    effectFrag,
    now,
    sizeTarget,
  );
  const moveAuditStmt = audit(
    env,
    "folder.move",
    { type: "folder", id: folder.id },
    userActor(user.id),
    {
      spaceId: folder.spaceId,
      detail: { fromParentId: folder.parentId, toParentId: destId },
    },
  );

  try {
    await withRevokeDrain(env, ctx, () =>
      env.DB.batch([
        ...verify,
        prepFrag(
          env,
          q`insert into revoke_outbox (id, kind, target_id, reason, created_at)
            select lower(hex(randomblob(16))), 'user', g.id, 'folder moved', ${now} from (
              select distinct u.id as id
              from folder_paths fp
              join share_rows sr on sr.resource_kind = 'folder'
                and sr.resource_id = fp.ancestor_id and sr.grantee_kind = 'email'
              join users u on u.email = sr.grantee_id
              where fp.folder_id = ${folder.id} and fp.distance > 0
                and exists (select 1 from folders where ${casCond})
            ) g`,
        ),
        prepFrag(
          env,
          q`update folders
            set parent_id = ${destId}, updated_at = ${now}
            where ${casCond}`,
        ),
        // Abort the entire batch if the parent CAS matched 0 rows (e.g.
        // concurrent move to the same or another parent) so closure, depth,
        // revoke_outbox and audit never commit.
        prepFrag(
          env,
          q`insert into confirm_effects (token_id, principal, resource_kind, resource_id, before, after, created_at)
            select ${tokenId}, '__move_cas', '__STALE__', '__move_cas', '', '', ${now}
            where changes() = 0`,
        ),
        prepFrag(
          env,
          q`delete from folder_paths
            where folder_id in (select folder_id from folder_paths where ancestor_id = ${folder.id})
              and ancestor_id in (select ancestor_id from folder_paths where folder_id = ${folder.id} and distance > 0)`,
        ),
        ...(destId !== null
          ? [
              prepFrag(
                env,
                q`insert into folder_paths (folder_id, ancestor_id, distance)
                  select sub.folder_id, anc.ancestor_id, sub.distance + anc.distance + 1
                  from folder_paths sub
                  cross join folder_paths anc
                  where sub.ancestor_id = ${folder.id}
                    and anc.folder_id = ${destId}`,
              ),
            ]
          : []),
        prepFrag(
          env,
          q`update folders
            set depth = (select count(*) from folder_paths fp where fp.folder_id = folders.id)
            where id in (select folder_id from folder_paths where ancestor_id = ${folder.id})`,
        ),
        ...(opts.confirmBindingId
          ? [
              env.DB.prepare(
                "update ask_effects set status = 'committed', decided_at=? where kind='folder_move' and id = ? and status = 'pending' and expires_at > ?",
              ).bind(now, opts.confirmBindingId, now),
              prepFrag(
                env,
                q`insert into confirm_effects (token_id, principal, resource_kind, resource_id, before, after, created_at)
                  select ${tokenId}, '__confirm_cas', '__STALE__', '__confirm_cas', '', '', ${now}
                  where changes() = 0`,
              ),
            ]
          : []),
        moveAuditStmt,
      ]),
    );
  } catch (e) {
    if (isFolderTooLargeError(e)) throw folderTooLarge();
    if (isPreviewStaleError(e)) throw previewStale();
    if (isUnique(e)) throw nameTaken();
    throw e;
  }

  // page-read-ok: not-page-data returns the updated folder row after the caller's own move
  const updated = await env.DB.prepare(
    `select ${COLS} from folders where id = ?`,
  )
    .bind(folder.id)
    .first<FolderLifecycleRow>();
  if (!updated) throw notFound();
  return updated;
}

/**
 * #4446 move rule: one Always-on budget per session (Global plus the one
 * project loaded with it), and a move keeps a rule Always-on. So a move of an
 * active Always-on rule is refused with `memory_full` when it would not fit the
 * workspace's effective limit next to the rules that load with it (into Global:
 * Global plus the largest project; into project P: Global plus P); nothing is
 * demoted by a move. A rule that is only Pending approval, or not Always-on,
 * moves freely: the budget is checked when the owner approves it.
 */
async function requireAlwaysOnRoom(
  env: Env,
  user: Member,
  artifactId: string,
  destId: string | null,
): Promise<void> {
  if (destId === null) return;
  const now = Date.now();
  // page-read-ok: own-rows the moved memory's own always-on state; reads no page words
  const mine = await env.DB.prepare(
    `select coalesce(mm.always_on_chars, 0) as chars
       from artifacts a
       join memory_meta mm on mm.artifact_id = a.id
      where a.id = ?1 and ${EFFECTIVE_ALWAYS_ON_SQL}
        and (mm.expires_at is null or mm.expires_at > ?2)`,
  )
    .bind(artifactId, now)
    .first<{ chars: number }>();
  if (!mine) return;
  const [totals, { limit }] = await Promise.all([
    alwaysOnScopeTotals(env, user.id, { excludeArtifactId: artifactId, now }),
    resolveMemoryAlwaysOnLimit(env, user),
  ]);
  // One budget per session: the rule must fit beside the scope that loads with
  // it (Global beside the largest project, a project beside Global).
  const dest =
    destId === totals.rootId
      ? totals.global
      : (totals.projects.get(destId) ?? { chars: 0, count: 0 });
  const reserve = alwaysOnReserveChars(alwaysOnOtherScope(totals, destId));
  const total = dest.chars + (dest.count > 0 ? 1 : 0) + mine.chars + reserve;
  if (total > limit) {
    throw new ApiError(
      "memory_full",
      `Moving this Always-on rule would put a session at ${total} of ${limit} Always-on characters (Global and one project load together). Trim a rule there, or remove this rule from Always-on, first.`,
      { totalChars: total, limit },
    );
  }
}

/**
 * POST /api/v1/artifacts/:id/folder — move a live page into or out of a folder
 * within its SAME space (with preview & confirmation).
 */
export async function moveArtifactFolder(
  env: Env,
  user: Member,
  artifactId: string,
  input: MoveArtifactFolderInput,
  opts: MoveOpts,
  ctx?: Ctx,
): Promise<AccessChangePreview | ArtifactSummary> {
  const who = callerOf(user);
  // Read the page's access; under a plan lock, personal owner can still file
  // their own pages (docs/design/share-row.md "No plan gate in My Artifacts").
  let access = accessOf(who, await accessQuery(env, who, artifactId), {
    allowDeleted: false,
  });
  if (!access && who.kind === "user" && who.cap === "plan") {
    const lifted = accessOf(
      { ...who, cap: null },
      await accessQuery(env, { ...who, cap: null }, artifactId),
      { allowDeleted: false },
    );
    if (lifted?.personal && lifted.artifact.spaceId === user.id)
      access = lifted;
  }
  if (!access) throw notFound();
  if (!access.personal && !spacesOn(env)) throw notFound();
  const artifact = access.artifact;
  if (artifact.deletedAt !== null) throw notFound();
  const spaceId = artifact.spaceId;
  if (!spaceId) throw notFound();

  await requireMoveAuthority(env, who, user, spaceId, access.personal);

  // Check if the page currently sits in a sealed folder.
  let sourceSealed = false;
  if (artifact.folderId) {
    const cur = await env.DB.prepare("select kind from folders where id = ?")
      .bind(artifact.folderId)
      .first<{ kind: string }>();
    if (cur && isSealedKind(cur.kind)) sourceSealed = true;
  }

  const destId = input.folderId;
  let destSealed = false;
  if (destId !== null) {
    const destAccess = await readFolderWithPlanLift(
      env,
      who,
      user,
      destId,
      true,
    );
    if (!destAccess) throw notFound();
    if (!destAccess.personal && !spacesOn(env)) throw notFound();
    const destFolder = destAccess.folder as FolderRow;
    if (destFolder.spaceId !== spaceId) {
      throw new ApiError("bad_request", "That folder is in another space", {
        path: "folderId",
        reason: "folder_space_mismatch",
      });
    }
    if (isSealedKind(destFolder.kind)) {
      destSealed = true;
    }
    if (!destSealed && sourceSealed)
      throw sealedRefusal("page cannot be moved");
    if (destSealed && !sourceSealed) throw sealedRefusal("takes nothing in");
    if (destFolder.deletedAt !== null) throw parentInTrash();
  } else if (sourceSealed) {
    throw sealedRefusal("page cannot be moved");
  }

  // Owner memory-internal move: both source and dest are sealed folders in the
  // caller's own personal space. Skip the preview/confirm flow — no visibility
  // change is possible (sealed folders have no shares).
  const isMemoryMove =
    sourceSealed && destSealed && access.personal && spaceId === user.id;
  if (sourceSealed && !isMemoryMove)
    throw sealedRefusal("page cannot be moved");
  if (destSealed && !isMemoryMove) throw sealedRefusal("takes nothing in");

  // No-op: already in this folder (a confirmToken issued for another source is stale).
  if ((artifact.folderId ?? null) === destId) {
    if (input.confirmToken) throw previewStale();
    return getSummary(env, who, artifactId);
  }

  if (isMemoryMove) {
    if (opts.assistantPreview || opts.confirmBindingId)
      throw sealedRefusal("page cannot be moved");
    const oldFolderId = artifact.folderId ?? null;
    await requireAlwaysOnRoom(env, user, artifactId, destId);
    const result = await env.DB.prepare(
      `update artifacts set folder_id = ?1, deleted_via = null
         where id = ?2 and space_id = ?3 and deleted_at is null
           and folder_id is ?4
           and exists (select 1 from folders sf where sf.id = ?4 and ${sealedKindRaw("sf")} and sf.space_id = ?3)
           and exists (select 1 from folders df where df.id = ?1 and ${sealedKindRaw("df")} and df.space_id = ?3 and df.deleted_at is null)`,
    )
      .bind(destId, artifactId, spaceId, oldFolderId)
      .run();
    if (!result.meta.changes) throw previewStale();
    await env.DB.batch([
      // #4446: Always-on and any pending Always-on proposal are properties of the
      // memory, not of its folder, so a move (Global to project, project to
      // Global, project to project) leaves both untouched. A project's rules
      // load only in that project's sessions (see memoryInstructions).
      audit(
        env,
        "artifact.move",
        { type: "artifact", id: artifactId },
        userActor(user.id),
        {
          spaceId,
          detail: { fromFolderId: oldFolderId, toFolderId: destId },
        },
      ),
    ]);
    return getSummary(env, who, artifactId);
  }

  const now = Date.now();
  const oldFolderId = artifact.folderId ?? null;
  const needsRoot = oldFolderId === null || destId === null;
  const [sourcePath, destPath, { rootSpaceName, rootLabel }] =
    await Promise.all([
      folderPathFingerprint(env, spaceId, oldFolderId),
      folderPathFingerprint(env, spaceId, destId),
      spaceRootSnapshot(env, spaceId, access.personal, needsRoot),
    ]);
  const op: ConfirmOp = {
    action: "artifact.move_folder",
    actorId: user.id,
    itemId: artifactId,
    sourceId: oldFolderId ?? "",
    destinationId: destId ?? "",
    itemVersion: artifact.currentVersion,
    itemTitle: artifact.title,
    sourcePath,
    destPath,
    rootSpaceName,
  };
  const effectFrag = artifactMoveEffectSql({
    env,
    artifactId,
    spaceId,
    oldFolderId,
    newFolderId: destId,
    now,
    plan: planOfMember(user) ?? scopedPlan(),
  });

  // Step 1: Preview (no confirmToken). Accepts every credential.
  if (!input.confirmToken) {
    opts.onSnapshot?.({
      spaceId,
      itemLabel: artifact.title,
      sourceId: oldFolderId,
      sourcePath,
      destId,
      destPath,
      rootLabel,
    });
    return storePreviewAndSign(env, op, effectFrag, now);
  }

  // Step 2: Commit (browser session only + valid confirmToken).
  requireInteractiveCommit(opts);
  const { tokenId, opHash } = await verifyConfirmToken(
    env,
    input.confirmToken,
    op,
    now,
  );

  const right = moveRightFrag(env, who, user.id, spaceId);
  const rootSpaceCond =
    !access.personal && needsRoot
      ? q`exists (select 1 from spaces sp where sp.id = ${spaceId} and sp.kind = 'shared' and sp.deleted_at is null and sp.name = ${rootSpaceName})`
      : rawFrag("1 = 1");
  const sourcePathCond =
    oldFolderId === null
      ? rawFrag("1 = 1")
      : q`${folderPathFingerprintFrag(oldFolderId, spaceId)} = ${sourcePath}`;
  const casCond =
    destId === null
      ? q`id = ${artifactId} and space_id = ${spaceId} and deleted_at is null
          and folder_id is ${oldFolderId}
          and current_version = ${artifact.currentVersion} and title = ${artifact.title}
          and (folder_id is null or exists (select 1 from folders sf where sf.id = artifacts.folder_id and sf.kind = 'normal'))
          and ${sourcePathCond}
          and ${rootSpaceCond}
          and ${right}`
      : q`id = ${artifactId} and space_id = ${spaceId} and deleted_at is null
          and folder_id is ${oldFolderId}
          and current_version = ${artifact.currentVersion} and title = ${artifact.title}
          and (folder_id is null or exists (select 1 from folders sf where sf.id = artifacts.folder_id and sf.kind = 'normal'))
          and ${sourcePathCond}
          and ${rootSpaceCond}
          and exists (select 1 from folders df where df.id = ${destId} and df.space_id = ${spaceId} and df.deleted_at is null and df.kind = 'normal')
          and ${folderPathFingerprintFrag(destId, spaceId)} = ${destPath}
          and ${right}`;

  // Order of a move batch: 1. Verify -> 2. Capture -> 3. Mutate (+ CAS abort) -> Audit.
  const verify = verifyEffectStmts(env, tokenId, opHash, effectFrag, now);

  try {
    await withRevokeDrain(env, ctx, () =>
      env.DB.batch([
        ...verify,
        prepFrag(
          env,
          q`insert into revoke_outbox (id, kind, target_id, reason, created_at)
            select lower(hex(randomblob(16))), 'user', g.id, 'artifact moved', ${now} from (
              select distinct u.id as id
              from artifacts a
              join folder_paths fp on fp.folder_id = a.folder_id
              join share_rows sr on sr.resource_kind = 'folder'
                and sr.resource_id = fp.ancestor_id and sr.grantee_kind = 'email'
              join users u on u.email = sr.grantee_id
              where a.id = ${artifactId} and a.folder_id is not null
                and exists (select 1 from artifacts where ${casCond})
            ) g`,
        ),
        prepFrag(
          env,
          q`update artifacts
            set folder_id = ${destId}, deleted_via = null
            where ${casCond}`,
        ),
        prepFrag(
          env,
          q`insert into confirm_effects (token_id, principal, resource_kind, resource_id, before, after, created_at)
            select ${tokenId}, '__move_cas', '__STALE__', '__move_cas', '', '', ${now}
            where changes() = 0`,
        ),
        ...(opts.confirmBindingId
          ? [
              env.DB.prepare(
                "update ask_effects set status = 'committed', decided_at=? where kind='folder_move' and id = ? and status = 'pending' and expires_at > ?",
              ).bind(now, opts.confirmBindingId, now),
              prepFrag(
                env,
                q`insert into confirm_effects (token_id, principal, resource_kind, resource_id, before, after, created_at)
                  select ${tokenId}, '__confirm_cas', '__STALE__', '__confirm_cas', '', '', ${now}
                  where changes() = 0`,
              ),
            ]
          : []),
        audit(
          env,
          "artifact.move",
          { type: "artifact", id: artifactId },
          userActor(user.id),
          {
            spaceId,
            detail: { fromFolderId: oldFolderId, toFolderId: destId },
          },
        ),
      ]),
    );
  } catch (e) {
    if (isPreviewStaleError(e)) throw previewStale();
    throw e;
  }

  // #5718: refresh folder entity tag on move (zero DB queries when knowledge.graph is off).
  {
    const { maybeIndexArtifactGraph } = await import(
      "../services/knowledge-graph.js"
    );
    await maybeIndexArtifactGraph(env, artifactId);
  }

  return getSummary(env, who, artifactId);
}

/**
 * Read-only preflight check used before marking an Ask confirmation card as
 * answered: verifies authority, target validity, token signature/opHash/TTL,
 * size bounds, and two-way EXCEPT effect freshness against `confirm_effects`.
 * Step 2 (`moveArtifactFolder` / `moveFolder`) still performs the full atomic
 * in-batch EXCEPT check on commit so concurrent races can never silently widen.
 */
export async function verifyMovePreviewFresh(
  env: Env,
  user: Member,
  action: "artifact.move_folder" | "folder.move",
  itemId: string,
  destId: string | null,
  confirmToken: string,
  now: number = Date.now(),
): Promise<void> {
  const who = callerOf(user);
  if (action === "artifact.move_folder") {
    let access = accessOf(who, await accessQuery(env, who, itemId), {
      allowDeleted: false,
    });
    if (!access && who.kind === "user" && who.cap === "plan") {
      const lifted = accessOf(
        { ...who, cap: null },
        await accessQuery(env, { ...who, cap: null }, itemId),
        { allowDeleted: false },
      );
      if (lifted?.personal && lifted.artifact.spaceId === user.id)
        access = lifted;
    }
    if (!access) throw notFound();
    if (!access.personal && !spacesOn(env)) throw notFound();
    const artifact = access.artifact;
    if (artifact.deletedAt !== null) throw notFound();
    const spaceId = artifact.spaceId;
    if (!spaceId) throw notFound();
    await requireMoveAuthority(env, who, user, spaceId, access.personal);
    if (artifact.folderId) {
      const cur = await env.DB.prepare("select kind from folders where id = ?")
        .bind(artifact.folderId)
        .first<{ kind: string }>();
      if (cur && isSealedKind(cur.kind))
        throw sealedRefusal("page cannot be moved");
    }
    if (destId !== null) {
      const destAccess = await readFolderWithPlanLift(
        env,
        who,
        user,
        destId,
        true,
      );
      if (!destAccess) throw notFound();
      if (!destAccess.personal && !spacesOn(env)) throw notFound();
      const destFolder = destAccess.folder as FolderRow;
      if (destFolder.spaceId !== spaceId) {
        throw new ApiError("bad_request", "That folder is in another space", {
          path: "folderId",
          reason: "folder_space_mismatch",
        });
      }
      if (isSealedKind(destFolder.kind))
        throw sealedRefusal("takes nothing in");
      if (destFolder.deletedAt !== null) throw parentInTrash();
    }
    const oldFolderId = artifact.folderId ?? null;
    const needsRoot = oldFolderId === null || destId === null;
    const [sourcePath, destPath, { rootSpaceName }] = await Promise.all([
      folderPathFingerprint(env, spaceId, oldFolderId),
      folderPathFingerprint(env, spaceId, destId),
      spaceRootSnapshot(env, spaceId, access.personal, needsRoot),
    ]);
    const op: ConfirmOp = {
      action: "artifact.move_folder",
      actorId: user.id,
      itemId,
      sourceId: oldFolderId ?? "",
      destinationId: destId ?? "",
      itemVersion: artifact.currentVersion,
      itemTitle: artifact.title,
      sourcePath,
      destPath,
      rootSpaceName,
    };
    const { tokenId, opHash } = await verifyConfirmToken(
      env,
      confirmToken,
      op,
      now,
    );
    const effectFrag = artifactMoveEffectSql({
      env,
      artifactId: itemId,
      spaceId,
      oldFolderId: artifact.folderId ?? null,
      newFolderId: destId,
      now,
      plan: planOfMember(user) ?? scopedPlan(),
    });
    const fresh = await isStoredEffectFresh(
      env,
      tokenId,
      opHash,
      effectFrag,
      now,
    );
    if (!fresh) throw previewStale();
    return;
  }

  const access = await readFolderWithPlanLift(env, who, user, itemId, false);
  if (!access) throw notFound();
  if (!access.personal && !spacesOn(env)) throw notFound();
  const folder = access.folder as FolderRow;
  if (folder.deletedAt !== null) throw notFound();
  await requireMoveAuthority(env, who, user, folder.spaceId, access.personal);
  if (isSealedKind(folder.kind)) throw sealedRefusal("cannot be moved");

  if (destId !== null) {
    const destAccess = await readFolderWithPlanLift(
      env,
      who,
      user,
      destId,
      true,
    );
    if (!destAccess) throw notFound();
    if (!destAccess.personal && !spacesOn(env)) throw notFound();
    const destFolder = destAccess.folder as FolderRow;
    if (destFolder.spaceId !== folder.spaceId) {
      throw new ApiError(
        "bad_request",
        "Folders can only be moved within the same space",
        { path: "parentId", reason: "folder_space_mismatch" },
      );
    }
    if (isSealedKind(destFolder.kind)) throw sealedRefusal("takes nothing in");
    if (destFolder.deletedAt !== null) throw parentInTrash();
    if (destFolder.id === folder.id) throw folderCycle();
    const cyc = await env.DB.prepare(
      "select 1 as x from folder_paths where folder_id = ? and ancestor_id = ? limit 1",
    )
      .bind(destFolder.id, folder.id)
      .first();
    if (cyc) throw folderCycle();
    const heightRow = await env.DB.prepare(
      "select coalesce(max(distance), 0) as h from folder_paths where ancestor_id = ?",
    )
      .bind(folder.id)
      .first<{ h: number }>();
    const maxHeight = heightRow?.h ?? 0;
    if (destFolder.depth + 1 + maxHeight > MAX_FOLDER_DEPTH) throw tooDeep();
  }

  const clash = await env.DB.prepare(
    `select 1 as x from folders
     where space_id = ? and coalesce(parent_id, '') = coalesce(?, '')
       and name = ? collate nocase and deleted_at is null and id <> ? limit 1`,
  )
    .bind(folder.spaceId, destId, folder.name, folder.id)
    .first();
  if (clash) throw nameTaken();

  const size = await countSubtreeSize(env, folder.id, folder.spaceId);
  if (size.overBound) throw folderTooLarge();

  const needsRoot = folder.parentId === null || destId === null;
  const [sourcePath, destPath, { rootSpaceName }] = await Promise.all([
    folderPathFingerprint(env, folder.spaceId, folder.parentId),
    folderPathFingerprint(env, folder.spaceId, destId),
    spaceRootSnapshot(env, folder.spaceId, access.personal, needsRoot),
  ]);
  const op: ConfirmOp = {
    action: "folder.move",
    actorId: user.id,
    itemId: folder.id,
    sourceId: folder.parentId ?? "",
    destinationId: destId ?? "",
    itemName: folder.name,
    sourcePath,
    destPath,
    rootSpaceName,
  };
  const { tokenId, opHash } = await verifyConfirmToken(
    env,
    confirmToken,
    op,
    now,
  );
  const effectFrag = folderMoveEffectSql({
    env,
    ranges: size,
    folderId: folder.id,
    spaceId: folder.spaceId,
    oldParentId: folder.parentId,
    newParentId: destId,
    now,
    plan: planOfMember(user) ?? scopedPlan(),
  });
  const fresh = await isStoredEffectFresh(
    env,
    tokenId,
    opHash,
    effectFrag,
    now,
  );
  if (!fresh) throw previewStale();
}

// #4771. The signed snapshot stays in ask_effects. A page may drop out of
// the approved set, but a different page or source can never take its place.
export const bulkMoveSchema = MoveArtifactsFolderToolInputSchema.pick({
  ids: true,
  folderId: true,
}).extend({
  spaceId: IdSchema,
  destPath: z.string(),
  rootSpaceName: z.string(),
  pages: z
    .array(
      z.object({
        id: IdSchema,
        folderId: IdSchema.nullable(),
        title: z.string(),
        version: z.number().int().nonnegative(),
      }),
    )
    .max(500),
});
type BulkMove = z.infer<typeof bulkMoveSchema>;
const bulkOp = (actorId: string, snapshot: BulkMove): ConfirmOp => ({
  action: "artifact.bulk_move_folder",
  actorId,
  snapshot: JSON.stringify(snapshot),
});

// Leave room for the caller, share and space-policy parameters (80 total).
function moveChunks<T>(items: T[]) {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += 50)
    chunks.push(items.slice(i, i + 50));
  return chunks;
}

async function bulkPages(
  env: Env,
  user: Member,
  ids: string[],
  expectedSpace?: string,
) {
  const who = callerOf(user);
  const pages = new Map<string, ArtifactRow>();
  let spaceId = expectedSpace;
  let personal: boolean | undefined;
  for (const chunk of moveChunks(ids)) {
    const rows = await pageAccessRows(env, who, chunk);
    for (const row of rows) {
      if (row.a.deletedAt !== null) continue;
      let access = accessOf(who, [row], {});
      if (
        !access &&
        who.kind === "user" &&
        who.cap === "plan" &&
        row.a.spaceId === user.id &&
        row.kind === "personal"
      )
        access = accessOf({ ...who, cap: null }, [row], {});
      if (!access || !row.a.spaceId) throw notFound();
      if (access.sealed) throw sealedRefusal("page cannot be moved");
      spaceId ??= row.a.spaceId;
      personal ??= access.personal;
      if (row.a.spaceId !== spaceId)
        throw new ApiError(
          "bad_request",
          "All pages must be in the same space.",
        );
      pages.set(row.a.id, row.a);
    }
  }
  if (!spaceId) throw notFound();
  await requireMoveAuthority(
    env,
    who,
    user,
    spaceId,
    personal ?? spaceId === user.id,
  );
  return { spaceId, pages };
}

async function bulkDestination(
  env: Env,
  user: Member,
  spaceId: string,
  folderId: string | null,
) {
  if (folderId !== null) {
    const access = await readFolderWithPlanLift(
      env,
      callerOf(user),
      user,
      folderId,
      true,
    );
    if (!access) throw notFound();
    if (access.folder.spaceId !== spaceId)
      throw new ApiError("bad_request", "That folder is in another space", {
        path: "folderId",
        reason: "folder_space_mismatch",
      });
    if (isSealedKind(access.folder.kind))
      throw sealedRefusal("takes nothing in");
    if (access.folder.deletedAt !== null) throw parentInTrash();
  }
  const destPath = await folderPathFingerprint(env, spaceId, folderId);
  const { rootSpaceName, rootLabel } = await spaceRootSnapshot(
    env,
    spaceId,
    spaceId === user.id,
    folderId === null,
  );
  return { destPath, rootSpaceName, rootLabel };
}

export async function previewBulkFolderMove(
  env: Env,
  user: Member,
  input: { ids: string[]; folderId: string | null },
) {
  const ids = [...new Set(input.ids)];
  const { folderId } = input;
  const { spaceId, pages: byId } = await bulkPages(env, user, ids);
  const ordered = ids.map((id) => {
    const page = byId.get(id);
    if (!page) throw notFound();
    return page;
  });
  const { destPath, rootSpaceName, rootLabel } = await bulkDestination(
    env,
    user,
    spaceId,
    folderId,
  );
  const pages = ordered
    .filter((p) => p.folderId !== folderId)
    .map((p) => ({
      id: p.id,
      folderId: p.folderId,
      title: p.title,
      version: p.currentVersion,
    }));
  const snapshot = bulkMoveSchema.parse({
    ids,
    folderId,
    spaceId,
    destPath,
    rootSpaceName,
    pages,
  });
  const now = Date.now();
  const preview = await storePreviewAndSign(
    env,
    bulkOp(user.id, snapshot),
    artifactMoveEffectSql({
      env,
      pages,
      spaceId,
      newFolderId: folderId,
      now,
      plan: planOfMember(user) ?? scopedPlan(),
    }),
    now,
  );
  return {
    snapshot,
    preview,
    rootLabel,
    host: ordered.find((p) => p.comments === 1)?.id,
    titles: ordered.slice(0, 4).map((p) => p.title),
  };
}

export async function commitBulkFolderMove(
  env: Env,
  user: Member,
  snapshot: BulkMove,
  confirmToken: string,
  effectId: string,
  ctx?: Ctx,
) {
  requireInteractiveCommit({ interactive: true });
  const { ids, folderId, spaceId, destPath, rootSpaceName } = snapshot;
  const { pages: live } = await bulkPages(env, user, ids, spaceId);
  const dest = await bulkDestination(env, user, spaceId, folderId);
  if (dest.destPath !== destPath || dest.rootSpaceName !== rootSpaceName)
    throw previewStale();
  const now = Date.now();
  const { tokenId, opHash } = await verifyConfirmToken(
    env,
    confirmToken,
    bulkOp(user.id, snapshot),
    now,
  );
  const pages = snapshot.pages.filter((p) => {
    const row = live.get(p.id);
    if (!row || row.folderId === folderId) return false;
    if (
      row.folderId !== p.folderId ||
      row.title !== p.title ||
      row.currentVersion !== p.version
    )
      throw previewStale();
    return true;
  });
  const result = {
    movedCount: pages.length,
    skippedCount: ids.length - pages.length,
  };
  const parts = artifactMoveEffectSql({
    env,
    pages,
    spaceId,
    newFolderId: folderId,
    now,
    plan: planOfMember(user) ?? scopedPlan(),
  });
  const right = moveRightFrag(env, callerOf(user), user.id, spaceId);
  const target =
    folderId === null
      ? spaceId === user.id
        ? rawFrag("1")
        : q`exists(select 1 from spaces where id=${spaceId} and name=${rootSpaceName} and deleted_at is null)`
      : q`exists(select 1 from folders where id=${folderId} and space_id=${spaceId} and kind='normal' and deleted_at is null)
      and ${folderPathFingerprintFrag(folderId, spaceId)}=${destPath}`;
  // Fail the whole D1 transaction on stale access, a lost decision race or
  // a changed page, including a change in the very last chunk.
  const requireChanges = (count: number) =>
    env.DB.prepare(
      `insert into confirm_effects (token_id,principal,resource_kind,resource_id,before,after,created_at)
     select ?, '__bulk_cas','__STALE__','__bulk_cas','','',? where changes() <> ?`,
    ).bind(tokenId, now, count);
  const eligible = JSON.stringify(pages.map((p) => p.id));
  const cred = credOf(userActor(user.id));
  const statements = [
    // Filter the saved preview to the surviving pages before the two-way
    // EXCEPT check. Delivery keys are memberId/artifactId.
    env.DB.prepare(`delete from confirm_effects where token_id=? and resource_kind in ('artifact','delivery')
      and (case when resource_kind='artifact' then resource_id else substr(resource_id,instr(resource_id,'/')+1) end)
      not in (select value from json_each(?))`).bind(tokenId, eligible),
    ...verifyEffectStmts(env, tokenId, opHash, parts, now),
    prepFrag(
      env,
      q`update ask_effects set status='committed',decided_at=${now},
        result_json=json_object('optionId',confirm_option_id,'result',json_object('move',json(${JSON.stringify(result)})))
      where id=${effectId} and kind='bulk_folder_move' and actor_id=${user.id}
        and status='pending' and expires_at>${now} and ${right} and ${target}`,
    ),
    requireChanges(1),
    env.DB.prepare(`insert into revoke_outbox (id,kind,target_id,reason,created_at)
      select lower(hex(randomblob(16))),'user',g.id,'artifact moved',? from (
        select distinct u.id from artifacts a join folder_paths fp on fp.folder_id=a.folder_id
        join share_rows sr on sr.resource_kind='folder' and sr.resource_id=fp.ancestor_id and sr.grantee_kind='email'
        join users u on u.email=sr.grantee_id where a.id in (select value from json_each(?))
      ) g`).bind(now, eligible),
    ...moveChunks(pages).flatMap((chunk) => {
      const rows = JSON.stringify(
        chunk.map((p) => ({ ...p, auditId: newId() })),
      );
      return [
        env.DB.prepare(`update artifacts set folder_id=?, deleted_via=null from json_each(?) j
        where artifacts.id=json_extract(j.value,'$.id') and artifacts.space_id=? and artifacts.deleted_at is null
        and artifacts.current_version=json_extract(j.value,'$.version') and artifacts.title=json_extract(j.value,'$.title')
        and artifacts.folder_id is json_extract(j.value,'$.folderId')
        and (artifacts.folder_id is null or exists(select 1 from folders f where f.id=artifacts.folder_id
          and f.space_id=artifacts.space_id and f.kind='normal' and f.deleted_at is null))`).bind(
          folderId,
          rows,
          spaceId,
        ),
        requireChanges(chunk.length),
        env.DB.prepare(`insert into audit_events
        (id,at,actor_kind,actor_id,actor_cred_kind,actor_cred_id,action,target_type,target_id,space_id,detail)
        select json_extract(value,'$.auditId'),?,'user',?,?,?,'artifact.move','artifact',json_extract(value,'$.id'),?,
          json_object('fromFolderId',json_extract(value,'$.folderId'),'toFolderId',?) from json_each(?)`).bind(
          now,
          user.id,
          cred?.kind ?? null,
          cred?.id ?? null,
          spaceId,
          folderId,
          rows,
        ),
      ];
    }),
  ];
  try {
    await withRevokeDrain(env, ctx, () => env.DB.batch(statements));
  } catch (e) {
    if (isPreviewStaleError(e)) throw previewStale();
    throw e;
  }
  return result;
}
