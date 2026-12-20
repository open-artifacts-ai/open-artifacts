import {
  checkMemoryCaps,
  type FolderMemoryMeta,
  type ForgetMemoryInput,
  ForgetMemoryInputSchema,
  type ForgetMemoryOutput,
  type GlobalAlwaysOnItem,
  type GlobalIndexItem,
  type LoadMemoryInput,
  LoadMemoryInputSchema,
  type LoadMemoryOutput,
  MEMORY_LIMITS,
  type Member,
  type MemoryCapItem,
  type MemoryCloseMatch,
  type MemoryItemMeta,
  type MemoryScopeStats,
  type MemorySource,
  MemorySourcesSchema,
  newId,
  PLAN_STALE_MS,
  type ProjectKey,
  ProjectKeySchema,
  parseTier,
  type SaveMemoryInput,
  SaveMemoryInputSchema,
  type SaveMemoryOutput,
} from "@oa/shared";
import { canConnect } from "../auth/agents.js";
import {
  callerOf,
  capOfCaller,
  planOfMember,
  suspendedMember,
} from "../auth/authz.js";
import { orgCan } from "../auth/policy.js";
import { sealedKindRaw } from "../auth/sealed.js";
import { configuredOwnerEmail, contactIdSql } from "../billing/contact.js";
import {
  billingActive,
  CHECK_KEY,
  PLAN_KEY,
  planError,
  refuseViewOnly,
} from "../billing/plan.js";
import { adoptPendingMemoryEffects } from "../db/ask-effects.js";
import type { Env } from "../env.js";
import { resolveMemoryAlwaysOnLimit } from "../flags/memory-limit.js";
import { ApiError } from "../http/errors.js";
import {
  type MemoryCredential,
  type MemoryWriteGuard,
  memoryReadCredentialGuardSql,
  verifyMemoryReadCredential,
} from "../mcp/memory-auth.js";
import { MEMORY_ALWAYS_ON_BLOCK_MAX_CHARS } from "../mcp/memory-instructions.js";
import type { AgentAttr } from "../services/agent-usage.js";
import { noteMemberFirst } from "../services/analytics.js";
import { softDelete } from "../services/artifacts.js";
import { closeMatchQuery } from "../services/search.js";
import { getUserWithEpoch } from "../services/users.js";
import {
  buildSealedFolderStmts,
  createSealedFolder,
  createSealedPage,
  type FolderLifecycleRow as FolderRow,
  folderName,
  sealedRoot,
} from "./folders-lifecycle.js";
import { isScopeCap } from "./memory-cap.js";
import { sealedRaw } from "./sealed.js";

// The memory store (#1218): items are private pages in sealed folders. The
// person's Memory root holds the global items; each project key has one sealed
// subfolder. Nothing else creates pages in a sealed folder. Every query pins
// the caller's personal space (`a.space_id = ?`), so another member's id is
// not_found, the same as a page that does not exist.

type Ctx = Pick<ExecutionContext, "waitUntil"> | undefined;

export const MEMORY_ROOT_NAME = "Memory";
export const MEMORY_FILE = "memory.md";
export const SAVE_MESSAGE = "save_memory";
export const CLOSE_MATCHES = 3;

const bad = (message: string, path?: string) =>
  new ApiError(
    "bad_request",
    message,
    path ? { path, reason: "invalid" } : undefined,
  );
const notFound = () => new ApiError("not_found", "Not found");
const utf8 = (s: string) => new TextEncoder().encode(s).length;
const code = (e: unknown) => (e instanceof ApiError ? e.code : "");
const isUniqueErr = (e: unknown): boolean =>
  /UNIQUE constraint failed/i.test(String((e as Error)?.message));

/**
 * Hosted billing create/write entitlement predicate in SQLite matching
 * `effectivePlan` + `withEpoch` + `mayCreate` (`refuseViewOnly` + `cap = "plan"`):
 * - Blocks EVERYONE (including billing contact) under unpaid-Solo `viewOnly`
 *   (lapsed or past-due grace expired on Solo / expired Trial).
 * - Blocks every non-billing-contact member whenever `plan.lock !== null`
 *   (solo, free, ended trial, suspended, lapsed, expired past-due, or >7d
 *   billing outage) so a mid-request billing downgrade can NEVER create or
 *   mutate memory.
 */
function billingCreateEntitlementSql(env: Env): {
  sql: string;
  params: unknown[];
} {
  if (!billingActive(env)) return { sql: "", params: [] };
  const provisioned = parseTier(env.TIER);
  const provPaid = provisioned === "team" || provisioned === "business" ? 1 : 0;
  const provUncapped =
    provisioned === "team" ||
    provisioned === "business" ||
    provisioned === "trial"
      ? 1
      : 0;
  const bp = `(select bs.value from settings bs where bs.key = '${PLAN_KEY}' and json_valid(bs.value))`;
  const bc = `(select bcs.value from settings bcs where bcs.key = '${CHECK_KEY}' and json_valid(bcs.value))`;
  const nowMs = `cast(round(unixepoch('subsec') * 1000) as integer)`;
  const isContact = `(mu.role = 'owner' and mu.id is ${contactIdSql("?")})`;
  const noRow = `(${bp} is null or (json_extract(${bp}, '$.version') = 0 and ${provPaid} = 1))`;
  const good = `max(coalesce(json_extract(${bp}, '$.asOf'), -1), coalesce(json_extract(${bc}, '$.lastGoodAt'), -1))`;
  const since = `(case when ${good} >= 0 then ${good} else json_extract(${bc}, '$.failingSince') end)`;
  const stale = `(${since} is not null and (${nowMs} - ${since}) > ${PLAN_STALE_MS})`;
  const effTier = `(case when ${noRow} then '${provisioned ?? "solo"}' when json_extract(${bp}, '$.tier') = 'trial' and json_extract(${bp}, '$.trialEndsAt') is not null and ${nowMs} > json_extract(${bp}, '$.trialEndsAt') then 'solo' else coalesce(json_extract(${bp}, '$.tier'), 'solo') end)`;
  const effStatus = `(case when ${noRow} then 'active' else coalesce(json_extract(${bp}, '$.status'), 'active') end)`;
  const graceOver = `(${effStatus} = 'past_due' and ${nowMs} > coalesce(json_extract(${bp}, '$.graceUntil'), coalesce(json_extract(${bp}, '$.asOf'), ${nowMs}) + ${PLAN_STALE_MS}))`;
  const isViewOnly = `(not ${stale} and ${effTier} = 'solo' and (${effStatus} = 'lapsed' or ${graceOver}))`;
  const isUncapped = `(not ${stale} and ${effStatus} not in ('suspended', 'lapsed') and not ${graceOver} and (case when ${noRow} then ${provUncapped} = 1 else (${effTier} in ('team', 'business') or (${effTier} = 'trial' and json_extract(${bp}, '$.trialEndsAt') is not null and ${nowMs} <= json_extract(${bp}, '$.trialEndsAt'))) end))`;
  return {
    sql: ` and not ${isViewOnly} and (${isUncapped} or ${isContact})`,
    params: [configuredOwnerEmail(env)],
  };
}

/**
 * #3895: live member eligibility predicate embedded directly inside every
 * memory write batch and post-fetch read recheck: active, non-guest team role,
 * not manually or sync-restricted, not blocked by directory `customer_mismatch`,
 * and not blocked by hosted billing instance suspension (for reads) or full
 * billing/tier create entitlement (`requireCreate`, matching `mayCreate` /
 * `effectivePlan`, for writes), optionally combined with a credential liveness
 * predicate (preserving `beforeCommit` for KV/dual OAuth verification).
 */
export function liveMemoryMemberGuard(
  env: Env,
  userId: string,
  extra?: MemoryWriteGuard,
  opts?: { requireCreate?: boolean },
): MemoryWriteGuard {
  const mismatchGuard = `not (coalesce((select ds.value from directory_state ds where ds.key = 'sync.state'), '') = 'customer_mismatch' and exists (select 1 from identities di where di.user_id = mu.id and di.provider = 'google' and di.directory_bound = 1))`;
  const hosted = billingActive(env);
  const billingGuard = opts?.requireCreate
    ? billingCreateEntitlementSql(env)
    : hosted
      ? {
          sql: ` and (not exists (select 1 from settings bs where bs.key = '${PLAN_KEY}' and json_valid(bs.value) and json_extract(bs.value, '$.status') = 'suspended') or (mu.role = 'owner' and mu.id is ${contactIdSql("?")}))`,
          params: [configuredOwnerEmail(env)],
        }
      : { sql: "", params: [] as unknown[] };
  const baseSql = `exists (select 1 from users mu where mu.id = ? and mu.status = 'active' and mu.role in ('owner', 'admin', 'member') and mu.restricted_manual = 0 and mu.restricted_sync = 0 and ${mismatchGuard}${billingGuard.sql})`;
  const baseParams: unknown[] = [userId, ...billingGuard.params];
  if (!extra) return { sql: baseSql, params: baseParams };
  return {
    sql: `(${baseSql} and (${extra.sql}))`,
    params: [...baseParams, ...extra.params],
    ...(extra.beforeCommit ? { beforeCommit: extra.beforeCommit } : {}),
  };
}

/**
 * Post-fetch live recheck for `/memory/mcp` reads (`loadAlwaysOnForInstructions`,
 * `loadMemory`, `memory_search`): re-verifies live credential/grant (uncached
 * KV/D1 lookup when `credential` is supplied) AND live member eligibility +
 * SQL credential liveness AFTER reading R2/D1 content and BEFORE releasing it.
 */
export async function recheckLiveMemoryAccess(
  env: Env,
  userId: string,
  credential?: MemoryCredential,
  extraGuard?: MemoryWriteGuard,
): Promise<void> {
  if (credential) {
    await verifyMemoryReadCredential(env, userId, credential);
  }
  const credGuard = credential
    ? memoryReadCredentialGuardSql(env, userId, credential)
    : extraGuard;
  if (credGuard?.beforeCommit) await credGuard.beforeCommit();
  const guard = liveMemoryMemberGuard(env, userId, credGuard);
  const ok = await env.DB.prepare(`select 1 as ok where (${guard.sql})`)
    .bind(...guard.params)
    .first<{ ok: number }>();
  if (!ok) {
    throw new ApiError(
      "unauthorized",
      "Your memory credential or membership is no longer valid.",
    );
  }
}

/**
 * Strict L0 binding (#1218): a memory item is active always-on ONLY when
 * confirmed (`always_on = 1`) AND both its version and title still match the
 * exact confirmed wording (`always_on_version = a.current_version` and
 * `always_on_title = a.title`). Dashboard renames, edits, or version restores
 * can NEVER inject unconfirmed wording into `/memory/mcp` instructions.
 */
export const EFFECTIVE_ALWAYS_ON_SQL = `(coalesce(mm.always_on, 0) = 1 and mm.always_on_version = a.current_version and mm.always_on_title = a.title)`;

/**
 * SQL predicate confirming that this batch actually wrote the current version
 * row — matching `artifacts.current_version = newVersion` (when known) and
 * this publish's unique `versions.manifest` (NOT millisecond timestamp alone!)
 * so two concurrent edits in the same millisecond can NEVER let a losing edit
 * overwrite the winner's provenance, TTL, search index, or L0 metadata.
 */
export function versionWrittenGuard(
  id: string,
  userId: string,
  now: number,
  opts?: {
    newVersion?: number;
    manifest?: string;
    writeGuard?: MemoryWriteGuard;
  },
): MemoryWriteGuard {
  const versionCond =
    opts?.newVersion !== undefined ? ` and aw.current_version = ?` : "";
  const versionParams = opts?.newVersion !== undefined ? [opts.newVersion] : [];
  const manifestCond =
    opts?.manifest !== undefined ? ` and vw.manifest = ?` : "";
  const manifestParams = opts?.manifest !== undefined ? [opts.manifest] : [];
  const wg = opts?.writeGuard;
  return {
    sql: `exists (select 1 from artifacts aw join versions vw on vw.artifact_id = aw.id and vw.version = aw.current_version where aw.id = ? and aw.deleted_at is null${versionCond} and vw.created_at = ? and vw.created_by = ?${manifestCond})${wg ? ` and (${wg.sql})` : ""}`,
    params: [
      id,
      ...versionParams,
      now,
      userId,
      ...manifestParams,
      ...(wg ? wg.params : []),
    ],
  };
}

/**
 * Clears active L0 always-on status and rejects any pending always-on
 * confirmation proposal for `artifactId` when a dashboard rename changes its
 * title (guarded on the renamed title actually having landed).
 */
export function clearMemoryAlwaysOnOnRename(
  db: D1Database,
  artifactId: string,
  newTitle: string,
  now: number,
): D1PreparedStatement[] {
  return clearMemoryAlwaysOnStmts(db, artifactId, now, {
    sql: `exists (select 1 from artifacts aw where aw.id = ? and aw.deleted_at is null and aw.title = ?)`,
    params: [artifactId, newTitle],
  });
}

/**
 * Clears active L0 always-on status and rejects any pending always-on
 * confirmation proposal for `artifactId` when a dashboard rename, version
 * restore, or non-memory version edit changes its wording.
 */
export function clearMemoryAlwaysOnStmts(
  db: D1Database,
  artifactId: string,
  now: number,
  when?: { sql: string; params: unknown[] },
): D1PreparedStatement[] {
  const guard = when ? ` and (${when.sql})` : "";
  const guardParams = when ? when.params : [];
  return [
    db
      .prepare(
        `update memory_meta
            set always_on = 0, always_on_version = null, always_on_title = null, always_on_chars = null
          where artifact_id = ? and always_on = 1${guard}`,
      )
      .bind(artifactId, ...guardParams),
    adoptPendingMemoryEffects(db, artifactId),
    db
      .prepare(
        `update ask_effects
            set status = 'cancelled', decided_at = ?
          where kind = 'memory_always_on' and target_artifact_id = ? and status = 'pending'${guard}`,
      )
      .bind(now, artifactId, ...guardParams),
  ];
}

/**
 * The create gate the normal path applies (route policy artifact.create, then
 * publish's view-only refusal), checked before a first save's first side
 * effect: a capped member (restricted, guest), a plan lock or an unpaid Solo
 * leaves no root, mapping or page behind.
 */
function mayCreate(user: Member): void {
  refuseViewOnly(planOfMember(user));
  const cap = capOfCaller(callerOf(user));
  const can = (c: typeof cap) =>
    orgCan(user, "artifact.create", {
      cap: c,
      read: false,
      suspended: suspendedMember(user),
    });
  if (can(cap)) return;
  const lock = cap === "plan" ? planOfMember(user)?.lock : null;
  if (lock && can(null)) throw planError(lock);
  if (cap) throw new ApiError("space_forbidden", "Guests can't publish here");
  throw notFound();
}

function parse<T>(
  schema: {
    safeParse(v: unknown): {
      success: boolean;
      data?: T;
      error?: { issues: { message: string; path: PropertyKey[] }[] };
    };
  },
  input: unknown,
): T {
  const r = schema.safeParse(input);
  if (r.success) return r.data as T;
  const i = r.error?.issues[0];
  throw bad(i?.message ?? "invalid input", i?.path.map(String).join("."));
}

// -------------------------------------------------------------- folders

/** The person's Memory root, made on first use. */
export async function ensureMemoryRoot(
  env: Env,
  userId: string,
): Promise<FolderRow> {
  const have = await sealedRoot(env, userId);
  if (have) return have;
  try {
    return await createSealedFolder(env, userId, null, MEMORY_ROOT_NAME);
  } catch (e) {
    // A racing create leaves a root to read. A normal top folder holding the
    // name stays a folder_name_taken refusal: no silent fallback name.
    const raced = await sealedRoot(env, userId);
    if (raced) return raced;
    if (code(e) === "folder_name_taken")
      throw new ApiError(
        "folder_name_taken",
        `A folder named "${MEMORY_ROOT_NAME}" already exists, so memory cannot be saved until that is resolved. Rename or move that folder, then try again.`,
      );
    throw e;
  }
}

export async function projectFolder(
  env: Env,
  userId: string,
  key: ProjectKey,
): Promise<{ folderId: string; name: string } | null> {
  // page-read-ok: not-page-data the caller's own project-to-folder map and the folder's name; no page row or words
  return await env.DB.prepare(
    `select mp.folder_id as folderId, f.name as name
       from memory_projects mp join folders f on f.id = mp.folder_id
      where mp.user_id = ?1 and mp.key = ?2 and f.deleted_at is null`,
  )
    .bind(userId, key)
    .first<{ folderId: string; name: string }>();
}

const NAME_PART = 30;
const NUMBERED = 20;

/**
 * The folder names a project key may take, in order: the last segment, then
 * "<last> (<owner>)", then "<last> (<owner>, <host>)", then the longest of
 * those with " 2", " 3" and so on. Pure and deterministic; every name passes
 * folderName() and holds no slash.
 */
export function projectFolderNames(key: ProjectKey): string[] {
  const segs = key.split("/");
  const cut = (s: string) => [...s].slice(0, NAME_PART).join("");
  const last = cut(segs[segs.length - 1] as string);
  const owner = segs.length >= 2 ? cut(segs[segs.length - 2] as string) : null;
  const host = segs.length >= 3 ? cut(segs[0] as string) : null;
  const names = [last];
  if (owner) names.push(`${last} (${owner})`);
  if (owner && host) names.push(`${last} (${owner}, ${host})`);
  const base = names[names.length - 1] as string;
  for (let n = 2; n < 2 + NUMBERED; n++) names.push(`${base} ${n}`);
  return [...new Set(names.map((n) => folderName(n)))];
}

const isFolderBound = (e: unknown) =>
  /UNIQUE constraint failed: memory_projects\.folder_id/i.test(
    String((e as Error)?.message),
  );

/** The project's sealed folder under the Memory root, made on first use. */
export async function ensureProjectFolder(
  env: Env,
  userId: string,
  key: ProjectKey,
): Promise<{ folderId: string; name: string }> {
  const have = await projectFolder(env, userId, key);
  if (have) return have;
  // If the key is bound to a trashed folder, refuse with project_unbound rather
  // than creating orphaned sealed folders in a loop.
  // page-read-ok: not-page-data checks whether a trashed folder already holds this project key
  const trashed = await env.DB.prepare(
    `select mp.folder_id as folderId
       from memory_projects mp join folders f on f.id = mp.folder_id
      where mp.user_id = ?1 and mp.key = ?2 and f.deleted_at is not null`,
  )
    .bind(userId, key)
    .first<{ folderId: string }>();
  if (trashed) {
    throw new ApiError(
      "project_unbound",
      `Project "${key}" is bound to a trashed memory folder. Restore or remove that folder before saving.`,
    );
  }
  const root = await ensureMemoryRoot(env, userId);
  for (const name of projectFolderNames(key)) {
    const f = await createSealedFolder(env, userId, root.id, name);
    try {
      await env.DB.prepare(
        `insert into memory_projects (user_id, key, folder_id, created_at)
         values (?1, ?2, ?3, ?4) on conflict (user_id, key) do nothing`,
      )
        .bind(userId, key, f.id, Date.now())
        .run();
    } catch (e) {
      // The folder is bound to another key: the next name.
      if (isFolderBound(e)) continue;
      throw e;
    }
    const bound = await projectFolder(env, userId, key);
    if (bound) return bound;
  }
  throw new ApiError(
    "folder_name_taken",
    "No free folder name for this project",
  );
}

// ---------------------------------------------------------------- items

type ScopeItem = {
  id: string;
  version: number;
  title: string;
  summary: string;
  createdAt: number;
  updatedAt: number;
  agent: string | null;
  manifest: string;
  bytes: number;
  alwaysOn: number;
  sources: string | null;
  lastUsedAt: number | null;
  hitCount: number;
  expiresAt: number | null;
  alwaysOnPending: number;
};

/** Parses stored JSON provenance sources safely, returning [] on null or malformed JSON. */
export function parseStoredSources(
  raw: string | null | undefined,
): MemorySource[] {
  if (!raw) return [];
  try {
    const parsed = MemorySourcesSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : [];
  } catch {
    return [];
  }
}

/**
 * Bumps `last_used_at` and increments `hit_count` in `memory_meta` for the
 * given memory item ids (usage-driven L0/L1 cache tracking, Bitter-Lesson #3).
 */
export async function touchMemoryUsage(
  env: Env,
  userId: string,
  artifactIds: readonly string[],
  now = Date.now(),
  ctx?: Ctx,
): Promise<void> {
  if (artifactIds.length === 0) return;
  const unique = [...new Set(artifactIds)];
  const run = async () => {
    const stmts = unique.map((artifactId) =>
      env.DB.prepare(
        `insert into memory_meta (artifact_id, user_id, always_on, last_used_at, hit_count)
         values (?1, ?2, 0, ?3, 1)
         on conflict (artifact_id) do update
            set last_used_at = excluded.last_used_at,
                hit_count = memory_meta.hit_count + 1`,
      ).bind(artifactId, userId, now),
    );
    await env.DB.batch(stmts);
  };
  if (ctx) {
    ctx.waitUntil(run().catch(() => {}));
  } else {
    await run();
  }
}

// The bytes an item counts toward its scope: title, summary and memory.md.
const ITEM_BYTES_SQL = `length(cast(a.title as blob)) + length(cast(coalesce(a.description, '') as blob))
              + coalesce((select sum(json_extract(e.value, '$.size')) from json_each(v.manifest) e
                           where json_extract(e.value, '$.path') = '${MEMORY_FILE}'), 0)`;

async function scopeItems(
  env: Env,
  userId: string,
  folderId: string,
): Promise<ScopeItem[]> {
  // page-read-ok: own-rows memory's own scope: the caller's personal space (a.space_id = the user id) and one of their own sealed folders
  const { results } = await env.DB.prepare(
    `select a.id as id, a.current_version as version, a.title as title,
            coalesce(a.description, '') as summary,
            a.created_at as createdAt, a.updated_at as updatedAt,
            v.agent_name as agent, v.manifest as manifest,
            ${ITEM_BYTES_SQL} as bytes,
            case when ${EFFECTIVE_ALWAYS_ON_SQL} then 1 else 0 end as alwaysOn,
            mm.sources as sources,
            mm.last_used_at as lastUsedAt,
            coalesce(mm.hit_count, 0) as hitCount,
            mm.expires_at as expiresAt,
            exists (
              select 1 from memory_ask_proposals p
               where p.artifact_id = a.id and p.status = 'pending'
            ) as alwaysOnPending
       from artifacts a
       join versions v on v.artifact_id = a.id and v.version = a.current_version
       left join memory_meta mm on mm.artifact_id = a.id
      where a.folder_id = ?1 and a.space_id = ?2 and a.deleted_at is null
      order by a.created_at, a.id`,
  )
    .bind(folderId, userId)
    .all<ScopeItem>();
  return results;
}

const isLiveItem = (item: Pick<ScopeItem, "expiresAt">, now: number): boolean =>
  item.expiresAt === null || item.expiresAt > now;

async function memoryItem(
  env: Env,
  userId: string,
  id: string,
): Promise<{
  id: string;
  folderId: string;
  version: number;
  summary: string | null;
  alwaysOn: number;
  sources: string | null;
  expiresAt: number | null;
} | null> {
  return await env.DB.prepare(
    `select a.id as id, a.folder_id as folderId, a.current_version as version,
            a.description as summary,
            case when ${EFFECTIVE_ALWAYS_ON_SQL} then 1 else 0 end as alwaysOn,
            mm.sources as sources,
            mm.expires_at as expiresAt
       from artifacts a
       left join memory_meta mm on mm.artifact_id = a.id
      where a.id = ?1 and a.space_id = ?2 and ${sealedRaw("a")} and a.deleted_at is null`,
  )
    .bind(id, userId)
    .first<{
      id: string;
      folderId: string;
      version: number;
      summary: string | null;
      alwaysOn: number;
      sources: string | null;
      expiresAt: number | null;
    }>();
}

async function closeMatches(
  env: Env,
  userId: string,
  folderId: string,
  title: string,
  summary: string,
  excludeId?: string,
): Promise<MemoryCloseMatch[]> {
  const q = closeMatchQuery(title, summary);
  if (!q) return [];
  // page-read-ok: own-rows memory's own scope: the caller's personal space and one of their own sealed folders
  const { results } = await env.DB.prepare(
    `select a.id as id, a.current_version as version, a.title as title,
            coalesce(a.description, '') as summary
       from artifact_search join artifacts a on a.rowid = artifact_search.rowid
      where artifact_search match ?1 and a.folder_id = ?2 and a.space_id = ?3
        and a.deleted_at is null and a.id <> coalesce(?4, '')
      order by bm25(artifact_search, 0, 10, 5, 1), a.id
      limit ${CLOSE_MATCHES}`,
  )
    .bind(q, folderId, userId, excludeId ?? null)
    .all<MemoryCloseMatch>();
  return results;
}

const iso = (ms: number) => new Date(ms).toISOString();

async function readBody(env: Env, manifest: string): Promise<string> {
  const entry = (JSON.parse(manifest) as { path: string; key: string }[]).find(
    (e) => e.path === MEMORY_FILE,
  );
  // A version without memory.md, or whose file is gone, is damaged storage,
  // not an empty rule: say so rather than invite a merge against "".
  if (!entry) throw integrity(`a saved item has no ${MEMORY_FILE}`);
  // page-read-ok: own-rows the stored text of an item whose manifest came from the caller's own scope read
  const obj = await env.FILES.get(entry.key);
  if (!obj) throw integrity(`the stored text of a saved item is missing`);
  return await obj.text();
}

const integrity = (what: string) =>
  new ApiError(
    "internal",
    `Memory storage is damaged: ${what}. Nothing was changed. Try again later or tell the instance admin.`,
  );

// ----------------------------------------------------------------- load

/** Hot/recent order for L0 always-on cache items: most recently used, highest hits, then oldest created. */
const hotOrder = (
  a: Pick<ScopeItem, "lastUsedAt" | "hitCount" | "createdAt" | "id">,
  b: Pick<ScopeItem, "lastUsedAt" | "hitCount" | "createdAt" | "id">,
): number =>
  (b.lastUsedAt ?? 0) - (a.lastUsedAt ?? 0) ||
  b.hitCount - a.hitCount ||
  a.createdAt - b.createdAt ||
  a.id.localeCompare(b.id);

export type LoadedAlwaysOnItem = {
  id: string;
  title: string;
  body: string;
  createdAt: number;
  lastUsedAt: number | null;
  hitCount: number;
  /** #4446: set only on a project's own rule: the project key the session resolved to. Global rules omit it. */
  project?: string;
};

/**
 * Loads THIS user's active, non-expired always-on memory items for
 * per-request `/memory/mcp` instructions (never cached across users).
 * Orders hot/recent first, keeps items within the L0 budget, and records L0
 * hit/usage tracking. The budget is `opts.maxChars`: the install ceiling
 * (#4336), never a workspace override lowered below usage, so lowering the
 * limit never stops an existing rule from loading. Defaults to
 * `MEMORY_LIMITS.alwaysOnChars`.
 *
 * #4446 scope rule: Global Always-on rules load in every session. A project's
 * Always-on rules load only when the session's verified bus namespace EXACTLY
 * equals that project's key (no short-name suffix guess, unlike load_memory).
 * One budget per session: Global loads first, then the project's rules in the
 * room left under `maxChars`, so a session never loads more than `maxChars` of
 * rules in total. Write-time checks (confirm, move) keep Global plus any one
 * project within the limit; this cap is only a backstop.
 */
export async function loadAlwaysOnForInstructions(
  env: Env,
  userId: string,
  ctx?: Ctx,
  opts?: {
    credential?: MemoryCredential;
    maxChars?: number;
    busNamespace?: string;
  },
): Promise<LoadedAlwaysOnItem[]> {
  const maxChars = opts?.maxChars ?? MEMORY_ALWAYS_ON_BLOCK_MAX_CHARS;
  const root = await sealedRoot(env, userId);
  if (!root) {
    await recheckLiveMemoryAccess(env, userId, opts?.credential);
    return [];
  }
  const now = Date.now();
  const alwaysOnOf = (items: ScopeItem[]) =>
    items.filter((i) => i.alwaysOn === 1 && isLiveItem(i, now)).sort(hotOrder);
  const globalItems = alwaysOnOf(await scopeItems(env, userId, root.id));
  let projectKey: string | undefined;
  let projectItems: ScopeItem[] = [];
  const rawProject = normalizeBusNamespace(opts?.busNamespace);
  if (rawProject !== undefined) {
    // Instructions are pushed into the session unasked, so the verified bus
    // namespace must EXACTLY equal a project key. No short-name or suffix
    // guess (load_memory still resolves those): no match loads Global only.
    const pf = await projectFolder(env, userId, rawProject);
    if (pf) {
      projectKey = rawProject;
      projectItems = alwaysOnOf(await scopeItems(env, userId, pf.folderId));
    }
  }
  if (globalItems.length === 0 && projectItems.length === 0) {
    await recheckLiveMemoryAccess(env, userId, opts?.credential);
    return [];
  }
  const readAll = (items: ScopeItem[]) =>
    Promise.all(items.map((i) => readBody(env, i.manifest)));
  const [globalBodies, projectBodies] = await Promise.all([
    readAll(globalItems),
    readAll(projectItems),
  ]);
  // Re-verify live credential/grant & member eligibility AFTER reading R2/D1
  // content and BEFORE touching usage or releasing L0 instructions.
  await recheckLiveMemoryAccess(env, userId, opts?.credential);
  const fit = (
    items: ScopeItem[],
    bodies: string[],
    room: number,
    project?: string,
  ): { selected: LoadedAlwaysOnItem[]; chars: number } => {
    const selected: LoadedAlwaysOnItem[] = [];
    let chars = 0;
    for (let idx = 0; idx < items.length; idx++) {
      const it = items[idx] as ScopeItem;
      const body = bodies[idx] as string;
      const lineLen = `- ${it.title}: ${body}`.length;
      const sep = selected.length > 0 ? 1 : 0;
      if (chars + sep + lineLen > room) continue;
      chars += sep + lineLen;
      selected.push({
        id: it.id,
        title: it.title,
        body,
        createdAt: it.createdAt,
        lastUsedAt: it.lastUsedAt,
        hitCount: it.hitCount,
        ...(project !== undefined ? { project } : {}),
      });
    }
    return { selected, chars };
  };
  // One budget per session: Global first, then the project in what is left.
  // Write-time checks keep Global + project within the limit, so this cap is a
  // backstop (a limit lowered below usage), never the normal way rules drop.
  const globalFit = fit(globalItems, globalBodies, maxChars);
  const projectRoom = Math.max(
    0,
    maxChars - globalFit.chars - (globalFit.chars > 0 ? 1 : 0),
  );
  const selected = [
    ...globalFit.selected,
    ...(projectKey !== undefined
      ? fit(projectItems, projectBodies, projectRoom, projectKey).selected
      : []),
  ];
  if (selected.length > 0) {
    await touchMemoryUsage(
      env,
      userId,
      selected.map((s) => s.id),
      now,
      ctx,
    );
  }
  return selected;
}

/**
 * #4447: validates and normalizes a verified bus session namespace before it
 * can be used as an automatic `project` default. Empty or non-ProjectKey
 * namespaces are ignored so they never bypass schema validation.
 */
function normalizeBusNamespace(ns: string | undefined): string | undefined {
  if (!ns) return undefined;
  const normalized = ns.trim().toLowerCase();
  if (!normalized) return undefined;
  return ProjectKeySchema.safeParse(normalized).success
    ? normalized
    : undefined;
}

/**
 * #4447: resolves a `project` key the caller passed (or auto-defaulted from
 * the bus namespace) into the canonical key stored in `memory_projects`.
 *
 * 1. Exact match → use it.
 * 2. No exact match AND the key contains no `/` → look for a unique
 *    `memory_projects.key` owned by this user whose last segment matches
 *    (case-insensitive `key like '%/' || lower(?)` with an exact suffix check).
 *    Exactly one hit → use that full key. Zero or ≥2 → keep the literal
 *    (the caller will get "no project memory" or an error, never a wrong project).
 * 3. `undefined` input → returns `undefined` (global scope).
 */
async function resolveProjectKey(
  env: Env,
  userId: string,
  project: string | undefined,
): Promise<string | undefined> {
  if (project === undefined) return undefined;
  // page-read-ok: not-page-data the caller's own project-key existence check; no page row or words
  const exact = await env.DB.prepare(
    `select 1 as ok from memory_projects where user_id = ?1 and key = ?2`,
  )
    .bind(userId, project)
    .first<{ ok: number }>();
  if (exact) return project;
  if (project.includes("/")) return project;
  const lower = project.toLowerCase();
  // page-read-ok: not-page-data the caller's own project-key suffix lookup; no page row or words
  const { results } = await env.DB.prepare(
    `select key from memory_projects
      where user_id = ?1 and key like '%/' || ?2
      and lower(substr(key, length(key) - length(?2))) = '/' || ?2`,
  )
    .bind(userId, lower)
    .all<{ key: string }>();
  // Unambiguous: exactly one project ends with this short name.
  if (results.length === 1) return (results[0] as { key: string }).key;
  // Ambiguous (0 or ≥2): keep the literal — the caller gets "no project memory".
  return project;
}

export async function loadMemory(
  env: Env,
  user: Member,
  input: LoadMemoryInput,
  ctx?: Ctx,
  opts?: { credential?: MemoryCredential; busNamespace?: string },
): Promise<LoadMemoryOutput> {
  const parsed = parse<LoadMemoryInput>(LoadMemoryInputSchema, input);
  const rawProject =
    parsed.project ?? normalizeBusNamespace(opts?.busNamespace);
  const project = await resolveProjectKey(env, user.id, rawProject);
  const now = Date.now();
  const root = await sealedRoot(env, user.id);
  const out: LoadMemoryOutput = {
    project: null,
    global: { alwaysOn: [], index: [] },
    lastChanged: iso(0),
  };
  const usedIds: string[] = [];
  if (root) {
    const live = (await scopeItems(env, user.id, root.id)).filter((i) =>
      isLiveItem(i, now),
    );
    const alwaysOnItems = live.filter((i) => i.alwaysOn === 1).sort(hotOrder);
    const indexItems = live
      .filter((i) => i.alwaysOn !== 1)
      .sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));

    out.global.alwaysOn = alwaysOnItems.map((i): GlobalAlwaysOnItem => {
      usedIds.push(i.id);
      const sources = parseStoredSources(i.sources);
      return {
        id: i.id,
        version: i.version,
        title: i.title,
        ...(sources.length > 0 ? { sources } : {}),
        ...(i.expiresAt !== null ? { expiresAt: iso(i.expiresAt) } : {}),
        lastUsedAt: iso(now),
        hitCount: i.hitCount + 1,
      };
    });
    out.global.index = indexItems.map((i): GlobalIndexItem => {
      const sources = parseStoredSources(i.sources);
      return {
        id: i.id,
        version: i.version,
        title: i.title,
        summary: i.summary,
        updatedAt: iso(i.updatedAt),
        ...(sources.length > 0 ? { sources } : {}),
        ...(i.expiresAt !== null ? { expiresAt: iso(i.expiresAt) } : {}),
        ...(i.alwaysOnPending === 1 ? { alwaysOnPending: true as const } : {}),
      };
    });
    const last = await env.DB.prepare(
      `select max(max(a.updated_at, coalesce(a.deleted_at, 0))) as n
         from artifacts a
        where a.space_id = ?1 and ${sealedRaw("a")}`,
    )
      .bind(user.id)
      .first<{ n: number | null }>();
    out.lastChanged = iso(last?.n ?? root.createdAt);
  }
  if (project !== undefined) {
    const pf = await projectFolder(env, user.id, project);
    if (!pf) out.note = `No project memory for ${project} yet.`;
    else {
      const items = (await scopeItems(env, user.id, pf.folderId))
        .filter((i) => isLiveItem(i, now))
        .sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
      const bodies = await Promise.all(
        items.map((i) => readBody(env, i.manifest)),
      );
      out.project = {
        key: project,
        folder: `${root?.name ?? MEMORY_ROOT_NAME} > ${pf.name}`,
        items: items.map((i, n) => {
          usedIds.push(i.id);
          const sources = parseStoredSources(i.sources);
          return {
            id: i.id,
            version: i.version,
            title: i.title,
            summary: i.summary,
            body: bodies[n] as string,
            updatedAt: iso(i.updatedAt),
            agent: i.agent ?? "dashboard",
            ...(sources.length > 0 ? { sources } : {}),
            ...(i.expiresAt !== null ? { expiresAt: iso(i.expiresAt) } : {}),
          };
        }),
      };
    }
  }
  // Re-verify live credential/grant & member eligibility AFTER reading D1/R2
  // content and BEFORE recording usage or releasing global/project memory.
  await recheckLiveMemoryAccess(env, user.id, opts?.credential);
  if (usedIds.length > 0) {
    await touchMemoryUsage(env, user.id, usedIds, now, ctx);
  }
  return out;
}

// ----------------------------------------------------------------- save

const memFull = (r: {
  totalBytes: number;
  limit: number;
  totalItems?: number;
  itemLimit?: number;
  largest: MemoryCapItem[];
}) =>
  r.totalItems !== undefined &&
  r.itemLimit !== undefined &&
  r.totalItems > r.itemLimit
    ? new ApiError(
        "memory_full",
        `This memory is full (${r.totalItems} of ${r.itemLimit} items with this item). Merge into or forget an existing item, then save again.`,
        {
          totalBytes: r.totalBytes,
          limit: r.limit,
          totalItems: r.totalItems,
          itemLimit: r.itemLimit,
          largest: r.largest,
        },
      )
    : new ApiError(
        "memory_full",
        `This memory is full (${r.totalBytes} of ${r.limit} bytes with this item). Merge into or forget one of the largest items, then save again.`,
        { totalBytes: r.totalBytes, limit: r.limit, largest: r.largest },
      );

const capItems = (items: ScopeItem[]): MemoryCapItem[] =>
  items.map((i) => ({ id: i.id, title: i.title, bytes: i.bytes }));

export type SaveMemoryCoreResult = {
  output: SaveMemoryOutput;
  /**
   * #4354: an edit's D1 batch time, the `decided_at` it stamped on every
   * pending always-on proposal it rejected, so the caller can withdraw those
   * now-stale Ask cards in the Comments DO.
   */
  supersededAt?: number;
  alwaysOnConfirmNeeded?: {
    artifactId: string;
    version: number;
    title: string;
    summary: string;
    priorSummary?: string | null;
    body: string;
    sources?: MemorySource[];
  };
};

function buildMemoryMetaStmts(
  env: Env,
  args: {
    artifactId: string;
    userId: string;
    alwaysOn: 0 | 1;
    sources: string | null;
    expiresAt: number | null;
    now: number;
    expectedVersion?: number;
    rejectPending?: boolean;
    guard: MemoryWriteGuard;
  },
): D1PreparedStatement[] {
  const artExists =
    args.expectedVersion !== undefined
      ? `exists (select 1 from artifacts ma where ma.id = ? and ma.deleted_at is null and ma.current_version = ?)`
      : `exists (select 1 from artifacts ma where ma.id = ? and ma.deleted_at is null)`;
  const artArgs =
    args.expectedVersion !== undefined
      ? [args.artifactId, args.expectedVersion]
      : [args.artifactId];
  const stmts: D1PreparedStatement[] = [
    env.DB.prepare(
      `insert into memory_meta (artifact_id, user_id, always_on, always_on_version, always_on_title, always_on_chars, sources, last_used_at, hit_count, expires_at)
       select ?, ?, ?, null, null, null, ?, ?, 0, ?
        where ${artExists} and (${args.guard.sql})
       on conflict (artifact_id) do update
          set always_on = excluded.always_on,
              always_on_version = null,
              always_on_title = null,
              always_on_chars = null,
              sources = excluded.sources,
              last_used_at = excluded.last_used_at,
              expires_at = excluded.expires_at`,
    ).bind(
      args.artifactId,
      args.userId,
      args.alwaysOn,
      args.sources,
      args.now,
      args.expiresAt,
      ...artArgs,
      ...args.guard.params,
    ),
  ];
  if (args.rejectPending) {
    stmts.push(
      adoptPendingMemoryEffects(env.DB, args.artifactId),
      env.DB.prepare(
        `update ask_effects
            set status = 'cancelled', decided_at = ?
          where kind = 'memory_always_on' and target_artifact_id = ? and actor_id = ? and status = 'pending'
            and ${artExists} and (${args.guard.sql})`,
      ).bind(
        args.now,
        args.artifactId,
        args.userId,
        ...artArgs,
        ...args.guard.params,
      ),
    );
  }
  return stmts;
}

/**
 * Refuses if an always-on candidate exceeds the workspace's effective
 * Always-on limit (#4336: the Quonfig ceiling or the Settings > Experimental
 * override, `MEMORY_LIMITS.alwaysOnChars` by default). Over the limit
 * already (it was lowered below usage), every new rule is refused until
 * rules are trimmed or the limit is raised; existing rules are never touched.
 */
async function checkAlwaysOnCap(
  env: Env,
  user: Pick<Member, "id" | "role" | "email">,
  existingItems: readonly ScopeItem[],
  candidateTitle: string,
  candidateBody: string,
  replacingId: string | undefined,
  now: number,
  /** #4446: the scope folder the rule would live in; one budget per session. */
  folderId: string,
): Promise<void> {
  const { limit: maxBlockChars } = await resolveMemoryAlwaysOnLimit(env, user);
  const candidateLen = `- ${candidateTitle}: ${candidateBody}`.length;
  if (candidateLen > maxBlockChars) {
    throw new ApiError(
      "too_large",
      `This always-on rule is ${candidateLen} characters; the limit is ${maxBlockChars}. Shorten it or save it as normal memory.`,
      { chars: candidateLen, limit: maxBlockChars },
    );
  }
  const active = existingItems.filter(
    (i) => i.alwaysOn === 1 && i.id !== replacingId && isLiveItem(i, now),
  );
  const totals = await alwaysOnScopeTotals(env, user.id, {
    excludeArtifactId: replacingId,
    now,
  });
  const reserve = alwaysOnReserveChars(alwaysOnOtherScope(totals, folderId));
  if (active.length === 0) {
    if (candidateLen + reserve <= maxBlockChars) return;
    throw new ApiError(
      "memory_full",
      `Always-on memory would be ${candidateLen + reserve} of ${maxBlockChars} characters, because a session loads Global rules and one project's rules together. Trim ${folderId === totals.rootId ? "your largest project's" : "Global"} Always-on rules first.`,
      { totalChars: candidateLen + reserve, limit: maxBlockChars, coldest: [] },
    );
  }
  const bodies = await Promise.all(
    active.map((i) => readBody(env, i.manifest)),
  );
  const measured = active.map((i, idx) => ({
    id: i.id,
    title: i.title,
    chars: `- ${i.title}: ${bodies[idx] as string}`.length,
    lastUsedAt: i.lastUsedAt ?? 0,
    hitCount: i.hitCount,
    createdAt: i.createdAt,
  }));
  const existingChars = measured.reduce(
    (sum, m, idx) => sum + m.chars + (idx > 0 ? 1 : 0),
    0,
  );
  const totalChars = existingChars + 1 + candidateLen + reserve;
  if (totalChars <= maxBlockChars) return;
  const coldest = [...measured]
    .sort(
      (a, b) =>
        a.lastUsedAt - b.lastUsedAt ||
        a.hitCount - b.hitCount ||
        a.createdAt - b.createdAt ||
        a.id.localeCompare(b.id),
    )
    .slice(0, 3)
    .map(({ id, title, chars }) => ({ id, title, chars }));
  throw new ApiError(
    "memory_full",
    `Always-on memory would be ${totalChars} of ${maxBlockChars} characters. Demote (alwaysOn: false) or forget one of the coldest always-on rules first.`,
    { totalChars, limit: maxBlockChars, coldest },
  );
}

/**
 * Plans the target folder for a new memory item WITHOUT writing any rows yet.
 * Any missing sealed root or project folder + `memory_projects` row is returned
 * as guarded D1 statements to run atomically inside `publish`'s single batch
 * (#3895), so mid-flight revocation/suspension leaves zero rows behind.
 */
async function planNewMemoryFolder(
  env: Env,
  userId: string,
  project: ProjectKey | undefined,
  now: number,
  guard: MemoryWriteGuard,
): Promise<{
  folderId: string;
  folderExists: boolean;
  beforeStatements: D1PreparedStatement[];
}> {
  const beforeStatements: D1PreparedStatement[] = [];
  const root = await sealedRoot(env, userId);
  let rootId: string;
  if (root) {
    rootId = root.id;
  } else {
    // Check if a normal top-level folder already holds the name "Memory".
    // page-read-ok: not-page-data checks top-level sibling folder name before atomic sealed root insert
    const clash = await env.DB.prepare(
      `select 1 from folders
        where space_id = ?1 and parent_id is null
          and name = ?2 collate nocase and deleted_at is null
          and not ${sealedKindRaw("folders")}`,
    )
      .bind(userId, MEMORY_ROOT_NAME)
      .first();
    if (clash) {
      throw new ApiError(
        "folder_name_taken",
        `A folder named "${MEMORY_ROOT_NAME}" already exists, so memory cannot be saved until that is resolved. Rename or move that folder, then try again.`,
      );
    }
    rootId = newId();
    beforeStatements.push(
      ...buildSealedFolderStmts(env, {
        id: rootId,
        spaceId: userId,
        parentId: null,
        name: MEMORY_ROOT_NAME,
        now,
        guard,
      }),
    );
  }

  if (project === undefined) {
    return {
      folderId: rootId,
      folderExists: root !== null,
      beforeStatements,
    };
  }

  const pf = await projectFolder(env, userId, project);
  if (pf) {
    return {
      folderId: pf.folderId,
      folderExists: true,
      beforeStatements: [],
    };
  }
  // If the key is bound to a trashed folder, refuse with project_unbound.
  // page-read-ok: not-page-data checks whether a trashed folder already holds this project key
  const trashed = await env.DB.prepare(
    `select mp.folder_id as folderId
       from memory_projects mp join folders f on f.id = mp.folder_id
      where mp.user_id = ?1 and mp.key = ?2 and f.deleted_at is not null`,
  )
    .bind(userId, project)
    .first<{ folderId: string }>();
  if (trashed) {
    throw new ApiError(
      "project_unbound",
      `Project "${project}" is bound to a trashed memory folder. Restore or remove that folder before saving.`,
    );
  }

  // Pick a free folder name under root without writing any folder first.
  const taken = new Set<string>();
  if (root) {
    // page-read-ok: not-page-data lists sibling names under the caller's own Memory root; names no page
    const { results } = await env.DB.prepare(
      `select name from folders where space_id = ?1 and parent_id = ?2 and deleted_at is null`,
    )
      .bind(userId, root.id)
      .all<{ name: string }>();
    const fold = (n: string) => n.replace(/[A-Z]/g, (c) => c.toLowerCase());
    for (const r of results) taken.add(fold(r.name));
  }
  const fold = (n: string) => n.replace(/[A-Z]/g, (c) => c.toLowerCase());
  const freeName = projectFolderNames(project).find(
    (name) => !taken.has(fold(name)),
  );
  if (!freeName) {
    throw new ApiError(
      "folder_name_taken",
      "No free folder name for this project",
    );
  }

  const projectFolderId = newId();
  // If root is being created in this same batch, Statement 0 already evaluates
  // `guard` (including `unixepoch()`). Gate the child project folder and
  // `memory_projects` row on the parent/folder existing in this transaction so
  // a 1-second mid-batch clock tick can never leave a half-created hierarchy.
  const childGuard: MemoryWriteGuard = root
    ? guard
    : {
        sql: `exists (select 1 from folders r where r.id = ? and r.space_id = ? and r.deleted_at is null and r.created_at = ?)`,
        params: [rootId, userId, now],
      };
  beforeStatements.push(
    ...buildSealedFolderStmts(env, {
      id: projectFolderId,
      spaceId: userId,
      parentId: rootId,
      name: freeName,
      now,
      guard: childGuard,
    }),
    env.DB.prepare(
      `insert into memory_projects (user_id, key, folder_id, created_at)
       select ?1, ?2, ?3, ?4
        where exists (select 1 from folders f where f.id = ?3 and f.space_id = ?1 and f.deleted_at is null and f.created_at = ?4)`,
    ).bind(userId, project, projectFolderId, now),
  );

  return {
    folderId: projectFolderId,
    folderExists: false,
    beforeStatements,
  };
}

export async function saveMemoryCore(
  env: Env,
  user: Member,
  rawInput: SaveMemoryInput,
  agent: AgentAttr | null,
  ctx?: Ctx,
  opts?: {
    writeGuard?: MemoryWriteGuard;
    credential?: MemoryCredential;
    busNamespace?: string;
  },
): Promise<SaveMemoryCoreResult> {
  const input = parse<SaveMemoryInput>(SaveMemoryInputSchema, rawInput);
  const { id, title, summary, body, alwaysOn, sources, ttl } = input;
  // #4447: auto-default from bus namespace when project is omitted, unless
  // alwaysOn is set (an Always-on change targets a project only when `project`
  // is passed explicitly, #4446) or we are updating an existing global item by
  // id without specifying project.
  const validBusNs = normalizeBusNamespace(opts?.busNamespace);
  let rawProject: string | undefined;
  if (input.project !== undefined) {
    rawProject = input.project;
  } else if (alwaysOn !== undefined) {
    rawProject = undefined;
  } else if (id !== undefined && validBusNs !== undefined) {
    const [existing, root] = await Promise.all([
      memoryItem(env, user.id, id),
      sealedRoot(env, user.id),
    ]);
    rawProject =
      existing && root && existing.folderId === root.id
        ? undefined
        : validBusNs;
  } else {
    rawProject = validBusNs;
  }
  const project = await resolveProjectKey(env, user.id, rawProject);
  const bytes = utf8(title) + utf8(summary) + utf8(body);
  if (bytes > MEMORY_LIMITS.itemBytes)
    throw new ApiError(
      "too_large",
      `This item is ${bytes} bytes; the limit is ${MEMORY_LIMITS.itemBytes}. Shorten it or split it.`,
      { bytes, limit: MEMORY_LIMITS.itemBytes },
    );
  const now = Date.now();
  const guard = liveMemoryMemberGuard(env, user.id, opts?.writeGuard, {
    requireCreate: true,
  });
  // Updating an active rule would turn it off immediately, even if a new
  // proposal follows. Leave that setting to its owner. Recheck at commit in
  // case a pending rule was approved while the Assistant was saving.
  if (opts?.credential?.kind === "assistant_save" && id !== undefined) {
    guard.sql +=
      " and not exists (select 1 from memory_meta where artifact_id = ? and always_on = 1)";
    guard.params.push(id);
  }
  const scope = project === undefined ? "global" : "project";
  const files = { [MEMORY_FILE]: body };
  const content = {
    title,
    description: summary,
    files,
    entry: MEMORY_FILE,
    message: SAVE_MESSAGE,
  };
  /** The refusal a lost cap race at commit reports, from the rows now. */
  const fullNow = async (folderId: string): Promise<ApiError> => {
    const items = await scopeItems(env, user.id, folderId);
    const r = checkMemoryCaps(capItems(items), { title, bytes, scope }, id);
    if (!r.ok && r.code === "memory_full") return memFull(r);
    // The scope fits again: the winner was forgotten in the meantime.
    return new ApiError(
      "conflict",
      "This memory changed while you saved, and now has room. Save again.",
    );
  };
  const caps = (items: ScopeItem[]) => {
    const r = checkMemoryCaps(capItems(items), { title, bytes, scope }, id);
    if (!r.ok) {
      if (r.code === "too_large")
        throw new ApiError("too_large", "Item too large", {
          bytes: r.bytes,
          limit: r.limit,
        });
      throw memFull(r);
    }
  };

  if (id !== undefined) {
    const it = await memoryItem(env, user.id, id);
    const folderId =
      project === undefined
        ? (await sealedRoot(env, user.id))?.id
        : (await projectFolder(env, user.id, project))?.folderId;
    if (!it || !folderId || it.folderId !== folderId) throw notFound();
    const existingItems = await scopeItems(env, user.id, folderId);
    caps(existingItems);
    // An agent can never silently mutate an active always-on rule's text:
    // requesting alwaysOn: true OR editing an already-active always-on rule
    // (unless demoting with alwaysOn: false) requires human tap confirmation.
    const needsAlwaysOnConfirm =
      alwaysOn === true || (alwaysOn === undefined && it.alwaysOn === 1);
    if (needsAlwaysOnConfirm) {
      await checkAlwaysOnCap(
        env,
        user,
        existingItems,
        title,
        body,
        id,
        now,
        folderId,
      );
    }
    const nextSources =
      sources !== undefined
        ? sources.length > 0
          ? JSON.stringify(sources)
          : null
        : it.sources;
    const nextExpiresAt =
      ttl === undefined ? it.expiresAt : ttl === null ? null : now + ttl * 1000;
    try {
      const expectedVersion = input.expectedVersion as number;
      let capturedPriorSummary: string | null | undefined;
      let supersededAt: number | undefined;
      // Clear always_on = 0 and reject any superseded pending proposal ATOMICALLY
      // inside publish's single D1 batch (never after publishing new text),
      // gated by the #3895 live member + credential writeGuard.
      const { publishNative } = await import("./version-writes.js");
      const r = await publishNative(
        env,
        user,
        { id, ...content, expectedVersion } as never,
        agent,
        ctx,
        "version",
        {
          writeGuard: guard,
          ...(needsAlwaysOnConfirm
            ? {
                // page-read-ok: own-rows captures the live pre-update description atomically inside publish's D1 batch before allocateVersion overwrites it
                beforeStatements: [
                  env.DB.prepare(
                    "select description from artifacts where id = ? and deleted_at is null",
                  ).bind(id),
                ],
                onBeforeResults: (results) => {
                  const row = results[0]?.results?.[0] as
                    | { description?: string | null }
                    | undefined;
                  capturedPriorSummary = row?.description ?? null;
                },
              }
            : {}),
          afterStatements: ({ now: batchNow, manifest }) => {
            supersededAt = batchNow;
            return buildMemoryMetaStmts(env, {
              artifactId: id,
              userId: user.id,
              alwaysOn: 0,
              sources: nextSources,
              expiresAt: nextExpiresAt,
              now: batchNow,
              expectedVersion: expectedVersion + 1,
              rejectPending: true,
              guard: versionWrittenGuard(id, user.id, batchNow, {
                newVersion: expectedVersion + 1,
                manifest,
              }),
            });
          },
        },
      );
      const parsedSources = parseStoredSources(nextSources);
      return {
        ...(supersededAt !== undefined ? { supersededAt } : {}),
        output: {
          id,
          version: r.version,
          scope: project ?? "global",
          closeMatches: await closeMatches(
            env,
            user.id,
            folderId,
            title,
            summary,
            id,
          ),
          ...(parsedSources.length > 0 ? { sources: parsedSources } : {}),
          ...(nextExpiresAt !== null ? { expiresAt: iso(nextExpiresAt) } : {}),
        },
        ...(needsAlwaysOnConfirm
          ? {
              alwaysOnConfirmNeeded: {
                artifactId: id,
                version: r.version,
                title,
                summary,
                priorSummary:
                  capturedPriorSummary !== undefined
                    ? capturedPriorSummary
                    : it.summary,
                body,
                ...(parsedSources.length > 0 ? { sources: parsedSources } : {}),
              },
            }
          : {}),
      };
    } catch (e) {
      if (isScopeCap(e) || code(e) === "memory_full")
        throw await fullNow(folderId);
      if (code(e) === "unauthorized") {
        const live = await getUserWithEpoch(env, user.id);
        if (live && canConnect(live.user)) mayCreate(live.user);
      }
      if (code(e) !== "version_conflict") throw e;
      const cur = (await scopeItems(env, user.id, folderId)).find(
        (i) => i.id === id,
      );
      if (!cur) throw e;
      const curBody = await readBody(env, cur.manifest);
      // Re-verify live credential/grant & member eligibility AFTER reading R2
      // content and BEFORE returning the current private body in version_conflict.
      await recheckLiveMemoryAccess(
        env,
        user.id,
        opts?.credential,
        opts?.writeGuard,
      );
      throw new ApiError(
        "version_conflict",
        "Changed since you read it. Merge your change into this text and save again with expectedVersion = currentVersion.",
        {
          currentVersion: cur.version,
          title: cur.title,
          summary: cur.summary,
          body: curBody,
        },
      );
    }
  }

  // A new item: the right to create comes first, then the folder + page + meta
  // are written atomically in ONE single D1 batch (#3895).
  mayCreate(user);
  if (alwaysOn === true) {
    // Check single-item L0 cap BEFORE planning or writing anything!
    const lineLen = `- ${title}: ${body}`.length;
    if (lineLen > MEMORY_ALWAYS_ON_BLOCK_MAX_CHARS) {
      throw new ApiError(
        "too_large",
        `This always-on rule is ${lineLen} characters; the limit is ${MEMORY_ALWAYS_ON_BLOCK_MAX_CHARS}. Shorten it or save it as normal memory.`,
        { chars: lineLen, limit: MEMORY_ALWAYS_ON_BLOCK_MAX_CHARS },
      );
    }
  }
  if (project !== undefined && input.requireBoundProject) {
    const bound = await projectFolder(env, user.id, project);
    if (!bound) {
      throw new ApiError(
        "project_unbound",
        `Project "${project}" is not bound to a memory folder yet.`,
      );
    }
  }

  const storedSources =
    sources && sources.length > 0 ? JSON.stringify(sources) : null;
  const expiresAt = typeof ttl === "number" ? now + ttl * 1000 : null;
  const needsAlwaysOnConfirm = alwaysOn === true;

  let folderId = "";
  let made: Awaited<ReturnType<typeof createSealedPage>> | undefined;
  // Retry once on a racing folder/project creation unique constraint.
  for (let attempt = 0; attempt < 2; attempt++) {
    const planned = await planNewMemoryFolder(
      env,
      user.id,
      project,
      now,
      guard,
    );
    folderId = planned.folderId;
    const existingItems = planned.folderExists
      ? await scopeItems(env, user.id, folderId)
      : [];
    caps(existingItems);
    if (needsAlwaysOnConfirm) {
      await checkAlwaysOnCap(
        env,
        user,
        existingItems,
        title,
        body,
        undefined,
        now,
        folderId,
      );
    }
    if (!input.confirmNew && planned.folderExists) {
      const m = await closeMatches(env, user.id, folderId, title, summary);
      if (m.length)
        throw new ApiError(
          "similar_exists",
          "Update one of these with id and expectedVersion, or pass confirmNew: true.",
          { closeMatches: m },
        );
    }
    try {
      made = await createSealedPage(
        env,
        user,
        folderId,
        content as never,
        ctx,
        {
          agent,
          writeGuard: guard,
          beforeStatements: planned.beforeStatements,
          pendingFolder: !planned.folderExists,
          afterStatements: ({ id: newArtifactId, now: batchNow, manifest }) =>
            buildMemoryMetaStmts(env, {
              artifactId: newArtifactId,
              userId: user.id,
              // Always 0 until the owner confirms on the Ask card.
              alwaysOn: 0,
              sources: storedSources,
              expiresAt,
              now: batchNow,
              expectedVersion: 1,
              guard: versionWrittenGuard(newArtifactId, user.id, batchNow, {
                newVersion: 1,
                manifest,
              }),
            }),
        },
      );
      break;
    } catch (e) {
      if (isScopeCap(e) || code(e) === "memory_full")
        throw await fullNow(folderId);
      if (code(e) === "unauthorized") {
        const live = await getUserWithEpoch(env, user.id);
        if (live && canConnect(live.user)) mayCreate(live.user);
      }
      if (attempt === 0 && !planned.folderExists && isUniqueErr(e)) continue;
      if (!planned.folderExists && isUniqueErr(e)) {
        throw new ApiError(
          "folder_name_taken",
          `A folder named "${MEMORY_ROOT_NAME}" already exists, so memory cannot be saved until that is resolved. Rename or move that folder, then try again.`,
        );
      }
      throw e;
    }
  }
  if (!made) throw new ApiError("conflict", "Could not save memory item.");
  // The sealed page and its metadata committed. An edit, a rejected save
  // or an Always-on toggle must never count as a first item.
  void noteMemberFirst(env, user.id, "first_memory_saved", ctx);
  const parsedSources = parseStoredSources(storedSources);
  return {
    output: {
      id: made.id,
      version: made.version,
      scope: project ?? "global",
      closeMatches: await closeMatches(
        env,
        user.id,
        folderId,
        title,
        summary,
        made.id,
      ),
      ...(parsedSources.length > 0 ? { sources: parsedSources } : {}),
      ...(expiresAt !== null ? { expiresAt: iso(expiresAt) } : {}),
    },
    ...(needsAlwaysOnConfirm
      ? {
          alwaysOnConfirmNeeded: {
            artifactId: made.id,
            version: made.version,
            title,
            summary,
            body,
            ...(parsedSources.length > 0 ? { sources: parsedSources } : {}),
          },
        }
      : {}),
  };
}

export async function saveMemory(
  env: Env,
  user: Member,
  rawInput: SaveMemoryInput,
  agent: AgentAttr | null,
  ctx?: Ctx,
  opts?: { writeGuard?: MemoryWriteGuard; credential?: MemoryCredential },
): Promise<SaveMemoryOutput> {
  return (await saveMemoryCore(env, user, rawInput, agent, ctx, opts)).output;
}

/**
 * #4478: the owner's own memory row as the row menu's Always-on toggle needs
 * it: the live text to re-save and the project key it lives under (undefined
 * for Global). Null for a page that is not the caller's own live memory, so a
 * non-owner reads the same not-found as a missing id.
 */
export async function memoryItemForAlwaysOnToggle(
  env: Env,
  userId: string,
  id: string,
): Promise<{
  id: string;
  version: number;
  title: string;
  summary: string;
  body: string;
  alwaysOn: boolean;
  pending: boolean;
  project?: string;
} | null> {
  const it = await memoryItem(env, userId, id);
  if (!it) return null;
  const items = await scopeItems(env, userId, it.folderId);
  const row = items.find((i) => i.id === id);
  if (!row || !isLiveItem(row, Date.now())) return null;
  // page-read-ok: not-page-data the caller's own project-to-folder map (key only)
  const proj = await env.DB.prepare(
    "select key from memory_projects where user_id = ?1 and folder_id = ?2",
  )
    .bind(userId, it.folderId)
    .first<{ key: string }>();
  return {
    id,
    version: row.version,
    title: row.title,
    summary: row.summary,
    body: await readBody(env, row.manifest),
    alwaysOn: row.alwaysOn === 1,
    pending: row.alwaysOnPending === 1,
    ...(proj ? { project: proj.key } : {}),
  };
}

/**
 * #4478: the safety demote for the row menu's Remove from Always-on. One guarded
 * D1 batch: clears `always_on`, rejects the item's pending proposals, and writes
 * the audit row (`auditStmt`, built by the caller from the guard's condition).
 * It is gated on live membership only (no create entitlement, caps, new version
 * or expectedVersion), so an owner on a view-only or lapsed plan, or in a scope
 * already over cap, can still turn off a rule that loads into sessions.
 * Returns the batch time (the `decided_at` of the rejected proposals) so the
 * caller can withdraw their Ask cards.
 */
export async function demoteMemoryAlwaysOn(
  env: Env,
  userId: string,
  id: string,
  auditStmt: (when: { sql: string; args: unknown[] }) => D1PreparedStatement,
): Promise<number> {
  const guard = liveMemoryMemberGuard(env, userId);
  const at = Date.now();
  const when = {
    sql: `exists (select 1 from artifacts da where da.id = ? and da.space_id = ? and da.deleted_at is null) and ${guard.sql}`,
    params: [id, userId, ...guard.params],
  };
  // The audit row is last and carries the same condition, so it exists only if
  // the guard held when the batch ran.
  const results = await env.DB.batch([
    ...clearMemoryAlwaysOnStmts(env.DB, id, at, when),
    auditStmt({ sql: when.sql, args: when.params }),
  ]);
  if (!results[results.length - 1]?.meta.changes)
    throw new ApiError("unauthorized", "Your membership is no longer valid.");
  return at;
}

export type MemoryConsentSummary = {
  globalItems: number;
  alwaysOnCount: number;
  alwaysOnChars: number;
  /** #4446: the most Always-on text one session loads: Global plus the largest project (one budget). */
  sessionAlwaysOnChars?: number;
  sessionAlwaysOnCount?: number;
  projectCount: number;
  projectNames: string[];
  projectItems: number;
};

const pluralCount = (n: number, one: string, many: string) =>
  n === 1 ? `1 ${one}` : `${n.toLocaleString("en-US")} ${many}`;

/** Formats live "What it reaches" summary values for MEMORY_CONSENT_TEMPLATE (#3846). */
export function formatMemoryReaches(
  summary: MemoryConsentSummary,
  alwaysOnLimit: number = MEMORY_LIMITS.alwaysOnChars,
): {
  reaches_state: "empty" | "populated";
  global_label: string;
  global_summary: string;
  projects_label: string;
  projects_summary: string;
  reaches_guard: string;
} {
  if (summary.globalItems === 0 && summary.projectCount === 0) {
    return {
      reaches_state: "empty",
      global_label: "No memories saved yet",
      global_summary: "0 items · 0 projects",
      projects_label: "",
      projects_summary: "",
      reaches_guard:
        "New memories stay private under My Artifacts > Memory. Does not reach shared artifacts or folders.",
    };
  }
  const shown = summary.projectNames.slice(0, 3);
  const extra = summary.projectNames.length - shown.length;
  const projectList =
    shown.length === 0
      ? "No project folders yet"
      : extra > 0
        ? `${shown.join(", ")} +${extra} more`
        : shown.join(", ");
  return {
    reaches_state: "populated",
    global_label: "Global memory",
    // #4446: a session loads Global plus its project's rules under one limit,
    // so report the real per-session maximum (Global + the largest project).
    global_summary: `${pluralCount(summary.globalItems, "item", "items")} · ${(summary.sessionAlwaysOnCount ?? summary.alwaysOnCount).toLocaleString("en-US")} always-on (${(summary.sessionAlwaysOnChars ?? summary.alwaysOnChars).toLocaleString("en-US")} / ${alwaysOnLimit.toLocaleString("en-US")} chars in the biggest session)`,
    projects_label: `Project folders (${summary.projectCount.toLocaleString("en-US")})`,
    projects_summary: `${projectList} · ${pluralCount(summary.projectItems, "item", "items")}`,
    reaches_guard: "Does not reach your shared artifacts, folders, or spaces.",
  };
}

/**
 * #3846/#1218: Live "What it reaches" counts for the /memory/mcp OAuth consent
 * page and always-on proposal cards. Scoped strictly to the signed-in member's
 * own personal sealed Memory folders, reading live confirmed always-on counts
 * and char usage from `memory_meta`.
 */
export async function memoryConsentSummary(
  env: Env,
  userId: string,
): Promise<MemoryConsentSummary> {
  const root = await sealedRoot(env, userId);
  if (!root) {
    return {
      globalItems: 0,
      alwaysOnCount: 0,
      alwaysOnChars: 0,
      projectCount: 0,
      projectNames: [],
      projectItems: 0,
    };
  }
  const now = Date.now();
  // page-read-ok: own-rows counts of the caller's own global and project sealed memory folders for the consent screen; reads no page words
  const [globalRow, projectRows] = await env.DB.batch([
    env.DB.prepare(
      `select count(*) as n,
              coalesce(sum(case when ${EFFECTIVE_ALWAYS_ON_SQL} and (mm.expires_at is null or mm.expires_at > ?3) then 1 else 0 end), 0) as alwaysOnCount,
              coalesce(sum(case when ${EFFECTIVE_ALWAYS_ON_SQL} and (mm.expires_at is null or mm.expires_at > ?3) then coalesce(mm.always_on_chars, 0) else 0 end), 0) as alwaysOnCharsRaw
         from artifacts a
         left join memory_meta mm on mm.artifact_id = a.id
        where a.folder_id = ?1 and a.space_id = ?2 and a.deleted_at is null`,
    ).bind(root.id, userId, now),
    env.DB.prepare(
      `select f.name as name,
              (select count(*) from artifacts a
                where a.folder_id = f.id and a.space_id = ?1 and a.deleted_at is null) as itemCount
         from folders f
        where f.space_id = ?1 and f.parent_id = ?2 and f.kind = 'sealed' and f.deleted_at is null
        order by f.name collate nocase`,
    ).bind(userId, root.id),
  ]);
  const g = globalRow?.results?.[0] as
    | { n?: number; alwaysOnCount?: number; alwaysOnCharsRaw?: number }
    | undefined;
  const globalItems = g?.n ?? 0;
  const alwaysOnCount = g?.alwaysOnCount ?? 0;
  const alwaysOnChars =
    alwaysOnCount > 0 ? (g?.alwaysOnCharsRaw ?? 0) + (alwaysOnCount - 1) : 0;
  const projects = (projectRows?.results ?? []) as {
    name: string;
    itemCount: number;
  }[];
  const session = sessionAlwaysOnMax(
    await alwaysOnScopeTotals(env, userId, { now }),
  );
  return {
    globalItems,
    alwaysOnCount,
    alwaysOnChars,
    sessionAlwaysOnChars: session.chars,
    sessionAlwaysOnCount: session.count,
    projectCount: projects.length,
    projectNames: projects.map((p) => p.name),
    projectItems: projects.reduce((sum, p) => sum + (p.itemCount ?? 0), 0),
  };
}

/**
 * #4446: the Always-on text a session loads that would sit beside the memory
 * `artifactId`, with that memory itself left out: its own scope's other rules
 * plus the scope that loads with it (Global beside a project, the largest
 * project beside Global). The Ask card snapshot of the one session budget.
 */
export async function alwaysOnSessionCharsFor(
  env: Env,
  userId: string,
  artifactId: string,
): Promise<number> {
  // page-read-ok: own-rows the candidate memory's own folder id; reads no page words
  const row = await env.DB.prepare(
    "select folder_id as folderId from artifacts where id = ?1 and space_id = ?2",
  )
    .bind(artifactId, userId)
    .first<{ folderId: string | null }>();
  const folderId = row?.folderId ?? "";
  const totals = await alwaysOnScopeTotals(env, userId, {
    excludeArtifactId: artifactId,
  });
  const own =
    folderId === totals.rootId
      ? totals.global
      : (totals.projects.get(folderId) ?? { chars: 0, count: 0 });
  const other = alwaysOnOtherScope(totals, folderId);
  return own.chars + (own.chars > 0 && other.chars > 0 ? 1 : 0) + other.chars;
}

export type AlwaysOnScopeChars = { chars: number; count: number };

export type AlwaysOnScopeTotals = {
  rootId: string | null;
  global: AlwaysOnScopeChars;
  /** Each project folder's own live Always-on chars (rule lengths plus newlines between rules). */
  projects: Map<string, AlwaysOnScopeChars>;
};

/**
 * #4446 one-budget rule: a session loads Global Always-on first, then the one
 * matching project's, and never more than the workspace limit in total. So the
 * live totals of every scope are needed together. `excludeArtifactId` leaves
 * one memory out of every scope (the candidate being confirmed or moved).
 */
export async function alwaysOnScopeTotals(
  env: Env,
  userId: string,
  opts?: { excludeArtifactId?: string; now?: number },
): Promise<AlwaysOnScopeTotals> {
  const root = await sealedRoot(env, userId);
  const empty: AlwaysOnScopeTotals = {
    rootId: root?.id ?? null,
    global: { chars: 0, count: 0 },
    projects: new Map(),
  };
  if (!root) return empty;
  const now = opts?.now ?? Date.now();
  // page-read-ok: own-rows always-on char sums per sealed Memory folder of the caller; reads no page words
  const { results } = await env.DB.prepare(
    `select a.folder_id as folderId, count(*) as n,
            coalesce(sum(coalesce(mm.always_on_chars, 0)), 0) as raw
       from artifacts a
       join memory_meta mm on mm.artifact_id = a.id
       join folders f on f.id = a.folder_id and (f.id = ?3 or f.parent_id = ?3)
      where a.space_id = ?1 and a.deleted_at is null
        and ${EFFECTIVE_ALWAYS_ON_SQL}
        and (mm.expires_at is null or mm.expires_at > ?2)
        and a.id <> ?4
      group by a.folder_id`,
  )
    .bind(userId, now, root.id, opts?.excludeArtifactId ?? "")
    .all<{ folderId: string; n: number; raw: number }>();
  for (const row of results) {
    const scope = { chars: row.raw + (row.n - 1), count: row.n };
    if (row.folderId === root.id) empty.global = scope;
    else empty.projects.set(row.folderId, scope);
  }
  return empty;
}

/** The largest project scope, by chars (an empty scope when no project has Always-on rules). */
export function largestAlwaysOnProject(
  totals: AlwaysOnScopeTotals,
): AlwaysOnScopeChars {
  let best: AlwaysOnScopeChars = { chars: 0, count: 0 };
  for (const p of totals.projects.values()) if (p.chars > best.chars) best = p;
  return best;
}

/**
 * The Always-on text that loads in a session TOGETHER with a rule in
 * `folderId`: a Global rule shares sessions with the largest project, a
 * project rule with Global.
 */
export function alwaysOnOtherScope(
  totals: AlwaysOnScopeTotals,
  folderId: string,
): AlwaysOnScopeChars {
  return folderId === totals.rootId
    ? largestAlwaysOnProject(totals)
    : totals.global;
}

/** Chars a scope's rules must leave free for `other` (its one newline separator included). */
export const alwaysOnReserveChars = (other: AlwaysOnScopeChars): number =>
  other.chars > 0 ? other.chars + 1 : 0;

/** The most Always-on text any session can load: Global plus the largest project. */
export function sessionAlwaysOnMax(
  totals: AlwaysOnScopeTotals,
): AlwaysOnScopeChars {
  const p = largestAlwaysOnProject(totals);
  const g = totals.global;
  return {
    chars: g.chars + p.chars + (g.chars > 0 && p.chars > 0 ? 1 : 0),
    count: g.count + p.count,
  };
}

/**
 * #3846/#1218: Capacity, always-on, and project-key metadata for a sealed
 * Memory folder view in the dashboard (live always-on char meter, item/byte
 * counts, per-item always-on/chars state, and per-subfolder stats).
 */
export async function memoryFolderMeta(
  env: Env,
  userId: string,
  folder: { id: string; parentId: string | null },
  /** #4336: the workspace's effective Always-on limit (resolveMemoryAlwaysOnLimit). */
  alwaysOnLimit: number = MEMORY_LIMITS.alwaysOnChars,
): Promise<FolderMemoryMeta> {
  const scope = folder.parentId === null ? "global" : "project";
  const bytesLimit =
    scope === "global" ? MEMORY_LIMITS.globalBytes : MEMORY_LIMITS.projectBytes;

  const now = Date.now();
  // page-read-ok: own-rows byte, always-on, and char metadata for the caller's own sealed Memory root; reads no page words
  const { results: itemRows } = await env.DB.prepare(
    `select a.id as id,
            ${ITEM_BYTES_SQL} as bytes,
            case when ${EFFECTIVE_ALWAYS_ON_SQL} and (mm.expires_at is null or mm.expires_at > ?3) then 1 else 0 end as alwaysOn,
            mm.always_on_chars as alwaysOnChars,
            (select p.ask_artifact_id from memory_ask_proposals p
              where p.artifact_id = a.id and p.status = 'pending'
              order by p.created_at desc, p.id desc limit 1) as pendingAskArtifactId,
            (select p.thread_id from memory_ask_proposals p
              where p.artifact_id = a.id and p.status = 'pending'
              order by p.created_at desc, p.id desc limit 1) as pendingAskThreadId
       from artifacts a
       join versions v on v.artifact_id = a.id and v.version = a.current_version
       left join memory_meta mm on mm.artifact_id = a.id
      where a.folder_id = ?1 and a.space_id = ?2 and a.deleted_at is null`,
  )
    .bind(folder.id, userId, now)
    .all<{
      id: string;
      bytes: number;
      alwaysOn: number;
      alwaysOnChars: number | null;
      pendingAskArtifactId: string | null;
      pendingAskThreadId: string | null;
    }>();

  const itemCount = itemRows.length;
  let bytes = 0;
  let alwaysOnCount = 0;
  let alwaysOnCharsRaw = 0;
  const items: Record<string, MemoryItemMeta> = {};
  for (const row of itemRows) {
    const rowBytes = row.bytes ?? 0;
    bytes += rowBytes;
    const isAlwaysOn = row.alwaysOn === 1;
    if (isAlwaysOn) {
      alwaysOnCount += 1;
      alwaysOnCharsRaw += row.alwaysOnChars ?? 0;
    }
    items[row.id] = {
      alwaysOn: isAlwaysOn,
      ...(isAlwaysOn && row.alwaysOnChars !== null
        ? { chars: row.alwaysOnChars }
        : {}),
      bytes: rowBytes,
      ...(row.pendingAskArtifactId
        ? {
            alwaysOnPending: true,
            pendingAskArtifactId: row.pendingAskArtifactId,
            pendingAskThreadId: row.pendingAskThreadId ?? undefined,
          }
        : {}),
    };
  }
  if (scope === "project") {
    // page-read-ok: not-page-data the caller's own project key for this sealed subfolder; reads no page words
    const proj = await env.DB.prepare(
      `select key from memory_projects where user_id = ?1 and folder_id = ?2`,
    )
      .bind(userId, folder.id)
      .first<{ key: string }>();
    // #4446: project folders carry the per-item map too, so a memory moved
    // here keeps its Pending approval / Always-on state. One budget per
    // session: the meter counts this project's rules plus Global's.
    const totals = await alwaysOnScopeTotals(env, userId, { now });
    const other = alwaysOnOtherScope(totals, folder.id);
    const own = alwaysOnCount > 0 ? alwaysOnCharsRaw + (alwaysOnCount - 1) : 0;
    return {
      scope,
      alwaysOnCount,
      alwaysOnChars: own + (own > 0 && other.chars > 0 ? 1 : 0) + other.chars,
      alwaysOnOtherChars: other.chars,
      alwaysOnLimit,
      itemCount,
      itemLimit: MEMORY_LIMITS.scopeItems,
      bytes,
      bytesLimit,
      ...(proj?.key ? { projectKey: proj.key } : {}),
      items,
    };
  }

  const ownChars =
    alwaysOnCount > 0 ? alwaysOnCharsRaw + (alwaysOnCount - 1) : 0;
  // #4446: one budget per session, so Global's meter also holds the largest
  // project's rules (the most that can load beside Global).
  const otherChars = largestAlwaysOnProject(
    await alwaysOnScopeTotals(env, userId, { now }),
  ).chars;
  const alwaysOnChars =
    ownChars + (ownChars > 0 && otherChars > 0 ? 1 : 0) + otherChars;

  // page-read-ok: own-rows per-project subfolder counts and keys under the caller's own Memory root; reads no page words
  const { results: subRows } = await env.DB.prepare(
    `select f.id as folderId,
            mp.key as projectKey,
            (select count(*) from artifacts a
              where a.folder_id = f.id and a.space_id = ?1 and a.deleted_at is null) as itemCount,
            coalesce((select sum(${ITEM_BYTES_SQL})
                        from artifacts a
                        join versions v on v.artifact_id = a.id and v.version = a.current_version
                       where a.folder_id = f.id and a.space_id = ?1 and a.deleted_at is null), 0) as bytes,
            (select count(distinct a.id) from artifacts a
               join memory_ask_proposals p on p.artifact_id = a.id and p.status = 'pending'
              where a.folder_id = f.id and a.space_id = ?1 and a.deleted_at is null) as pendingCount
       from folders f
       left join memory_projects mp on mp.folder_id = f.id and mp.user_id = ?1
      where f.space_id = ?1 and f.parent_id = ?2 and f.kind = 'sealed' and f.deleted_at is null
      order by f.name collate nocase`,
  )
    .bind(userId, folder.id)
    .all<{
      folderId: string;
      projectKey: string | null;
      itemCount: number;
      bytes: number;
      pendingCount: number;
    }>();

  const subfolders: Record<string, MemoryScopeStats> = {};
  for (const row of subRows) {
    subfolders[row.folderId] = {
      itemCount: row.itemCount ?? 0,
      itemLimit: MEMORY_LIMITS.scopeItems,
      bytes: row.bytes ?? 0,
      bytesLimit: MEMORY_LIMITS.projectBytes,
      ...(row.projectKey ? { projectKey: row.projectKey } : {}),
      ...(row.pendingCount > 0
        ? { alwaysOnPendingCount: row.pendingCount }
        : {}),
    };
  }

  return {
    scope,
    alwaysOnCount,
    alwaysOnChars,
    alwaysOnOtherChars: otherChars,
    alwaysOnLimit,
    itemCount,
    itemLimit: MEMORY_LIMITS.scopeItems,
    bytes,
    bytesLimit,
    subfolders,
    items,
  };
}

// --------------------------------------------------------------- forget

/** Owner-only projection for a one-use review. Never load the body, summary
 * or provenance, including when checking a stale proposal. */
export async function memoryForgetTarget(env: Env, user: Member, id: string) {
  mayCreate(user);
  // page-read-ok: own-rows only the owner's personal sealed note and its scope
  return env.DB.prepare(`select a.title,a.current_version as version,a.folder_id as folderId,mp.key as project
    from artifacts a left join memory_projects mp on mp.folder_id=a.folder_id and mp.user_id=?2
    left join memory_meta mm on mm.artifact_id=a.id
    where a.id=?1 and a.space_id=?2 and a.owner_id=?2 and ${sealedRaw("a")} and a.deleted_at is null
    and (mm.expires_at is null or mm.expires_at>?3)`)
    .bind(id, user.id, Date.now())
    .first<{
      title: string;
      version: number;
      folderId: string;
      project: string | null;
    }>();
}

export async function forgetMemory(
  env: Env,
  user: Member,
  rawInput: ForgetMemoryInput,
  ctx?: Ctx,
  opts?: {
    writeGuard?: MemoryWriteGuard;
    review?: { title: string; folderId: string };
    /**
     * #4354: the forget batch's time, the `decided_at` it stamps on the
     * pending always-on proposals it rejects, so the caller can withdraw
     * their Ask cards once it commits.
     */
    onBatchAt?: (at: number) => void;
  },
): Promise<ForgetMemoryOutput> {
  const input = parse<ForgetMemoryInput>(ForgetMemoryInputSchema, rawInput);
  const it = await memoryItem(env, user.id, input.id);
  if (!it) throw notFound();
  const guard = liveMemoryMemberGuard(env, user.id, opts?.writeGuard, {
    requireCreate: true,
  });
  // The reason is the member's own words and may name the very rule being
  // forgotten: it goes to memory_forgets (owner only), never to the org-visible
  // audit log, which keeps the event alone.
  const reason = input.reason?.trim();
  await softDelete(env, user, input.id, ctx, {
    expectedVersion: input.expectedVersion,
    ...(opts?.review
      ? {
          expectedTitle: opts.review.title,
          whereGuard: {
            sql: `folder_id=? and space_id=? and ${sealedRaw("artifacts")} and not exists
          (select 1 from memory_meta mm where mm.artifact_id=artifacts.id and mm.expires_at<=cast(unixepoch('subsec')*1000 as integer))`,
            params: [opts.review.folderId, user.id],
          },
        }
      : {}),
    writeGuard: guard,
    extraStatements: (at: number) => {
      opts?.onBatchAt?.(at);
      return [
        adoptPendingMemoryEffects(env.DB, input.id),
        env.DB.prepare(
          `update ask_effects
            set status = 'cancelled', decided_at = ?1
          where kind = 'memory_always_on' and target_artifact_id = ?2 and actor_id = ?3 and status = 'pending'
            and exists (select 1 from artifacts where id = ?2 and deleted_at = ?1 and owner_id is ?3)`,
        ).bind(at, input.id, user.id),
        ...(reason
          ? [
              env.DB.prepare(
                `insert into memory_forgets (artifact_id, user_id, reason, at)
               select ?1, ?2, ?3, ?4
                where exists (select 1 from artifacts where id = ?1 and deleted_at = ?4 and owner_id is ?2)`,
              ).bind(input.id, user.id, reason, at),
            ]
          : []),
      ];
    },
  });
  return { id: input.id, deleted: true };
}
