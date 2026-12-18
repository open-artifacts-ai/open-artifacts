import {
  type ArtifactPin,
  type ArtifactSummary,
  LIBRARY_PINS_FLAG,
  ListQuerySchema,
  MAX_PINS_PER_FOLDER,
  type Page,
  PIN_LIMIT_MESSAGE,
  PINNED_ROOT,
  type PinnedListQuery,
} from "@oa/shared";
import { and, eq, inArray } from "drizzle-orm";
import type { Caller } from "../auth/authz.js";
import { getDb } from "../db/client.js";
import { userArtifactPins } from "../db/schema.js";
import type { Env } from "../env.js";
import { flagUserOf, runtimeFlags } from "../flags/index.js";
import { ApiError } from "../http/errors.js";
import {
  pinPage,
  type RequestCaller,
  readVisibleFoldersForPages,
} from "../page-reads/index.js";
import { list } from "./artifacts.js";
import { isFoldersEnabled } from "./folders.js";

// #3929 Library pins: one person's own pins on pages they can list. Rows of
// user_artifact_pins hold ids and times only; every page read goes through
// the guarded list (services/artifacts.ts list, page-reads/list-sort.ts).

type Ctx = Pick<ExecutionContext, "waitUntil">;

/** `library.pins` for this caller (Quonfig, FLAG_OVERRIDES, compiled false). */
export const isPinsEnabled = async (
  env: Env,
  caller: Caller,
  ctx?: Ctx,
): Promise<boolean> =>
  caller.kind === "user" &&
  (await runtimeFlags(env, flagUserOf(caller), ctx))[LIBRARY_PINS_FLAG] ===
    true;

const iso = (ms: number) => new Date(ms).toISOString();
const notFound = () => new ApiError("not_found", "Not found");

/** POST R.artifactPin. The route gate already checked the flag and view access. */
export async function pin(
  env: Env,
  caller: Caller,
  artifactId: string,
): Promise<ArtifactPin> {
  const r = await pinPage(env, caller, artifactId, Date.now());
  switch (r.kind) {
    case "pinned":
      return { id: artifactId, pinned: true, pinnedAt: iso(r.pinnedAt) };
    case "not_found":
      throw notFound();
    case "archived":
      throw new ApiError("conflict", "Archived items can't be pinned", {
        reason: "archived",
      });
    case "limit":
      throw new ApiError("pin_limit_reached", PIN_LIMIT_MESSAGE, {
        folderId: r.folderId,
        limit: MAX_PINS_PER_FOLDER,
      });
  }
}

/**
 * DELETE R.artifactPin: the caller's own row only, so it needs no access to
 * the page (a person can always drop a pin, even after the page went).
 */
export async function unpin(
  env: Env,
  userId: string,
  artifactId: string,
): Promise<ArtifactPin> {
  await getDb(env)
    .delete(userArtifactPins)
    .where(
      and(
        eq(userArtifactPins.userId, userId),
        eq(userArtifactPins.artifactId, artifactId),
      ),
    );
  return { id: artifactId, pinned: false, pinnedAt: null };
}

/** D1 caps bound parameters at 100 per statement. */
const PIN_READ_CHUNK = 90;

/** The caller's pin times for `ids` (their own rows; ids they were already shown). */
export async function pinTimes(
  env: Env,
  userId: string,
  ids: readonly string[],
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  const unique = [...new Set(ids)];
  for (let i = 0; i < unique.length; i += PIN_READ_CHUNK) {
    const chunk = unique.slice(i, i + PIN_READ_CHUNK);
    const rows = await getDb(env)
      .select({
        id: userArtifactPins.artifactId,
        at: userArtifactPins.createdAt,
      })
      .from(userArtifactPins)
      .where(
        and(
          eq(userArtifactPins.userId, userId),
          inArray(userArtifactPins.artifactId, chunk),
        ),
      );
    for (const r of rows) out.set(r.id, r.at);
  }
  return out;
}

/**
 * Sets `pinned` and `pinnedAt` on each summary while `library.pins` is on
 * for a signed-in caller; leaves them absent otherwise (fail closed).
 */
export async function withPins<T extends Pick<ArtifactSummary, "id">>(
  env: Env,
  caller: Caller,
  items: T[],
  ctx?: Ctx,
): Promise<T[]> {
  if (caller.kind !== "user" || items.length === 0) return items;
  if (!(await isPinsEnabled(env, caller, ctx))) return items;
  const times = await pinTimes(
    env,
    caller.user.id,
    items.map((i) => i.id),
  );
  for (const i of items) {
    const at = times.get(i.id);
    Object.assign(i, {
      pinned: at !== undefined,
      pinnedAt: at === undefined ? null : iso(at),
    });
  }
  return items;
}

/**
 * GET R.artifacts?pinned=true: the caller's pins they can still list, most
 * recently pinned first, through the same guarded list (and folder access
 * check) as any Library read. The route checks the flag.
 */
export async function listPinned(
  env: Env,
  caller: RequestCaller,
  q: PinnedListQuery,
  opts: { excludeMemory: boolean; ctx?: Ctx },
): Promise<Page<ArtifactSummary>> {
  if (caller.kind !== "user")
    throw new ApiError("unauthorized", "Login required");
  const root = q.folderId === PINNED_ROOT;
  const folderId = root ? undefined : q.folderId;
  // #1499: a folder's pins need Folders on, like the folder list (404 off).
  if (
    folderId !== undefined &&
    !(await isFoldersEnabled(env, caller, opts.ctx))
  )
    throw notFound();
  const base = ListQuerySchema.parse({
    limit: q.limit,
    ...(q.cursor === undefined ? {} : { cursor: q.cursor }),
    ...(folderId === undefined ? {} : { folderId }),
  });
  const page = await list(env, caller, base, {
    excludeMemory: opts.excludeMemory,
    pinned: { userId: caller.user.id, root },
  });
  await withPins(env, caller, page.items, opts.ctx);
  // Only global pins show locations. A page-only grant must never disclose
  // its containing folder, so use the same guarded batch read as Inbox.
  if (
    q.folderId === undefined &&
    page.items.length > 0 &&
    (await isFoldersEnabled(env, caller, opts.ctx))
  ) {
    const folders = await readVisibleFoldersForPages(
      env,
      caller,
      page.items.map((item) => item.id),
      { excludeMemory: opts.excludeMemory },
    );
    for (const item of page.items) {
      const location = folders.get(item.id);
      if (location) item.folder = location.ref;
    }
  }
  return page;
}
