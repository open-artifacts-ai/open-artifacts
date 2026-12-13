import {
  FolderChildrenQuerySchema,
  FolderProjectBackfillInputSchema,
  FolderProjectLinkInputSchema,
  FolderShareInputSchema,
  isId,
  MakeFolderInputSchema,
  type Member,
  MergeFolderInputSchema,
  MoveFolderInputSchema,
  ProjectNamespaceSchema,
  R,
  RenameFolderInputSchema,
  SuggestFolderInputSchema,
  TopFoldersQuerySchema,
  UndoMergeFolderInputSchema,
} from "@oa/shared";
import type { Context } from "hono";
import { callerOf, interactiveSession, requireUser } from "../auth/authz.js";
import { isSealedKind } from "../auth/sealed.js";
import { resolveMemoryAlwaysOnLimit } from "../flags/memory-limit.js";
import { jsonBody } from "../http/body.js";
import { ApiError } from "../http/errors.js";
import { type AppEnv, execCtx } from "../http/middleware.js";
import { isMemoryEnabled } from "../mcp/oauth-api.js";
import { toFolder } from "../services/folder-access.js";
import {
  getFolder,
  listFolderChildren,
  listTopFolders,
} from "../services/folder-read.js";
import {
  backfillProjectLink,
  deleteFolderShare,
  deleteProjectLink,
  isFoldersEnabled,
  isProjectLinksEnabled,
  listFolderInheritedShares,
  listFolderShares,
  listProjectLinks,
  makeFolder,
  mergeFolder,
  moveFolder,
  putFolderShare,
  putProjectLink,
  renameFolder,
  restoreFolder,
  suggestFolders,
  trashFolder,
  undoMergeFolder,
} from "../services/folders.js";
import { memoryFolderMeta } from "../services/memory.js";
import { withPins } from "../services/pins.js";
import type { AppType } from "./index.js";

// The folders API (#1499 slice 1, PR 3). Literal paths so Hono infers the
// params; each equals its R.* builder. The route policy gate admits signed-in
// callers; the services decide with the folder level (rule 9): 404 for a
// folder the caller cannot open, and the 403 that names the missing right
// only for someone who can. My Artifacts folders need no plan or spaces
// feature; a shared space's folders keep the spaces feature (the services).
const FOLDER = "/api/v1/folders/:id";

const notFound = () => new ApiError("not_found", "Not found");

/** Hide sealed memory folders from non-interactive callers AND whenever memory.enabled is off (#3846). */
const excludeMemory = async (
  c: Context<AppEnv>,
  user: Member,
): Promise<boolean> =>
  !interactiveSession(c) || !(await isMemoryEnabled(c.env, execCtx(c), user));

/** The :id param, or 404 for anything that isn't an id. */
const idParam = (c: Context<AppEnv>): string => {
  const id = c.req.param("id");
  if (!id || !isId(id)) throw notFound();
  return id;
};

/** A query string against a strict schema; 400 bad_request otherwise. */
function query<T>(
  c: Context<AppEnv>,
  schema: {
    safeParse(
      x: unknown,
    ):
      | { success: true; data: T }
      | { success: false; error: { issues: unknown } };
  },
): T {
  const r = schema.safeParse(c.req.query());
  if (!r.success)
    throw new ApiError("bad_request", "Invalid query", r.error.issues);
  return r.data;
}

/**
 * #4591: the owner-scoped link routes. Off (`folders.project_links` or
 * `folders.enabled`) they 404; a PAT or OAuth token cannot write (a cookie
 * session only), as with the folder sharing writes.
 */
async function projectLinksUser(c: Context<AppEnv>, write: boolean) {
  const user = requireUser(c);
  if (!(await isProjectLinksEnabled(c.env, callerOf(user), execCtx(c))))
    throw notFound();
  if (write && !interactiveSession(c))
    throw new ApiError(
      "human_session_required",
      "Linking projects to folders requires an interactive browser session.",
    );
  return user;
}

export function mountFolders(app: AppType): void {
  app.get(R.folderProjectLinks, async (c) => {
    const user = await projectLinksUser(c, false);
    return c.json(await listProjectLinks(c.env, user));
  });

  app.put(R.folderProjectLinks, async (c) => {
    const user = await projectLinksUser(c, true);
    const body = await jsonBody(c, FolderProjectLinkInputSchema);
    if (!isId(body.folderId)) throw notFound();
    return c.json(
      await putProjectLink(c.env, user, body.namespace, body.folderId),
    );
  });

  app.delete(R.folderProjectLinks, async (c) => {
    const user = await projectLinksUser(c, true);
    const ns = ProjectNamespaceSchema.safeParse(c.req.query("namespace"));
    if (!ns.success)
      throw new ApiError("bad_request", "Invalid namespace", ns.error.issues);
    await deleteProjectLink(c.env, user, ns.data);
    return c.body(null, 204);
  });

  app.post(R.folderProjectBackfill, async (c) => {
    const user = await projectLinksUser(c, true);
    const body = await jsonBody(c, FolderProjectBackfillInputSchema);
    return c.json(
      await backfillProjectLink(c.env, user, body.namespace, body.folderId),
    );
  });

  app.get(R.folders, async (c) => {
    const user = requireUser(c);
    if (!(await isFoldersEnabled(c.env, callerOf(user), execCtx(c))))
      throw notFound();
    const q = query(c, TopFoldersQuerySchema);
    return c.json(
      await listTopFolders(
        c.env,
        callerOf(user),
        q.spaceId,
        {
          cursor: q.cursor,
          limit: q.limit,
        },
        { excludeMemory: await excludeMemory(c, user) },
      ),
    );
  });

  app.post(R.folders, async (c) => {
    const user = requireUser(c);
    if (!(await isFoldersEnabled(c.env, callerOf(user), execCtx(c))))
      throw notFound();
    const body = await jsonBody(c, MakeFolderInputSchema);
    return c.json(toFolder(await makeFolder(c.env, user, body)), 201);
  });

  app.post(R.suggestFolder, async (c) => {
    const user = requireUser(c);
    if (!(await isFoldersEnabled(c.env, callerOf(user), execCtx(c))))
      throw notFound();
    const body = await jsonBody(c, SuggestFolderInputSchema);
    return c.json(await suggestFolders(c.env, callerOf(user), body));
  });

  app.post(R.undoMergeFolder, async (c) => {
    const user = requireUser(c);
    if (!(await isFoldersEnabled(c.env, callerOf(user), execCtx(c))))
      throw notFound();
    const body = await jsonBody(c, UndoMergeFolderInputSchema);
    const res = await undoMergeFolder(
      c.env,
      user,
      body.undoToken,
      { interactive: interactiveSession(c) },
      execCtx(c),
    );
    return c.json({
      restoredFolder: toFolder(res.restoredFolder),
      restoredArtifacts: res.restoredArtifacts,
      restoredSubfolders: res.restoredSubfolders,
    });
  });

  app.get(FOLDER, async (c) => {
    const user = requireUser(c);
    if (!(await isFoldersEnabled(c.env, callerOf(user), execCtx(c))))
      throw notFound();
    const detail = await getFolder(c.env, callerOf(user), idParam(c), {
      excludeMemory: await excludeMemory(c, user),
    });
    if (isSealedKind(detail.kind)) {
      // #4336: the meter (and every open proposal card) shows the
      // workspace's effective Always-on limit.
      const { limit } = await resolveMemoryAlwaysOnLimit(
        c.env,
        user,
        execCtx(c),
      );
      detail.memory = await memoryFolderMeta(c.env, user.id, detail, limit);
    }
    return c.json(detail);
  });

  app.patch(FOLDER, async (c) => {
    const user = requireUser(c);
    if (!(await isFoldersEnabled(c.env, callerOf(user), execCtx(c))))
      throw notFound();
    const id = idParam(c);
    const body = await jsonBody(c, RenameFolderInputSchema);
    return c.json(toFolder(await renameFolder(c.env, user, id, body.name)));
  });

  app.get(`${FOLDER}/children`, async (c) => {
    const user = requireUser(c);
    if (!(await isFoldersEnabled(c.env, callerOf(user), execCtx(c))))
      throw notFound();
    const q = query(c, FolderChildrenQuerySchema);
    const children = await listFolderChildren(
      c.env,
      callerOf(user),
      idParam(c),
      q,
      { excludeMemory: await excludeMemory(c, user) },
    );
    // #3929: `pinned` and `pinnedAt` on each page while library.pins is on.
    await withPins(c.env, callerOf(user), children.items, execCtx(c));
    return c.json(children);
  });

  app.post(`${FOLDER}/trash`, async (c) => {
    const user = requireUser(c);
    if (!(await isFoldersEnabled(c.env, callerOf(user), execCtx(c))))
      throw notFound();
    return c.json(await trashFolder(c.env, user, idParam(c), execCtx(c)));
  });

  app.post(`${FOLDER}/restore`, async (c) => {
    const user = requireUser(c);
    if (!(await isFoldersEnabled(c.env, callerOf(user), execCtx(c))))
      throw notFound();
    return c.json(
      toFolder(await restoreFolder(c.env, user, idParam(c), execCtx(c))),
    );
  });

  app.post(`${FOLDER}/move`, async (c) => {
    const user = requireUser(c);
    if (!(await isFoldersEnabled(c.env, callerOf(user), execCtx(c))))
      throw notFound();
    const id = idParam(c);
    const body = await jsonBody(c, MoveFolderInputSchema);
    const out = await moveFolder(
      c.env,
      user,
      id,
      body,
      { interactive: interactiveSession(c) },
      execCtx(c),
    );
    return c.json("preview" in out ? out : toFolder(out));
  });

  app.post(`${FOLDER}/merge`, async (c) => {
    const user = requireUser(c);
    if (!(await isFoldersEnabled(c.env, callerOf(user), execCtx(c))))
      throw notFound();
    const id = idParam(c);
    const body = await jsonBody(c, MergeFolderInputSchema);
    const out = await mergeFolder(
      c.env,
      user,
      id,
      body,
      { interactive: interactiveSession(c) },
      execCtx(c),
    );
    return c.json(
      "preview" in out
        ? out
        : {
            targetFolder: toFolder(out.targetFolder),
            mergedFolderId: out.mergedFolderId,
            movedArtifacts: out.movedArtifacts,
            movedSubfolders: out.movedSubfolders,
            undoToken: out.undoToken,
            undoExpiresAt: out.undoExpiresAt,
          },
    );
  });

  app.get(`${FOLDER}/shares`, async (c) => {
    const user = requireUser(c);
    if (!(await isFoldersEnabled(c.env, callerOf(user), execCtx(c))))
      throw notFound();
    const opts = { excludeMemory: await excludeMemory(c, user) };
    if (c.req.query("inherited") === "1") {
      return c.json(
        await listFolderInheritedShares(
          c.env,
          user,
          idParam(c),
          c.req.query("cursor") || undefined,
          opts,
        ),
      );
    }
    return c.json(await listFolderShares(c.env, user, idParam(c), opts));
  });

  app.put(`${FOLDER}/shares`, async (c) => {
    const user = requireUser(c);
    if (!(await isFoldersEnabled(c.env, callerOf(user), execCtx(c))))
      throw notFound();
    const id = idParam(c);
    const body = await jsonBody(c, FolderShareInputSchema);
    return c.json(
      await putFolderShare(
        c.env,
        user,
        id,
        body,
        { interactive: interactiveSession(c) },
        execCtx(c),
      ),
    );
  });

  app.delete(`${FOLDER}/shares/:email`, async (c) => {
    const user = requireUser(c);
    if (!(await isFoldersEnabled(c.env, callerOf(user), execCtx(c))))
      throw notFound();
    await deleteFolderShare(
      c.env,
      user,
      idParam(c),
      c.req.param("email"),
      execCtx(c),
    );
    return c.body(null, 204);
  });
}
