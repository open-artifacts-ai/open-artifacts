import {
  type AccessChangePreview,
  type AccessChangeRoleCount,
  type AccessChangeRoleShift,
  newId,
  type ShareRole,
} from "@oa/shared";
import { deriveKey } from "../auth/keys.js";
import { SHARE_ROLE_CASE } from "../db/share-role.js";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import {
  b64urlDecode,
  b64urlEncode,
  hmacSign,
  hmacVerify,
  sha256Hex,
} from "../util/crypto.js";
import { holdsLiveGrantRaw } from "./grants.js";

/**
 * #1499 slice 1, PR 4: Preview effect computation, signed confirmation tokens
 * and in-batch SQL verification (`confirm_effects`).
 *
 * Contract: docs/design/share-row.md "Previews and confirmation" & "Size bounds".
 * - Widening writes (new folder share, widening role change, move) are bounded
 *   to WIDEN_MAX_PAGES (2,000) pages and WIDEN_MAX_FOLDERS (500) folders, live
 *   and trashed counted together.
 * - Preview computes the exact effect set in SQL, stores it in `confirm_effects`
 *   under a fresh tokenId, and returns counts only (never names or addresses)
 *   plus a signed `confirmToken` (10-minute TTL) bound to the canonical
 *   operation tuple and tokenId.
 * - Commit verifies the signature, expiry and operation tuple, then as the
 *   FIRST statement of the D1 batch recomputes the effect in SQL and compares
 *   both directions (`EXCEPT` each way) against `confirm_effects`. Any mismatch
 *   triggers `confirm_effects_kind_check`, rolling back the entire batch and
 *   answering 409 `preview_stale`.
 */

export const WIDEN_MAX_PAGES = 2_000;
export const WIDEN_MAX_FOLDERS = 500;
export const CONFIRM_TOKEN_TTL_MS = 10 * 60_000;

const META_PRINCIPAL = "__meta";
const META_RESOURCE = "__sentinel";
const STALE_KIND = "__STALE__";

export type Frag = { sql: string; params: unknown[] };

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

const raw = (sql: string): Frag => ({ sql, params: [] });

export type ConfirmOp =
  | {
      action: "folder.share";
      actorId: string;
      itemId: string;
      sourceId: string;
      destinationId: string;
      granteeKind: "email";
      granteeId: string;
      role: ShareRole;
    }
  | {
      action: "folder.move";
      actorId: string;
      itemId: string;
      sourceId: string;
      destinationId: string;
    }
  | {
      action: "artifact.move_folder";
      actorId: string;
      itemId: string;
      sourceId: string;
      destinationId: string;
    };

/**
 * Widening classification per docs/design/share-row.md "Previews and
 * confirmation": any new share, or any role change that adds a capability in
 * SOME cap state (uncapped, guest, restricted).
 * - viewer -> commenter / editor: widens
 * - commenter -> editor: widens (uncapped gains edit; guest loses comment)
 * - editor -> commenter: widens (guest gains comment & live-data writes)
 * - editor -> viewer, commenter -> viewer: narrows (no token, no size bound)
 * - unchanged: no-op
 */
export function isWideningShareChange(
  prevRole: ShareRole | null,
  nextRole: ShareRole,
): boolean {
  if (prevRole === null) return true;
  if (prevRole === nextRole) return false;
  if (nextRole === "viewer") return false;
  return true;
}

const ROLE_RANK: Record<ShareRole, number> = {
  viewer: 1,
  commenter: 2,
  editor: 3,
};

const RANK_TO_WORD: Record<number, ShareRole | null> = {
  0: null,
  1: "viewer",
  2: "commenter",
  3: "editor",
};

const canonicalOpJson = (op: ConfirmOp): string => {
  if (op.action === "folder.share") {
    return JSON.stringify([
      op.action,
      op.actorId,
      op.itemId,
      op.sourceId,
      op.destinationId,
      op.granteeKind,
      op.granteeId,
      op.role,
    ]);
  }
  return JSON.stringify([
    op.action,
    op.actorId,
    op.itemId,
    op.sourceId,
    op.destinationId,
  ]);
};

export const hashConfirmOp = (op: ConfirmOp): Promise<string> =>
  sha256Hex(canonicalOpJson(op));

export const previewStale = (
  message = "Access changed since the preview. Review the updated preview and try again.",
) => new ApiError("preview_stale", message);

export const folderTooLarge = () =>
  new ApiError(
    "folder_too_large",
    `This folder has more than ${WIDEN_MAX_PAGES.toLocaleString("en-US")} pages or ${WIDEN_MAX_FOLDERS} subfolders. Share or move a smaller folder.`,
  );

export const confirmInApp = () =>
  new ApiError(
    "confirm_in_app",
    "Confirm this change in the Open Artifacts web app.",
  );

export const isPreviewStaleError = (e: unknown): boolean =>
  /CHECK constraint failed: (?:confirm_effects_kind_check|resource_kind IN \('artifact', 'folder', 'account', 'delivery'\))/i.test(
    String((e as Error)?.message),
  );

type TokenPayload = { tid: string; exp: number; h: string };

const enc = new TextEncoder();
const dec = new TextDecoder();

export async function signConfirmToken(
  env: Env,
  tokenId: string,
  opHash: string,
  now: number,
): Promise<{ token: string; expiresAt: string }> {
  const exp = now + CONFIRM_TOKEN_TTL_MS;
  const payload: TokenPayload = { tid: tokenId, exp, h: opHash };
  const body = b64urlEncode(enc.encode(JSON.stringify(payload)));
  const key = await deriveKey(env, "oa:confirm-token");
  const sig = await hmacSign(key, body);
  return { token: `${body}.${sig}`, expiresAt: new Date(exp).toISOString() };
}

export async function verifyConfirmToken(
  env: Env,
  token: string,
  expectedOp: ConfirmOp,
  now: number,
): Promise<{ tokenId: string; opHash: string }> {
  const dot = token.indexOf(".");
  if (dot <= 0 || dot === token.length - 1 || token.indexOf(".", dot + 1) >= 0)
    throw previewStale();
  const body = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const key = await deriveKey(env, "oa:confirm-token");
  if (!(await hmacVerify(key, body, sig))) throw previewStale();
  const rawBytes = b64urlDecode(body);
  if (!rawBytes) throw previewStale();
  let parsed: TokenPayload;
  try {
    parsed = JSON.parse(dec.decode(rawBytes)) as TokenPayload;
  } catch {
    throw previewStale();
  }
  if (
    !parsed ||
    typeof parsed.tid !== "string" ||
    typeof parsed.exp !== "number" ||
    typeof parsed.h !== "string"
  )
    throw previewStale();
  if (now > parsed.exp) throw previewStale();
  const expectedHash = await hashConfirmOp(expectedOp);
  if (parsed.h !== expectedHash) throw previewStale();
  return { tokenId: parsed.tid, opHash: expectedHash };
}

/**
 * Counts live and trashed folders and pages in `folderId`'s subtree.
 * Used to enforce WIDEN_MAX_FOLDERS / WIDEN_MAX_PAGES on widening writes.
 */
export async function countSubtreeSize(
  env: Env,
  folderId: string,
  spaceId: string,
): Promise<{ folders: number; pages: number; overBound: boolean }> {
  // page-read-ok: counts only (no page words or ids), used after folder authorization for the widening size bound
  const row = await env.DB.prepare(
    `select
       (select count(*) from folder_paths fp
          join folders f on f.id = fp.folder_id
         where fp.ancestor_id = ?1 and f.space_id = ?2) as folders,
       (select count(*) from folder_paths fp
          join artifacts a on a.folder_id = fp.folder_id
         where fp.ancestor_id = ?1 and a.space_id = ?2) as pages`,
  )
    .bind(folderId, spaceId)
    .first<{ folders: number; pages: number }>();
  const folders = row?.folders ?? 0;
  const pages = row?.pages ?? 0;
  return {
    folders,
    pages,
    overBound: folders > WIDEN_MAX_FOLDERS || pages > WIDEN_MAX_PAGES,
  };
}

// ------------------------------------------------------------------ SQL helpers

const ROLE_RANK_CASE = (col: string) =>
  `case ${col} when 'editor' then 3 when 'commenter' then 2 when 'viewer' then 1 else 0 end`;

const DIRECT_SHARE_RANK_CASE = `case (${SHARE_ROLE_CASE}) when 'editor' then 3 when 'commenter' then 2 when 'viewer' then 1 else 0 end`;

const USER_STATE_EXPR = (alias: string) =>
  `coalesce(${alias}.role || ':' || ${alias}.status || ':' || ${alias}.restricted_manual || ':' || ${alias}.restricted_sync, 'pending')`;

function principalFrag(emailFrag: Frag, userAlias: string): Frag {
  return q`case when ${raw(userAlias)}.id is not null then 'u:' || ${raw(userAlias)}.id else 'e:' || ${emailFrag} end`;
}

/**
 * SQL query producing `(principal, resource_kind, resource_id, before, after)`
 * for a folder share or role change on `folderId` for canonical `email` to
 * `nextRole`. Only rows where `before <> after` are emitted.
 */
export function folderShareEffectSql(args: {
  folderId: string;
  spaceId: string;
  email: string;
  nextRole: ShareRole;
}): Frag {
  const { folderId, spaceId, email, nextRole } = args;
  const nextRank = ROLE_RANK[nextRole];
  const nextCommenter = nextRole === "commenter" ? 1 : 0;
  const emailVal = q`${email}`;

  const beforeRank = (targetFolderCol: string): Frag =>
    q`coalesce((select max(${raw(ROLE_RANK_CASE("sr.role"))})
      from folder_paths fp2
      join folders af on af.id = fp2.ancestor_id and af.deleted_at is null and af.space_id = ${spaceId}
      join share_rows sr on sr.resource_kind = 'folder' and sr.resource_id = af.id
        and sr.grantee_kind = 'email' and sr.grantee_id = ${email}
      where fp2.folder_id = ${raw(targetFolderCol)}), 0)`;

  const beforeComm = (targetFolderCol: string): Frag =>
    q`exists (select 1
      from folder_paths fp2
      join folders af on af.id = fp2.ancestor_id and af.deleted_at is null and af.space_id = ${spaceId}
      join share_rows sr on sr.resource_kind = 'folder' and sr.resource_id = af.id
        and sr.grantee_kind = 'email' and sr.grantee_id = ${email} and sr.role = 'commenter'
      where fp2.folder_id = ${raw(targetFolderCol)})`;

  const afterRankOther = (targetFolderCol: string): Frag =>
    q`coalesce((select max(${raw(ROLE_RANK_CASE("sr.role"))})
      from folder_paths fp2
      join folders af on af.id = fp2.ancestor_id and af.deleted_at is null and af.space_id = ${spaceId}
      join share_rows sr on sr.resource_kind = 'folder' and sr.resource_id = af.id
        and sr.grantee_kind = 'email' and sr.grantee_id = ${email}
      where fp2.folder_id = ${raw(targetFolderCol)} and af.id <> ${folderId}), 0)`;

  const afterCommOther = (targetFolderCol: string): Frag =>
    q`exists (select 1
      from folder_paths fp2
      join folders af on af.id = fp2.ancestor_id and af.deleted_at is null and af.space_id = ${spaceId}
      join share_rows sr on sr.resource_kind = 'folder' and sr.resource_id = af.id
        and sr.grantee_kind = 'email' and sr.grantee_id = ${email} and sr.role = 'commenter'
      where fp2.folder_id = ${raw(targetFolderCol)} and af.id <> ${folderId})`;

  const directRank = (artIdCol: string): Frag =>
    q`coalesce((select ${raw(DIRECT_SHARE_RANK_CASE)} from shares s where s.artifact_id = ${raw(artIdCol)} and s.email = ${email}), 0)`;

  const directComm = (artIdCol: string): Frag =>
    q`exists (select 1 from shares s where s.artifact_id = ${raw(artIdCol)} and s.email = ${email} and (${raw(SHARE_ROLE_CASE)}) = 'commenter')`;

  const holdsBeforeFrag: Frag = raw(
    holdsLiveGrantRaw("t.email", { trashedPages: false }),
  );

  return q`select principal, resource_kind, resource_id, before, after from (
    select
      ${principalFrag(emailVal, "u")} as principal,
      'folder' as resource_kind,
      f.id as resource_id,
      json_object(
        'd', case when f.deleted_at is not null then 1 else 0 end,
        'r', ${beforeRank("f.id")},
        'c', case when ${beforeComm("f.id")} then 1 else 0 end,
        'u', ${raw(USER_STATE_EXPR("u"))}
      ) as before,
      json_object(
        'd', case when f.deleted_at is not null then 1 else 0 end,
        'r', max(${afterRankOther("f.id")}, ${nextRank}),
        'c', case when ${afterCommOther("f.id")} or ${nextCommenter} = 1 then 1 else 0 end,
        'u', ${raw(USER_STATE_EXPR("u"))}
      ) as after
    from folder_paths fp
    join folders f on f.id = fp.folder_id and f.space_id = ${spaceId}
    left join users u on u.email = ${email}
    where fp.ancestor_id = ${folderId}

    union all

    select
      ${principalFrag(emailVal, "u")} as principal,
      'artifact' as resource_kind,
      a.id as resource_id,
      json_object(
        'd', case when a.deleted_at is not null then 1 else 0 end,
        'r', max(${directRank("a.id")}, ${beforeRank("a.folder_id")}),
        'c', case when ${directComm("a.id")} or ${beforeComm("a.folder_id")} then 1 else 0 end,
        'w', coalesce(a.data_writers, ''),
        'v', a.visibility,
        'u', ${raw(USER_STATE_EXPR("u"))}
      ) as before,
      json_object(
        'd', case when a.deleted_at is not null then 1 else 0 end,
        'r', max(${directRank("a.id")}, max(${afterRankOther("a.folder_id")}, ${nextRank})),
        'c', case when ${directComm("a.id")} or ${afterCommOther("a.folder_id")} or ${nextCommenter} = 1 then 1 else 0 end,
        'w', coalesce(a.data_writers, ''),
        'v', a.visibility,
        'u', ${raw(USER_STATE_EXPR("u"))}
      ) as after
    from folder_paths fp
    join artifacts a on a.folder_id = fp.folder_id and a.space_id = ${spaceId}
    left join users u on u.email = ${email}
    where fp.ancestor_id = ${folderId}

    union all

    select
      ${principalFrag(emailVal, "u")} as principal,
      'account' as resource_kind,
      ${email} as resource_id,
      json_object(
        'g', case when ${holdsBeforeFrag} then 1 else 0 end,
        's', coalesce(u.status, 'pending'),
        'l', coalesce(u.guest_lapsed, 0),
        'r', coalesce(u.role, 'pending')
      ) as before,
      json_object(
        'g', 1,
        's', case when u.role = 'guest' and u.status = 'removed' and u.guest_lapsed = 1 and u.erase_claimed_at is null then 'active' else coalesce(u.status, 'pending') end,
        'l', case when u.role = 'guest' and u.status = 'removed' and u.guest_lapsed = 1 and u.erase_claimed_at is null then 0 else coalesce(u.guest_lapsed, 0) end,
        'r', coalesce(u.role, 'pending')
      ) as after
    from (select ${email} as email) t
    left join users u on u.email = t.email
  ) eff where eff.before <> eff.after`;
}

/**
 * SQL query producing `(principal, resource_kind, resource_id, before, after)`
 * for moving `folderId` within `spaceId` from `oldParentId` to `newParentId`.
 */
export function folderMoveEffectSql(args: {
  folderId: string;
  spaceId: string;
  oldParentId: string | null;
  newParentId: string | null;
}): Frag {
  const { folderId, spaceId, oldParentId, newParentId } = args;
  const oldP = oldParentId ?? "";
  const newP = newParentId ?? "";

  // Every email holding a share row on any live ancestor of oldParentId or newParentId.
  const principalsCte = q`with p as (
    select distinct sr.grantee_id as email
    from folder_paths fp
    join folders af on af.id = fp.ancestor_id and af.deleted_at is null and af.space_id = ${spaceId}
    join share_rows sr on sr.resource_kind = 'folder' and sr.resource_id = af.id and sr.grantee_kind = 'email'
    where fp.folder_id = ${oldP} or fp.folder_id = ${newP}
  )`;

  // Rank/commenter from inside the moving subtree (ancestors of targetCol that are inside folderId's subtree)
  const subRank = (targetCol: string): Frag =>
    q`coalesce((select max(${raw(ROLE_RANK_CASE("sr.role"))})
      from folder_paths fp2
      join folder_paths sub on sub.folder_id = fp2.ancestor_id and sub.ancestor_id = ${folderId}
      join folders af on af.id = fp2.ancestor_id and af.deleted_at is null and af.space_id = ${spaceId}
      join share_rows sr on sr.resource_kind = 'folder' and sr.resource_id = af.id
        and sr.grantee_kind = 'email' and sr.grantee_id = p.email
      where fp2.folder_id = ${raw(targetCol)}), 0)`;

  const subComm = (targetCol: string): Frag =>
    q`exists (select 1
      from folder_paths fp2
      join folder_paths sub on sub.folder_id = fp2.ancestor_id and sub.ancestor_id = ${folderId}
      join folders af on af.id = fp2.ancestor_id and af.deleted_at is null and af.space_id = ${spaceId}
      join share_rows sr on sr.resource_kind = 'folder' and sr.resource_id = af.id
        and sr.grantee_kind = 'email' and sr.grantee_id = p.email and sr.role = 'commenter'
      where fp2.folder_id = ${raw(targetCol)})`;

  const parentRank = (parentVal: string): Frag =>
    q`coalesce((select max(${raw(ROLE_RANK_CASE("sr.role"))})
      from folder_paths fp2
      join folders af on af.id = fp2.ancestor_id and af.deleted_at is null and af.space_id = ${spaceId}
      join share_rows sr on sr.resource_kind = 'folder' and sr.resource_id = af.id
        and sr.grantee_kind = 'email' and sr.grantee_id = p.email
      where fp2.folder_id = ${parentVal}), 0)`;

  const parentComm = (parentVal: string): Frag =>
    q`exists (select 1
      from folder_paths fp2
      join folders af on af.id = fp2.ancestor_id and af.deleted_at is null and af.space_id = ${spaceId}
      join share_rows sr on sr.resource_kind = 'folder' and sr.resource_id = af.id
        and sr.grantee_kind = 'email' and sr.grantee_id = p.email and sr.role = 'commenter'
      where fp2.folder_id = ${parentVal})`;

  const directRank = (artIdCol: string): Frag =>
    q`coalesce((select ${raw(DIRECT_SHARE_RANK_CASE)} from shares s where s.artifact_id = ${raw(artIdCol)} and s.email = p.email), 0)`;

  const directComm = (artIdCol: string): Frag =>
    q`exists (select 1 from shares s where s.artifact_id = ${raw(artIdCol)} and s.email = p.email and (${raw(SHARE_ROLE_CASE)}) = 'commenter')`;

  const pExpr = principalFrag(raw("p.email"), "u");

  return q`${principalsCte}
  select principal, resource_kind, resource_id, before, after from (
    select
      ${pExpr} as principal,
      'folder' as resource_kind,
      f.id as resource_id,
      json_object(
        'd', case when f.deleted_at is not null then 1 else 0 end,
        'r', max(${subRank("f.id")}, ${parentRank(oldP)}),
        'c', case when ${subComm("f.id")} or ${parentComm(oldP)} then 1 else 0 end,
        'u', ${raw(USER_STATE_EXPR("u"))}
      ) as before,
      json_object(
        'd', case when f.deleted_at is not null then 1 else 0 end,
        'r', max(${subRank("f.id")}, ${parentRank(newP)}),
        'c', case when ${subComm("f.id")} or ${parentComm(newP)} then 1 else 0 end,
        'u', ${raw(USER_STATE_EXPR("u"))}
      ) as after
    from p
    left join users u on u.email = p.email
    join folder_paths fp on fp.ancestor_id = ${folderId}
    join folders f on f.id = fp.folder_id and f.space_id = ${spaceId}

    union all

    select
      ${pExpr} as principal,
      'artifact' as resource_kind,
      a.id as resource_id,
      json_object(
        'd', case when a.deleted_at is not null then 1 else 0 end,
        'r', max(${directRank("a.id")}, max(${subRank("a.folder_id")}, ${parentRank(oldP)})),
        'c', case when ${directComm("a.id")} or ${subComm("a.folder_id")} or ${parentComm(oldP)} then 1 else 0 end,
        'w', coalesce(a.data_writers, ''),
        'v', a.visibility,
        'u', ${raw(USER_STATE_EXPR("u"))}
      ) as before,
      json_object(
        'd', case when a.deleted_at is not null then 1 else 0 end,
        'r', max(${directRank("a.id")}, max(${subRank("a.folder_id")}, ${parentRank(newP)})),
        'c', case when ${directComm("a.id")} or ${subComm("a.folder_id")} or ${parentComm(newP)} then 1 else 0 end,
        'w', coalesce(a.data_writers, ''),
        'v', a.visibility,
        'u', ${raw(USER_STATE_EXPR("u"))}
      ) as after
    from p
    left join users u on u.email = p.email
    join folder_paths fp on fp.ancestor_id = ${folderId}
    join artifacts a on a.folder_id = fp.folder_id and a.space_id = ${spaceId}
  ) eff where eff.before <> eff.after`;
}

/**
 * SQL query producing `(principal, resource_kind, resource_id, before, after)`
 * for moving live page `artifactId` within `spaceId` from `oldFolderId` to
 * `newFolderId`.
 */
export function artifactMoveEffectSql(args: {
  artifactId: string;
  spaceId: string;
  oldFolderId: string | null;
  newFolderId: string | null;
}): Frag {
  const { artifactId, spaceId, oldFolderId, newFolderId } = args;
  const oldF = oldFolderId ?? "";
  const newF = newFolderId ?? "";

  const principalsCte = q`with p as (
    select distinct sr.grantee_id as email
    from folder_paths fp
    join folders af on af.id = fp.ancestor_id and af.deleted_at is null and af.space_id = ${spaceId}
    join share_rows sr on sr.resource_kind = 'folder' and sr.resource_id = af.id and sr.grantee_kind = 'email'
    where fp.folder_id = ${oldF} or fp.folder_id = ${newF}
  )`;

  const folderRank = (fVal: string): Frag =>
    q`coalesce((select max(${raw(ROLE_RANK_CASE("sr.role"))})
      from folder_paths fp2
      join folders af on af.id = fp2.ancestor_id and af.deleted_at is null and af.space_id = ${spaceId}
      join share_rows sr on sr.resource_kind = 'folder' and sr.resource_id = af.id
        and sr.grantee_kind = 'email' and sr.grantee_id = p.email
      where fp2.folder_id = ${fVal}), 0)`;

  const folderComm = (fVal: string): Frag =>
    q`exists (select 1
      from folder_paths fp2
      join folders af on af.id = fp2.ancestor_id and af.deleted_at is null and af.space_id = ${spaceId}
      join share_rows sr on sr.resource_kind = 'folder' and sr.resource_id = af.id
        and sr.grantee_kind = 'email' and sr.grantee_id = p.email and sr.role = 'commenter'
      where fp2.folder_id = ${fVal})`;

  const directRank = q`coalesce((select ${raw(DIRECT_SHARE_RANK_CASE)} from shares s where s.artifact_id = a.id and s.email = p.email), 0)`;
  const directComm = q`exists (select 1 from shares s where s.artifact_id = a.id and s.email = p.email and (${raw(SHARE_ROLE_CASE)}) = 'commenter')`;
  const pExpr = principalFrag(raw("p.email"), "u");

  return q`${principalsCte}
  select principal, resource_kind, resource_id, before, after from (
    select
      ${pExpr} as principal,
      'artifact' as resource_kind,
      a.id as resource_id,
      json_object(
        'd', case when a.deleted_at is not null then 1 else 0 end,
        'r', max(${directRank}, ${folderRank(oldF)}),
        'c', case when ${directComm} or ${folderComm(oldF)} then 1 else 0 end,
        'w', coalesce(a.data_writers, ''),
        'v', a.visibility,
        'u', ${raw(USER_STATE_EXPR("u"))}
      ) as before,
      json_object(
        'd', case when a.deleted_at is not null then 1 else 0 end,
        'r', max(${directRank}, ${folderRank(newF)}),
        'c', case when ${directComm} or ${folderComm(newF)} then 1 else 0 end,
        'w', coalesce(a.data_writers, ''),
        'v', a.visibility,
        'u', ${raw(USER_STATE_EXPR("u"))}
      ) as after
    from p
    left join users u on u.email = p.email
    join artifacts a on a.id = ${artifactId} and a.space_id = ${spaceId}
  ) eff where eff.before <> eff.after`;
}

// ------------------------------------------------------------ preview summary

type EffectRow = {
  principal: string;
  resource_kind: "artifact" | "folder" | "account" | "delivery";
  resource_id: string;
  before: string;
  after: string;
};

type Vec = {
  d?: number;
  r?: number;
  c?: number;
  s?: string;
  l?: number;
};

export function summarizeEffect(
  rows: readonly EffectRow[],
  opts: {
    confirmToken: string | null;
    expiresAt: string | null;
    overBound?: boolean;
  },
): AccessChangePreview {
  const gainMap = new Map<
    ShareRole,
    { people: Set<string>; pages: Set<string>; folders: Set<string> }
  >();
  const lossPeople = new Set<string>();
  const lossPages = new Set<string>();
  const lossFolders = new Set<string>();
  const shiftMap = new Map<
    string,
    {
      from: ShareRole;
      to: ShareRole;
      people: Set<string>;
      pages: Set<string>;
      folders: Set<string>;
    }
  >();
  const trashedPeople = new Set<string>();
  const trashedPages = new Set<string>();
  const trashedFolders = new Set<string>();
  let guestReactivated = false;

  for (const row of rows) {
    const b = JSON.parse(row.before) as Vec;
    const a = JSON.parse(row.after) as Vec;
    if (row.resource_kind === "account") {
      if (b.s === "removed" && b.l === 1 && a.s === "active")
        guestReactivated = true;
      continue;
    }
    if (row.resource_kind !== "artifact" && row.resource_kind !== "folder")
      continue;
    const br = b.r ?? 0;
    const ar = a.r ?? 0;
    const bWord = RANK_TO_WORD[br] ?? null;
    const aWord = RANK_TO_WORD[ar] ?? null;
    const isTrashed = b.d === 1;

    if (isTrashed) {
      if (ar > br || (a.c === 1 && b.c !== 1)) {
        trashedPeople.add(row.principal);
        if (row.resource_kind === "artifact") trashedPages.add(row.resource_id);
        else trashedFolders.add(row.resource_id);
      }
      continue;
    }

    if (bWord === null && aWord !== null) {
      let bucket = gainMap.get(aWord);
      if (!bucket) {
        bucket = { people: new Set(), pages: new Set(), folders: new Set() };
        gainMap.set(aWord, bucket);
      }
      bucket.people.add(row.principal);
      if (row.resource_kind === "artifact") bucket.pages.add(row.resource_id);
      else bucket.folders.add(row.resource_id);
    } else if (bWord !== null && aWord === null) {
      lossPeople.add(row.principal);
      if (row.resource_kind === "artifact") lossPages.add(row.resource_id);
      else lossFolders.add(row.resource_id);
    } else if (bWord !== null && aWord !== null && bWord !== aWord) {
      const key = `${bWord}->${aWord}`;
      let bucket = shiftMap.get(key);
      if (!bucket) {
        bucket = {
          from: bWord,
          to: aWord,
          people: new Set(),
          pages: new Set(),
          folders: new Set(),
        };
        shiftMap.set(key, bucket);
      }
      bucket.people.add(row.principal);
      if (row.resource_kind === "artifact") bucket.pages.add(row.resource_id);
      else bucket.folders.add(row.resource_id);
    }
  }

  const gains: AccessChangeRoleCount[] = (
    ["viewer", "commenter", "editor"] as const
  )
    .map((role) => {
      const b = gainMap.get(role);
      return b
        ? {
            role,
            people: b.people.size,
            pages: b.pages.size,
            folders: b.folders.size,
          }
        : null;
    })
    .filter((x): x is AccessChangeRoleCount => x !== null);

  const roleChanges: AccessChangeRoleShift[] = [...shiftMap.values()].map(
    (b) => ({
      from: b.from,
      to: b.to,
      people: b.people.size,
      pages: b.pages.size,
      folders: b.folders.size,
    }),
  );

  return {
    preview: true,
    confirmToken: opts.confirmToken,
    expiresAt: opts.expiresAt,
    gains,
    losses: {
      people: lossPeople.size,
      pages: lossPages.size,
      folders: lossFolders.size,
    },
    roleChanges,
    trashedOpens: {
      people: trashedPeople.size,
      pages: trashedPages.size,
      folders: trashedFolders.size,
    },
    publicLinksLost: { lost: false, pages: 0 },
    ...(guestReactivated ? { guestReactivated: true } : {}),
    ...(opts.overBound ? { overBound: true } : {}),
  };
}

/**
 * Computes the preview effect, stores it in `confirm_effects` under a fresh
 * tokenId (sweeping expired rows), and returns the AccessChangePreview with a
 * signed confirmToken.
 */
export async function storePreviewAndSign(
  env: Env,
  op: ConfirmOp,
  effectFrag: Frag,
  now: number = Date.now(),
): Promise<AccessChangePreview> {
  const tokenId = newId();
  const opHash = await hashConfirmOp(op);
  const cutoff = now - CONFIRM_TOKEN_TTL_MS;
  // Sweep expired rows, store the exact SQL effect under tokenId, and insert
  // the __meta sentinel row, then read back the stored rows in the same batch.
  const [, , , , readRes] = await env.DB.batch<EffectRow>([
    env.DB.prepare("delete from confirm_effects where created_at < ?").bind(
      cutoff,
    ),
    env.DB.prepare(
      "delete from confirm_effect_members where created_at < ?",
    ).bind(cutoff),
    env.DB.prepare(
      `insert into confirm_effects (token_id, principal, resource_kind, resource_id, before, after, created_at)
       values (?, ?, 'account', ?, ?, '1', ?)`,
    ).bind(tokenId, META_PRINCIPAL, META_RESOURCE, opHash, now),
    env.DB.prepare(
      `insert into confirm_effects (token_id, principal, resource_kind, resource_id, before, after, created_at)
       select ?, principal, resource_kind, resource_id, before, after, ? from (${effectFrag.sql})`,
    ).bind(tokenId, now, ...effectFrag.params),
    env.DB.prepare(
      `select principal, resource_kind, resource_id, before, after
       from confirm_effects where token_id = ? and principal <> ?`,
    ).bind(tokenId, META_PRINCIPAL),
  ]);
  const { token, expiresAt } = await signConfirmToken(
    env,
    tokenId,
    opHash,
    now,
  );
  return summarizeEffect(readRes?.results ?? [], {
    confirmToken: token,
    expiresAt,
  });
}

/**
 * Statements to place FIRST in a widening commit's D1 batch:
 * 1. Recompute `effectFrag` inside the batch and compare both ways (`EXCEPT`
 *    each way) with `confirm_effects` for `tokenId`, plus verify the `__meta`
 *    sentinel exists and is unexpired. If anything differs, insert an invalid
 *    `resource_kind` that triggers `confirm_effects_kind_check`, rolling back
 *    the entire batch.
 * 2. Consume the token (`DELETE FROM confirm_effects WHERE token_id = ?`).
 */
export function verifyEffectStmts(
  env: Env,
  tokenId: string,
  opHash: string,
  effectFrag: Frag,
  now: number = Date.now(),
): D1PreparedStatement[] {
  const cutoff = now - CONFIRM_TOKEN_TTL_MS;
  const checkStmt = env.DB.prepare(
    `insert into confirm_effects (token_id, principal, resource_kind, resource_id, before, after, created_at)
     select ?, '__stale', ?, '__stale', '', '', ?
     where not exists (
       select 1 from confirm_effects
       where token_id = ? and principal = ? and resource_kind = 'account'
         and resource_id = ? and before = ? and created_at >= ?
     )
     or exists (
       select principal, resource_kind, resource_id, before, after from (${effectFrag.sql})
       except
       select principal, resource_kind, resource_id, before, after
       from confirm_effects where token_id = ? and principal <> ?
     )
     or exists (
       select principal, resource_kind, resource_id, before, after
       from confirm_effects where token_id = ? and principal <> ?
       except
       select principal, resource_kind, resource_id, before, after from (${effectFrag.sql})
     )`,
  ).bind(
    tokenId,
    STALE_KIND,
    now,
    tokenId,
    META_PRINCIPAL,
    META_RESOURCE,
    opHash,
    cutoff,
    ...effectFrag.params,
    tokenId,
    META_PRINCIPAL,
    tokenId,
    META_PRINCIPAL,
    ...effectFrag.params,
  );
  const consumeStmt = env.DB.prepare(
    "delete from confirm_effects where token_id = ?",
  ).bind(tokenId);
  return [checkStmt, consumeStmt];
}
