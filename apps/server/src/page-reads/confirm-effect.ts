import {
  type AccessChangePreview,
  type AccessChangeRoleCount,
  type AccessChangeRoleShift,
  newId,
  type ShareRole,
} from "@oa/shared";
import { isSuspended } from "../auth/authz.js";
import { authConfig } from "../auth/config.js";
import { currentCred } from "../auth/cred.js";
import { evalPlanRefuses } from "../auth/dafny-policy/runtime.js";
import { deriveKey } from "../auth/keys.js";
import {
  type CanCtx,
  type PolicyAction,
  SEALED_REFUSED,
  SHARING_ACTIONS,
} from "../auth/policy.js";
import { configuredOwnerEmail, contactIdSql } from "../billing/contact.js";
import { scopedPlan } from "../billing/features.js";
import type { EffectivePlan } from "../billing/plan.js";
import { LEGACY_COMMENT } from "../db/share-role.js";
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
 *   to WIDEN_MAX_PAGES pages and WIDEN_MAX_FOLDERS folders, live
 *   and trashed counted together, enforced inside BOTH preview and commit D1
 *   batches.
 * - Preview computes the exact effect set in SQL per resource kind (`folder`,
 *   `artifact`, `account`, `delivery`) — factoring in effective space roles
 *   (`space_members`, `org_group_mappings`, `all_members_role`), caps,
 *   per-action capabilities, trashed + as-if-restored vectors, account state,
 *   and agent-request delivery — stores it in `confirm_effects` under a fresh
 *   tokenId, and returns counts only plus a signed `confirmToken` (10-min TTL).
 * - Commit enforces the size bound and recomputes each resource kind's effect
 *   inside the D1 batch, comparing both directions (`EXCEPT` each way) against
 *   `confirm_effects`. Any size overflow triggers `NOT NULL constraint failed:
 *   confirm_effects.resource_id` (409 `folder_too_large`); any effect mismatch
 *   triggers `confirm_effects_kind_check` (409 `preview_stale`), rolling back
 *   the entire batch.
 */

export const WIDEN_MAX_PAGES = 20_000;
export const WIDEN_MAX_FOLDERS = 5_000;
// Merge has its own effect query and bounded undo. It retains its original limits.
export const MERGE_BOUNDS = { pages: 2_000, folders: 500 };
// Keep each vector query within the original size envelope. At most ten
// ranges per kind, including the second pass over pages for delivery.
const FOLDER_CHUNK = 500;
const PAGE_CHUNK = 2_000;
export const CONFIRM_TOKEN_TTL_MS = 10 * 60_000;

/** Runtime size bounds for widening writes; tests may override and restore in finally. */
export const widenBounds = {
  pages: WIDEN_MAX_PAGES,
  folders: WIDEN_MAX_FOLDERS,
};

const META_PRINCIPAL = "__meta";
const META_RESOURCE = "__sentinel";
const STALE_KIND = "__STALE__";

export type ResourceKind = "artifact" | "folder" | "account" | "delivery";
export type Frag = { sql: string; params: unknown[] };
type IdRange = { start?: string; end?: string };
type SubtreeRanges = { pageRanges: IdRange[]; folderRanges: IdRange[] };
export type EffectPart = {
  kind: ResourceKind | "members";
  frag: Frag;
  range?: IdRange;
};
export type EffectParts = readonly EffectPart[];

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
  return { sql: sql.replace(/\s+/g, " ").trim(), params };
}

const raw = (sql: string): Frag => ({ sql, params: [] });

export type ConfirmOp =
  | { action: "artifact.bulk_move_folder"; actorId: string; snapshot: string }
  | {
      action: "folder.share";
      actorId: string;
      itemId: string;
      sourceId: string;
      destinationId: string;
      granteeKind: "email";
      granteeId: string;
      role: ShareRole;
      /** Previewed direct share row state: `"none"` when absent, or `${id}:${role}` when present. */
      priorRow: string;
    }
  | {
      action: "folder.move";
      actorId: string;
      itemId: string;
      sourceId: string;
      destinationId: string;
      itemName: string;
      sourcePath: string;
      destPath: string;
      rootSpaceName: string;
    }
  | {
      action: "folder.merge";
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
      itemVersion: number;
      itemTitle: string;
      sourcePath: string;
      destPath: string;
      rootSpaceName: string;
    };

export type SizeBoundTarget = {
  folderId: string;
  spaceId: string;
  bounds?: typeof widenBounds;
};

/**
 * Widening classification per docs/design/share-row.md "Previews and
 * confirmation": any new share, or any role change that adds a capability in
 * SOME cap state (uncapped, guest, restricted).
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

export const ROLE_RANK: Record<ShareRole, number> = {
  viewer: 1,
  commenter: 2,
  editor: 3,
};

const canonicalOpJson = (op: ConfirmOp): string => {
  if (op.action === "artifact.bulk_move_folder")
    return JSON.stringify([op.action, op.actorId, op.snapshot]);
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
      op.priorRow,
    ]);
  }
  if (op.action === "folder.move") {
    return JSON.stringify([
      op.action,
      op.actorId,
      op.itemId,
      op.sourceId,
      op.destinationId,
      op.itemName,
      op.sourcePath,
      op.destPath,
      op.rootSpaceName,
    ]);
  }
  if (op.action === "artifact.move_folder") {
    return JSON.stringify([
      op.action,
      op.actorId,
      op.itemId,
      op.sourceId,
      op.destinationId,
      op.itemVersion,
      op.itemTitle,
      op.sourcePath,
      op.destPath,
      op.rootSpaceName,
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

export const folderTooLarge = (bounds = widenBounds) =>
  new ApiError(
    "folder_too_large",
    `This folder has more than ${bounds.pages.toLocaleString("en-US")} pages or ${bounds.folders.toLocaleString("en-US")} folders including itself. Share or move a smaller folder.`,
  );

export const confirmInApp = () =>
  new ApiError(
    "confirm_in_app",
    "Confirm this change in the Open Artifacts web app.",
  );

/**
 * Enforces that a widening commit runs in a member's browser session — never
 * under an OAuth grant or PAT credential, even if the caller passed
 * `interactive: true`.
 */
export function requireInteractiveCommit(opts: { interactive: boolean }): void {
  const cred = currentCred();
  if (
    !opts.interactive ||
    (cred !== null &&
      (cred.kind === "oauth_grant" ||
        cred.kind === "pat" ||
        cred.kind === "machine"))
  ) {
    throw confirmInApp();
  }
}

export const isPreviewStaleError = (e: unknown): boolean =>
  /CHECK constraint failed: (?:confirm_effects_kind_check|resource_kind IN \('artifact', 'folder', 'account', 'delivery'\))/i.test(
    String((e as Error)?.message),
  );

export const isFolderTooLargeError = (e: unknown): boolean =>
  /NOT NULL constraint failed: confirm_effects\.resource_id/i.test(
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
 * Verifies the HMAC signature on `token` and extracts its `tokenId` and `exp`
 * without requiring the full `ConfirmOp` (internal to `page-reads/`).
 */
export async function parseConfirmTokenId(
  env: Env,
  token: string,
): Promise<{ tokenId: string; exp: number } | null> {
  const dot = token.indexOf(".");
  if (dot <= 0 || dot === token.length - 1 || token.indexOf(".", dot + 1) >= 0)
    return null;
  const body = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const key = await deriveKey(env, "oa:confirm-token");
  if (!(await hmacVerify(key, body, sig))) return null;
  const rawBytes = b64urlDecode(body);
  if (!rawBytes) return null;
  try {
    const parsed = JSON.parse(dec.decode(rawBytes)) as TokenPayload;
    if (
      !parsed ||
      typeof parsed.tid !== "string" ||
      typeof parsed.exp !== "number"
    )
      return null;
    return { tokenId: parsed.tid, exp: parsed.exp };
  } catch {
    return null;
  }
}

/** Removes stored preview rows for `tokenId` (e.g. cancelled or aborted Ask card). */
export async function deleteConfirmEffect(
  env: Env,
  tokenId: string,
): Promise<void> {
  await env.DB.batch([
    env.DB.prepare("delete from confirm_effects where token_id = ?").bind(
      tokenId,
    ),
    env.DB.prepare(
      "delete from confirm_effect_members where token_id = ?",
    ).bind(tokenId),
  ]);
}

/**
 * A range is a query plan, never the source of truth. Both ends of the full
 * key space are open. Even if a page arrives, disappears or changes buckets
 * after preflight, every current AND every stored id belongs to exactly one
 * interval. Never page the two sides independently by LIMIT/OFFSET.
 */
function inRange(column: string, range?: IdRange): Frag {
  const col = raw(column);
  const lo =
    range?.start === undefined ? raw("1") : q`${col} >= ${range.start}`;
  const hi = range?.end === undefined ? raw("1") : q`${col} < ${range.end}`;
  return q`${lo} and ${hi}`;
}

/** One comparison for both read-only Ask freshness and atomic confirmation.
 * Materialize the expensive current vectors once per chunk, then EXCEPT both
 * ways, including the identities represented by each principal class. */
function effectDiff(tokenId: string, part: EffectPart): Frag {
  const stored =
    part.kind === "members"
      ? q`select class_key, user_id from confirm_effect_members where token_id = ${tokenId}`
      : q`select principal, resource_kind, resource_id, before, after
        from confirm_effects indexed by confirm_effects_range
        where token_id = ${tokenId} and resource_kind = ${part.kind}
          and principal <> ${META_PRINCIPAL}
          and ${inRange(part.kind === "delivery" ? "substr(resource_id, instr(resource_id, '/') + 1)" : "resource_id", part.range)}`;
  return q`with current_effect as materialized (${part.frag}),
                 stored_effect as materialized (${stored})
    select 1 as diff where exists (select * from current_effect except select * from stored_effect)
      or exists (select * from stored_effect except select * from current_effect)`;
}

/** Read-only preflight. The write repeats all checks in its own transaction. */
export async function isStoredEffectFresh(
  env: Env,
  tokenId: string,
  opHash: string,
  parts: EffectParts,
  now: number = Date.now(),
): Promise<boolean> {
  const cutoff = now - CONFIRM_TOKEN_TTL_MS;
  const metaStmt = env.DB.prepare(
    `select 1 as ok from confirm_effects
     where token_id = ? and principal = ? and resource_kind = 'account'
       and resource_id = ? and before = ? and created_at >= ?
     limit 1`,
  ).bind(tokenId, META_PRINCIPAL, META_RESOURCE, opHash, cutoff);
  const diffStmts = parts.map((p) => {
    const diff = effectDiff(tokenId, p);
    return env.DB.prepare(diff.sql).bind(...diff.params);
  });
  const [meta, ...diffs] = await env.DB.batch([metaStmt, ...diffStmts]);
  return !!meta?.results.length && diffs.every((r) => !r.results.length);
}

// Use the closure's ancestor index followed by the folder range index.
// No unbounded scan of unrelated pages, even on an already oversized tree.
// page-read-ok: ids only, after folder authorization, for planning and checking the batch
const subtreeFolders = `select f.id from folder_paths fp
  cross join folders f on f.id = fp.folder_id
  where fp.ancestor_id = ?1 and f.space_id = ?2`;
// page-read-ok: ids only, after folder authorization, for planning and checking the batch
const subtreePages = `select a.id from folder_paths fp
  cross join artifacts a on a.folder_id = fp.folder_id
  where fp.ancestor_id = ?1 and a.space_id = ?2`;

function ranges(cuts: string): IdRange[] {
  const ids = JSON.parse(cuts) as string[];
  return [...ids, undefined].map((end, i) => ({ start: ids[i - 1], end }));
}

/**
 * Read at most limit + 1 ids per kind, returning only counts and chunk
 * boundaries. The batch independently checks the limits before writing.
 */
export async function countSubtreeSize(
  env: Env,
  folderId: string,
  spaceId: string,
  bounds = widenBounds,
): Promise<
  SubtreeRanges & { folders: number; pages: number; overBound: boolean }
> {
  const stats = (ids: string, limit: string, chunk: number) =>
    `select count(*) as n, json_group_array(id order by rn)
      filter (where rn > 1 and (rn - 1) % ${chunk} = 0) as cuts
     from (select id, row_number() over (order by id) as rn from (${ids} limit ${limit}))`;
  const row = await env.DB.prepare(
    `select f.n as folders, a.n as pages, f.cuts as folderCuts, a.cuts as pageCuts
       from (${stats(subtreeFolders, "?3", FOLDER_CHUNK)}) f
       cross join (${stats(subtreePages, "?4", PAGE_CHUNK)}) a`,
  )
    .bind(folderId, spaceId, bounds.folders + 1, bounds.pages + 1)
    .first<{
      folders: number;
      pages: number;
      folderCuts: string;
      pageCuts: string;
    }>();
  if (!row) throw previewStale();
  return {
    folders: row.folders,
    pages: row.pages,
    overBound: row.folders > bounds.folders || row.pages > bounds.pages,
    folderRanges: ranges(row.folderCuts),
    pageRanges: ranges(row.pageCuts),
  };
}

/**
 * In-batch size-bound guard statement: counts BOTH live and trashed folders
 * and pages in `target.folderId`'s subtree inside the D1 transaction. If
 * either bound is exceeded, inserts NULL into `confirm_effects.resource_id`,
 * rolling back the entire batch with `NOT NULL constraint failed:
 * confirm_effects.resource_id` (mapped to 409 `folder_too_large`).
 */
export function sizeBoundCheckStmt(
  env: Env,
  tokenId: string,
  target: SizeBoundTarget,
  now: number,
): D1PreparedStatement {
  const bounds = target.bounds ?? widenBounds;
  return env.DB.prepare(
    `insert into confirm_effects (token_id, principal, resource_kind, resource_id, before, after, created_at)
     select ?3, '__too_large', 'folder', null, '', '', ?4
     where exists (${subtreeFolders} limit 1 offset ?5)
        or exists (${subtreePages} limit 1 offset ?6)`,
  ).bind(
    target.folderId,
    target.spaceId,
    tokenId,
    now,
    bounds.folders,
    bounds.pages,
  );
}

// ------------------------------------------------------------------ SQL helpers

const ROLE_RANK_CASE = (col: string) =>
  `case ${col} when 'editor' then 3 when 'commenter' then 2 when 'viewer' then 1 else 0 end`;

const SPACE_ROLE_RANK_CASE = (col: string) =>
  `case ${col} when 'manager' then 3 when 'editor' then 2 when 'viewer' then 1 else 0 end`;

const DIRECT_SHARE_ROLE = `case when s.role = 'viewer' and (s.can_comment = 1 or ${LEGACY_COMMENT.replaceAll("shares.", "s.")}) then 'commenter' else s.role end`;
const DIRECT_SHARE_RANK_CASE = `case (${DIRECT_SHARE_ROLE}) when 'editor' then 3 when 'commenter' then 2 when 'viewer' then 1 else 0 end`;

const USER_STATE_EXPR = (alias: string) =>
  `coalesce(${alias}.role || ':' || ${alias}.status || ':' || ${alias}.restricted_manual || ':' || ${alias}.restricted_sync, 'pending')`;

const CAP_EXPR = (
  u: string,
  guestsRo: number,
  hasPlanLock: boolean,
  ownerEmailCol: string,
) =>
  `case when ${u}.id is null then null when ${u}.restricted_manual <> 0 or ${u}.restricted_sync <> 0 then 'restricted' when ${u}.role = 'guest' and ${guestsRo} = 1 then 'guest'${
    hasPlanLock
      ? ` when not (${u}.role = 'owner' and ${u}.id is ${contactIdSql(ownerEmailCol)}) then 'plan'`
      : ""
  } else null end`;

/**
 * Effective space role rank (0..3) in `sp` for user `u`: max of
 * `space_members`, `org_group_mappings` (via `directory_members`), and
 * `spaces.all_members_role` (for active, non-read-capped team members).
 */
const SPACE_RANK_EXPR = (u: string, sp: string) =>
  `case when ${u}.id is null or ${u}.status <> 'active' or ${sp}.kind <> 'shared' then 0 else max(
    coalesce((select max(${SPACE_ROLE_RANK_CASE("sm.role")}) from space_members sm where sm.space_id = ${sp}.id and sm.user_id = ${u}.id), 0),
    coalesce((select max(${SPACE_ROLE_RANK_CASE("ogm.role")}) from org_group_mappings ogm cross join directory_members dm on dm.group_id = ogm.group_id and dm.user_id = ${u}.id), 0),
    case when ${u}.role in ('owner','admin','member') and ${u}.restricted_manual = 0 and ${u}.restricted_sync = 0 then ${SPACE_ROLE_RANK_CASE(`${sp}.all_members_role`)} else 0 end
  ) end`;

const UNCAPPED_LEVEL_OVER_COLS = (
  rCol: string,
  vExpr: string,
  tmExpr: string,
) =>
  `case when sl = 1 and own = 0 then null
   when own = 1 then 'owner'
   when sr = 3 then 'manager'
   when max(sr, case when ${rCol} = 3 then 2 when ${rCol} in (1,2) then 1 else 0 end) = 2 then 'editor'
   when max(sr, case when ${rCol} = 3 then 2 when ${rCol} in (1,2) then 1 else 0 end) = 1 then 'viewer'
   when ${vExpr} = 'team' and ${tmExpr} = 1 and (cap is null or cap = 'plan') then 'viewer'
   when ${vExpr} = 'public' then 'viewer'
   else null end`;

const CAPPED_LEVEL_EXPR = (ulvlCol: string) =>
  `case when ${ulvlCol} is null then null when cap is not null then 'viewer' else ${ulvlCol} end`;

const TRASH_LEVEL_OVER_COLS = `case when d = 0 or cap is not null or (sl = 1 and own = 0) then null when own = 1 then 'owner' when sr = 3 then 'manager' else null end`;

type PlanSqlCtx = {
  planMode: CanCtx["plan"];
  suspended: boolean;
  hasPlanLock: boolean;
  ownerEmail: string;
};

const planSqlCtxOf = (
  env: Env,
  plan: EffectivePlan | null | undefined,
): PlanSqlCtx => {
  const p = plan === undefined ? scopedPlan() : plan;
  const planMode = p?.lock?.mode ?? null;
  return {
    planMode,
    suspended: isSuspended(p),
    hasPlanLock: planMode !== null,
    ownerEmail: configuredOwnerEmail(env),
  };
};

const WRAP_FOLDER_VECTORS = (
  ctePrefix: Frag,
  innerSql: string,
  planCtx: PlanSqlCtx,
  range?: IdRange,
): Frag =>
  q`${ctePrefix},
  fr1 as materialized (${raw(innerSql)} ${range ? q`where ${inRange("f.id", range)}` : raw("")}),
  fr2 as materialized (select *,
    ${raw(UNCAPPED_LEVEL_OVER_COLS("r_b", "'private'", "0"))} as ulvl_b,
    ${raw(UNCAPPED_LEVEL_OVER_COLS("r_a", "'private'", "0"))} as ulvl_a,
    ${raw(TRASH_LEVEL_OVER_COLS)} as tlvl
    from fr1),
  fr3 as materialized (select *,
    ${raw(CAPPED_LEVEL_EXPR("ulvl_b"))} as lvl_b,
    ${raw(CAPPED_LEVEL_EXPR("ulvl_a"))} as lvl_a
    from fr2),
  fe as materialized (select principal, 'folder' as resource_kind, rid as resource_id,
    json_object('d',d,'sr',sr,'r',r_b,'c',c_b,'lvl',lvl_b,'ulvl',ulvl_b,'tlvl',tlvl,'cap',cap,'sealed',sl,'pl',pl,'pm',${planCtx.planMode},'sus',${planCtx.suspended ? 1 : 0},'u',u) as before,
    json_object('d',d,'sr',sr,'r',r_a,'c',c_a,'lvl',lvl_a,'ulvl',ulvl_a,'tlvl',tlvl,'cap',cap,'sealed',sl,'pl',pl,'pm',${planCtx.planMode},'sus',${planCtx.suspended ? 1 : 0},'u',u) as after
    from fr3)
  select principal, resource_kind, resource_id, before, after from fe where before <> after`;

/**
 * Compile-time exhaustive map of every `PolicyAction` (from `auth/policy.ts`).
 * Any new `PolicyAction` added without updating this map is a TypeScript error.
 * Indices 0..3 MUST remain `view`, `comments.write`, `data.write`, `publish`
 * (read, comment, liveWrite, edit — indexed by `summarizeEffect`'s `actBit`).
 */
const ALL_POLICY_ACTIONS_MAP: Record<PolicyAction, true> = {
  view: true,
  "comments.write": true,
  "data.write": true,
  publish: true,
  versions: true,
  "version.file": true,
  "thumbnail.read": true,
  "content.mint": true,
  "data.read": true,
  events: true,
  subscribe: true,
  "comments.read": true,
  "comments.moderate": true,
  "version.text": true,
  restore: true,
  upload: true,
  "thumbnail.write": true,
  storage: true,
  copy: true,
  share: true,
  unshare: true,
  visibility: true,
  delete: true,
  undelete: true,
  "data.reset": true,
  move: true,
  transfer: true,
  "data.seed": true,
  anonId: true,
  "presenter.notes": true,
};

/**
 * Ordered list of every `PolicyAction` encoded in `acts` on page effect
 * vectors — factoring in `can()`, `planRefuses()`, `SEALED_REFUSED`, and
 * `sharingCaller()` (`liftsPlanCap`).
 */
export const PAGE_EFFECT_ACTIONS = Object.keys(
  ALL_POLICY_ACTIONS_MAP,
) as readonly PolicyAction[];

function pageActionBitExpr(
  action: PolicyAction,
  r: string,
  c: string,
  lvl: string,
  ulvl: string,
  planMode: CanCtx["plan"],
  suspended: boolean,
): string {
  const pOk = !evalPlanRefuses(action, {
    cap: null,
    personal: true,
    anonymous: false,
    plan: planMode,
    suspended,
  });
  const sOk = !evalPlanRefuses(action, {
    cap: null,
    personal: false,
    anonymous: false,
    plan: planMode,
    suspended,
  });
  if (!pOk && !sOk) return "'0'";
  const planCond = pOk && sOk ? "" : pOk ? " and ps = 1" : " and ps = 0";
  const sealedCond = SEALED_REFUSED.has(action) ? " and sl = 0" : "";
  const canLiftPlan =
    SHARING_ACTIONS.has(action) && (action === "unshare" || !suspended);
  const effCap = canLiftPlan
    ? "(case when cap = 'plan' then null else cap end)"
    : "cap";
  const effLvl = canLiftPlan
    ? `(case when cap = 'plan' then ${ulvl} else ${lvl} end)`
    : lvl;
  let rule: string;
  switch (action) {
    case "view":
    case "versions":
    case "version.file":
    case "thumbnail.read":
    case "content.mint":
    case "data.read":
    case "events":
    case "subscribe":
      rule = "1 = 1";
      break;
    case "comments.read":
      rule = `(${effLvl} <> 'viewer' or ${r} <> 1 or inh = 1)`;
      break;
    case "comments.write":
      rule = `(case when ${effCap} is not null then (${effCap} = 'guest' and ${c} = 1) else (${effLvl} <> 'viewer' or ${r} <> 1 or inh = 1) end)`;
      break;
    case "data.write":
      rule = `(case when ${effCap} is not null then (${effCap} = 'guest' and ${c} = 1 and dw = 'viewers') else (dw = 'viewers' or ${effLvl} <> 'viewer') end)`;
      break;
    case "comments.moderate":
    case "version.text":
    case "publish":
    case "restore":
    case "upload":
      rule = `(${effCap} is null and ${effLvl} <> 'viewer')`;
      break;
    case "storage":
    case "copy":
      rule = `(${effCap} is null)`;
      break;
    case "thumbnail.write":
      rule = `(${effCap} is null and (${effLvl} <> 'viewer' or ${r} > 0 or (v = 'team' and tm = 1)))`;
      break;
    case "transfer":
      rule = `(${effCap} is null and ${effLvl} = 'owner' and ps = 1)`;
      break;
    case "data.seed":
      rule = `(${effCap} is null and ${effLvl} = 'owner')`;
      break;
    case "share":
    case "unshare":
    case "visibility":
    case "delete":
    case "undelete":
    case "data.reset":
    case "move":
      rule = `(${effCap} is null and ${effLvl} in ('manager','owner'))`;
      break;
    case "presenter.notes":
      rule = `((${effCap} is null or ${effCap} = 'plan') and ${effLvl} <> 'viewer')`;
      break;
    case "anonId":
      return "'0'";
  }
  return `(case when ${effLvl} is not null${planCond}${sealedCond} and ${rule} then '1' else '0' end)`;
}

/**
 * Compact page capability JSON object over short column aliases:
 * `acts` is a bitstring matching `PAGE_EFFECT_ACTIONS` (every `PolicyAction`) —
 * factoring in `can()`, `planRefuses()`, `SEALED_REFUSED`, and per-action
 * `sharingCaller()` normalization (`liftsPlanCap`).
 */
const PAGE_JSON_SIDE = (
  r: string,
  c: string,
  lvl: string,
  ulvl: string,
  planCtx: PlanSqlCtx,
) => {
  const bits = PAGE_EFFECT_ACTIONS.map((a) =>
    pageActionBitExpr(a, r, c, lvl, ulvl, planCtx.planMode, planCtx.suspended),
  ).join(" || ");
  const pmSql = planCtx.planMode ? `'${planCtx.planMode}'` : "null";
  return `json_object(
    'd',d,'sr',sr,'r',${r},'c',${c},'lvl',${lvl},'ulvl',${ulvl},'tlvl',tlvl,
    'acts',${bits},
    'cap',cap,'w',dw,'v',v,'pm',${pmSql},'sus',${planCtx.suspended ? 1 : 0},'u',u
  )`;
};

const WRAP_PAGE_VECTORS = (
  ctePrefix: Frag,
  innerSql: string,
  planCtx: PlanSqlCtx,
  range?: IdRange,
): Frag =>
  q`${ctePrefix},
  ar1 as materialized (${raw(innerSql)} ${range ? q`where ${inRange("a.id", range)}` : raw("")}),
  ar2 as materialized (select *,
    ${raw(UNCAPPED_LEVEL_OVER_COLS("r_b", "v", "tm"))} as ulvl_b,
    ${raw(UNCAPPED_LEVEL_OVER_COLS("r_a", "v", "tm"))} as ulvl_a,
    ${raw(TRASH_LEVEL_OVER_COLS)} as tlvl,
    case when sr > 0 or v = 'public' or (v = 'team' and tm = 1 and (cap is null or cap = 'plan')) then 1 else 0 end as inh
    from ar1),
  ar3 as materialized (select *,
    ${raw(CAPPED_LEVEL_EXPR("ulvl_b"))} as lvl_b,
    ${raw(CAPPED_LEVEL_EXPR("ulvl_a"))} as lvl_a
    from ar2),
  ae as materialized (select principal, 'artifact' as resource_kind, rid as resource_id,
    ${raw(PAGE_JSON_SIDE("r_b", "c_b", "lvl_b", "ulvl_b", planCtx))} as before,
    ${raw(PAGE_JSON_SIDE("r_a", "c_a", "lvl_a", "ulvl_a", planCtx))} as after
    from ar3)
  select principal, resource_kind, resource_id, before, after from ae where before <> after`;

const SENDER_INSIDE_EXPR = (su: string, domainsJson: string) =>
  domainsJson === "[]"
    ? `(${su}.status = 'active' and ${su}.role in ('owner','admin','member'))`
    : `(${su}.status = 'active' and ${su}.role in ('owner','admin','member') and (${su}.role in ('owner','admin') or substr(${su}.email, instr(${su}.email, '@') + 1) in (select value from json_each(${domainsJson}))))`;

const SENDER_CAN_EDIT_EXPR = (
  su: string,
  sp: string,
  shareRankExpr: string,
  guestsRo: number,
  hasPlanLock: boolean,
  ownerEmailCol: string,
) =>
  `(a.deleted_at is null and ${su}.status = 'active' and ${su}.restricted_manual = 0 and ${su}.restricted_sync = 0 and (${su}.role <> 'guest' or ${guestsRo} = 0)${
    hasPlanLock
      ? ` and (${su}.role = 'owner' and ${su}.id is ${contactIdSql(ownerEmailCol)})`
      : ""
  }
    and not exists (select 1 from folders sf where sf.id = a.folder_id and sf.kind = 'sealed' and not (${sp}.kind <> 'shared' and ${sp}.id = ${su}.id))
    and ((${sp}.kind <> 'shared' and ${sp}.id = ${su}.id) or ${SPACE_RANK_EXPR(su, sp)} >= 2 or ${shareRankExpr} = 3))`;

const SCOPE_COVERS_EXPR = `max(case when al.scope = 'all' or al.artifact_id = a.id
  or (al.scope = 'space' and al.space_id = a.space_id
    and exists (select 1 from spaces sp2 where sp2.id = al.space_id and sp2.kind = 'shared' and sp2.deleted_at is null)
    and exists (select 1 from versions v where v.artifact_id = a.id and v.created_by = al.owner_id and (v.agent_name is not null or v.agent_via is not null)))
  then 1 else 0 end) = 1`;

/** Bound the vector CTEs before they fan out over the audience. All chunks
 * share a single D1 batch, one token and one summary, including delivery. */
function subtreeEffects(
  ranges: SubtreeRanges | undefined,
  people: Frag,
  folderInner: string,
  pageInner: string,
  plan: PlanSqlCtx,
  delivery: (range: IdRange) => Frag,
): EffectPart[] {
  const { pageRanges, folderRanges } = ranges ?? {
    pageRanges: [{}],
    folderRanges: [{}],
  };
  return [
    ...folderRanges.map(
      (range): EffectPart => ({
        kind: "folder",
        range,
        frag: WRAP_FOLDER_VECTORS(people, folderInner, plan, range),
      }),
    ),
    ...pageRanges.map(
      (range): EffectPart => ({
        kind: "artifact",
        range,
        frag: WRAP_PAGE_VECTORS(people, pageInner, plan, range),
      }),
    ),
    ...pageRanges.map(
      (range): EffectPart => ({
        kind: "delivery",
        range,
        frag: delivery(range),
      }),
    ),
  ];
}

/**
 * Per-kind SQL queries producing `(principal, resource_kind, resource_id,
 * before, after)` for a folder share or role change on `folderId` for
 * canonical `email` to `nextRole`. Only rows where `before <> after` are
 * emitted. Split per kind to keep each SQLite statement compact and fast.
 */
export function folderShareEffectSql(args: {
  env: Env;
  ranges?: SubtreeRanges;
  folderId: string;
  spaceId: string;
  email: string;
  nextRole: ShareRole;
  now?: number;
  plan?: EffectivePlan | null;
}): EffectParts {
  const { env, folderId, spaceId, email, nextRole } = args;
  const now = args.now ?? Date.now();
  const cfg = authConfig(env);
  const planCtx = planSqlCtxOf(env, args.plan);
  const nextRank = ROLE_RANK[nextRole];
  const nextCommenter = nextRole === "commenter" ? 1 : 0;
  const guestsRo = cfg.guestsReadOnly ? 1 : 0;
  const domainsJson = JSON.stringify(cfg.domains);

  const afLiveOrTrashed = (includeTrashedCond?: string) =>
    includeTrashedCond
      ? `(af.deleted_at is null or ${includeTrashedCond})`
      : "af.deleted_at is null";

  const beforeRank = (col: string, includeTrashedCond?: string) =>
    `coalesce((select max(${ROLE_RANK_CASE("sr.role")}) from folder_paths fp2 join folders af on af.id = fp2.ancestor_id and ${afLiveOrTrashed(includeTrashedCond)} and af.space_id = cfg.space_id join share_rows sr on sr.resource_kind = 'folder' and sr.resource_id = af.id and sr.grantee_kind = 'email' and sr.grantee_id = cfg.email where fp2.folder_id = ${col}), 0)`;

  const beforeComm = (col: string, includeTrashedCond?: string) =>
    `case when exists (select 1 from folder_paths fp2 join folders af on af.id = fp2.ancestor_id and ${afLiveOrTrashed(includeTrashedCond)} and af.space_id = cfg.space_id join share_rows sr on sr.resource_kind = 'folder' and sr.resource_id = af.id and sr.grantee_kind = 'email' and sr.grantee_id = cfg.email and sr.role = 'commenter' where fp2.folder_id = ${col}) then 1 else 0 end`;

  const afterRankOther = (col: string, includeTrashedCond?: string) =>
    `coalesce((select max(${ROLE_RANK_CASE("sr.role")}) from folder_paths fp2 join folders af on af.id = fp2.ancestor_id and ${afLiveOrTrashed(includeTrashedCond)} and af.space_id = cfg.space_id join share_rows sr on sr.resource_kind = 'folder' and sr.resource_id = af.id and sr.grantee_kind = 'email' and sr.grantee_id = cfg.email where fp2.folder_id = ${col} and af.id <> cfg.folder_id), 0)`;

  const afterCommOther = (col: string, includeTrashedCond?: string) =>
    `exists (select 1 from folder_paths fp2 join folders af on af.id = fp2.ancestor_id and ${afLiveOrTrashed(includeTrashedCond)} and af.space_id = cfg.space_id join share_rows sr on sr.resource_kind = 'folder' and sr.resource_id = af.id and sr.grantee_kind = 'email' and sr.grantee_id = cfg.email and sr.role = 'commenter' where fp2.folder_id = ${col} and af.id <> cfg.folder_id)`;

  const directRank = (artIdCol: string, emailCol: string) =>
    `coalesce((select ${DIRECT_SHARE_RANK_CASE} from shares s where s.artifact_id = ${artIdCol} and s.email = ${emailCol}), 0)`;

  const directComm = (artIdCol: string, emailCol: string) =>
    `exists (select 1 from shares s where s.artifact_id = ${artIdCol} and s.email = ${emailCol} and (${DIRECT_SHARE_ROLE}) = 'commenter')`;

  const granteeCte = q`with cfg as (
    select ${folderId} as folder_id, ${spaceId} as space_id, ${email} as email,
      ${nextRank} as next_rank, ${nextCommenter} as next_comm, ${planCtx.ownerEmail} as owner_email
  ),
  grantee as materialized (
    select
      case when u.id is not null then 'u:' || u.id else 'e:' || cfg.email end as principal,
      ${raw(USER_STATE_EXPR("u"))} as user_state,
      ${raw(CAP_EXPR("u", guestsRo, planCtx.hasPlanLock, "cfg.owner_email"))} as cap,
      case when u.role in ('owner','admin','member') then 1 else 0 end as is_team,
      case when sp.kind <> 'shared' and sp.id = u.id then 1 else 0 end as own_personal,
      case when sp.kind <> 'shared' then 1 else 0 end as personal,
      ${raw(SPACE_RANK_EXPR("u", "sp"))} as space_rank,
      coalesce(sp.public_links, 0) as public_links
    from cfg join spaces sp on sp.id = cfg.space_id left join users u on u.email = cfg.email
  )`;

  const folderInner = `select g.principal, f.id as rid,
    case when f.deleted_at is not null then 1 else 0 end as d,
    g.own_personal as own, g.space_rank as sr,
    ${beforeRank("f.id", "f.deleted_at is not null")} as r_b, ${beforeComm("f.id", "f.deleted_at is not null")} as c_b,
    max(${afterRankOther("f.id", "f.deleted_at is not null")}, cfg.next_rank) as r_a,
    case when ${afterCommOther("f.id", "f.deleted_at is not null")} or cfg.next_comm = 1 then 1 else 0 end as c_a,
    g.cap, case when f.kind = 'sealed' then 1 else 0 end as sl, g.public_links as pl, g.user_state as u
    from cfg cross join grantee g
    join folder_paths fp on fp.ancestor_id = cfg.folder_id
    join folders f on f.id = fp.folder_id and f.space_id = cfg.space_id`;

  const pageInner = `select g.principal, a.id as rid,
    case when a.deleted_at is not null then 1 else 0 end as d,
    g.own_personal as own, g.personal as ps, g.space_rank as sr,
    max(${directRank("a.id", "cfg.email")}, ${beforeRank("a.folder_id", "a.deleted_at is not null")}) as r_b,
    case when ${directComm("a.id", "cfg.email")} or ${beforeComm("a.folder_id", "a.deleted_at is not null")} = 1 then 1 else 0 end as c_b,
    max(${directRank("a.id", "cfg.email")}, max(${afterRankOther("a.folder_id", "a.deleted_at is not null")}, cfg.next_rank)) as r_a,
    case when ${directComm("a.id", "cfg.email")} or ${afterCommOther("a.folder_id", "a.deleted_at is not null")} or cfg.next_comm = 1 then 1 else 0 end as c_a,
    a.visibility as v,
    case when a.data_writers = 'viewers' and a.allow_anonymous_writes = 1 then 'viewers' else 'editors' end as dw,
    g.is_team as tm, g.cap, case when pf.kind = 'sealed' then 1 else 0 end as sl, g.user_state as u
    from cfg cross join grantee g
    cross join folder_paths fp on fp.ancestor_id = cfg.folder_id
    cross join artifacts a on a.folder_id = fp.folder_id and a.space_id = cfg.space_id
    cross join folders pf on pf.id = fp.folder_id and pf.space_id = cfg.space_id`;

  const holdsBeforeFrag = raw(
    holdsLiveGrantRaw("t.email", { trashedPages: false }),
  );
  // A direct or higher inherited grant can hide the entire delta on a page.
  // Bind even these ids to the preview. Sorted 16-byte ids fit comfortably
  // inside one D1 value per kind (380,001 bytes for 20,000 pages).
  const accountFrag = q`select principal, resource_kind, resource_id, before, after from (
    select
      case when u.id is not null then 'u:' || u.id else 'e:' || t.email end as principal,
      'account' as resource_kind, t.email as resource_id,
      json_object('g', case when ${holdsBeforeFrag} then 1 else 0 end, 's', coalesce(u.status, 'pending'), 'l', coalesce(u.guest_lapsed, 0), 'r', coalesce(u.role, 'pending')) as before,
      json_object('g', 1, 's', case when u.role = 'guest' and u.status = 'removed' and u.guest_lapsed = 1 and u.erase_claimed_at is null then 'active' else coalesce(u.status, 'pending') end, 'l', case when u.role = 'guest' and u.status = 'removed' and u.guest_lapsed = 1 and u.erase_claimed_at is null then 0 else coalesce(u.guest_lapsed, 0) end, 'r', coalesce(u.role, 'pending')) as after
    from (select ${email} as email) t left join users u on u.email = t.email
  ) ac where ac.before <> ac.after
  union all
  select '__state', 'account', 'folders', json_group_array(f.id order by f.id), '1'
  from folder_paths fp cross join folders f on f.id = fp.folder_id
  where fp.ancestor_id = ${folderId} and f.space_id = ${spaceId}
  union all
  select '__state', 'account', 'pages', json_group_array(a.id order by a.id), '1'
  from folder_paths fp cross join artifacts a on a.folder_id = fp.folder_id
  where fp.ancestor_id = ${folderId} and a.space_id = ${spaceId}`;

  const senderFolderRankBefore = `coalesce((select max(${ROLE_RANK_CASE("sr.role")}) from folder_paths fp2 join folders af on af.id = fp2.ancestor_id and af.deleted_at is null and af.space_id = cfg.space_id join share_rows sr on sr.resource_kind = 'folder' and sr.resource_id = af.id and sr.grantee_kind = 'email' and sr.grantee_id = su.email where fp2.folder_id = a.folder_id), 0)`;
  const senderFolderRankAfter = `case when su.email = cfg.email then max(coalesce((select max(${ROLE_RANK_CASE("sr.role")}) from folder_paths fp2 join folders af on af.id = fp2.ancestor_id and af.deleted_at is null and af.space_id = cfg.space_id join share_rows sr on sr.resource_kind = 'folder' and sr.resource_id = af.id and sr.grantee_kind = 'email' and sr.grantee_id = su.email where fp2.folder_id = a.folder_id and af.id <> cfg.folder_id), 0), cfg.next_rank) else ${senderFolderRankBefore} end`;
  const pageOpenBase = `(a.visibility = 'public'
    or exists (select 1 from space_members sm join users gu on gu.id = sm.user_id where sm.space_id = a.space_id and gu.role = 'guest')
    or exists (select 1 from shares s join users gu on gu.email = s.email where s.artifact_id = a.id and gu.role = 'guest')
    or exists (select 1 from folder_paths fp2 join folders af on af.id = fp2.ancestor_id and af.deleted_at is null and af.space_id = a.space_id join share_rows sr on sr.resource_kind = 'folder' and sr.resource_id = af.id and sr.grantee_kind = 'email' join users gu on gu.email = sr.grantee_id and gu.role = 'guest' where fp2.folder_id = a.folder_id))`;

  const deliveryFrag = (range: IdRange) => q`with cfg as (
    select ${folderId} as folder_id, ${spaceId} as space_id, ${email} as email,
      ${nextRank} as next_rank, ${now} as now_ms, ${domainsJson} as domains_json, ${planCtx.ownerEmail} as owner_email
  )
  select principal, 'delivery' as resource_kind, resource_id, before, after from (
    select
      'u:' || al.owner_id as principal, al.member_id || '/' || a.id as resource_id,
      case when coalesce(np.agent_requests_off, 0) = 1 then 'off'
        when ${raw(SCOPE_COVERS_EXPR)} and ${raw(SENDER_INSIDE_EXPR("su", domainsJson === "[]" ? "[]" : "cfg.domains_json"))} and ${raw(SENDER_CAN_EDIT_EXPR("su", "sp", `max(${directRank("a.id", "su.email")}, ${senderFolderRankBefore})`, guestsRo, planCtx.hasPlanLock, "cfg.owner_email"))} and not ${raw(pageOpenBase)} then 'deliver'
        else 'hold' end as before,
      case when coalesce(np.agent_requests_off, 0) = 1 then 'off'
        when ${raw(SCOPE_COVERS_EXPR)} and ${raw(SENDER_INSIDE_EXPR("su", domainsJson === "[]" ? "[]" : "cfg.domains_json"))} and ${raw(SENDER_CAN_EDIT_EXPR("su", "sp", `max(${directRank("a.id", "su.email")}, ${senderFolderRankAfter})`, guestsRo, planCtx.hasPlanLock, "cfg.owner_email"))} and not (${raw(pageOpenBase)} or exists (select 1 from users gu where gu.email = cfg.email and gu.role = 'guest')) then 'deliver'
        else 'hold' end as after
    from cfg
    join spaces sp on sp.id = cfg.space_id
    join folder_paths fp on fp.ancestor_id = cfg.folder_id
    join artifacts a on a.folder_id = fp.folder_id and a.space_id = cfg.space_id
    join agent_listens al on al.removed_at is null and al.until > cfg.now_ms
      and (al.scope = 'all' or al.artifact_id = a.id or (al.scope = 'space' and al.space_id = a.space_id))
    join users su on su.id = al.member_id
    left join notification_prefs np on np.user_id = al.owner_id
    where ${inRange("a.id", range)}
    group by al.owner_id, al.member_id, a.id
  ) dl where dl.before <> dl.after`;

  return [
    { kind: "account", frag: accountFrag },
    ...subtreeEffects(
      args.ranges,
      granteeCte,
      folderInner,
      pageInner,
      planCtx,
      deliveryFrag,
    ),
  ];
}

/**
 * Per-kind SQL queries producing `(principal, resource_kind, resource_id,
 * before, after)` for moving `folderId` within `spaceId` from `oldParentId`
 * to `newParentId`.
 */
export function folderMoveEffectSql(args: {
  env: Env;
  ranges?: SubtreeRanges;
  folderId: string;
  spaceId: string;
  oldParentId: string | null;
  newParentId: string | null;
  now?: number;
  plan?: EffectivePlan | null;
}): EffectParts {
  const { env, folderId, spaceId, oldParentId, newParentId } = args;
  const now = args.now ?? Date.now();
  const cfg = authConfig(env);
  const planCtx = planSqlCtxOf(env, args.plan);
  const oldP = oldParentId ?? "";
  const newP = newParentId ?? "";
  const guestsRo = cfg.guestsReadOnly ? 1 : 0;
  const domainsJson = JSON.stringify(cfg.domains);

  const afLiveOrTrashed = (includeTrashedCond?: string) =>
    includeTrashedCond
      ? `(af.deleted_at is null or ${includeTrashedCond})`
      : "af.deleted_at is null";

  const subRank = (
    targetCol: string,
    emailCol: string,
    includeTrashedCond?: string,
  ) =>
    `coalesce((select max(${ROLE_RANK_CASE("sr.role")}) from folder_paths fp2 join folder_paths sub on sub.folder_id = fp2.ancestor_id and sub.ancestor_id = cfg.folder_id join folders af on af.id = fp2.ancestor_id and ${afLiveOrTrashed(includeTrashedCond)} and af.space_id = cfg.space_id join share_rows sr on sr.resource_kind = 'folder' and sr.resource_id = af.id and sr.grantee_kind = 'email' and sr.grantee_id = ${emailCol} where fp2.folder_id = ${targetCol}), 0)`;

  const subComm = (
    targetCol: string,
    emailCol: string,
    includeTrashedCond?: string,
  ) =>
    `exists (select 1 from folder_paths fp2 join folder_paths sub on sub.folder_id = fp2.ancestor_id and sub.ancestor_id = cfg.folder_id join folders af on af.id = fp2.ancestor_id and ${afLiveOrTrashed(includeTrashedCond)} and af.space_id = cfg.space_id join share_rows sr on sr.resource_kind = 'folder' and sr.resource_id = af.id and sr.grantee_kind = 'email' and sr.grantee_id = ${emailCol} and sr.role = 'commenter' where fp2.folder_id = ${targetCol})`;

  const parentRank = (parentCol: string, emailCol: string) =>
    `coalesce((select max(${ROLE_RANK_CASE("sr.role")}) from folder_paths fp2 join folders af on af.id = fp2.ancestor_id and af.deleted_at is null and af.space_id = cfg.space_id join share_rows sr on sr.resource_kind = 'folder' and sr.resource_id = af.id and sr.grantee_kind = 'email' and sr.grantee_id = ${emailCol} where fp2.folder_id = ${parentCol}), 0)`;

  const directRank = (artIdCol: string, emailCol: string) =>
    `coalesce((select ${DIRECT_SHARE_RANK_CASE} from shares s where s.artifact_id = ${artIdCol} and s.email = ${emailCol}), 0)`;

  const directComm = (artIdCol: string, emailCol: string) =>
    `exists (select 1 from shares s where s.artifact_id = ${artIdCol} and s.email = ${emailCol} and (${DIRECT_SHARE_ROLE}) = 'commenter')`;

  // Same-space moves can only change grants via the two parent paths. Evaluate
  // identical people once, keeping the full membership for exact counts and
  // two-way verification. Any grant inside the tree (including a direct page
  // grant or a trashed resource) conservatively gets a class of one. Delivery
  // is never grouped. A different owner, cap, path word or space rank cannot
  // borrow the representative's capability vector. Compute the parent ranks
  // once. When neither rank nor commenter path changes there is no effect
  // on any resource, so do not bind those people to the token.
  const audience = q`with cfg as (
    select ${folderId} as folder_id, ${spaceId} as space_id, ${oldP} as old_p, ${newP} as new_p,
      ${planCtx.ownerEmail} as owner_email, ${domainsJson} as domains_json
  ),
  p_emails as (
    select sr.grantee_id as email,
      max(case when fp.folder_id = cfg.old_p then ${raw(ROLE_RANK_CASE("sr.role"))} else 0 end) as old_rank,
      max(case when fp.folder_id = cfg.new_p then ${raw(ROLE_RANK_CASE("sr.role"))} else 0 end) as new_rank,
      max(fp.folder_id = cfg.old_p and sr.role = 'commenter') as old_comm,
      max(fp.folder_id = cfg.new_p and sr.role = 'commenter') as new_comm,
      json_group_array(json_array(fp.folder_id, af.id, sr.role) order by fp.folder_id, af.id) as grants
    from cfg
    cross join folder_paths fp on fp.folder_id = cfg.old_p or fp.folder_id = cfg.new_p
    cross join folders af on af.id = fp.ancestor_id and af.deleted_at is null and af.space_id = cfg.space_id
    cross join share_rows sr on sr.resource_kind = 'folder' and sr.resource_id = af.id and sr.grantee_kind = 'email'
    group by sr.grantee_id
  ),
  candidates as materialized (
    select pe.*,
      case when u.id is not null then 'u:' || u.id else 'e:' || pe.email end as member,
      ${raw(USER_STATE_EXPR("u"))} as user_state,
      ${raw(CAP_EXPR("u", guestsRo, planCtx.hasPlanLock, "cfg.owner_email"))} as cap,
      ${raw(SENDER_INSIDE_EXPR("u", domainsJson === "[]" ? "[]" : "cfg.domains_json"))} as inside,
      case when u.role in ('owner','admin','member') then 1 else 0 end as is_team,
      case when sp.kind <> 'shared' and sp.id = u.id then 1 else 0 end as own_personal,
      case when sp.kind <> 'shared' then 1 else 0 end as personal,
      ${raw(SPACE_RANK_EXPR("u", "sp"))} as space_rank,
      coalesce(sp.public_links, 0) as public_links,
      case when exists (
        select 1 from shares s cross join artifacts a on a.id = s.artifact_id
        cross join folder_paths sub on sub.folder_id = a.folder_id
        where s.email = pe.email and sub.ancestor_id = cfg.folder_id
      ) or exists (
        select 1 from share_rows sr cross join folder_paths sub on sub.folder_id = sr.resource_id
        where sr.grantee_kind = 'email' and sr.grantee_id = pe.email
          and sr.resource_kind = 'folder' and sub.ancestor_id = cfg.folder_id
      ) then pe.email end as individual
    from cfg join spaces sp on sp.id = cfg.space_id join p_emails pe left join users u on u.email = pe.email
    where pe.old_rank <> pe.new_rank or pe.old_comm <> pe.new_comm
  ),
  classes as materialized (
    select *, min(member) over inputs as representative, count(*) over inputs as n
    from candidates window inputs as (partition by grants, user_state, cap, inside, is_team,
      own_personal, personal, space_rank, public_links, individual)
  )`;
  const members = q`${audience}
    select 'class:' || representative as class_key, member as user_id from classes where n > 1`;
  const pCte = q`${audience},
  p as materialized (
    select *, case when n > 1 then 'class:' || representative else member end as principal
    from classes where member = representative
  )`;

  const folderInner = `select p.principal, f.id as rid,
    case when f.deleted_at is not null then 1 else 0 end as d,
    p.own_personal as own, p.space_rank as sr,
    max(${subRank("f.id", "p.email", "f.deleted_at is not null")}, p.old_rank) as r_b,
    case when ${subComm("f.id", "p.email", "f.deleted_at is not null")} or p.old_comm then 1 else 0 end as c_b,
    max(${subRank("f.id", "p.email", "f.deleted_at is not null")}, p.new_rank) as r_a,
    case when ${subComm("f.id", "p.email", "f.deleted_at is not null")} or p.new_comm then 1 else 0 end as c_a,
    p.cap, case when f.kind = 'sealed' then 1 else 0 end as sl, p.public_links as pl, p.user_state as u
    from cfg cross join p
    join folder_paths fp on fp.ancestor_id = cfg.folder_id
    join folders f on f.id = fp.folder_id and f.space_id = cfg.space_id`;

  const pageInner = `select p.principal, a.id as rid,
    case when a.deleted_at is not null then 1 else 0 end as d,
    p.own_personal as own, p.personal as ps, p.space_rank as sr,
    max(${directRank("a.id", "p.email")}, max(${subRank("a.folder_id", "p.email", "a.deleted_at is not null")}, p.old_rank)) as r_b,
    case when ${directComm("a.id", "p.email")} or ${subComm("a.folder_id", "p.email", "a.deleted_at is not null")} or p.old_comm then 1 else 0 end as c_b,
    max(${directRank("a.id", "p.email")}, max(${subRank("a.folder_id", "p.email", "a.deleted_at is not null")}, p.new_rank)) as r_a,
    case when ${directComm("a.id", "p.email")} or ${subComm("a.folder_id", "p.email", "a.deleted_at is not null")} or p.new_comm then 1 else 0 end as c_a,
    a.visibility as v,
    case when a.data_writers = 'viewers' and a.allow_anonymous_writes = 1 then 'viewers' else 'editors' end as dw,
    p.is_team as tm, p.cap, case when pf.kind = 'sealed' then 1 else 0 end as sl, p.user_state as u
    from cfg cross join p
    cross join folder_paths fp on fp.ancestor_id = cfg.folder_id
    cross join artifacts a on a.folder_id = fp.folder_id and a.space_id = cfg.space_id
    cross join folders pf on pf.id = fp.folder_id and pf.space_id = cfg.space_id`;

  const guestInParent = (parentCol: string) =>
    `exists (select 1 from folder_paths fp2 join folders af on af.id = fp2.ancestor_id and af.deleted_at is null and af.space_id = a.space_id join share_rows sr on sr.resource_kind = 'folder' and sr.resource_id = af.id and sr.grantee_kind = 'email' join users gu on gu.email = sr.grantee_id and gu.role = 'guest' where fp2.folder_id = ${parentCol})`;
  const pageOpenFixed = `(a.visibility = 'public'
    or exists (select 1 from space_members sm join users gu on gu.id = sm.user_id where sm.space_id = a.space_id and gu.role = 'guest')
    or exists (select 1 from shares s join users gu on gu.email = s.email where s.artifact_id = a.id and gu.role = 'guest')
    or exists (select 1 from folder_paths fp2 join folder_paths sub on sub.folder_id = fp2.ancestor_id and sub.ancestor_id = cfg.folder_id join folders af on af.id = fp2.ancestor_id and af.deleted_at is null and af.space_id = a.space_id join share_rows sr on sr.resource_kind = 'folder' and sr.resource_id = af.id and sr.grantee_kind = 'email' join users gu on gu.email = sr.grantee_id and gu.role = 'guest' where fp2.folder_id = a.folder_id))`;

  const deliveryFrag = (range: IdRange) => q`with cfg as (
    select ${folderId} as folder_id, ${spaceId} as space_id, ${oldP} as old_p, ${newP} as new_p,
      ${now} as now_ms, ${domainsJson} as domains_json, ${planCtx.ownerEmail} as owner_email
  )
  select principal, 'delivery' as resource_kind, resource_id, before, after from (
    select
      'u:' || al.owner_id as principal, al.member_id || '/' || a.id as resource_id,
      case when coalesce(np.agent_requests_off, 0) = 1 then 'off'
        when ${raw(SCOPE_COVERS_EXPR)} and ${raw(SENDER_INSIDE_EXPR("su", domainsJson === "[]" ? "[]" : "cfg.domains_json"))} and ${raw(SENDER_CAN_EDIT_EXPR("su", "sp", `max(${directRank("a.id", "su.email")}, max(${subRank("a.folder_id", "su.email")}, ${parentRank("cfg.old_p", "su.email")}))`, guestsRo, planCtx.hasPlanLock, "cfg.owner_email"))} and not (${raw(pageOpenFixed)} or ${raw(guestInParent("cfg.old_p"))}) then 'deliver'
        else 'hold' end as before,
      case when coalesce(np.agent_requests_off, 0) = 1 then 'off'
        when ${raw(SCOPE_COVERS_EXPR)} and ${raw(SENDER_INSIDE_EXPR("su", domainsJson === "[]" ? "[]" : "cfg.domains_json"))} and ${raw(SENDER_CAN_EDIT_EXPR("su", "sp", `max(${directRank("a.id", "su.email")}, max(${subRank("a.folder_id", "su.email")}, ${parentRank("cfg.new_p", "su.email")}))`, guestsRo, planCtx.hasPlanLock, "cfg.owner_email"))} and not (${raw(pageOpenFixed)} or ${raw(guestInParent("cfg.new_p"))}) then 'deliver'
        else 'hold' end as after
    from cfg
    join spaces sp on sp.id = cfg.space_id
    join folder_paths fp on fp.ancestor_id = cfg.folder_id
    join artifacts a on a.folder_id = fp.folder_id and a.space_id = cfg.space_id
    join agent_listens al on al.removed_at is null and al.until > cfg.now_ms
      and (al.scope = 'all' or al.artifact_id = a.id or (al.scope = 'space' and al.space_id = a.space_id))
    join users su on su.id = al.member_id
    left join notification_prefs np on np.user_id = al.owner_id
    where ${inRange("a.id", range)}
    group by al.owner_id, al.member_id, a.id
  ) dl where dl.before <> dl.after`;

  // Snapshot every folder and page inside the moved subtree under `account`
  // (`principal = '__state'`) so any concurrent subfolder/page edit, rename,
  // trash, restore, or addition between preview and commit invalidates the
  // token without polluting `folder`/`artifact` principal effect rows.
  const subtreeStateFrag = q`with cfg as (
    select ${folderId} as folder_id, ${spaceId} as space_id
  )
  select '__state' as principal, 'account' as resource_kind, 'f:' || f.id as resource_id,
    json_object('p', f.parent_id, 'n', f.name, 'd', f.deleted_at) as before,
    '1' as after
  from cfg
  join folder_paths fp on fp.ancestor_id = cfg.folder_id
  join folders f on f.id = fp.folder_id and f.space_id = cfg.space_id
  union all
  select '__state' as principal, 'account' as resource_kind, 'a:' || a.id as resource_id,
    json_object('f', a.folder_id, 'v', a.current_version, 't', a.title, 'd', a.deleted_at) as before,
    '1' as after
  from cfg
  join folder_paths fp on fp.ancestor_id = cfg.folder_id
  join artifacts a on a.folder_id = fp.folder_id and a.space_id = cfg.space_id`;

  return [
    { kind: "account", frag: subtreeStateFrag },
    { kind: "members", frag: members },
    ...subtreeEffects(
      args.ranges,
      pCte,
      folderInner,
      pageInner,
      planCtx,
      deliveryFrag,
    ),
  ];
}

/**
 * Per-kind SQL queries producing `(principal, resource_kind, resource_id,
 * before, after)` for merging normal folder `sourceId` into normal folder
 * `targetId` within `spaceId`.
 *
 * Unlike `folderMoveEffectSql`, `sourceId` itself is soft-trashed (so direct
 * `share_rows` on `sourceId` stop granting access to `sourceId`, to moved live
 * artifacts, and to moved live subfolders), while only live direct artifacts
 * and live direct subfolders (and their descendants) move under `targetId`.
 * Already-trashed subfolders directly under `sourceId` remain under `sourceId`.
 */
export function folderMergeEffectSql(args: {
  env: Env;
  sourceId: string;
  targetId: string;
  spaceId: string;
  now?: number;
  plan?: EffectivePlan | null;
}): EffectParts {
  const { env, sourceId, targetId, spaceId } = args;
  const now = args.now ?? Date.now();
  const cfg = authConfig(env);
  const planCtx = planSqlCtxOf(env, args.plan);
  const guestsRo = cfg.guestsReadOnly ? 1 : 0;
  const domainsJson = JSON.stringify(cfg.domains);

  const afLiveOrTrashed = (includeTrashedCond?: string) =>
    includeTrashedCond
      ? `(af.deleted_at is null or ${includeTrashedCond})`
      : "af.deleted_at is null";

  const subRankExclSource = (
    targetCol: string,
    emailCol: string,
    includeTrashedCond?: string,
  ) =>
    `coalesce((select max(${ROLE_RANK_CASE("sr.role")}) from folder_paths fp2 join folder_paths sub on sub.folder_id = fp2.ancestor_id and sub.ancestor_id = cfg.source_id and sub.distance > 0 join folders af on af.id = fp2.ancestor_id and ${afLiveOrTrashed(includeTrashedCond)} and af.space_id = cfg.space_id join share_rows sr on sr.resource_kind = 'folder' and sr.resource_id = af.id and sr.grantee_kind = 'email' and sr.grantee_id = ${emailCol} where fp2.folder_id = ${targetCol}), 0)`;

  const subCommExclSource = (
    targetCol: string,
    emailCol: string,
    includeTrashedCond?: string,
  ) =>
    `exists (select 1 from folder_paths fp2 join folder_paths sub on sub.folder_id = fp2.ancestor_id and sub.ancestor_id = cfg.source_id and sub.distance > 0 join folders af on af.id = fp2.ancestor_id and ${afLiveOrTrashed(includeTrashedCond)} and af.space_id = cfg.space_id join share_rows sr on sr.resource_kind = 'folder' and sr.resource_id = af.id and sr.grantee_kind = 'email' and sr.grantee_id = ${emailCol} and sr.role = 'commenter' where fp2.folder_id = ${targetCol})`;

  const ancRank = (folderCol: string, emailCol: string) =>
    `coalesce((select max(${ROLE_RANK_CASE("sr.role")}) from folder_paths fp2 join folders af on af.id = fp2.ancestor_id and af.deleted_at is null and af.space_id = cfg.space_id join share_rows sr on sr.resource_kind = 'folder' and sr.resource_id = af.id and sr.grantee_kind = 'email' and sr.grantee_id = ${emailCol} where fp2.folder_id = ${folderCol}), 0)`;

  const ancComm = (folderCol: string, emailCol: string) =>
    `exists (select 1 from folder_paths fp2 join folders af on af.id = fp2.ancestor_id and af.deleted_at is null and af.space_id = cfg.space_id join share_rows sr on sr.resource_kind = 'folder' and sr.resource_id = af.id and sr.grantee_kind = 'email' and sr.grantee_id = ${emailCol} and sr.role = 'commenter' where fp2.folder_id = ${folderCol})`;

  const directRank = (artIdCol: string, emailCol: string) =>
    `coalesce((select ${DIRECT_SHARE_RANK_CASE} from shares s where s.artifact_id = ${artIdCol} and s.email = ${emailCol}), 0)`;

  const directComm = (artIdCol: string, emailCol: string) =>
    `exists (select 1 from shares s where s.artifact_id = ${artIdCol} and s.email = ${emailCol} and (${DIRECT_SHARE_ROLE}) = 'commenter')`;

  const pCte = q`with cfg as (
    select ${sourceId} as source_id, ${targetId} as target_id, ${spaceId} as space_id, ${planCtx.ownerEmail} as owner_email
  ),
  moved_folders as materialized (
    select fp.folder_id
    from cfg
    join folders r on r.space_id = cfg.space_id and r.parent_id = cfg.source_id
      and r.deleted_at is null and r.kind = 'normal'
    join folder_paths fp on fp.ancestor_id = r.id
  ),
  p_emails as (
    select distinct sr.grantee_id as email from cfg
    join folder_paths fp on fp.folder_id = cfg.source_id or fp.folder_id = cfg.target_id
    join folders af on af.id = fp.ancestor_id and af.deleted_at is null and af.space_id = cfg.space_id
    join share_rows sr on sr.resource_kind = 'folder' and sr.resource_id = af.id and sr.grantee_kind = 'email'
  ),
  p as (
    select pe.email,
      case when u.id is not null then 'u:' || u.id else 'e:' || pe.email end as principal,
      ${raw(USER_STATE_EXPR("u"))} as user_state,
      ${raw(CAP_EXPR("u", guestsRo, planCtx.hasPlanLock, "cfg.owner_email"))} as cap,
      case when u.role in ('owner','admin','member') then 1 else 0 end as is_team,
      case when sp.kind <> 'shared' and sp.id = u.id then 1 else 0 end as own_personal,
      case when sp.kind <> 'shared' then 1 else 0 end as personal,
      ${raw(SPACE_RANK_EXPR("u", "sp"))} as space_rank,
      coalesce(sp.public_links, 0) as public_links
    from cfg join spaces sp on sp.id = cfg.space_id join p_emails pe left join users u on u.email = pe.email
  )`;

  const folderInner = `select p.principal, f.id as rid,
    0 as d,
    p.own_personal as own, p.space_rank as sr,
    ${ancRank("cfg.source_id", "p.email")} as r_b,
    case when ${ancComm("cfg.source_id", "p.email")} then 1 else 0 end as c_b,
    0 as r_a,
    0 as c_a,
    p.cap, case when f.kind = 'sealed' then 1 else 0 end as sl, p.public_links as pl, p.user_state as u
    from cfg cross join p
    join folders f on f.id = cfg.source_id and f.space_id = cfg.space_id
    union all
    select p.principal, f.id as rid,
    case when f.deleted_at is not null then 1 else 0 end as d,
    p.own_personal as own, p.space_rank as sr,
    max(${subRankExclSource("f.id", "p.email", "f.deleted_at is not null")}, ${ancRank("cfg.source_id", "p.email")}) as r_b,
    case when ${subCommExclSource("f.id", "p.email", "f.deleted_at is not null")} or ${ancComm("cfg.source_id", "p.email")} then 1 else 0 end as c_b,
    max(${subRankExclSource("f.id", "p.email", "f.deleted_at is not null")}, ${ancRank("cfg.target_id", "p.email")}) as r_a,
    case when ${subCommExclSource("f.id", "p.email", "f.deleted_at is not null")} or ${ancComm("cfg.target_id", "p.email")} then 1 else 0 end as c_a,
    p.cap, case when f.kind = 'sealed' then 1 else 0 end as sl, p.public_links as pl, p.user_state as u
    from cfg cross join p
    join moved_folders mf on 1 = 1
    join folders f on f.id = mf.folder_id and f.space_id = cfg.space_id`;

  const pageInner = `select p.principal, a.id as rid,
    0 as d,
    p.own_personal as own, p.personal as ps, p.space_rank as sr,
    max(${directRank("a.id", "p.email")}, ${ancRank("cfg.source_id", "p.email")}) as r_b,
    case when ${directComm("a.id", "p.email")} or ${ancComm("cfg.source_id", "p.email")} then 1 else 0 end as c_b,
    max(${directRank("a.id", "p.email")}, ${ancRank("cfg.target_id", "p.email")}) as r_a,
    case when ${directComm("a.id", "p.email")} or ${ancComm("cfg.target_id", "p.email")} then 1 else 0 end as c_a,
    a.visibility as v,
    case when a.data_writers = 'viewers' and a.allow_anonymous_writes = 1 then 'viewers' else 'editors' end as dw,
    p.is_team as tm, p.cap, 0 as sl, p.user_state as u
    from cfg cross join p
    join artifacts a on a.folder_id = cfg.source_id and a.space_id = cfg.space_id and a.deleted_at is null
    union all
    select p.principal, a.id as rid,
    case when a.deleted_at is not null then 1 else 0 end as d,
    p.own_personal as own, p.personal as ps, p.space_rank as sr,
    max(${directRank("a.id", "p.email")}, max(${subRankExclSource("a.folder_id", "p.email", "a.deleted_at is not null")}, ${ancRank("cfg.source_id", "p.email")})) as r_b,
    case when ${directComm("a.id", "p.email")} or ${subCommExclSource("a.folder_id", "p.email", "a.deleted_at is not null")} or ${ancComm("cfg.source_id", "p.email")} then 1 else 0 end as c_b,
    max(${directRank("a.id", "p.email")}, max(${subRankExclSource("a.folder_id", "p.email", "a.deleted_at is not null")}, ${ancRank("cfg.target_id", "p.email")})) as r_a,
    case when ${directComm("a.id", "p.email")} or ${subCommExclSource("a.folder_id", "p.email", "a.deleted_at is not null")} or ${ancComm("cfg.target_id", "p.email")} then 1 else 0 end as c_a,
    a.visibility as v,
    case when a.data_writers = 'viewers' and a.allow_anonymous_writes = 1 then 'viewers' else 'editors' end as dw,
    p.is_team as tm, p.cap, case when pf.kind = 'sealed' then 1 else 0 end as sl, p.user_state as u
    from cfg cross join p
    join moved_folders mf on 1 = 1
    join folders pf on pf.id = mf.folder_id and pf.space_id = cfg.space_id
    join artifacts a on a.folder_id = mf.folder_id and a.space_id = cfg.space_id`;

  const guestInAnc = (folderCol: string) =>
    `exists (select 1 from folder_paths fp2 join folders af on af.id = fp2.ancestor_id and af.deleted_at is null and af.space_id = a.space_id join share_rows sr on sr.resource_kind = 'folder' and sr.resource_id = af.id and sr.grantee_kind = 'email' join users gu on gu.email = sr.grantee_id and gu.role = 'guest' where fp2.folder_id = ${folderCol})`;
  const pageOpenFixed = `(a.visibility = 'public'
    or exists (select 1 from space_members sm join users gu on gu.id = sm.user_id where sm.space_id = a.space_id and gu.role = 'guest')
    or exists (select 1 from shares s join users gu on gu.email = s.email where s.artifact_id = a.id and gu.role = 'guest')
    or exists (select 1 from folder_paths fp2 join folder_paths sub on sub.folder_id = fp2.ancestor_id and sub.ancestor_id = cfg.source_id and sub.distance > 0 join folders af on af.id = fp2.ancestor_id and af.deleted_at is null and af.space_id = a.space_id join share_rows sr on sr.resource_kind = 'folder' and sr.resource_id = af.id and sr.grantee_kind = 'email' join users gu on gu.email = sr.grantee_id and gu.role = 'guest' where fp2.folder_id = a.folder_id))`;

  const deliveryFrag = q`with cfg as (
    select ${sourceId} as source_id, ${targetId} as target_id, ${spaceId} as space_id,
      ${now} as now_ms, ${domainsJson} as domains_json, ${planCtx.ownerEmail} as owner_email
  ),
  moved_folders as materialized (
    select fp.folder_id
    from cfg
    join folders r on r.space_id = cfg.space_id and r.parent_id = cfg.source_id
      and r.deleted_at is null and r.kind = 'normal'
    join folder_paths fp on fp.ancestor_id = r.id
  )
  select principal, 'delivery' as resource_kind, resource_id, before, after from (
    select
      'u:' || al.owner_id as principal, al.member_id || '/' || a.id as resource_id,
      case when coalesce(np.agent_requests_off, 0) = 1 then 'off'
        when ${raw(SCOPE_COVERS_EXPR)} and ${raw(SENDER_INSIDE_EXPR("su", domainsJson === "[]" ? "[]" : "cfg.domains_json"))} and ${raw(SENDER_CAN_EDIT_EXPR("su", "sp", `max(${directRank("a.id", "su.email")}, max(${subRankExclSource("a.folder_id", "su.email")}, ${ancRank("cfg.source_id", "su.email")}))`, guestsRo, planCtx.hasPlanLock, "cfg.owner_email"))} and not (${raw(pageOpenFixed)} or ${raw(guestInAnc("cfg.source_id"))}) then 'deliver'
        else 'hold' end as before,
      case when coalesce(np.agent_requests_off, 0) = 1 then 'off'
        when ${raw(SCOPE_COVERS_EXPR)} and ${raw(SENDER_INSIDE_EXPR("su", domainsJson === "[]" ? "[]" : "cfg.domains_json"))} and ${raw(SENDER_CAN_EDIT_EXPR("su", "sp", `max(${directRank("a.id", "su.email")}, max(${subRankExclSource("a.folder_id", "su.email")}, ${ancRank("cfg.target_id", "su.email")}))`, guestsRo, planCtx.hasPlanLock, "cfg.owner_email"))} and not (${raw(pageOpenFixed)} or ${raw(guestInAnc("cfg.target_id"))}) then 'deliver'
        else 'hold' end as after
    from cfg
    join spaces sp on sp.id = cfg.space_id
    join artifacts a on a.space_id = cfg.space_id
      and ((a.folder_id = cfg.source_id and a.deleted_at is null)
        or a.folder_id in (select folder_id from moved_folders))
    join agent_listens al on al.removed_at is null and al.until > cfg.now_ms
      and (al.scope = 'all' or al.artifact_id = a.id or (al.scope = 'space' and al.space_id = a.space_id))
    join users su on su.id = al.member_id
    left join notification_prefs np on np.user_id = al.owner_id
    group by al.owner_id, al.member_id, a.id
  ) dl where dl.before <> dl.after`;

  // Snapshot every folder and page inside the merged source subtree under
  // `account` (`principal = '__state'`) so any concurrent subfolder/page edit,
  // rename, trash, restore, or addition between preview and commit invalidates
  // the token without polluting `folder`/`artifact` principal effect rows.
  const subtreeStateFrag = q`with cfg as (
    select ${sourceId} as source_id, ${spaceId} as space_id
  )
  select '__state' as principal, 'account' as resource_kind, 'f:' || f.id as resource_id,
    json_object('p', f.parent_id, 'n', f.name, 'd', f.deleted_at) as before,
    '1' as after
  from cfg
  join folder_paths fp on fp.ancestor_id = cfg.source_id
  join folders f on f.id = fp.folder_id and f.space_id = cfg.space_id
  union all
  select '__state' as principal, 'account' as resource_kind, 'a:' || a.id as resource_id,
    json_object('f', a.folder_id, 'v', a.current_version, 't', a.title, 'd', a.deleted_at) as before,
    '1' as after
  from cfg
  join folder_paths fp on fp.ancestor_id = cfg.source_id
  join artifacts a on a.folder_id = fp.folder_id and a.space_id = cfg.space_id`;

  return [
    { kind: "folder", frag: WRAP_FOLDER_VECTORS(pCte, folderInner, planCtx) },
    { kind: "artifact", frag: WRAP_PAGE_VECTORS(pCte, pageInner, planCtx) },
    { kind: "account", frag: subtreeStateFrag },
    { kind: "delivery", frag: deliveryFrag },
  ];
}

/**
 * Per-kind SQL queries producing `(principal, resource_kind, resource_id,
 * before, after)` for moving live page `artifactId` within `spaceId` from
 * `oldFolderId` to `newFolderId`.
 */
export function artifactMoveEffectSql(
  args: {
    env: Env;
    spaceId: string;
    newFolderId: string | null;
    now?: number;
    plan?: EffectivePlan | null;
  } & (
    | { artifactId: string; oldFolderId: string | null }
    | { pages: readonly { id: string; folderId: string | null }[] }
  ),
): EffectParts {
  const { env, spaceId, newFolderId } = args;
  const now = args.now ?? Date.now();
  const cfg = authConfig(env);
  const planCtx = planSqlCtxOf(env, args.plan);
  // One bound JSON value even for 500 pages. Each page keeps its own
  // source and grantees, including direct grants that mask inherited ones.
  const pages =
    "pages" in args
      ? args.pages
      : [{ id: args.artifactId, folderId: args.oldFolderId }];
  const sources = JSON.stringify(pages.map((p) => [p.id, p.folderId ?? ""]));
  const newF = newFolderId ?? "";
  const guestsRo = cfg.guestsReadOnly ? 1 : 0;
  const domainsJson = JSON.stringify(cfg.domains);

  const afLiveOrTrashed = (includeTrashedCond?: string) =>
    includeTrashedCond
      ? `(af.deleted_at is null or ${includeTrashedCond})`
      : "af.deleted_at is null";

  const folderRank = (
    fCol: string,
    emailCol: string,
    includeTrashedCond?: string,
  ) =>
    `coalesce((select max(${ROLE_RANK_CASE("sr.role")}) from folder_paths fp2 join folders af on af.id = fp2.ancestor_id and ${afLiveOrTrashed(includeTrashedCond)} and af.space_id = cfg.space_id join share_rows sr on sr.resource_kind = 'folder' and sr.resource_id = af.id and sr.grantee_kind = 'email' and sr.grantee_id = ${emailCol} where fp2.folder_id = ${fCol}), 0)`;

  const folderComm = (
    fCol: string,
    emailCol: string,
    includeTrashedCond?: string,
  ) =>
    `exists (select 1 from folder_paths fp2 join folders af on af.id = fp2.ancestor_id and ${afLiveOrTrashed(includeTrashedCond)} and af.space_id = cfg.space_id join share_rows sr on sr.resource_kind = 'folder' and sr.resource_id = af.id and sr.grantee_kind = 'email' and sr.grantee_id = ${emailCol} and sr.role = 'commenter' where fp2.folder_id = ${fCol})`;

  const directRank = (emailCol: string) =>
    `coalesce((select ${DIRECT_SHARE_RANK_CASE} from shares s where s.artifact_id = a.id and s.email = ${emailCol}), 0)`;

  const directComm = (emailCol: string) =>
    `exists (select 1 from shares s where s.artifact_id = a.id and s.email = ${emailCol} and (${DIRECT_SHARE_ROLE}) = 'commenter')`;

  const sourceRows = q`select json_extract(value,'$[0]') as artifact_id, ${spaceId} as space_id,
    json_extract(value,'$[1]') as old_f, ${newF} as new_f, ${planCtx.ownerEmail} as owner_email
    from json_each(${sources})`;
  const pCte = q`with cfg as materialized (${sourceRows}),
  p_emails as (
    select distinct cfg.artifact_id, sr.grantee_id as email from cfg
    join artifacts a on a.id = cfg.artifact_id and a.space_id = cfg.space_id
    join folder_paths fp on fp.folder_id = cfg.old_f or fp.folder_id = cfg.new_f
    join folders af on af.id = fp.ancestor_id and (af.deleted_at is null or a.deleted_at is not null) and af.space_id = cfg.space_id
    join share_rows sr on sr.resource_kind = 'folder' and sr.resource_id = af.id and sr.grantee_kind = 'email'
  ),
  p as (
    select pe.artifact_id, pe.email,
      case when u.id is not null then 'u:' || u.id else 'e:' || pe.email end as principal,
      ${raw(USER_STATE_EXPR("u"))} as user_state,
      ${raw(CAP_EXPR("u", guestsRo, planCtx.hasPlanLock, "cfg.owner_email"))} as cap,
      case when u.role in ('owner','admin','member') then 1 else 0 end as is_team,
      case when sp.kind <> 'shared' and sp.id = u.id then 1 else 0 end as own_personal,
      case when sp.kind <> 'shared' then 1 else 0 end as personal,
      ${raw(SPACE_RANK_EXPR("u", "sp"))} as space_rank
    from cfg join spaces sp on sp.id = cfg.space_id join p_emails pe on pe.artifact_id = cfg.artifact_id left join users u on u.email = pe.email
  )`;

  const pageInner = `select p.principal, a.id as rid,
    case when a.deleted_at is not null then 1 else 0 end as d,
    p.own_personal as own, p.personal as ps, p.space_rank as sr,
    max(${directRank("p.email")}, ${folderRank("cfg.old_f", "p.email", "a.deleted_at is not null")}) as r_b,
    case when ${directComm("p.email")} or ${folderComm("cfg.old_f", "p.email", "a.deleted_at is not null")} then 1 else 0 end as c_b,
    max(${directRank("p.email")}, ${folderRank("cfg.new_f", "p.email", "a.deleted_at is not null")}) as r_a,
    case when ${directComm("p.email")} or ${folderComm("cfg.new_f", "p.email", "a.deleted_at is not null")} then 1 else 0 end as c_a,
    a.visibility as v,
    case when a.data_writers = 'viewers' and a.allow_anonymous_writes = 1 then 'viewers' else 'editors' end as dw,
    p.is_team as tm, p.cap, 0 as sl, p.user_state as u
    from cfg join p on p.artifact_id = cfg.artifact_id
    join artifacts a on a.id = cfg.artifact_id and a.space_id = cfg.space_id`;

  const guestInFolder = (fCol: string) =>
    `exists (select 1 from folder_paths fp2 join folders af on af.id = fp2.ancestor_id and af.deleted_at is null and af.space_id = a.space_id join share_rows sr on sr.resource_kind = 'folder' and sr.resource_id = af.id and sr.grantee_kind = 'email' join users gu on gu.email = sr.grantee_id and gu.role = 'guest' where fp2.folder_id = ${fCol})`;
  const pageOpenFixed = `(a.visibility = 'public'
    or exists (select 1 from space_members sm join users gu on gu.id = sm.user_id where sm.space_id = a.space_id and gu.role = 'guest')
    or exists (select 1 from shares s join users gu on gu.email = s.email where s.artifact_id = a.id and gu.role = 'guest'))`;

  const deliveryFrag = q`with cfg as (
    select *, ${now} as now_ms, ${domainsJson} as domains_json from (${sourceRows})
  )
  select principal, 'delivery' as resource_kind, resource_id, before, after from (
    select
      'u:' || al.owner_id as principal, al.member_id || '/' || a.id as resource_id,
      case when coalesce(np.agent_requests_off, 0) = 1 then 'off'
        when ${raw(SCOPE_COVERS_EXPR)} and ${raw(SENDER_INSIDE_EXPR("su", domainsJson === "[]" ? "[]" : "cfg.domains_json"))} and ${raw(SENDER_CAN_EDIT_EXPR("su", "sp", `max(${directRank("su.email")}, ${folderRank("cfg.old_f", "su.email")})`, guestsRo, planCtx.hasPlanLock, "cfg.owner_email"))} and not (${raw(pageOpenFixed)} or ${raw(guestInFolder("cfg.old_f"))}) then 'deliver'
        else 'hold' end as before,
      case when coalesce(np.agent_requests_off, 0) = 1 then 'off'
        when ${raw(SCOPE_COVERS_EXPR)} and ${raw(SENDER_INSIDE_EXPR("su", domainsJson === "[]" ? "[]" : "cfg.domains_json"))} and ${raw(SENDER_CAN_EDIT_EXPR("su", "sp", `max(${directRank("su.email")}, ${folderRank("cfg.new_f", "su.email")})`, guestsRo, planCtx.hasPlanLock, "cfg.owner_email"))} and not (${raw(pageOpenFixed)} or ${raw(guestInFolder("cfg.new_f"))}) then 'deliver'
        else 'hold' end as after
    from cfg
    join spaces sp on sp.id = cfg.space_id
    join artifacts a on a.id = cfg.artifact_id and a.space_id = cfg.space_id
    join agent_listens al on al.removed_at is null and al.until > cfg.now_ms
      and (al.scope = 'all' or al.artifact_id = a.id or (al.scope = 'space' and al.space_id = a.space_id))
    join users su on su.id = al.member_id
    left join notification_prefs np on np.user_id = al.owner_id
    group by al.owner_id, al.member_id, a.id
  ) dl where dl.before <> dl.after`;

  return [
    { kind: "artifact", frag: WRAP_PAGE_VECTORS(pCte, pageInner, planCtx) },
    { kind: "delivery", frag: deliveryFrag },
  ];
}

// ------------------------------------------------------------ preview summary

export type EffectRow = {
  principal: string;
  resource_kind: ResourceKind;
  resource_id: string;
  before: string;
  after: string;
};

type EffectGroup = Pick<EffectRow, "resource_kind" | "before" | "after"> & {
  principal: string | null;
  resources: string | null;
};
type ClassMember = { class_key: string; user_id: string };

// People and resources are independent axes in every displayed count. Return
// each principal once per vector, plus one set of resource ids. Even at the
// bound a resource set fits in one D1 value (20,000 x 19 bytes + 1). Keep
// the potentially longer addresses in separate rows.
function summarySql(source: string) {
  return `with deltas as materialized (
    select * from (${source})
    where substr(principal, 1, 2) <> '__' and resource_kind <> 'delivery'
  )
  select distinct resource_kind, before, after, principal, null as resources from deltas
  union all
  select resource_kind, before, after, null, json_group_array(distinct resource_id)
  from deltas group by resource_kind, before, after`;
}

function memberMap(rows: ClassMember[]) {
  const members = new Map<string, string[]>();
  for (const { class_key, user_id } of rows) {
    const group = members.get(class_key);
    if (group) group.push(user_id);
    else members.set(class_key, [user_id]);
  }
  return members;
}

export type EffectVec = {
  d?: number;
  sr?: number;
  r?: number;
  c?: number;
  lvl?: string | null;
  tlvl?: string | null;
  acts?: string;
  cap?: string | null;
  s?: string;
  l?: number;
};

type Vec = EffectVec;

const actBit = (v: Vec, idx: number): number =>
  v.acts && v.acts[idx] === "1" ? 1 : 0;

const COMMENTS_READ_BIT = PAGE_EFFECT_ACTIONS.indexOf("comments.read");

/**
 * Maps an effective resource vector to the ShareRole word that best summarizes
 * the principal's effective capabilities on that resource (accounting for
 * space roles, guest/restricted caps, and commenterPath).
 */
export function effectiveRoleOf(
  v: Vec,
  kind: "artifact" | "folder",
): ShareRole | null {
  if (!v.lvl) return null;
  if (v.lvl === "owner" || v.lvl === "manager" || v.lvl === "editor") {
    return "editor";
  }
  if (v.cap === "guest") {
    if (kind === "artifact") return actBit(v, 1) === 1 ? "commenter" : "viewer";
    return v.c === 1 ? "commenter" : "viewer";
  }
  if (v.cap === "restricted" || v.cap === "plan") return "viewer";
  return v.r === 2 ? "commenter" : "viewer";
}

export function summarizeEffect(
  rows: readonly (EffectRow | EffectGroup)[],
  opts: {
    confirmToken: string | null;
    expiresAt: string | null;
    overBound?: boolean;
    members?: Map<string, string[]>;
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
  const commentReadGainPeople = new Set<string>();
  const commentReadGainPages = new Set<string>();
  const commentReadLossPeople = new Set<string>();
  const commentReadLossPages = new Set<string>();
  let guestReactivated = false;

  for (const row of rows) {
    if (row.principal?.startsWith("__")) continue;
    if (row.resource_kind === "delivery") continue;
    const b = JSON.parse(row.before) as Vec;
    const a = JSON.parse(row.after) as Vec;
    if (row.resource_kind === "account") {
      if (b.s === "removed" && b.l === 1 && a.s === "active")
        guestReactivated = true;
      continue;
    }
    if (row.resource_kind !== "artifact" && row.resource_kind !== "folder")
      continue;

    // Union across vectors and ranges, even for overlapping grants.
    const add = (
      people: Set<string>,
      pages: Set<string>,
      folders?: Set<string>,
    ) => {
      if (row.principal !== null) {
        const members = opts.members?.get(row.principal);
        if (members) for (const member of members) people.add(member);
        else people.add(row.principal);
      }
      const target = row.resource_kind === "artifact" ? pages : folders;
      if ("resource_id" in row) target?.add(row.resource_id);
      else if (row.resources)
        for (const id of JSON.parse(row.resources) as string[]) target?.add(id);
    };
    const bWord = effectiveRoleOf(b, row.resource_kind);
    const aWord = effectiveRoleOf(a, row.resource_kind);
    const isTrashed = b.d === 1;

    if (isTrashed) {
      const bRank = bWord ? ROLE_RANK[bWord] : 0;
      const aRank = aWord ? ROLE_RANK[aWord] : 0;
      const gained =
        aRank > bRank ||
        actBit(a, 1) > actBit(b, 1) ||
        actBit(a, 2) > actBit(b, 2) ||
        actBit(a, 3) > actBit(b, 3) ||
        actBit(a, COMMENTS_READ_BIT) > actBit(b, COMMENTS_READ_BIT);
      if (gained) add(trashedPeople, trashedPages, trashedFolders);
      continue;
    }

    if (bWord === null && aWord !== null) {
      let bucket = gainMap.get(aWord);
      if (!bucket) {
        bucket = { people: new Set(), pages: new Set(), folders: new Set() };
        gainMap.set(aWord, bucket);
      }
      add(bucket.people, bucket.pages, bucket.folders);
    } else if (bWord !== null && aWord === null) {
      add(lossPeople, lossPages, lossFolders);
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
      add(bucket.people, bucket.pages, bucket.folders);
    } else if (
      bWord !== null &&
      aWord !== null &&
      bWord === aWord &&
      row.resource_kind === "artifact"
    ) {
      // #4201: Detect comments.read gain/loss when both sides display as Viewer
      // (e.g. a capped guest/restricted viewer moving between Viewer and Editor grants).
      const bRead = actBit(b, COMMENTS_READ_BIT);
      const aRead = actBit(a, COMMENTS_READ_BIT);
      if (aRead > bRead) {
        add(commentReadGainPeople, commentReadGainPages);
      } else if (aRead < bRead) {
        add(commentReadLossPeople, commentReadLossPages);
      }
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
    ...(commentReadGainPeople.size > 0 || commentReadLossPeople.size > 0
      ? {
          commentReadChanges: {
            gained: {
              people: commentReadGainPeople.size,
              pages: commentReadGainPages.size,
            },
            lost: {
              people: commentReadLossPeople.size,
              pages: commentReadLossPages.size,
            },
          },
        }
      : {}),
    ...(guestReactivated ? { guestReactivated: true } : {}),
    ...(opts.overBound ? { overBound: true } : {}),
  };
}

/** Optional narrowing previews have a single grantee and no token. */
export async function narrowingPreview(env: Env, parts: EffectParts) {
  const results = await env.DB.batch<EffectGroup>(
    parts
      .filter((p) => p.kind === "folder" || p.kind === "artifact")
      .map(({ frag }) =>
        env.DB.prepare(summarySql(frag.sql)).bind(...frag.params),
      ),
  );
  return summarizeEffect(
    results.flatMap((r) => r.results),
    {
      confirmToken: null,
      expiresAt: null,
    },
  );
}

/** Uncompressed, per-person rows for comparison with the authorization path. */
export async function runEffectParts(
  env: Env,
  parts: EffectParts,
): Promise<EffectRow[]> {
  const results = await env.DB.batch<EffectRow | ClassMember>(
    parts.map((p) => env.DB.prepare(p.frag.sql).bind(...p.frag.params)),
  );
  const rows = results.flatMap((r) => r.results);
  const members = memberMap(rows.filter((r) => "class_key" in r));
  return rows.flatMap((row) => {
    if ("class_key" in row) return [];
    return (
      members
        .get(row.principal)
        ?.map((principal) => ({ ...row, principal })) ?? [row]
    );
  });
}

/**
 * Computes the preview effect, enforces `sizeBound` inside the D1 batch when
 * provided, stores each resource kind's effect in `confirm_effects` under a
 * fresh tokenId (sweeping expired rows), and returns the AccessChangePreview
 * with a signed confirmToken.
 */
export async function storePreviewAndSign(
  env: Env,
  op: ConfirmOp,
  parts: EffectParts,
  now: number = Date.now(),
  sizeBound?: SizeBoundTarget,
): Promise<AccessChangePreview> {
  const tokenId = newId();
  const opHash = await hashConfirmOp(op);
  const cutoff = now - CONFIRM_TOKEN_TTL_MS;
  const hasMembers = parts.some((p) => p.kind === "members");
  const stmts: D1PreparedStatement[] = [
    ...(sizeBound ? [sizeBoundCheckStmt(env, tokenId, sizeBound, now)] : []),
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
    ...parts.map((p) =>
      p.kind === "members"
        ? env.DB.prepare(
            `insert into confirm_effect_members (token_id, class_key, user_id, created_at)
          select ?, class_key, user_id, ? from (${p.frag.sql})`,
          ).bind(tokenId, now, ...p.frag.params)
        : env.DB.prepare(
            `insert into confirm_effects (token_id, principal, resource_kind, resource_id, before, after, created_at)
         select ?, principal, resource_kind, resource_id, before, after, ? from (${p.frag.sql})`,
          ).bind(tokenId, now, ...p.frag.params),
    ),
    ...(hasMembers
      ? [
          env.DB.prepare(
            "select class_key, user_id from confirm_effect_members where token_id = ?",
          ).bind(tokenId),
        ]
      : []),
    env.DB.prepare(
      summarySql(
        "select principal, resource_kind, resource_id, before, after from confirm_effects where token_id = ?",
      ),
    ).bind(tokenId),
  ];

  let batchRes: D1Result<EffectGroup | ClassMember>[];
  try {
    batchRes = await env.DB.batch<EffectGroup | ClassMember>(stmts);
  } catch (e) {
    if (isFolderTooLargeError(e)) throw folderTooLarge(sizeBound?.bounds);
    throw e;
  }
  const rows = batchRes.flatMap((r) => r.results);
  const groups = rows.filter((r) => "resource_kind" in r);
  const members = memberMap(rows.filter((r) => "class_key" in r));
  const { token, expiresAt } = await signConfirmToken(
    env,
    tokenId,
    opHash,
    now,
  );
  return summarizeEffect(groups, {
    members,
    confirmToken: token,
    expiresAt,
  });
}

/**
 * Statements to place FIRST in a widening commit's D1 batch:
 * 0. (When `sizeBound` is provided) Enforce the widening subtree size bound
 *    (live + trashed folders and pages) inside the batch; triggers
 *    `NOT NULL constraint failed: confirm_effects.resource_id` -> 409
 *    `folder_too_large`.
 * 1. Verify the `__meta` sentinel exists and is unexpired.
 * 2. For each resource kind in `parts`, recompute its effect inside the batch
 *    and compare both ways (`EXCEPT` each way) against `confirm_effects` for
 *    `tokenId` and `resource_kind`. Any mismatch triggers
 *    `confirm_effects_kind_check`, rolling back the entire batch (-> 409
 *    `preview_stale`).
 * 3. Consume the token (`DELETE FROM confirm_effects WHERE token_id = ?`).
 */
export function verifyEffectStmts(
  env: Env,
  tokenId: string,
  opHash: string,
  parts: EffectParts,
  now: number = Date.now(),
  sizeBound?: SizeBoundTarget,
): D1PreparedStatement[] {
  const cutoff = now - CONFIRM_TOKEN_TTL_MS;
  const metaCheck = env.DB.prepare(
    `insert into confirm_effects (token_id, principal, resource_kind, resource_id, before, after, created_at)
     select ?, '__stale', ?, '__stale', '', '', ?
     where not exists (
       select 1 from confirm_effects
       where token_id = ? and principal = ? and resource_kind = 'account'
         and resource_id = ? and before = ? and created_at >= ?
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
  );

  const kindChecks = parts.map((p) => {
    const diff = effectDiff(tokenId, p);
    return env.DB.prepare(
      `insert into confirm_effects (token_id, principal, resource_kind, resource_id, before, after, created_at)
       select ?, '__stale', ?, '__stale', '', '', ?
       where exists (${diff.sql})`,
    ).bind(tokenId, STALE_KIND, now, ...diff.params);
  });

  const consumeStmt = env.DB.prepare(
    "delete from confirm_effects where token_id = ?",
  ).bind(tokenId);

  return [
    ...(sizeBound ? [sizeBoundCheckStmt(env, tokenId, sizeBound, now)] : []),
    metaCheck,
    ...kindChecks,
    ...(parts.some((p) => p.kind === "members")
      ? [
          env.DB.prepare(
            "delete from confirm_effect_members where token_id = ?",
          ).bind(tokenId),
        ]
      : []),
    consumeStmt,
  ];
}
