import {
  checkMemoryCaps,
  type FolderMemoryMeta,
  type ForgetMemoryInput,
  ForgetMemoryInputSchema,
  type ForgetMemoryOutput,
  type LoadMemoryInput,
  LoadMemoryInputSchema,
  type LoadMemoryOutput,
  MEMORY_LIMITS,
  type Member,
  type MemoryCapItem,
  type MemoryCloseMatch,
  type MemoryScopeStats,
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
};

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
            ${ITEM_BYTES_SQL} as bytes
       from artifacts a
       join versions v on v.artifact_id = a.id and v.version = a.current_version
      where a.folder_id = ?1 and a.space_id = ?2 and a.deleted_at is null
      order by a.created_at, a.id`,
  )
    .bind(folderId, userId)
    .all<ScopeItem>();
  return results;
}

async function memoryItem(
  env: Env,
  userId: string,
  id: string,
): Promise<{ id: string; folderId: string; version: number } | null> {
  return await env.DB.prepare(
    `select a.id as id, a.folder_id as folderId, a.current_version as version
       from artifacts a
      where a.id = ?1 and a.space_id = ?2 and ${sealedRaw("a")} and a.deleted_at is null`,
  )
    .bind(id, userId)
    .first<{ id: string; folderId: string; version: number }>();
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

export async function loadMemory(
  env: Env,
  user: Member,
  input: LoadMemoryInput,
): Promise<LoadMemoryOutput> {
  const { project } = parse<LoadMemoryInput>(LoadMemoryInputSchema, input);
  const root = await sealedRoot(env, user.id);
  const out: LoadMemoryOutput = {
    project: null,
    global: { alwaysOn: [], index: [] },
    lastChanged: iso(0),
  };
  if (root) {
    const items = await scopeItems(env, user.id, root.id);
    out.global.index = items
      .sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id))
      .map((i) => ({
        id: i.id,
        version: i.version,
        title: i.title,
        summary: i.summary,
        updatedAt: iso(i.updatedAt),
      }));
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
      const items = (await scopeItems(env, user.id, pf.folderId)).sort(
        (a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id),
      );
      const bodies = await Promise.all(
        items.map((i) => readBody(env, i.manifest)),
      );
      out.project = {
        key: project,
        folder: `${root?.name ?? MEMORY_ROOT_NAME} > ${pf.name}`,
        items: items.map((i, n) => ({
          id: i.id,
          version: i.version,
          title: i.title,
          summary: i.summary,
          body: bodies[n] as string,
          updatedAt: iso(i.updatedAt),
          agent: i.agent ?? "dashboard",
        })),
      };
    }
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

export async function saveMemory(
  env: Env,
  user: Member,
  rawInput: SaveMemoryInput,
  agent: AgentAttr | null,
  ctx?: Ctx,
): Promise<SaveMemoryOutput> {
  const input = parse<SaveMemoryInput>(SaveMemoryInputSchema, rawInput);
  const { project, id, title, summary, body } = input;
  const bytes = utf8(title) + utf8(summary) + utf8(body);
  if (bytes > MEMORY_LIMITS.itemBytes)
    throw new ApiError(
      "too_large",
      `This item is ${bytes} bytes; the limit is ${MEMORY_LIMITS.itemBytes}. Shorten it or split it.`,
      { bytes, limit: MEMORY_LIMITS.itemBytes },
    );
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
    caps(await scopeItems(env, user.id, folderId));
    try {
      const r = await publish(
        env,
        user,
        { id, ...content, expectedVersion: input.expectedVersion } as never,
        agent,
        ctx,
        "version",
      );
      return {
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
  const folderId =
    project === undefined
      ? (await ensureMemoryRoot(env, user.id)).id
      : (await ensureProjectFolder(env, user.id, project)).folderId;
  caps(await scopeItems(env, user.id, folderId));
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
  return {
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
  };
}

export type MemoryConsentSummary = {
  globalItems: number;
  alwaysOnCount: number;
  alwaysOnChars: number;
  projectCount: number;
  projectNames: string[];
  projectItems: number;
};

const pluralCount = (n: number, one: string, many: string) =>
  n === 1 ? `1 ${one}` : `${n.toLocaleString("en-US")} ${many}`;

/** Formats live "What it reaches" summary values for MEMORY_CONSENT_TEMPLATE (#3846). */
export function formatMemoryReaches(summary: MemoryConsentSummary): {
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
    global_summary: `${pluralCount(summary.globalItems, "item", "items")} · ${summary.alwaysOnCount.toLocaleString("en-US")} always-on (${summary.alwaysOnChars.toLocaleString("en-US")} / ${MEMORY_LIMITS.alwaysOnChars.toLocaleString("en-US")} chars)`,
    projects_label: `Project folders (${summary.projectCount.toLocaleString("en-US")})`,
    projects_summary: `${projectList} · ${pluralCount(summary.projectItems, "item", "items")}`,
    reaches_guard: "Does not reach your shared artifacts, folders, or spaces.",
  };
}

/**
 * #3846: Live "What it reaches" counts for the /memory/mcp OAuth consent page.
 * Scoped strictly to the signed-in member's own personal sealed Memory folders.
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
  // page-read-ok: own-rows counts of the caller's own global and project sealed memory folders for the consent screen; reads no page words
  const [globalRow, projectRows] = await env.DB.batch([
    env.DB.prepare(
      `select count(*) as n
         from artifacts a
        where a.folder_id = ?1 and a.space_id = ?2 and a.deleted_at is null`,
    ).bind(root.id, userId),
    env.DB.prepare(
      `select f.name as name,
              (select count(*) from artifacts a
                where a.folder_id = f.id and a.space_id = ?1 and a.deleted_at is null) as itemCount
         from folders f
        where f.space_id = ?1 and f.parent_id = ?2 and f.kind = 'sealed' and f.deleted_at is null
        order by f.name collate nocase`,
    ).bind(userId, root.id),
  ]);
  const globalItems =
    (globalRow?.results?.[0] as { n?: number } | undefined)?.n ?? 0;
  const projects = (projectRows?.results ?? []) as {
    name: string;
    itemCount: number;
  }[];
  return {
    globalItems,
    alwaysOnCount: 0,
    alwaysOnChars: 0,
    projectCount: projects.length,
    projectNames: projects.map((p) => p.name),
    projectItems: projects.reduce((sum, p) => sum + (p.itemCount ?? 0), 0),
  };
}

/**
 * #3846: Capacity and project-key metadata for a sealed Memory folder view in
 * the dashboard (always-on char meter, item/byte counts, and per-subfolder stats).
 */
export async function memoryFolderMeta(
  env: Env,
  userId: string,
  folder: { id: string; parentId: string | null },
): Promise<FolderMemoryMeta> {
  const scope = folder.parentId === null ? "global" : "project";
  const bytesLimit =
    scope === "global" ? MEMORY_LIMITS.globalBytes : MEMORY_LIMITS.projectBytes;
  // page-read-ok: own-rows byte and item counts for the caller's own sealed memory folder; reads no page words
  const stats = await env.DB.prepare(
    `select count(*) as itemCount,
            coalesce(sum(${ITEM_BYTES_SQL}), 0) as bytes
       from artifacts a
       join versions v on v.artifact_id = a.id and v.version = a.current_version
      where a.folder_id = ?1 and a.space_id = ?2 and a.deleted_at is null`,
  )
    .bind(folder.id, userId)
    .first<{ itemCount: number; bytes: number }>();

  const itemCount = stats?.itemCount ?? 0;
  const bytes = stats?.bytes ?? 0;

  if (scope === "project") {
    // page-read-ok: not-page-data the caller's own project key for this sealed subfolder; reads no page words
    const proj = await env.DB.prepare(
      `select key from memory_projects where user_id = ?1 and folder_id = ?2`,
    )
      .bind(userId, folder.id)
      .first<{ key: string }>();
    return {
      scope,
      alwaysOnCount: 0,
      alwaysOnChars: 0,
      alwaysOnLimit: MEMORY_LIMITS.alwaysOnChars,
      itemCount,
      itemLimit: MEMORY_LIMITS.scopeItems,
      bytes,
      bytesLimit,
      ...(proj?.key ? { projectKey: proj.key } : {}),
    };
  }

  // page-read-ok: own-rows per-project subfolder counts and keys under the caller's own Memory root; reads no page words
  const { results: subRows } = await env.DB.prepare(
    `select f.id as folderId,
            mp.key as projectKey,
            (select count(*) from artifacts a
              where a.folder_id = f.id and a.space_id = ?1 and a.deleted_at is null) as itemCount,
            coalesce((select sum(${ITEM_BYTES_SQL})
                        from artifacts a
                        join versions v on v.artifact_id = a.id and v.version = a.current_version
                       where a.folder_id = f.id and a.space_id = ?1 and a.deleted_at is null), 0) as bytes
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
    }>();

  const subfolders: Record<string, MemoryScopeStats> = {};
  for (const row of subRows) {
    subfolders[row.folderId] = {
      itemCount: row.itemCount ?? 0,
      itemLimit: MEMORY_LIMITS.scopeItems,
      bytes: row.bytes ?? 0,
      bytesLimit: MEMORY_LIMITS.projectBytes,
      ...(row.projectKey ? { projectKey: row.projectKey } : {}),
    };
  }

  return {
    scope,
    alwaysOnCount: 0,
    alwaysOnChars: 0,
    alwaysOnLimit: MEMORY_LIMITS.alwaysOnChars,
    itemCount,
    itemLimit: MEMORY_LIMITS.scopeItems,
    bytes,
    bytesLimit,
    subfolders,
  };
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
    ...(reason && {
      extraStatements: (at: number) => [
        env.DB.prepare(
          `insert into memory_forgets (artifact_id, user_id, reason, at)
           select ?1, ?2, ?3, ?4
            where exists (select 1 from artifacts where id = ?1 and deleted_at = ?4 and owner_id is ?2)`,
        ).bind(input.id, user.id, reason, at),
      ],
    }),
  });
  return { id: input.id, deleted: true };
}
