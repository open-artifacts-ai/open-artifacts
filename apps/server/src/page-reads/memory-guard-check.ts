// #1218: the runtime half of the memory guard. src/mcp/memory-guard.ts only
// classifies calls (and imports nothing); this file decides, from the one
// thing that marks memory: the folder's kind. A page is a memory item when its
// folder is sealed, a memory folder when its kind is sealed. Nothing else (tag,
// title, column, table, KV key, reserved space) stands in for it.

import { stripNameControls } from "@oa/shared";
import { resolvedSealed } from "../auth/authz.js";
import { isSealedKind, sealedKindRaw } from "../auth/sealed.js";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import type { MemoryPredicate } from "../mcp/memory-guard.js";
import { notSealedRaw, sealedRaw } from "./sealed.js";

// One definition of "memory item": a page whose folder is sealed. Both the
// predicate and the runtime refusal build on it, so they cannot drift.
const MEMORY_ITEM = `artifacts a where ${sealedRaw("a")}`;

const MEMORY_FILE = "memory.md";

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
    and coalesce(json_extract(capabilities, '$.agent'), 0) = 0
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
  folderPaths?: { paths: readonly string[]; spaceId?: string },
): Promise<void> {
  if (callerId === null) return;
  if (ids.length > 0) {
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
    if (unresolved.length > 0) {
      // Check both sealed artifacts AND sealed folders in a single D1 query so
      // general write tools targeting sealed memory folders return `memory_folder`
      // instead of falling through to `sealed_folder`, while keeping zero oracle
      // for another user's ids (`space_id = ?1`).
      const own = await env.DB.prepare(
        `select 1 from (
           select 1 from ${MEMORY_ITEM} and a.space_id = ?1 and a.id in (select value from json_each(?2))
           union all
           select 1 from folders f where ${sealedKindRaw("f")} and f.space_id = ?1 and f.id in (select value from json_each(?2))
         ) limit 1`,
      )
        .bind(callerId, JSON.stringify(unresolved))
        .first();
      if (own !== null) throw memoryRefusal();
    }
  }
  if (
    folderPaths &&
    folderPaths.paths.length > 0 &&
    (folderPaths.spaceId === undefined || folderPaths.spaceId === callerId)
  ) {
    for (const rawPath of folderPaths.paths) {
      const segments = rawPath
        .split("/")
        .map((s) => stripNameControls(s).trim())
        .filter((s) => s.length > 0);
      if (segments.length === 0) continue;
      let parentId: string | null = null;
      for (const seg of segments) {
        // page-read-ok: system resolves one segment in the caller's personal space to detect sealed Memory folders without any cross-user oracle
        const row: { id: string; kind: string } | null = await env.DB.prepare(
          `select id, kind from folders
            where space_id = ?1 and coalesce(parent_id, '') = coalesce(?2, '')
              and name = ?3 collate nocase and deleted_at is null
            limit 1`,
        )
          .bind(callerId, parentId, seg)
          .first<{ id: string; kind: string }>();
        if (!row) break;
        if (isSealedKind(row.kind)) throw memoryRefusal();
        parentId = row.id;
      }
    }
  }
}

const memoryRefusal = () =>
  new ApiError("memory_folder", "use the memory tools to change memory");
