import {
  checkMemoryCaps,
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
  type ProjectKey,
  type SaveMemoryInput,
  SaveMemoryInputSchema,
  type SaveMemoryOutput,
} from "@oa/shared";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import type { AgentAttr } from "./agent-usage.js";
import { publish, softDelete } from "./artifacts.js";
import {
  createSealedFolder,
  createSealedPage,
  type FolderRow,
  folderName,
  sealedRoot,
} from "./folders.js";
import { closeMatchQuery } from "./search.js";

// The memory store (#1218): items are private pages in sealed folders. The
// person's Memory root holds the global items; each project key has one sealed
// subfolder. Nothing else creates pages in a sealed folder. Every query pins
// the caller's personal space (`a.space_id = ?`), so another member's id is
// not_found, the same as a page that does not exist.

type Ctx = Pick<ExecutionContext, "waitUntil"> | undefined;

export const MEMORY_ROOT_NAME = "Memory";
/** The root's name when a normal top folder already holds "Memory". */
export const MEMORY_ROOT_FALLBACK = "Agent memory";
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
  for (const name of [MEMORY_ROOT_NAME, MEMORY_ROOT_FALLBACK]) {
    try {
      return await createSealedFolder(env, userId, null, name);
    } catch (e) {
      // A normal folder holds the name: the next name. A racing create under
      // another name leaves a root there to read.
      if (code(e) === "folder_name_taken") continue;
      const raced = await sealedRoot(env, userId);
      if (raced) return raced;
      throw e;
    }
  }
  const raced = await sealedRoot(env, userId);
  if (raced) return raced;
  throw new ApiError(
    "folder_name_taken",
    `A folder named "${MEMORY_ROOT_NAME}" or "${MEMORY_ROOT_FALLBACK}" already exists`,
  );
}

export async function projectFolder(
  env: Env,
  userId: string,
  key: ProjectKey,
): Promise<{ folderId: string; name: string } | null> {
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

async function scopeItems(
  env: Env,
  userId: string,
  folderId: string,
): Promise<ScopeItem[]> {
  const { results } = await env.DB.prepare(
    `select a.id as id, a.current_version as version, a.title as title,
            coalesce(a.description, '') as summary,
            a.created_at as createdAt, a.updated_at as updatedAt,
            v.agent_name as agent, v.manifest as manifest,
            length(cast(a.title as blob)) + length(cast(coalesce(a.description, '') as blob))
              + coalesce((select sum(json_extract(e.value, '$.size')) from json_each(v.manifest) e
                           where json_extract(e.value, '$.path') = '${MEMORY_FILE}'), 0) as bytes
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
       from artifacts a join folders f on f.id = a.folder_id
      where a.id = ?1 and a.space_id = ?2 and f.kind = 'sealed' and a.deleted_at is null`,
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
  if (!entry) return "";
  const obj = await env.FILES.get(entry.key);
  return obj ? await obj.text() : "";
}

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
         from artifacts a join folders f on f.id = a.folder_id
        where a.space_id = ?1 and f.kind = 'sealed'`,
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

  // A new item: the folder is made on the first save of a scope.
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
  const made = await createSealedPage(
    env,
    user,
    folderId,
    content as never,
    ctx,
    { agent },
  );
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
  await softDelete(env, user, input.id, ctx, {
    expectedVersion: input.expectedVersion,
    ...(input.reason !== undefined && { reason: input.reason }),
  });
  return { id: input.id, deleted: true };
}
