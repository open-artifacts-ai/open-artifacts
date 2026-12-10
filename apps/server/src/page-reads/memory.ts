import {
  checkMemoryCaps,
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
  type MemorySource,
  MemorySourcesSchema,
  type ProjectKey,
  type SaveMemoryInput,
  SaveMemoryInputSchema,
  type SaveMemoryOutput,
} from "@oa/shared";
import {
  callerOf,
  capOfCaller,
  planOfMember,
  suspendedMember,
} from "../auth/authz.js";
import { orgCan } from "../auth/policy.js";
import { planError, refuseViewOnly } from "../billing/plan.js";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import type { AgentAttr } from "../services/agent-usage.js";
import { publish, softDelete } from "../services/artifacts.js";
import { closeMatchQuery } from "../services/search.js";
import {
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
            coalesce(mm.always_on, 0) as alwaysOn,
            mm.sources as sources,
            mm.last_used_at as lastUsedAt,
            coalesce(mm.hit_count, 0) as hitCount,
            mm.expires_at as expiresAt,
            exists (
              select 1 from memory_always_on_proposals p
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
  alwaysOn: number;
  sources: string | null;
  expiresAt: number | null;
} | null> {
  return await env.DB.prepare(
    `select a.id as id, a.folder_id as folderId, a.current_version as version,
            coalesce(mm.always_on, 0) as alwaysOn,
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
};

/**
 * Loads THIS user's active, non-expired always-on global memory items for
 * per-request `/memory/mcp` instructions (never cached across users).
 * Orders hot/recent first, keeps items within the 1,500-char L0 budget,
 * and records L0 hit/usage tracking.
 */
export async function loadAlwaysOnForInstructions(
  env: Env,
  userId: string,
  ctx?: Ctx,
): Promise<LoadedAlwaysOnItem[]> {
  const root = await sealedRoot(env, userId);
  if (!root) return [];
  const now = Date.now();
  const items = (await scopeItems(env, userId, root.id))
    .filter((i) => i.alwaysOn === 1 && isLiveItem(i, now))
    .sort(hotOrder);
  if (items.length === 0) return [];
  const bodies = await Promise.all(items.map((i) => readBody(env, i.manifest)));
  const selected: LoadedAlwaysOnItem[] = [];
  let chars = 0;
  for (let idx = 0; idx < items.length; idx++) {
    const it = items[idx] as ScopeItem;
    const body = bodies[idx] as string;
    const lineLen = `- ${it.title}: ${body}`.length;
    const sep = selected.length > 0 ? 1 : 0;
    if (chars + sep + lineLen > MEMORY_LIMITS.alwaysOnChars) continue;
    chars += sep + lineLen;
    selected.push({
      id: it.id,
      title: it.title,
      body,
      createdAt: it.createdAt,
      lastUsedAt: it.lastUsedAt,
      hitCount: it.hitCount,
    });
  }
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

export async function loadMemory(
  env: Env,
  user: Member,
  input: LoadMemoryInput,
  ctx?: Ctx,
): Promise<LoadMemoryOutput> {
  const { project } = parse<LoadMemoryInput>(LoadMemoryInputSchema, input);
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
  if (usedIds.length > 0) {
    await touchMemoryUsage(env, user.id, usedIds, now, ctx);
  }
  return out;
}

// ----------------------------------------------------------------- save

const memFull = (r: {
  totalBytes: number;
  limit: number;
  largest: MemoryCapItem[];
}) =>
  new ApiError(
    "memory_full",
    `This memory is full (${r.totalBytes} of ${r.limit} bytes with this item). Merge into or forget one of the largest items, then save again.`,
    { totalBytes: r.totalBytes, limit: r.limit, largest: r.largest },
  );

const capItems = (items: ScopeItem[]): MemoryCapItem[] =>
  items.map((i) => ({ id: i.id, title: i.title, bytes: i.bytes }));

export type SaveMemoryCoreResult = {
  output: SaveMemoryOutput;
  alwaysOnConfirmNeeded?: {
    artifactId: string;
    version: number;
    title: string;
    summary: string;
    body: string;
    sources?: MemorySource[];
  };
};

async function upsertMemoryMeta(
  env: Env,
  args: {
    artifactId: string;
    userId: string;
    alwaysOn: 0 | 1;
    sources: string | null;
    expiresAt: number | null;
    now: number;
    rejectPending?: boolean;
  },
): Promise<void> {
  const stmts: D1PreparedStatement[] = [
    env.DB.prepare(
      `insert into memory_meta (artifact_id, user_id, always_on, sources, last_used_at, hit_count, expires_at)
       values (?1, ?2, ?3, ?4, ?5, 0, ?6)
       on conflict (artifact_id) do update
          set always_on = excluded.always_on,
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
    ),
  ];
  if (args.rejectPending) {
    stmts.push(
      env.DB.prepare(
        `update memory_always_on_proposals
            set status = 'rejected', decided_at = ?1
          where artifact_id = ?2 and user_id = ?3 and status = 'pending'`,
      ).bind(args.now, args.artifactId, args.userId),
    );
  }
  await env.DB.batch(stmts);
}

/**
 * Refuses if an always-on candidate exceeds the 1,500-char L0 block cap
 * (individually or combined with existing active always-on rules).
 */
async function checkAlwaysOnCap(
  env: Env,
  existingItems: readonly ScopeItem[],
  candidateTitle: string,
  candidateBody: string,
  replacingId: string | undefined,
  now: number,
): Promise<void> {
  const candidateLen = `- ${candidateTitle}: ${candidateBody}`.length;
  if (candidateLen > MEMORY_LIMITS.alwaysOnChars) {
    throw new ApiError(
      "too_large",
      `This always-on rule is ${candidateLen} characters; the limit is ${MEMORY_LIMITS.alwaysOnChars}. Shorten it or save it as normal memory.`,
      { chars: candidateLen, limit: MEMORY_LIMITS.alwaysOnChars },
    );
  }
  const active = existingItems.filter(
    (i) => i.alwaysOn === 1 && i.id !== replacingId && isLiveItem(i, now),
  );
  if (active.length === 0) return;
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
  const totalChars = existingChars + 1 + candidateLen;
  if (totalChars <= MEMORY_LIMITS.alwaysOnChars) return;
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
    `Always-on memory would be ${totalChars} of ${MEMORY_LIMITS.alwaysOnChars} characters. Demote (alwaysOn: false) or forget one of the coldest always-on rules first.`,
    { totalChars, limit: MEMORY_LIMITS.alwaysOnChars, coldest },
  );
}

export async function saveMemoryCore(
  env: Env,
  user: Member,
  rawInput: SaveMemoryInput,
  agent: AgentAttr | null,
  ctx?: Ctx,
): Promise<SaveMemoryCoreResult> {
  const input = parse<SaveMemoryInput>(SaveMemoryInputSchema, rawInput);
  const { project, id, title, summary, body, alwaysOn, sources, ttl } = input;
  const bytes = utf8(title) + utf8(summary) + utf8(body);
  if (bytes > MEMORY_LIMITS.itemBytes)
    throw new ApiError(
      "too_large",
      `This item is ${bytes} bytes; the limit is ${MEMORY_LIMITS.itemBytes}. Shorten it or split it.`,
      { bytes, limit: MEMORY_LIMITS.itemBytes },
    );
  const now = Date.now();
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
      scope === "global" &&
      (alwaysOn === true || (alwaysOn === undefined && it.alwaysOn === 1));
    if (needsAlwaysOnConfirm) {
      await checkAlwaysOnCap(env, existingItems, title, body, id, now);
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
      const r = await publish(
        env,
        user,
        { id, ...content, expectedVersion: input.expectedVersion } as never,
        agent,
        ctx,
        "version",
      );
      await upsertMemoryMeta(env, {
        artifactId: id,
        userId: user.id,
        // Stays 0 until confirmed on Ask card (or explicitly demoted).
        alwaysOn: 0,
        sources: nextSources,
        expiresAt: nextExpiresAt,
        now,
        rejectPending: alwaysOn === false,
      });
      const parsedSources = parseStoredSources(nextSources);
      return {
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
                body,
                ...(parsedSources.length > 0 ? { sources: parsedSources } : {}),
              },
            }
          : {}),
      };
    } catch (e) {
      if (isScopeCap(e) || code(e) === "memory_full")
        throw await fullNow(folderId);
      if (code(e) !== "version_conflict") throw e;
      const cur = (await scopeItems(env, user.id, folderId)).find(
        (i) => i.id === id,
      );
      if (!cur) throw e;
      throw new ApiError(
        "version_conflict",
        "Changed since you read it. Merge your change into this text and save again with expectedVersion = currentVersion.",
        {
          currentVersion: cur.version,
          title: cur.title,
          summary: cur.summary,
          body: await readBody(env, cur.manifest),
        },
      );
    }
  }

  // A new item: the right to create comes first, then the folder is made on
  // the first save of a scope.
  mayCreate(user);
  if (alwaysOn === true) {
    // Check single-item L0 cap BEFORE creating any folder!
    const lineLen = `- ${title}: ${body}`.length;
    if (lineLen > MEMORY_LIMITS.alwaysOnChars) {
      throw new ApiError(
        "too_large",
        `This always-on rule is ${lineLen} characters; the limit is ${MEMORY_LIMITS.alwaysOnChars}. Shorten it or save it as normal memory.`,
        { chars: lineLen, limit: MEMORY_LIMITS.alwaysOnChars },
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
  const folderId =
    project === undefined
      ? (await ensureMemoryRoot(env, user.id)).id
      : (await ensureProjectFolder(env, user.id, project)).folderId;
  const existingItems = await scopeItems(env, user.id, folderId);
  caps(existingItems);
  const needsAlwaysOnConfirm = scope === "global" && alwaysOn === true;
  if (needsAlwaysOnConfirm) {
    await checkAlwaysOnCap(env, existingItems, title, body, undefined, now);
  }
  if (!input.confirmNew) {
    const m = await closeMatches(env, user.id, folderId, title, summary);
    if (m.length)
      throw new ApiError(
        "similar_exists",
        "Update one of these with id and expectedVersion, or pass confirmNew: true.",
        { closeMatches: m },
      );
  }
  let made: Awaited<ReturnType<typeof createSealedPage>>;
  try {
    made = await createSealedPage(env, user, folderId, content as never, ctx, {
      agent,
    });
  } catch (e) {
    if (isScopeCap(e) || code(e) === "memory_full")
      throw await fullNow(folderId);
    throw e;
  }
  const storedSources =
    sources && sources.length > 0 ? JSON.stringify(sources) : null;
  const expiresAt = typeof ttl === "number" ? now + ttl * 1000 : null;
  await upsertMemoryMeta(env, {
    artifactId: made.id,
    userId: user.id,
    // Always 0 until the owner confirms on the Ask card.
    alwaysOn: 0,
    sources: storedSources,
    expiresAt,
    now,
  });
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
): Promise<SaveMemoryOutput> {
  return (await saveMemoryCore(env, user, rawInput, agent, ctx)).output;
}

// --------------------------------------------------------------- forget

export async function forgetMemory(
  env: Env,
  user: Member,
  rawInput: ForgetMemoryInput,
  ctx?: Ctx,
): Promise<ForgetMemoryOutput> {
  const input = parse<ForgetMemoryInput>(ForgetMemoryInputSchema, rawInput);
  const it = await memoryItem(env, user.id, input.id);
  if (!it) throw notFound();
  // The reason is the member's own words and may name the very rule being
  // forgotten: it goes to memory_forgets (owner only), never to the org-visible
  // audit log, which keeps the event alone.
  const reason = input.reason?.trim();
  await softDelete(env, user, input.id, ctx, {
    expectedVersion: input.expectedVersion,
    extraStatements: (at: number) => [
      env.DB.prepare(
        `update memory_always_on_proposals
            set status = 'rejected', decided_at = ?1
          where artifact_id = ?2 and user_id = ?3 and status = 'pending'`,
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
    ],
  });
  return { id: input.id, deleted: true };
}
