// #1218: the runtime half of the memory guard. src/mcp/memory-guard.ts only
// classifies calls (and imports nothing); this file decides, from the one
// thing that marks memory: the folder's kind. A page is a memory item when its
// folder is sealed, a memory folder when its kind is sealed. Nothing else (tag,
// title, column, table, KV key, reserved space) stands in for it.

import { resolvedSealed } from "../auth/authz.js";
import { sealedKindRaw } from "../auth/sealed.js";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import type { MemoryPredicate } from "../mcp/memory-guard.js";
import { notSealedRaw, sealedRaw } from "./sealed.js";

// One definition of "memory item": a page whose folder is sealed. Both the
// predicate and the runtime refusal build on it, so they cannot drift.
const MEMORY_ITEM = `artifacts a where ${sealedRaw("a")}`;

const MEMORY_FILE = "memory.md";

export const memoryShapeRefusal = () =>
  new ApiError(
    "memory_folder",
    "A memory page is one memory.md file, markdown only, with no live data, viewer or storage. Write one markdown memory.md file and leave capabilities off.",
  );

/** A write to a sealed page: exactly one memory.md, markdown, entry memory.md. */
export function refuseMemoryShape(v: {
  format: string;
  entry: string;
  paths: readonly string[];
}): void {
  if (
    v.format !== "markdown" ||
    v.entry !== MEMORY_FILE ||
    v.paths.length !== 1 ||
    v.paths[0] !== MEMORY_FILE
  )
    throw memoryShapeRefusal();
}

/** A sealed page's capabilities stay off: any of db, viewer, storage turned on is refused. */
export function refuseMemoryCaps(
  caps: Record<string, unknown> | undefined,
): void {
  if (
    caps &&
    (caps.db === true || caps.viewer === true || caps.storage === true)
  )
    throw memoryShapeRefusal();
}

/**
 * The same rule inside the version statements: a sealed page's row takes a
 * version only when it is one markdown memory.md with capabilities off at
 * write time, so a racing change writes nothing. One file is held by the
 * pre-batch check (the manifest is bound text here).
 */
const MEMORY_SHAPE_SQL = ` and (${notSealedRaw("artifacts")}
  or (? = 'markdown' and ? = '${MEMORY_FILE}'
    and coalesce(json_extract(capabilities, '$.db'), 0) = 0
    and coalesce(json_extract(capabilities, '$.viewer'), 0) = 0
    and coalesce(json_extract(capabilities, '$.storage'), 0) = 0))`;

export function withMemoryShapeGuard(
  sealed: boolean,
  format: string,
  entry: string,
  guard = "",
  guardArgs: unknown[] = [],
): { guard: string; guardArgs: unknown[] } {
  return sealed
    ? {
        guard: guard + MEMORY_SHAPE_SQL,
        guardArgs: [...guardArgs, format, entry],
      }
    : { guard, guardArgs };
}

const exists = async (
  env: unknown,
  sql: string,
  id: string,
): Promise<boolean> =>
  (await (env as Env).DB.prepare(sql).bind(id).first()) !== null;

// page-read-ok: system the memory guard's own predicate: booleans about a folder's kind, no words
export const memoryPredicate: MemoryPredicate = {
  // Trashed rows count: a sealed page stays sealed, so undelete is guarded too.
  isMemoryArtifact: (env, id) =>
    exists(env, `select 1 from ${MEMORY_ITEM} and a.id = ?1`, id),
  isMemoryFolder: (env, id) =>
    exists(
      env,
      `select 1 from folders where id = ?1 and ${sealedKindRaw("folders")}`,
      id,
    ),
};

/**
 * Throws memory_folder (403) when any id is the caller's own memory item.
 * Any other id returns: a stranger's call goes on to the route or tool's own
 * authorization, which refuses it exactly as it refuses any id the caller
 * cannot use, so the guard adds no existence oracle through a secondary
 * target. Primary targets are already 404'd by enforce before this runs.
 */
export async function refuseMemoryWrite(
  env: Env,
  callerId: string | null,
  ids: readonly string[],
): Promise<void> {
  if (ids.length === 0 || callerId === null) return;
  // The policy gate already resolved the primary target for this caller and
  // carries its `sealed`: a sealed page resolves only for its owner, so
  // resolved and sealed means the caller's own memory item, resolved and not
  // sealed means nothing to check. Only unresolved ids cost a query.
  const unresolved: string[] = [];
  for (const id of ids) {
    const sealed = resolvedSealed(callerId, id);
    if (sealed === undefined) unresolved.push(id);
    else if (sealed) throw memoryRefusal();
  }
  if (unresolved.length === 0) return;
  const own = await env.DB.prepare(
    `select 1 from ${MEMORY_ITEM} and a.space_id = ?1 and a.id in (select value from json_each(?2)) limit 1`,
  )
    .bind(callerId, JSON.stringify(unresolved))
    .first();
  if (own !== null) throw memoryRefusal();
}

const memoryRefusal = () =>
  new ApiError(
    "memory_folder",
    "This page is a memory item. Only the memory connection's save_memory and forget_memory change it.",
  );
