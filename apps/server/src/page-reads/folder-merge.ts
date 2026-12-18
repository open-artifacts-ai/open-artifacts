import type { AccessChangePreview, Member, MergeFolderInput } from "@oa/shared";
import {
  type Caller,
  callerOf,
  capOfCaller,
  planOfMember,
  RANK_ROLE,
  roleRankQuery,
} from "../auth/authz.js";
import { authConfig } from "../auth/config.js";
import { deriveKey } from "../auth/keys.js";
import { orgCan } from "../auth/policy.js";
import { isSealedKind } from "../auth/sealed.js";
import { featuresOf, scopedPlan } from "../billing/features.js";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import { withRevokeDrain } from "../runtime/revoke-outbox.js";
import { audit, userActor } from "../services/audit.js";
import {
  b64urlDecode,
  b64urlEncode,
  hmacSign,
  hmacVerify,
} from "../util/crypto.js";
import {
  type ConfirmOp,
  countSubtreeSize,
  folderMergeEffectSql,
  folderTooLarge,
  isFolderTooLargeError,
  isPreviewStaleError,
  MERGE_BOUNDS,
  previewStale,
  requireInteractiveCommit,
  storePreviewAndSign,
  verifyConfirmToken,
  verifyEffectStmts,
} from "./confirm-effect.js";
import { type FolderAccess, type FolderRow, folderLevel } from "./folders.js";
import {
  type FolderLifecycleRow,
  guestLapseStmts,
  MAX_FOLDER_DEPTH,
} from "./folders-lifecycle.js";

/**
 * #1499 Slice 2A: Same-space normal-folder merge (`POST /api/v1/folders/:id/merge`)
 * and bounded signed Undo (`POST /api/v1/folders/merge/undo`).
 *
 * Strictly refuses sealed folders on both source and target, enforces full
 * access-change preview + confirmation (`confirm-effect.ts`), and returns a
 * bounded HMAC-signed undo token so an accidental merge can be cleanly undone.
 */

type Ctx = Pick<ExecutionContext, "waitUntil"> | undefined;

/** Maximum items (artifacts + direct subfolders) captured in an undo token. */
export const MERGE_UNDO_MAX_ITEMS = 200;
/** Lifetime of a merge undo token (5 minutes). */
export const MERGE_UNDO_TTL_MS = 5 * 60_000;

const UNDO_PURPOSE = "oa:folder-merge-undo";

const spacesOn = (env: Env): boolean => featuresOf(env).includes("spaces");
const notFound = () => new ApiError("not_found", "Not found");
const ownerOnly = () =>
  new ApiError(
    "folder_add_owner_only",
    "Only the owner of My Artifacts can merge its folders",
  );
const needsShareRight = () =>
  new ApiError(
    "move_needs_share_right",
    "Merging folders requires Manager authority in this space",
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
    "A folder cannot be merged into itself or one of its subfolders.",
  );
const tooDeep = () =>
  new ApiError(
    "folder_too_deep",
    `Folders can go ${MAX_FOLDER_DEPTH} levels deep.`,
  );
const nameTaken = () =>
  new ApiError(
    "folder_name_taken",
    "A folder with that name is already in the destination folder.",
    { path: "name", reason: "taken" },
  );
const conflict = (msg = "This merge can no longer be undone.") =>
  new ApiError("conflict", msg);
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

function mergeRightFrag(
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

async function requireMergeAuthority(
  env: Env,
  who: Caller,
  user: Member,
  spaceId: string,
  personal: boolean,
): Promise<void> {
  const cap = capOfCaller(who);
  if (personal) {
    if (spaceId !== user.id) throw ownerOnly();
    if (cap !== null && cap !== "plan") throw ownerOnly();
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

type UndoPayload = {
  v: 1;
  actorId: string;
  spaceId: string;
  sourceId: string;
  targetId: string;
  mergedAt: number;
  artifactIds: string[];
  subfolderIds: string[];
  exp: number;
};

async function signUndoToken(env: Env, payload: UndoPayload): Promise<string> {
  const key = await deriveKey(env, UNDO_PURPOSE);
  const body = b64urlEncode(new TextEncoder().encode(JSON.stringify(payload)));
  const sig = await hmacSign(key, body);
  return `${body}.${sig}`;
}

async function verifyUndoToken(env: Env, token: string): Promise<UndoPayload> {
  const dot = token.indexOf(".");
  if (dot <= 0 || dot === token.length - 1) {
    throw new ApiError("bad_request", "Invalid undo token");
  }
  const body = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const key = await deriveKey(env, UNDO_PURPOSE);
  if (!(await hmacVerify(key, body, sig))) {
    throw new ApiError("bad_request", "Invalid undo token");
  }
  let parsed: unknown;
  try {
    const decoded = b64urlDecode(body);
    if (!decoded) throw new Error("invalid base64url");
    parsed = JSON.parse(new TextDecoder().decode(decoded));
  } catch {
    throw new ApiError("bad_request", "Invalid undo token");
  }
  const p = parsed as Partial<UndoPayload>;
  if (
    p.v !== 1 ||
    typeof p.actorId !== "string" ||
    typeof p.spaceId !== "string" ||
    typeof p.sourceId !== "string" ||
    typeof p.targetId !== "string" ||
    typeof p.mergedAt !== "number" ||
    !Array.isArray(p.artifactIds) ||
    !Array.isArray(p.subfolderIds) ||
    typeof p.exp !== "number"
  ) {
    throw new ApiError("bad_request", "Invalid undo token");
  }
  return p as UndoPayload;
}

export type MergeFolderServiceResult = {
  targetFolder: FolderLifecycleRow;
  mergedFolderId: string;
  movedArtifacts: number;
  movedSubfolders: number;
  undoToken: string | null;
  undoExpiresAt: string | null;
};

/**
 * POST /api/v1/folders/:id/merge — merges normal folder `sourceId` into normal
 * folder `input.targetFolderId` within the same space (moving direct live
 * artifacts and subfolders into the target, then soft-trashing `sourceId`),
 * with full access-change preview/confirmation and a bounded signed undo token.
 */
export async function mergeFolder(
  env: Env,
  user: Member,
  sourceId: string,
  input: MergeFolderInput,
  opts: { interactive: boolean },
  ctx?: Ctx,
): Promise<AccessChangePreview | MergeFolderServiceResult> {
  const who = callerOf(user);
  const sourceAccess = await readFolderWithPlanLift(
    env,
    who,
    user,
    sourceId,
    false,
  );
  if (!sourceAccess) throw notFound();
  if (!sourceAccess.personal && !spacesOn(env)) throw notFound();
  const source = sourceAccess.folder as FolderRow;
  if (source.deletedAt !== null) throw notFound();

  await requireMergeAuthority(
    env,
    who,
    user,
    source.spaceId,
    sourceAccess.personal,
  );
  if (isSealedKind(source.kind)) throw sealedRefusal("cannot be merged");

  const targetId = input.targetFolderId;
  const targetAccess = await readFolderWithPlanLift(
    env,
    who,
    user,
    targetId,
    true,
  );
  if (!targetAccess) throw notFound();
  if (!targetAccess.personal && !spacesOn(env)) throw notFound();
  const target = targetAccess.folder as FolderRow;
  if (target.spaceId !== source.spaceId) {
    throw new ApiError(
      "bad_request",
      "Folders can only be merged within the same space",
      { path: "targetFolderId", reason: "folder_space_mismatch" },
    );
  }
  if (isSealedKind(target.kind)) throw sealedRefusal("takes nothing in");
  if (target.deletedAt !== null) throw parentInTrash();
  if (target.id === source.id) throw folderCycle();

  const cyc = await env.DB.prepare(
    "select 1 as x from folder_paths where folder_id = ? and ancestor_id = ? limit 1",
  )
    .bind(target.id, source.id)
    .first();
  if (cyc) throw folderCycle();

  // Check depth for any live subfolders of source moving under target.
  const heightRow = await env.DB.prepare(
    `select coalesce(max(fp.distance), 0) as h
     from folder_paths fp
     where fp.ancestor_id = ? and fp.distance > 0
       and fp.folder_id in (
         select fp2.folder_id from folder_paths fp2
         where fp2.ancestor_id in (
           select sf.id from folders sf
           where sf.space_id = ? and sf.parent_id = ? and sf.deleted_at is null and sf.kind = 'normal'
         )
       )`,
  )
    .bind(source.id, source.spaceId, source.id)
    .first<{ h: number }>();
  const maxHeight = heightRow?.h ?? 0;
  if (maxHeight > 0 && target.depth + maxHeight > MAX_FOLDER_DEPTH) {
    throw tooDeep();
  }

  // Check sibling name collision between source's direct live subfolders and target's direct live subfolders.
  const clash = await env.DB.prepare(
    `select 1 as x from folders sc
     join folders tc on tc.space_id = sc.space_id
       and tc.parent_id = ? and tc.deleted_at is null
       and tc.name = sc.name collate nocase
     where sc.space_id = ? and sc.parent_id = ? and sc.deleted_at is null
     limit 1`,
  )
    .bind(target.id, source.spaceId, source.id)
    .first();
  if (clash) throw nameTaken();

  // Size bound check (widening operation).
  const size = await countSubtreeSize(
    env,
    source.id,
    source.spaceId,
    MERGE_BOUNDS,
  );
  if (size.overBound) throw folderTooLarge(MERGE_BOUNDS);

  const now = Date.now();
  const sizeTarget = {
    folderId: source.id,
    spaceId: source.spaceId,
    bounds: MERGE_BOUNDS,
  };
  const op: ConfirmOp = {
    action: "folder.merge",
    actorId: user.id,
    itemId: source.id,
    sourceId: source.parentId ?? "",
    destinationId: target.id,
  };
  const effectFrag = folderMergeEffectSql({
    env,
    sourceId: source.id,
    targetId: target.id,
    spaceId: source.spaceId,
    now,
    plan: planOfMember(user) ?? scopedPlan(),
  });

  // Step 1: Preview (no confirmToken).
  if (!input.confirmToken) {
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

  // Capture bounded snapshot of direct live items for the undo token.
  // page-read-ok: writer captures direct live artifact ids of a normal folder the caller is authorized to merge; ids only, no words
  const { results: directArtifacts } = await env.DB.prepare(
    `select id from artifacts
     where space_id = ? and folder_id = ? and deleted_at is null
     limit ?`,
  )
    .bind(source.spaceId, source.id, MERGE_UNDO_MAX_ITEMS + 1)
    .all<{ id: string }>();

  // page-read-ok: writer captures direct live subfolder ids of a normal folder being merged; ids only
  const { results: directSubfolders } = await env.DB.prepare(
    `select id from folders
     where space_id = ? and parent_id = ? and deleted_at is null and kind = 'normal'
     limit ?`,
  )
    .bind(source.spaceId, source.id, MERGE_UNDO_MAX_ITEMS + 1)
    .all<{ id: string }>();

  const withinUndoCap =
    directArtifacts.length <= MERGE_UNDO_MAX_ITEMS &&
    directSubfolders.length <= MERGE_UNDO_MAX_ITEMS &&
    directArtifacts.length + directSubfolders.length <= MERGE_UNDO_MAX_ITEMS;
  const artifactJson = JSON.stringify(directArtifacts.map((r) => r.id));
  const subfolderJson = JSON.stringify(directSubfolders.map((r) => r.id));

  const right = mergeRightFrag(env, who, user.id, source.spaceId);
  const depthGuard = q`and (select t.depth from folders t where t.id = ${target.id})
    + coalesce((select max(fp.distance) from folder_paths fp
        where fp.ancestor_id = ${source.id} and fp.distance > 0
          and fp.folder_id in (
            select fp2.folder_id from folder_paths fp2
            where fp2.ancestor_id in (
              select sf.id from folders sf
              where sf.space_id = ${source.spaceId} and sf.parent_id = ${source.id}
                and sf.deleted_at is null and sf.kind = 'normal'
            )
          )), 0) <= ${MAX_FOLDER_DEPTH}`;
  const captureGuard = withinUndoCap
    ? q`and not exists (select 1 from artifacts a where a.space_id = ${source.spaceId} and a.folder_id = ${source.id} and a.deleted_at is null and a.id not in (select value from json_each(${artifactJson})))
      and not exists (select 1 from folders sf where sf.space_id = ${source.spaceId} and sf.parent_id = ${source.id} and sf.deleted_at is null and sf.kind = 'normal' and sf.id not in (select value from json_each(${subfolderJson})))`
    : rawFrag("");
  const casCond = q`id = ${source.id} and space_id = ${source.spaceId}
    and updated_at = ${source.updatedAt}
    and deleted_at is null and kind = 'normal' and ${right}
    and exists (select 1 from folders t where t.id = ${target.id} and t.space_id = ${source.spaceId} and t.deleted_at is null and t.kind = 'normal')
    and not exists (select 1 from folder_paths cyc where cyc.folder_id = ${target.id} and cyc.ancestor_id = ${source.id})
    ${depthGuard}
    ${captureGuard}`;

  // Moved live subfolders (just re-parented under target) and all of their
  // descendants; already-trashed subfolders under source keep parent_id = source.id
  // and are never detached or re-linked under target.
  const movedDesc = q`select fp.folder_id from folder_paths fp
    where fp.ancestor_id in (
      select f.id from folders f
      join folder_paths fp1 on fp1.folder_id = f.id
        and fp1.ancestor_id = ${source.id} and fp1.distance = 1
      where f.parent_id = ${target.id} and f.deleted_at is null and f.kind = 'normal'
    )`;

  const verify = verifyEffectStmts(
    env,
    tokenId,
    opHash,
    effectFrag,
    now,
    sizeTarget,
  );

  let out: D1Result[];
  try {
    out = await withRevokeDrain(env, ctx, () =>
      env.DB.batch([
        ...verify,
        // Capture any email grantees on source or its ancestors for revocation drain.
        prepFrag(
          env,
          q`insert into revoke_outbox (id, kind, target_id, reason, created_at)
            select lower(hex(randomblob(16))), 'user', g.id, 'folder merged', ${now} from (
              select distinct u.id as id
              from folder_paths fp
              join share_rows sr on sr.resource_kind = 'folder'
                and sr.resource_id = fp.ancestor_id and sr.grantee_kind = 'email'
              join users u on u.email = sr.grantee_id
              where fp.folder_id = ${source.id}
                and exists (select 1 from folders where ${casCond})
            ) g`,
        ),
        // Soft-trash source folder with CAS guard; aborts entire batch if CAS fails.
        prepFrag(
          env,
          q`update folders
            set deleted_at = ${now}, deleted_via = ${source.id}, updated_at = ${now}
            where ${casCond}`,
        ),
        prepFrag(
          env,
          q`insert into confirm_effects (token_id, principal, resource_kind, resource_id, before, after, created_at)
            select ${tokenId}, '__merge_cas', '__STALE__', '__merge_cas', '', '', ${now}
            where changes() = 0`,
        ),
        // Move direct live artifacts into target folder (exact captured set when within undo cap).
        prepFrag(
          env,
          withinUndoCap
            ? q`update artifacts
                set folder_id = ${target.id}, deleted_via = null
                where space_id = ${source.spaceId} and folder_id = ${source.id} and deleted_at is null
                  and id in (select value from json_each(${artifactJson}))`
            : q`update artifacts
                set folder_id = ${target.id}, deleted_via = null
                where space_id = ${source.spaceId} and folder_id = ${source.id} and deleted_at is null`,
        ),
        // Move direct live subfolders into target folder (exact captured set when within undo cap).
        prepFrag(
          env,
          withinUndoCap
            ? q`update folders
                set parent_id = ${target.id}, updated_at = ${now}
                where space_id = ${source.spaceId} and parent_id = ${source.id}
                  and deleted_at is null and kind = 'normal'
                  and id in (select value from json_each(${subfolderJson}))`
            : q`update folders
                set parent_id = ${target.id}, updated_at = ${now}
                where space_id = ${source.spaceId} and parent_id = ${source.id}
                  and deleted_at is null and kind = 'normal'`,
        ),
        // Rewrite folder_paths STRICTLY for moved live subfolders and their descendants:
        // 1) remove paths to strict ancestors of source
        prepFrag(
          env,
          q`delete from folder_paths
            where folder_id in (${movedDesc})
              and ancestor_id in (select ancestor_id from folder_paths where folder_id = ${source.id} and distance > 0)`,
        ),
        // 2) add paths to target and target's ancestors
        prepFrag(
          env,
          q`insert into folder_paths (folder_id, ancestor_id, distance)
            select sub.folder_id, anc.ancestor_id, sub.distance + anc.distance
            from folder_paths sub
            cross join folder_paths anc
            where sub.ancestor_id = ${source.id} and sub.distance > 0
              and sub.folder_id in (${movedDesc})
              and anc.folder_id = ${target.id}`,
        ),
        // 3) remove paths to source itself for moved descendants only
        prepFrag(
          env,
          q`delete from folder_paths
            where ancestor_id = ${source.id} and distance > 0
              and folder_id in (${movedDesc})`,
        ),
        // 4) recompute depth for target's subtree
        prepFrag(
          env,
          q`update folders
            set depth = (select count(*) from folder_paths fp where fp.folder_id = folders.id)
            where id in (select folder_id from folder_paths where ancestor_id = ${target.id} and distance > 0)`,
        ),
        audit(
          env,
          "folder.merge",
          { type: "folder", id: source.id },
          userActor(user.id),
          {
            spaceId: source.spaceId,
            detail: { targetFolderId: target.id },
          },
        ),
        // Lapse any guest whose last live grant was on the now-trashed source folder.
        ...guestLapseStmts(env, source.id, now, user.id),
      ]),
    );
  } catch (e) {
    if (isFolderTooLargeError(e)) throw folderTooLarge(MERGE_BOUNDS);
    if (isPreviewStaleError(e)) throw previewStale();
    if (isUnique(e)) throw nameTaken();
    throw e;
  }

  const baseIdx = verify.length;
  const movedArtifacts = out[baseIdx + 3]?.meta.changes ?? 0;
  const movedSubfolders = out[baseIdx + 4]?.meta.changes ?? 0;

  let undoToken: string | null = null;
  let undoExpiresAt: string | null = null;
  if (withinUndoCap) {
    const exp = now + MERGE_UNDO_TTL_MS;
    undoToken = await signUndoToken(env, {
      v: 1,
      actorId: user.id,
      spaceId: source.spaceId,
      sourceId: source.id,
      targetId: target.id,
      mergedAt: now,
      artifactIds: directArtifacts.map((r) => r.id),
      subfolderIds: directSubfolders.map((r) => r.id),
      exp,
    });
    undoExpiresAt = new Date(exp).toISOString();
  }

  // page-read-ok: not-page-data returns target folder row after caller's own merge
  const targetRow = await env.DB.prepare(
    `select ${COLS} from folders where id = ?`,
  )
    .bind(target.id)
    .first<FolderLifecycleRow>();
  if (!targetRow) throw notFound();

  return {
    targetFolder: targetRow,
    mergedFolderId: source.id,
    movedArtifacts,
    movedSubfolders,
    undoToken,
    undoExpiresAt,
  };
}

export type UndoMergeServiceResult = {
  restoredFolder: FolderLifecycleRow;
  restoredArtifacts: number;
  restoredSubfolders: number;
};

/**
 * POST /api/v1/folders/merge/undo — restores the merged source folder and moves
 * back the captured artifacts and subfolders that still live in the target folder.
 */
export async function undoMergeFolder(
  env: Env,
  user: Member,
  undoToken: string,
  opts: { interactive: boolean },
  ctx?: Ctx,
): Promise<UndoMergeServiceResult> {
  // Interactive browser session only (matching merge/move commits).
  requireInteractiveCommit(opts);
  const payload = await verifyUndoToken(env, undoToken);
  const now = Date.now();
  if (now > payload.exp) {
    throw conflict("The undo window for this merge has expired.");
  }
  if (payload.actorId !== user.id) {
    throw new ApiError(
      "forbidden",
      "Only the person who merged this folder can undo it.",
    );
  }

  const who = callerOf(user);
  const sourceAccess = await readFolderWithPlanLift(
    env,
    who,
    user,
    payload.sourceId,
    true,
  );
  if (!sourceAccess) throw notFound();
  if (!sourceAccess.personal && !spacesOn(env)) throw notFound();
  const source = sourceAccess.folder as FolderRow;
  await requireMergeAuthority(
    env,
    who,
    user,
    source.spaceId,
    sourceAccess.personal,
  );
  if (isSealedKind(source.kind)) throw sealedRefusal("cannot be restored");
  if (
    source.spaceId !== payload.spaceId ||
    source.deletedAt !== payload.mergedAt ||
    source.deletedVia !== payload.sourceId
  ) {
    throw conflict("This merge has already been undone or changed.");
  }

  const targetAccess = await readFolderWithPlanLift(
    env,
    who,
    user,
    payload.targetId,
    false,
  );
  if (!targetAccess)
    throw conflict("The destination folder is no longer available.");
  const target = targetAccess.folder as FolderRow;
  if (isSealedKind(target.kind) || target.deletedAt !== null) {
    throw conflict("The destination folder is no longer available.");
  }

  // Ensure source's parent is still live and normal.
  if (source.parentId) {
    // page-read-ok: writer checks parent folder row is still live before restoring merged source folder
    const parent = await env.DB.prepare(
      "select deleted_at as deletedAt, kind from folders where id = ?",
    )
      .bind(source.parentId)
      .first<{ deletedAt: number | null; kind: string }>();
    if (!parent || parent.deletedAt !== null || isSealedKind(parent.kind)) {
      throw parentInTrash();
    }
  }

  // Check sibling name collision where source is being restored.
  const clash = await env.DB.prepare(
    `select 1 as x from folders
     where space_id = ? and coalesce(parent_id, '') = coalesce(?, '')
       and name = ? collate nocase and deleted_at is null and id <> ? limit 1`,
  )
    .bind(source.spaceId, source.parentId, source.name, source.id)
    .first();
  if (clash) throw nameTaken();

  const right = mergeRightFrag(env, who, user.id, source.spaceId);
  const artifactJson = JSON.stringify(payload.artifactIds);
  const subfolderJson = JSON.stringify(payload.subfolderIds);

  // Check MAX_FOLDER_DEPTH for any captured subfolders returning under source.
  if (payload.subfolderIds.length > 0) {
    const maxSubHeightRow = await env.DB.prepare(
      `select max(fp.distance) as h
       from folder_paths fp
       where fp.ancestor_id in (
         select sf.id from folders sf
         where sf.space_id = ? and sf.parent_id = ?
           and sf.deleted_at is null and sf.kind = 'normal'
           and sf.id in (select value from json_each(?))
       )`,
    )
      .bind(source.spaceId, target.id, subfolderJson)
      .first<{ h: number | null }>();
    if (
      maxSubHeightRow?.h !== null &&
      maxSubHeightRow?.h !== undefined &&
      source.depth + 1 + maxSubHeightRow.h > MAX_FOLDER_DEPTH
    ) {
      throw tooDeep();
    }
  }

  // Refuse undo if restoring source or moving items back under source's
  // ancestors would silently widen access to any grantee relative to target.
  const roleRankSql = (col: string) =>
    `case ${col} when 'editor' then 3 when 'commenter' then 2 when 'viewer' then 1 else 0 end`;
  const noWideningOnUndo = q`not exists (
    select 1
    from folder_paths fps
    join folders afs on afs.id = fps.ancestor_id
      and afs.space_id = ${source.spaceId}
      and (afs.deleted_at is null or afs.id = ${source.id})
    join share_rows srs on srs.resource_kind = 'folder'
      and srs.resource_id = afs.id and srs.grantee_kind = 'email'
    where fps.folder_id = ${source.id}
      and (
        ${rawFrag(roleRankSql("srs.role"))} > coalesce((
          select max(${rawFrag(roleRankSql("srt.role"))})
          from folder_paths fpt
          join folders aft on aft.id = fpt.ancestor_id
            and aft.space_id = ${source.spaceId} and aft.deleted_at is null
          join share_rows srt on srt.resource_kind = 'folder'
            and srt.resource_id = aft.id and srt.grantee_kind = 'email'
            and srt.grantee_id = srs.grantee_id
          where fpt.folder_id = ${target.id}
        ), 0)
        or (
          srs.role = 'commenter'
          and not exists (
            select 1
            from folder_paths fpt
            join folders aft on aft.id = fpt.ancestor_id
              and aft.space_id = ${source.spaceId} and aft.deleted_at is null
            join share_rows srt on srt.resource_kind = 'folder'
              and srt.resource_id = aft.id and srt.grantee_kind = 'email'
              and srt.grantee_id = srs.grantee_id and srt.role = 'commenter'
            where fpt.folder_id = ${target.id}
          )
        )
      )
  )`;

  const wideningRow = await prepFrag(
    env,
    q`select 1 as x where not (${noWideningOnUndo})`,
  ).first();
  if (wideningRow) {
    throw conflict(
      "Undoing this merge would widen access. Restore the folder manually instead.",
    );
  }

  const parentLiveGuard =
    source.parentId !== null
      ? q`and exists (select 1 from folders pf where pf.id = ${source.parentId} and pf.space_id = ${source.spaceId} and pf.deleted_at is null and pf.kind = 'normal')`
      : rawFrag("");
  const undoDepthGuard =
    payload.subfolderIds.length > 0
      ? q`and (not exists (select 1 from folders sf where sf.space_id = ${source.spaceId} and sf.parent_id = ${target.id} and sf.deleted_at is null and sf.kind = 'normal' and sf.id in (select value from json_each(${subfolderJson})))
          or (select count(*) from folder_paths fp_s where fp_s.folder_id = ${source.id})
            + 1
            + coalesce((select max(fp_d.distance) from folder_paths fp_d where fp_d.ancestor_id in (select sf.id from folders sf where sf.space_id = ${source.spaceId} and sf.parent_id = ${target.id} and sf.deleted_at is null and sf.kind = 'normal' and sf.id in (select value from json_each(${subfolderJson})))), 0)
            <= ${MAX_FOLDER_DEPTH})`
      : rawFrag("");
  const undoCasCond = q`id = ${source.id} and space_id = ${source.spaceId}
    and parent_id is ${source.parentId}
    and deleted_at = ${payload.mergedAt} and deleted_via = ${source.id}
    and kind = 'normal' and ${right}
    and exists (select 1 from folders tf where tf.id = ${target.id} and tf.space_id = ${source.spaceId} and tf.deleted_at is null and tf.kind = 'normal')
    ${parentLiveGuard}
    ${undoDepthGuard}
    and ${noWideningOnUndo}`;

  const stmts: D1PreparedStatement[] = [
    // 0. Capture target's and target's ancestors' email grantees losing access to moved-back items.
    prepFrag(
      env,
      q`insert into revoke_outbox (id, kind, target_id, reason, created_at)
        select lower(hex(randomblob(16))), 'user', g.id, 'folder merge undone', ${now} from (
          select distinct u.id as id
          from folder_paths fp
          join share_rows sr on sr.resource_kind = 'folder'
            and sr.resource_id = fp.ancestor_id and sr.grantee_kind = 'email'
          join users u on u.email = sr.grantee_id
          where fp.folder_id = ${target.id}
            and exists (select 1 from folders where ${undoCasCond})
        ) g`,
    ),
    // 1. Restore source folder (guarded by exact mergedAt, live parent, depth, and no widening).
    prepFrag(
      env,
      q`update folders
        set deleted_at = null, deleted_via = null, updated_at = ${now}
        where ${undoCasCond}`,
    ),
    // 2. Move back captured live artifacts still sitting in target.
    prepFrag(
      env,
      q`update artifacts
        set folder_id = ${source.id}
        where space_id = ${source.spaceId} and folder_id = ${target.id}
          and deleted_at is null
          and id in (select value from json_each(${artifactJson}))
          and exists (select 1 from folders rf where rf.id = ${source.id} and rf.deleted_at is null and rf.updated_at = ${now})`,
    ),
  ];

  // 3. Move back captured direct subfolders still sitting under target.
  if (payload.subfolderIds.length > 0) {
    stmts.push(
      prepFrag(
        env,
        q`update folders
          set parent_id = ${source.id}, updated_at = ${now}
          where space_id = ${source.spaceId} and parent_id = ${target.id}
            and deleted_at is null and kind = 'normal'
            and id in (select value from json_each(${subfolderJson}))
            and exists (select 1 from folders rf where rf.id = ${source.id} and rf.deleted_at is null and rf.updated_at = ${now})`,
      ),
      // Rewrite folder_paths for the restored subfolders and their descendants:
      // delete paths to target and target's ancestors
      prepFrag(
        env,
        q`delete from folder_paths
          where folder_id in (
              select fp.folder_id from folder_paths fp
              where fp.ancestor_id in (
                select id from folders where parent_id = ${source.id} and updated_at = ${now}
                  and id in (select value from json_each(${subfolderJson}))
              )
            )
            and ancestor_id in (select ancestor_id from folder_paths where folder_id = ${target.id})`,
      ),
      // insert paths to source and source's ancestors
      prepFrag(
        env,
        q`insert into folder_paths (folder_id, ancestor_id, distance)
          select sub.folder_id, anc.ancestor_id, sub.distance + anc.distance + 1
          from folder_paths sub
          cross join folder_paths anc
          where sub.ancestor_id in (
              select id from folders where parent_id = ${source.id} and updated_at = ${now}
                and id in (select value from json_each(${subfolderJson}))
            )
            and anc.folder_id = ${source.id}`,
      ),
      // recompute depth for source's restored descendants
      prepFrag(
        env,
        q`update folders
          set depth = (select count(*) from folder_paths fp where fp.folder_id = folders.id)
          where id in (select folder_id from folder_paths where ancestor_id = ${source.id} and distance > 0)`,
      ),
    );
  }

  stmts.push(
    audit(
      env,
      "folder.merge_undo",
      { type: "folder", id: source.id },
      userActor(user.id),
      {
        spaceId: source.spaceId,
        detail: { fromTargetFolderId: target.id },
        when: {
          sql: "exists (select 1 from folders where id = ? and deleted_at is null and updated_at = ?)",
          args: [source.id, now],
        },
      },
    ),
  );

  let out: D1Result[];
  try {
    out = await withRevokeDrain(env, ctx, () => env.DB.batch(stmts));
  } catch (e) {
    if (isUnique(e)) throw nameTaken();
    throw e;
  }

  if (!out[1]?.meta.changes) {
    throw conflict("This merge has already been undone or changed.");
  }

  const restoredArtifacts = out[2]?.meta.changes ?? 0;
  const restoredSubfolders =
    payload.subfolderIds.length > 0 ? (out[3]?.meta.changes ?? 0) : 0;

  // page-read-ok: not-page-data returns restored folder row after caller's own undo
  const restoredFolder = await env.DB.prepare(
    `select ${COLS} from folders where id = ?`,
  )
    .bind(source.id)
    .first<FolderLifecycleRow>();
  if (!restoredFolder) throw notFound();

  return {
    restoredFolder,
    restoredArtifacts,
    restoredSubfolders,
  };
}
