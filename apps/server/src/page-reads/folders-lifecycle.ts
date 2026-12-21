import {
  LIMITS,
  type Member,
  newId,
  type PublishInput,
  type PublishResult,
  stripNameControls,
  type TrashFolder,
  workerPlanOf,
} from "@oa/shared";
import {
  and,
  desc,
  eq,
  gte,
  isNotNull,
  isNull,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import {
  type Caller,
  callerOf,
  capOfCaller,
  checkListSpace,
  RANK_ROLE,
  roleRankQuery,
  roleRankSql,
} from "../auth/authz.js";
import { authConfig } from "../auth/config.js";
import { isGuestRole, orgCan } from "../auth/policy.js";
import {
  type FolderKind,
  isSealedKind,
  SEALED_KIND,
  sealedKindRaw,
} from "../auth/sealed.js";
import { featuresOf } from "../billing/features.js";
import { folders, spaces } from "../db/schema.js";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import { logError } from "../log.js";
import { withRevokeDrain } from "../runtime/revoke-outbox.js";
import type { AgentAttr } from "../services/agent-usage.js";
import {
  decodeCursor,
  encodeCursor,
  enqueueIndex,
} from "../services/artifacts.js";
import { invalidateAskSlotsCacheAll } from "../services/ask-slots-cache.js";
import { type AuditActor, audit, userActor } from "../services/audit.js";
import { pageDb } from "./db.js";
import { type FolderAccess, folderLevel } from "./folders.js";
import { holdsLiveGrantRaw } from "./grants.js";
import { type TrashDecision, trashBatch } from "./trash-review.js";

const spacesOn = (env: Env): boolean => featuresOf(env).includes("spaces");

const unmarkSql = (col: string) =>
  `replace(replace(${col}, char(2), ''), char(3), '')`;
const UNMARKED = `${unmarkSql("title")}, ${unmarkSql("description")}`;

/**
 * seedSearchStmt for every live artifact `a` matching `where` (SQL over the
 * alias `a`): one statement, whatever the count (a folder restore, #1499).
 */
const seedSearchWhereSql = (where: string): string =>
  `insert into artifact_search (rowid, artifact_id, title, description, body)
   select a.rowid, a.id, ${UNMARKED}, '' from artifacts a
   where (${where}) and a.deleted_at is null
     and not exists (select 1 from artifact_search s where s.rowid = a.rowid)`;

// #1499 slice 1, stage C: the folder lifecycle on the server, over the access
// helpers of stage B (auth/folders.ts). Contract: "Folders", "Who can do what
// with folders", "Trash and restore", "Revocation" and "The sealed folder" of
// the share-row contract. No moves and no sharing here.
//
// Every write is one D1 batch whose statements re-check, in their own SQL,
// what the request read: the space role (or the personal owner), that the
// parent or folder is live, the depth, the names (the unique index). A refused
// write changes nothing. Personal-space folder operations never call
// requireSpaces or requireTeamPlan; a shared space keeps the spaces feature.

type Ctx = Pick<ExecutionContext, "waitUntil"> | undefined;

/** The deepest folder (invariant 3). */
export const MAX_FOLDER_DEPTH = 20;
/** Longest folder name, in characters. */
export const MAX_FOLDER_NAME = 120;
/** Most pages whose search rows a restore enqueues for indexing right away; the sweeps take the rest. */
export const RESTORE_ENQUEUE_MAX = 200;
/** Trashed folders one purge pass removes. */
export const PURGE_FOLDER_BATCH = 100;
/**
 * D1 queries one purgeFolders call may start, at most: a cap by plan. Each pass
 * costs PURGE_PASS_QUERIES (the leaf select and the one batch, counted per
 * statement as the nightly test counts), so Free empties one level a night
 * and a deep tree takes several nights; the rest waits for the next call.
 * Inside the nightly cron the call is also held to what is left of
 * NIGHTLY_FOLDER_QUERIES (cron.ts), which it shares with the outbox backstop.
 * An idle night costs one query. The purge starts no drain: the alarm its
 * writes armed drains, and the nightly backstop runs after it with what is left.
 */
export const PURGE_QUERIES = { free: 10, paid: 400 } as const;
/** One pass: the leaf select, then the one batch of nine statements. */
export const PURGE_PASS_QUERIES = 10;
const DAY = 86_400_000;

export type FolderLifecycleRow = {
  id: string;
  spaceId: string;
  parentId: string | null;
  name: string;
  kind: FolderKind;
  depth: number;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
  deletedAt: number | null;
  deletedVia: string | null;
};
type FolderRow = FolderLifecycleRow;

const COLS = `id, space_id as spaceId, parent_id as parentId, name, kind, depth,
  created_by as createdBy, created_at as createdAt, updated_at as updatedAt,
  deleted_at as deletedAt, deleted_via as deletedVia`;

async function readFolder(env: Env, id: string): Promise<FolderRow | null> {
  // page-read-ok: not-page-data one folder row by id (name, kind, depth), read by the folder writers and the sealed makers beside their own right check; names nothing of a page
  return await env.DB.prepare(`select ${COLS} from folders where id = ?`)
    .bind(id)
    .first<FolderRow>();
}

// ------------------------------------------------------------------ errors

const notFound = () => new ApiError("not_found", "Not found");
const nameTaken = () =>
  new ApiError(
    "folder_name_taken",
    "A folder with that name is already here. Pick another name.",
    { path: "name", reason: "taken" },
  );
const tooDeep = () =>
  new ApiError(
    "folder_too_deep",
    `Folders can go ${MAX_FOLDER_DEPTH} levels deep.`,
  );
const parentInTrash = () =>
  new ApiError(
    "parent_in_trash",
    "The folder it belongs in is in the trash. Restore that folder first.",
  );
const sealedRefusal = (what: string) =>
  new ApiError("sealed_folder", `A sealed folder ${what}`);
const conflict = () =>
  new ApiError("conflict", "It changed while you were doing that. Try again.");
const ownerOnly = () =>
  new ApiError(
    "folder_add_owner_only",
    "Only the owner of My Artifacts can change its folders",
  );
const spaceForbidden = () =>
  new ApiError("space_forbidden", "You can't do that in this space");

/** A unique-index refusal from the batch, which rolled back. */
const isUnique = (e: unknown): boolean =>
  /UNIQUE constraint failed/i.test(String((e as Error)?.message));

/** Validates and cleans a folder name: 1 to 120 characters, no slash. */
export function folderName(raw: unknown): string {
  const n = stripNameControls(typeof raw === "string" ? raw : "").trim();
  if (!n || [...n].length > MAX_FOLDER_NAME || n.includes("/"))
    throw new ApiError(
      "bad_request",
      `A folder name is 1 to ${MAX_FOLDER_NAME} characters and has no slash`,
      { path: "name", reason: "invalid" },
    );
  return n;
}

// ------------------------------------------------------------ SQL fragments

type Frag = { sql: string; params: unknown[] };
const isFrag = (v: unknown): v is Frag =>
  typeof v === "object" && v !== null && "sql" in v && "params" in v;

/** A template whose values are bound (`?`), or inlined when they are fragments. */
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
/** SQL text with no parameters. */
const rawFrag = (sql: string): Frag => ({ sql, params: [] });
const prep = (env: Env, f: Frag): D1PreparedStatement =>
  env.DB.prepare(f.sql).bind(...f.params);

/**
 * The caller's right in `spaceId`, as SQL: the owner of that personal space,
 * or a shared space role of at least `need` (2 editor, 3 manager), from the
 * same rank the page writes use (`roleRankQuery`, so `allMembersRole` counts).
 *
 * The actor is read live too, in the same statement: still active, in no
 * manual or group restriction, and not a capped guest. The request's cap was
 * read before the batch and a restriction leaves the space role row intact,
 * so without this a Manager restricted a moment ago could still commit. The
 * billing plan lock is no column of the actor and never narrows the owner of
 * My Artifacts (requireRight), so it stays out of it.
 */
function rightFrag(
  env: Env,
  who: Caller,
  userId: string,
  spaceId: string,
  need: 2 | 3,
): Frag {
  const r = roleRankQuery(env, who, spaceId);
  const rank: Frag = { sql: r.sql, params: r.params };
  const guestOk = authConfig(env).guestsReadOnly
    ? "and au.role <> 'guest'"
    : "";
  const actor = q`exists (select 1 from users au where au.id = ${userId} and au.status = 'active'
    and au.restricted_manual = 0 and au.restricted_sync = 0 ${rawFrag(guestOk)})`;
  return q`(${actor} and ((exists (select 1 from spaces sp where sp.id = ${spaceId} and sp.kind = 'personal' and sp.deleted_at is null) and ${spaceId} = ${userId})
    or (exists (select 1 from spaces sp where sp.id = ${spaceId} and sp.kind = 'shared' and sp.deleted_at is null) and ${rank} >= ${need})))`;
}

/**
 * The pages (live ones) under folder `f`, as a FROM and WHERE tail. `cross
 * join` fixes the order: the closure first (by its ancestor key), then each
 * folder's pages by `artifacts_folder_live`. Left to itself the planner
 * walks every live page of the space by `space_id` and probes the closure
 * for each, so a small trash would read the whole space (pinned in
 * query-plans.test.ts).
 */
// page-read-ok: fragment the pages under one folder, embedded only in trash and restore statements that carry the actor's right in the same batch; yields ids, no words
export const subtreePages = (f: string, space: string): Frag =>
  q`from folder_paths fp cross join artifacts a on a.folder_id = fp.folder_id and a.deleted_at is null
    where fp.ancestor_id = ${f} and a.space_id = ${space}`;

// ----------------------------------------------------------------- rights

type Action = "make" | "rename" | "trash" | "restore";
const NEED: Record<Action, 2 | 3> = {
  make: 2,
  rename: 2,
  trash: 3,
  restore: 3,
};

type Authorized = {
  who: Caller;
  access: FolderAccess;
  folder: FolderRow;
};

/**
 * The rights table of "Who can do what with folders", for a folder that
 * exists. 404 when the caller has no level on it (the same answer as for a
 * missing id, rule 11); then the refusals that name a reason: sealed, and the
 * right itself (403 `folder_add_owner_only` in My Artifacts, `space_forbidden`
 * in a shared space). Trash and restore read the folder with `allowDeleted`,
 * which only the personal owner or a shared space's Manager has.
 */
async function authorizeFolder(
  env: Env,
  user: Member,
  folderId: string,
  action: Action,
): Promise<Authorized> {
  const who = callerOf(user);
  let access = await folderLevel(env, who, folderId, {
    allowDeleted: true,
  });
  // A plan lock never narrows the owner of My Artifacts (requireRight below),
  // but the trash is read for callers with no cap: their own trashed folder
  // is theirs to restore. Only their own personal space; a shared space's
  // trash stays with its uncapped Managers.
  if (!access && who.kind === "user" && who.cap === "plan") {
    const lifted = await folderLevel(env, { ...who, cap: null }, folderId, {
      allowDeleted: true,
    });
    if (lifted?.personal && lifted.folder.spaceId === user.id) access = lifted;
  }
  if (!access) throw notFound();
  if (!access.personal && !spacesOn(env)) throw notFound();
  // A trashed folder is the trash's: only restore (and its purge) touch it.
  if (access.folder.deletedAt !== null && action !== "restore")
    throw notFound();
  await requireRight(env, who, user, access.folder.spaceId, NEED[action], true);
  if (isSealedKind(access.folder.kind))
    throw sealedRefusal("cannot be renamed, moved or trashed");
  return { who, access, folder: access.folder as FolderRow };
}

/**
 * The right in a space, or the refusal that fits. `opened`: the caller can
 * already open the folder in question (through a row), so a refusal may name
 * its reason; otherwise a space the caller cannot see is a plain 404.
 */
async function requireRight(
  env: Env,
  who: Caller,
  user: Member,
  spaceId: string,
  need: 2 | 3,
  opened = false,
): Promise<void> {
  const cap = capOfCaller(who);
  const sp = await env.DB.prepare(
    "select kind from spaces where id = ? and deleted_at is null",
  )
    .bind(spaceId)
    .first<{ kind: string }>();
  if (!sp) throw notFound();
  if (sp.kind === "personal") {
    if (spaceId !== user.id) throw opened ? ownerOnly() : notFound();
    // The owner of My Artifacts. A plan lock treats a folder write like the
    // owner's own page edit; guests and restricted members cannot manage personal folders.
    if (isGuestRole(user.role) || (cap !== null && cap !== "plan"))
      throw ownerOnly();
    return;
  }
  if (!spacesOn(env)) throw notFound();
  const r = roleRankQuery(env, who, spaceId);
  const row = await env.DB.prepare(`select ${r.sql} as rank`)
    .bind(...r.params)
    .first<{ rank: number }>();
  const rank = row?.rank ?? 0;
  if (rank === 0) throw opened ? spaceForbidden() : notFound();
  const role = RANK_ROLE[rank] ?? null;
  const ok =
    rank >= need &&
    orgCan(user, "space.publish", { spaceRole: role, cap: cap ?? null });
  if (!ok) throw spaceForbidden();
}

/**
 * The caller's access to a folder, trashed ones included for the owner of a
 * personal space or a shared space's Manager. A plan lock never narrows the
 * owner of My Artifacts (requireRight below), but the trash is read for
 * callers with no cap: their own trashed folder is theirs to restore. Only
 * their own personal space; a shared space's trash stays with its uncapped
 * Managers. 404 for no level, and for a shared space with the spaces feature
 * off.
 */
async function accessFor(
  env: Env,
  who: Caller,
  user: Member,
  folderId: string,
): Promise<FolderAccess> {
  let access = await folderLevel(env, who, folderId, { allowDeleted: true });
  access ??= await folderLevel(env, who, folderId);
  if (!access && who.kind === "user" && who.cap === "plan") {
    const lifted = await folderLevel(env, { ...who, cap: null }, folderId, {
      allowDeleted: true,
    });
    if (lifted?.personal && lifted.folder.spaceId === user.id) access = lifted;
  }
  if (!access) throw notFound();
  if (!access.personal && !spacesOn(env)) throw notFound();
  return access;
}

/**
 * The folder a new page is created in (publish, copy): 404 when the caller
 * has no level on it, 400 `folder_space_mismatch` when `spaceId` names another
 * space, then the add right (403 `folder_add_owner_only` in My Artifacts,
 * `space_forbidden` in a shared space, for someone who can open it), 403
 * `sealed_folder` and 409 `parent_in_trash`. The insert re-checks all of it.
 */
// page-read-ok: reads one folder's level (rule 9) and its space for the add right; yields the folder row, no words
export async function folderTarget(
  env: Env,
  user: Member,
  folderId: string,
  spaceId?: string,
): Promise<FolderRow> {
  const who = callerOf(user);
  const access = await accessFor(env, who, user, folderId);
  const { folder } = access;
  // A `spaceId` sent with a `folderId`: the folder fixes the space, so a
  // different one is 400. A caller who reaches the folder only through a
  // share row answers like the space check alone would (a 404 for every space
  // they cannot see), never which space the folder is in (rule 10).
  if (spaceId !== undefined) {
    if (!access.viaSpace)
      try {
        await checkListSpace(env, who, spaceId);
      } catch (e) {
        // Another person's personal space is one more space they cannot see.
        if (e instanceof ApiError && e.code === "space_personal")
          throw notFound();
        throw e;
      }
    if (spaceId !== folder.spaceId)
      throw new ApiError("bad_request", "That folder is in another space", {
        path: "spaceId",
        reason: "folder_space_mismatch",
      });
  }
  await requireRight(env, who, user, folder.spaceId, 2, true);
  if (isSealedKind(folder.kind)) throw sealedRefusal("takes nothing in");
  if (folder.deletedAt !== null) throw parentInTrash();
  return folder as FolderRow;
}

// ------------------------------------------------------------------- make

export type MakeFolderInput = {
  name: string;
  /** The folder it goes in. Omit for the top of `spaceId`. */
  parentId?: string | null;
  /** The space, for a top-level folder; defaults to the caller's own. */
  spaceId?: string;
};

/**
 * Makes a folder (My Artifacts: the owner; a shared space: an Editor or
 * Manager role). One batch: the guarded insert (parent live and not sealed,
 * depth under 20, the right re-checked), its folder_paths rows and the audit
 * row. 409 `folder_name_taken` (also when a racing make wins), 400
 * `folder_too_deep`, 409 `parent_in_trash`.
 */
export async function makeFolder(
  env: Env,
  user: Member,
  input: MakeFolderInput,
): Promise<FolderRow> {
  const name = folderName(input.name);
  const who = callerOf(user);
  let spaceId = input.spaceId ?? user.id;
  let parent: FolderRow | null = null;
  if (input.parentId) {
    const access = await folderLevel(env, who, input.parentId, {
      allowDeleted: true,
    });
    if (!access) throw notFound();
    parent = access.folder as FolderRow;
    spaceId = parent.spaceId;
  }
  await requireRight(env, who, user, spaceId, 2, parent !== null);
  // After the authority check, never before: a caller with no right in the
  // folder's space gets the same refusal whatever space they name, so a
  // mismatch never confirms which space holds the folder (rule 11).
  if (parent && input.spaceId !== undefined && input.spaceId !== parent.spaceId)
    throw new ApiError("bad_request", "That folder is in another space", {
      path: "spaceId",
      reason: "folder_space_mismatch",
    });
  if (parent) {
    if (isSealedKind(parent.kind)) throw sealedRefusal("takes nothing in");
    if (parent.deletedAt !== null) throw parentInTrash();
    if (parent.depth >= MAX_FOLDER_DEPTH) throw tooDeep();
  }
  const id = newId();
  await insertFolder(env, {
    id,
    spaceId,
    parent,
    name,
    kind: "normal",
    createdBy: user.id,
    actor: userActor(user.id),
    guard: rightFrag(env, who, user.id, spaceId, 2),
  });
  return (await readFolder(env, id)) as FolderRow;
}

type Insert = {
  id: string;
  spaceId: string;
  parent: FolderRow | null;
  name: string;
  kind: FolderKind;
  createdBy: string;
  actor: AuditActor;
  /** The write's own right, re-checked in the insert. */
  guard: Frag;
};

/**
 * The make batch: the guarded folder insert, then the folder_paths rows
 * (itself, then each ancestor of the parent) and the audit row, each only
 * when the folder exists. Throws what a refused insert means.
 */
async function insertFolder(env: Env, m: Insert): Promise<void> {
  const now = Date.now();
  const p = m.parent?.id ?? null;
  // page-read-ok: writer the parent test of a folder insert: one existence check on the parent folder row, inside the same statement as the insert
  const parentOk = q`(${p} is null or exists (select 1 from folders pf where pf.id = ${p}
      and pf.space_id = ${m.spaceId} and pf.deleted_at is null and pf.kind = ${m.kind}
      and pf.depth < ${MAX_FOLDER_DEPTH}))`;
  // page-read-ok: writer the folder insert and its path rows, written after the caller's right check; reads the new folder row only to copy paths
  const stmts = [
    prep(
      env,
      q`insert into folders (id, space_id, parent_id, name, kind, depth, created_by, created_at, updated_at)
        select ${m.id}, ${m.spaceId}, ${p}, ${m.name}, ${m.kind},
          coalesce((select depth from folders where id = ${p}), 0) + 1,
          ${m.createdBy}, ${now}, ${now}
        where ${m.guard} and ${parentOk}`,
    ),
    prep(
      env,
      q`insert into folder_paths (folder_id, ancestor_id, distance)
        select ${m.id}, ${m.id}, 0 where exists (select 1 from folders where id = ${m.id})`,
    ),
  ];
  // page-read-ok: writer the ancestor path rows of the new folder, copied from the parent in the insert batch
  if (p)
    stmts.push(
      prep(
        env,
        q`insert into folder_paths (folder_id, ancestor_id, distance)
          select ${m.id}, ancestor_id, distance + 1 from folder_paths
          where folder_id = ${p} and exists (select 1 from folders where id = ${m.id})`,
      ),
    );
  // page-read-ok: writer the folder.make audit row, guarded by the folder row it just wrote
  stmts.push(
    audit(env, "folder.make", { type: "folder", id: m.id }, m.actor, {
      spaceId: m.spaceId,
      detail: { kind: m.kind },
      when: {
        sql: "exists (select 1 from folders where id = ?)",
        args: [m.id],
      },
    }),
  );
  let out: D1Result[];
  try {
    out = await env.DB.batch(stmts);
  } catch (e) {
    if (isUnique(e)) throw await uniqueRefusal(env, m, e);
    throw e;
  }
  if (out[0]?.meta.changes) return;
  // Nothing written: the right, the parent or the depth changed meanwhile.
  if (m.parent) {
    const now2 = await readFolder(env, m.parent.id);
    if (!now2) throw notFound();
    if (now2.deletedAt !== null) throw parentInTrash();
    if (now2.depth >= MAX_FOLDER_DEPTH) throw tooDeep();
  }
  throw conflict();
}

/**
 * Which unique index refused, as the error it means. SQLite names an
 * expression index ("index 'folders_sibling_name_live'") but only the column
 * of a plain one ("folders.space_id"), so the message cannot tell the sealed
 * root from a name clash. A sealed top-level insert that failed re-reads: a
 * live Memory root under another name means the one-root rule refused it;
 * under the same name, or none, it is the name.
 */
async function uniqueRefusal(env: Env, m: Insert, _e: unknown): Promise<Error> {
  if (isSealedKind(m.kind) && m.parent === null) {
    // page-read-ok: writer after a refused sealed insert: names the existing top-level Memory folder to pick the refusal; reads no page
    const root = await env.DB.prepare(
      `select name from folders where space_id = ? and ${sealedKindRaw("folders")}
         and parent_id is null and deleted_at is null`,
    )
      .bind(m.spaceId)
      .first<{ name: string }>();
    // SQLite's nocase folds ASCII only, as the sibling index does.
    const fold = (n: string) => n.replace(/[A-Z]/g, (c) => c.toLowerCase());
    if (root && fold(root.name) !== fold(m.name))
      return sealedRefusal("takes one Memory folder at the top");
  }
  return nameTaken();
}

// ----------------------------------------------------------------- rename

/** Renames a folder (the right of a make). 409 `folder_name_taken`. */
export async function renameFolder(
  env: Env,
  user: Member,
  id: string,
  rawName: string,
  expectedName?: string,
): Promise<FolderRow> {
  const name = folderName(rawName);
  const { who, folder } = await authorizeFolder(env, user, id, "rename");
  if (expectedName !== undefined && expectedName !== folder.name)
    throw conflict();
  if (folder.name === name) return folder;
  const now = Date.now();
  let out: D1Result[];
  try {
    out = await env.DB.batch([
      prep(
        env,
        q`update folders set name = ${name}, updated_at = ${now}
          where id = ${id} and deleted_at is null and kind = 'normal'
            and ${expectedName === undefined ? q`1` : q`name = ${expectedName} collate binary`}
            and ${rightFrag(env, who, user.id, folder.spaceId, 2)}`,
      ),
      audit(env, "folder.rename", { type: "folder", id }, userActor(user.id), {
        spaceId: folder.spaceId,
        when: { sql: "changes() > 0", args: [] },
      }),
    ]);
  } catch (e) {
    if (isUnique(e)) throw nameTaken();
    throw e;
  }
  if (!out[0]?.meta.changes) {
    // Trashed, sealed or its right gone meanwhile.
    const now2 = await readFolder(env, id);
    if (!now2 || now2.deletedAt !== null) throw notFound();
    throw conflict();
  }
  return (await readFolder(env, id)) as FolderRow;
}

// ------------------------------------------------------------------ trash

/**
 * Trashes a folder with everything live inside it in one fixed-size D1
 * batch (outbox, search rows, both kinds of follows, pages, folders,
 * audit), all keyed on folder_paths, none taking a list of ids. Every row
 * stamped gets the one `deleted_at` T and `deleted_via` = this folder. What
 * was already in the trash keeps its own stamps. The outbox statement comes
 * first, so the pages to close are captured before anything changes
 * (revocation, "Wake-up before commit").
 */
export async function trashFolder(
  env: Env,
  user: Member,
  id: string,
  ctx?: Ctx,
  decision?: TrashDecision,
): Promise<{ pages: number }> {
  const { who, folder } = await authorizeFolder(env, user, id, "trash");
  const S = folder.spaceId;
  const T = Date.now();
  const right = rightFrag(env, who, user.id, S, 3);
  // page-read-ok: writer the trash's one decision on the folder, read by every statement of the batch; the actor's right is inside it
  const live = q`exists (select 1 from folders g where g.id = ${id} and g.space_id = ${S}
    and g.deleted_at is null and g.kind = 'normal' and ${right})`;
  const pages = subtreePages(id, S);
  // page-read-ok: fragment this batch's exact page stamps, scoped to the authorized space and root
  const stamped = q`a.deleted_via = ${id} and a.deleted_at = ${T} and a.space_id = ${S}`;
  // page-read-ok: writer the folder trash batch: marks the folder tree trashed after the right check inside the batch; no words are read
  const stmts = [
    // Capture first: every live page below, as artifact entries.
    prep(
      env,
      q`insert into revoke_outbox (id, kind, target_id, reason, created_at)
        select lower(hex(randomblob(16))), 'artifact', a.id, 'folder_trash', ${T}
        ${pages} and ${live}`,
    ),
    // The outbox just counted the live pages. Audit an authorized empty
    // folder too, without counting every page a second time.
    audit(env, "folder.trash", { type: "folder", id }, userActor(user.id), {
      spaceId: S,
      detailSql: { sql: "json_object('pages', changes())", args: [] },
      when: { sql: live.sql, args: live.params },
    }),
    prep(
      env,
      q`delete from artifact_search where rowid in (select a.rowid ${pages} and ${live})`,
    ),
    prep(
      env,
      q`update artifacts set deleted_at = ${T}, deleted_via = ${id}, purge_attempts = 0, purge_after = null
        where id in (select a.id ${pages} and ${live})`,
    ),
    // The pages are stamped but the root is still live. Use the root's
    // deleted_via index instead of walking every folder for each cleanup.
    prep(
      env,
      q`delete from follows where artifact_id in (
        select a.id from artifacts a indexed by artifacts_deleted_via
        where ${stamped} and ${live}
      )`,
    ),
    // Probe the two partial indexes from this subtree. Only matching
    // subscription ids go into the delete, even on a busy installation.
    prep(
      env,
      q`delete from ask_follows where ${live} and id in (
        select sub.id from artifacts a indexed by artifacts_deleted_via
        cross join ask_follows sub on sub.artifact_id = a.id
        where ${stamped}
        union all
        select sub.id from folder_paths p
        cross join ask_follows sub on sub.folder_id = p.folder_id
        cross join folders f on f.id = p.folder_id
        where p.ancestor_id = ${id} and f.space_id = ${S} and f.deleted_at is null
      )`,
    ),
    // The folders: F and every live folder below it. Live ones only: a
    // folder trashed earlier keeps its own deleted_at and deleted_via.
    prep(
      env,
      q`update folders set deleted_at = ${T}, deleted_via = ${id}, updated_at = ${T}
        where id in (select folder_id from folder_paths where ancestor_id = ${id})
          and space_id = ${S} and deleted_at is null and ${right}`,
    ),
    // The guests whose last grant went with the folders just trashed: lapsed
    // here, in the batch, for every address at once (set-based, no cap), so a
    // restore before any cleanup cannot find an old session or token alive.
    ...[LAPSE_CAPTURE, LAPSE_AUDIT, LAPSE_TOKENS, LAPSE_USERS].map((sql) =>
      env.DB.prepare(sql).bind(id, T, T, user.id, 0),
    ),
  ];
  const out = await withRevokeDrain(env, ctx, () =>
    trashBatch(env, user.id, id, "trash_folder", decision, (guard) =>
      env.DB.batch([...guard, ...stmts]),
    ),
  );
  if (!out[6]?.meta.changes) {
    if (out[6]?.meta.changes === 0) decision?.onDispatch?.(false);
    const now2 = await readFolder(env, id);
    if (!now2 || now2.deletedAt !== null) throw notFound();
    throw conflict();
  }
  decision?.onTrash?.(T);
  invalidateAskSlotsCacheAll(env);
  // The outbox captures exactly one row per live page. D1 counts trigger
  // writes too, so the page update also counts queued vector deletions.
  return { pages: out[0]?.meta.changes ?? 0 };
}

/** The rows of the named folders that still qualify (a leaf, trashed past `cutoff`). */
// page-read-ok: system the purge's leaf test: folders trashed past the window that hold no page and no child; ids only
const LEAF = `id in (select value from json_each(?1)) and deleted_at is not null and deleted_at < ?2
  and not exists (select 1 from artifacts a where a.folder_id = folders.id and a.deleted_at is not null)
  and not exists (select 1 from artifacts a where a.folder_id = folders.id and a.deleted_at is null)
  and not exists (select 1 from folders c where c.parent_id = folders.id)`;

/**
 * The guests whose last grant goes with the folders in scope, as the WHERE of
 * the lapse statements: an active guest (no invitation, no space role) with
 * an `email` row on one of those folders and, now that those folders grant
 * nothing, no live grant left (`removeGuestIfUnshared`'s rule, a share on a
 * trashed page still counts). Mode ?5 = 0: the folders trashed at `?2` below
 * root `?1` (trash, read after its folder update). Mode 1: the purge leaves
 * `?1` (JSON ids) trashed before `?2` (read before the delete; a trashed
 * folder grants nothing, so it reads what it will read after).
 * ?3 is the time, ?4 the acting user (null: the system).
 */
// page-read-ok: system the guests whose last grant goes with the purged or trashed folders; read by the lapse statements, names no page
const LAPSING = `users.role = 'guest' and users.status = 'active' and users.invited_at is null
  and users.email in (select sr.grantee_id from share_rows sr
    where sr.resource_kind = 'folder' and sr.grantee_kind = 'email'
      and ((?5 = 0 and sr.resource_id in (select fp.folder_id from folder_paths fp
          join folders tf on tf.id = fp.folder_id and tf.deleted_at = ?2 where fp.ancestor_id = ?1))
        or (?5 = 1 and sr.resource_id in (select id from folders where ${LEAF}))))
  and not ${holdsLiveGrantRaw("users.email", { trashedPages: true })}
  and not exists (select 1 from space_members sm where sm.user_id = users.id)`;

/**
 * Their sockets and their OAuth grants (KV, outside D1) as outbox work: one
 * `user` entry per guest with the `guest_lapse` reason, which the drain
 * settles only once both are done, a few people per run.
 */
const LAPSE_CAPTURE = `insert into revoke_outbox (id, kind, target_id, reason, created_at)
  select lower(hex(randomblob(16))), 'user', g.id, 'guest_lapse', ?3
  from (select users.id as id from users where ${LAPSING}) g`;
const LAPSE_AUDIT = `insert into audit_events (id, at, actor_kind, actor_id, action, target_type, target_id, space_id, detail)
  select lower(hex(randomblob(16))), ?3, case when ?4 is null then 'system' else 'user' end, ?4,
    'user.status', 'user', users.id, null, '{"status":"removed","cause":"last_share"}'
  from users where ${LAPSING}`;
const LAPSE_TOKENS = `delete from tokens where user_id in (select users.id from users where ${LAPSING})`;
// The four lapse statements run in this order in one batch (trash and purge):
// the outbox capture first, the audit rows and the PAT delete next, the
// deactivation last, each reading the same LAPSING set. Bind ?1 to ?5.
/** As DEACTIVATE_GUEST: removed, lapsed, and the session epoch bumped so every cookie dies. */
const LAPSE_USERS = `update users set status = 'removed', guest_lapsed = 1, status_changed_at = ?3,
  session_epoch = session_epoch + 1 where ${LAPSING}`;

/**
 * Guest-lapse statements for a folder soft-trashed at `deletedAt` (used by
 * `trashFolder` and `mergeFolder` so a guest whose last live grant was on the
 * trashed/merged folder is lapsed atomically inside the same D1 batch).
 */
export function guestLapseStmts(
  env: Env,
  folderId: string,
  deletedAt: number,
  actorId: string | null,
): D1PreparedStatement[] {
  return [LAPSE_CAPTURE, LAPSE_AUDIT, LAPSE_TOKENS, LAPSE_USERS].map((sql) =>
    env.DB.prepare(sql).bind(folderId, deletedAt, deletedAt, actorId, 0),
  );
}

// ---------------------------------------------------------------- restore

/**
 * The guests restoring folder `?1` (restored at `?2`) brings back: lapsed by
 * the share cleanup (`guest_lapsed = 1`, which an admin or directory removal
 * clears and a suspension never sets), with an `email` row on the restored
 * tree and a live grant now, and no erase claimed (`erase_claimed_at`, as
 * RESTORE_TARGET). As REACTIVATE_GUEST: the same row, the same
 * history; the lapse bumped their session epoch, so they sign in again.
 */
// page-read-ok: writer the guests a restore reactivates: matched by address and live grant inside the restore batch; names no page
const LAPSED_GUESTS = `role = 'guest' and status = 'removed' and guest_lapsed = 1 and erase_claimed_at is null
  and exists (select 1 from folders rf where rf.id = ?1 and rf.deleted_at is null and rf.updated_at = ?2)
  and email in (select sr.grantee_id from share_rows sr
    where sr.resource_kind = 'folder' and sr.grantee_kind = 'email'
      and sr.resource_id in (select folder_id from folder_paths where ancestor_id = ?1))
  and ${holdsLiveGrantRaw("users.email")}`;

/**
 * Restores a folder trashed directly (its own `deleted_via`): the mirror
 * batch brings back exactly the rows with `deleted_via` = this folder and
 * the same `deleted_at`, together. Refused with `parent_in_trash` when its
 * parent is in the trash (or when it was taken with a parent), and with
 * `folder_name_taken` when a live sibling holds its name. Pages trashed
 * earlier stay in the trash. Search rows come back in the batch; the index
 * jobs are enqueued after the commit, a bounded number now and the rest by
 * the sweeps.
 */
export async function restoreFolder(
  env: Env,
  user: Member,
  id: string,
  ctx?: Ctx,
  decision?: TrashDecision,
): Promise<FolderRow> {
  const { who, folder } = await authorizeFolder(env, user, id, "restore");
  if (decision && folder.deletedAt === null) throw notFound();
  if (folder.deletedAt === null) return folder;
  const S = folder.spaceId;
  const T = folder.deletedAt;
  // Taken with an ancestor: it comes back with that folder, never alone.
  if (folder.deletedVia !== id) throw parentInTrash();
  const cutoff = Date.now() - LIMITS.softDeleteDays * DAY;
  if (T < cutoff) throw notFound();
  if (folder.parentId) {
    const p = await readFolder(env, folder.parentId);
    if (!p || p.deletedAt !== null) throw parentInTrash();
  }
  // page-read-ok: writer restore's name check: a boolean on a live sibling folder, before the restore batch
  const taken = await env.DB.prepare(
    `select 1 from folders where space_id = ? and coalesce(parent_id, '') = ?
       and name = ? collate nocase and deleted_at is null`,
  )
    .bind(S, folder.parentId ?? "", folder.name)
    .first();
  if (taken) throw nameTaken();
  const now = Date.now();
  const right = rightFrag(env, who, user.id, S, 3);
  // ONE decision on the root, read by every statement of the batch: it is
  // still trashed by this very trash, inside the window, its parent is live
  // (or it is at the top) and the actor still has the right. A parent trashed
  // after the precheck makes it false for all of them, so nothing below the
  // root, no page, search row, grant or audit event, comes back without it.
  // page-read-ok: writer the restore's one decision on the root, read by every statement of the batch; the actor's right is inside it
  const eligible = q`exists (select 1 from folders g where g.id = ${id} and g.space_id = ${S}
    and g.deleted_at = ${T} and g.deleted_via = ${id} and ${T} >= ${cutoff}
    and (g.parent_id is null or exists (select 1 from folders p where p.id = g.parent_id and p.deleted_at is null))
    and ${right})`;
  // page-read-ok: fragment the folders under the restored root, embedded in the restore batch which holds the eligibility decision
  const tree = q`select folder_id from folder_paths where ancestor_id = ${id}`;
  const mine = q`a.folder_id in (${tree}) and a.space_id = ${S} and a.deleted_at is null and a.updated_at = ${now}`;
  let out: D1Result[];
  try {
    // page-read-ok: writer the folder restore batch: brings back the rows trashed with this folder after the right check inside the batch
    out = await trashBatch(
      env,
      user.id,
      id,
      "restore_folder",
      decision,
      (guard) =>
        env.DB.batch([
          ...guard,
          prep(
            env,
            q`update artifacts set
            deleted_at = null,
            deleted_via = null,
            updated_at = ${now},
            slug = case
              when slug is not null and exists (
                select 1 from artifacts live
                where live.owner_id = artifacts.owner_id
                  and live.slug = artifacts.slug
                  and live.deleted_at is null
                  and live.id <> artifacts.id
              ) then null
              else slug
            end
          where deleted_via = ${id} and deleted_at = ${T} and space_id = ${S} and ${eligible}`,
          ),
          prep(
            env,
            q`update versions set text_indexed = 0, index_failed = 0
          where (artifact_id, version) in (select a.id, a.current_version from artifacts a where ${mine})`,
          ),
          env.DB.prepare(seedSearchWhereSql(mine.sql)).bind(...mine.params),
          // The folders: the same decision, so a descendant never outlives a
          // refused root. Evaluated once, before this statement changes a row.
          prep(
            env,
            q`update folders set deleted_at = null, deleted_via = null, updated_at = ${now}
          where deleted_via = ${id} and deleted_at = ${T} and space_id = ${S} and ${eligible}
          returning id`,
          ),
          audit(
            env,
            "folder.restore",
            { type: "folder", id },
            userActor(user.id),
            {
              spaceId: S,
              detailSql: {
                sql: "json_object('pages', (select count(*) from artifacts a where a.folder_id in (select folder_id from folder_paths where ancestor_id = ?) and a.updated_at = ? and a.deleted_at is null))",
                args: [id, now],
              },
              when: { sql: "changes() > 0", args: [] },
            },
          ),
          // After the audit (it reads changes() of the folders update): the
          // guests the trash lapsed whose address holds a live grant again.
          env.DB.prepare(
            `insert into audit_events (id, at, actor_kind, actor_id, action, target_type, target_id, space_id, detail)
         select lower(hex(randomblob(16))), ?2, 'user', ?3, 'user.status', 'user', id, null,
           '{"status":"active","cause":"share"}'
         from users where ${LAPSED_GUESTS}`,
          ).bind(id, now, user.id),
          env.DB.prepare(
            `update users set status = 'active', guest_lapsed = 0, status_changed_at = ?2
         where ${LAPSED_GUESTS}`,
          ).bind(id, now),
        ]),
    );
  } catch (e) {
    if (isUnique(e)) {
      decision?.onDispatch?.(false);
      throw nameTaken();
    }
    throw e;
  }
  // Success is the root's own change, never any folder's.
  const rootBack = (out[3]?.results as { id: string }[] | undefined)?.some(
    (r) => r.id === id,
  );
  if (!rootBack) {
    if (out[3]?.meta.changes === 0) decision?.onDispatch?.(false);
    const now2 = await readFolder(env, id);
    if (!decision && now2 && now2.deletedAt === null) return now2;
    if (now2?.parentId) {
      const p = await readFolder(env, now2.parentId);
      if (!p || p.deletedAt !== null) throw parentInTrash();
    }
    throw conflict();
  }
  await restoreIndex(env, id, now, ctx);
  return (await readFolder(env, id)) as FolderRow;
}

/** Enqueues the index job of up to RESTORE_ENQUEUE_MAX restored pages. */
async function restoreIndex(
  env: Env,
  id: string,
  now: number,
  ctx: Ctx,
): Promise<void> {
  const run = (async () => {
    // page-read-ok: system re-queues search indexing for the pages a restore brought back (ids and versions only); the restore already passed its right check
    const { results } = await env.DB.prepare(
      `select a.id, a.current_version as v from artifacts a
        where a.folder_id in (select folder_id from folder_paths where ancestor_id = ?1)
          and a.deleted_at is null and a.updated_at = ?2 and a.current_version >= 1 limit ?3`,
    )
      .bind(id, now, RESTORE_ENQUEUE_MAX)
      .all<{ id: string; v: number }>();
    for (const r of results) await enqueueIndex(env, r.id, r.v, true);
  })().catch((e) => logError("folder_restore_index_failed", e));
  if (ctx) ctx.waitUntil(run);
  else await run;
}

// ------------------------------------------------------------------ purge

/**
 * The daily purge of trashed folders, after their pages: a trashed folder
 * past the trash window with no page and no child folder left goes, with its
 * `folder` share rows and its folder_paths rows, one batch per page of
 * PURGE_FOLDER_BATCH. The guests who lose their last row to it are lapsed in
 * the same batch, set-based, so no address is inspected one by one, no
 * continuation is needed and a failed cleanup cannot outlive its rows (the
 * sockets and OAuth grants it leaves are outbox work). Leaves first, so a
 * tree empties from the bottom, one level per pass.
 *
 * Bounded by PURGE_QUERIES D1 queries per call, counted as it goes: a pass
 * that cannot finish inside what is left stops BEFORE it selects anything, and
 * the next call (tomorrow's cron) takes up where this left off. Returns the
 * number purged.
 */
export async function purgeFolders(
  env: Env,
  now: number,
  /** Queries to hold to (the nightly cron passes its slot), and a counter the caller reads after. */
  budget: { queries?: number; spent?: { n: number } } = {},
): Promise<number> {
  const cutoff = now - LIMITS.softDeleteDays * DAY;
  const cap = PURGE_QUERIES[workerPlanOf(env)];
  let left = Math.min(cap, budget.queries ?? cap);
  const spent = budget.spent ?? { n: 0 };
  let purged = 0;
  for (let pass = 0; pass < MAX_FOLDER_DEPTH; pass++) {
    if (left < PURGE_PASS_QUERIES) break;
    left -= 1;
    spent.n += 1;
    // page-read-ok: system the purge job finds leaf folders past the window (ids and spaces only); runs from cron with no caller
    const { results } = await env.DB.prepare(
      `select f.id as id, f.space_id as spaceId from folders f
        where f.deleted_at is not null and f.deleted_at < ?1
          and not exists (select 1 from artifacts a where a.folder_id = f.id and a.deleted_at is not null)
          and not exists (select 1 from artifacts a where a.folder_id = f.id and a.deleted_at is null)
          and not exists (select 1 from folders c where c.parent_id = f.id)
        limit ?2`,
    )
      .bind(cutoff, PURGE_FOLDER_BATCH)
      .all<{ id: string; spaceId: string }>();
    if (!results.length) break;
    const ids = JSON.stringify(results.map((r) => r.id));
    left -= PURGE_PASS_QUERIES - 1;
    spent.n += PURGE_PASS_QUERIES - 1;
    const out = await purgeFolderIds(env, ids, cutoff);
    purged += out;
    if (out === 0) break;
  }
  return purged;
}

async function purgeFolderIds(
  env: Env,
  ids: string,
  cutoff: number,
): Promise<number> {
  // page-read-ok: system the purge batch for leaf folders: outbox capture, guest lapse, audit and deletes in one batch; reads no words
  const stmts: D1PreparedStatement[] = [
    // Capture first: the people whose rows go (a trashed folder grants
    // nothing, so this is a superset kept for the lint's sake and for safety).
    env.DB.prepare(
      `insert into revoke_outbox (id, kind, target_id, reason, created_at)
       select lower(hex(randomblob(16))), 'user', g.id, 'folder_purge', ?3 from (
         select distinct u.id as id from share_rows sr join users u on u.email = sr.grantee_id
         where sr.resource_kind = 'folder' and sr.grantee_kind = 'email'
           and sr.resource_id in (select id from folders where ${LEAF})) g`,
    ).bind(ids, cutoff, Date.now()),
    // The guests who lose their last grant to these leaves, lapsed in the
    // same batch as their rows (never apart from it, never best effort).
    ...[LAPSE_CAPTURE, LAPSE_AUDIT, LAPSE_TOKENS, LAPSE_USERS].map((sql) =>
      env.DB.prepare(sql).bind(ids, cutoff, Date.now(), null, 1),
    ),
    // Audit next, while the rows exist: one set-based statement, a row per
    // folder that still qualifies (system actor, as audit() writes it).
    env.DB.prepare(
      `insert into audit_events (id, at, actor_kind, actor_id, action, target_type, target_id, space_id, detail)
       select lower(hex(randomblob(16))), ?3, 'system', null, 'folder.purge', 'folder', id, space_id, '{}'
       from folders where ${LEAF}`,
    ).bind(ids, cutoff, Date.now()),
    env.DB.prepare(
      `delete from share_rows where resource_kind = 'folder' and resource_id in
        (select id from folders where ${LEAF})`,
    ).bind(ids, cutoff),
    env.DB.prepare(
      `delete from folder_paths where folder_id in
        (select id from folders where ${LEAF})`,
    ).bind(ids, cutoff),
    env.DB.prepare(`delete from folders where ${LEAF}`).bind(ids, cutoff),
  ];
  // No drain per pass: purgeFolders drains once, awaited, when it is done.
  const out = await withRevokeDrain(env, undefined, () => env.DB.batch(stmts), {
    drain: false,
  });
  return out[out.length - 1]?.meta.changes ?? 0;
}

// ----------------------------------------------------------------- sealed

/**
 * The Memory folders (#1218), server only: no route and no tool calls this.
 * `parentId` is null (the owner's one Memory root, at the top of their
 * personal space) or a sealed folder of the same owner; anything else is
 * refused with `sealed_folder`. A second top-level sealed folder is refused.
 * A live sealed folder of that name already there is returned; a normal
 * folder holding the name is `folder_name_taken`, never adopted or converted.
 */
/**
 * Builds the D1 statements to insert a sealed folder, its `folder_paths` rows,
 * and its `folder.make` audit row — gated by `guard` so they can be embedded
 * directly inside an atomic `save_memory` D1 batch (#3895).
 */
export function buildSealedFolderStmts(
  env: Env,
  m: {
    id: string;
    spaceId: string;
    parentId: string | null;
    name: string;
    now: number;
    guard: { sql: string; params: unknown[] };
  },
): D1PreparedStatement[] {
  const p = m.parentId;
  const g: Frag = m.guard;
  // page-read-ok: writer atomic sealed folder insert + folder_paths inside a guarded memory batch
  const parentOk = q`(${p} is null or exists (select 1 from folders pf where pf.id = ${p}
      and pf.space_id = ${m.spaceId} and pf.deleted_at is null and pf.kind = ${SEALED_KIND}
      and pf.depth < ${MAX_FOLDER_DEPTH}))`;
  const spaceOk = q`exists (select 1 from spaces sp where sp.id = ${m.spaceId} and sp.kind = 'personal' and sp.deleted_at is null)`;
  const stmts: D1PreparedStatement[] = [
    prep(
      env,
      q`insert into folders (id, space_id, parent_id, name, kind, depth, created_by, created_at, updated_at)
        select ${m.id}, ${m.spaceId}, ${p}, ${m.name}, ${SEALED_KIND},
          coalesce((select depth from folders where id = ${p}), 0) + 1,
          ${m.spaceId}, ${m.now}, ${m.now}
        where ${spaceOk} and (${g}) and ${parentOk}`,
    ),
    prep(
      env,
      q`insert into folder_paths (folder_id, ancestor_id, distance)
        select ${m.id}, ${m.id}, 0 where exists (select 1 from folders where id = ${m.id})`,
    ),
  ];
  if (p) {
    stmts.push(
      prep(
        env,
        q`insert into folder_paths (folder_id, ancestor_id, distance)
          select ${m.id}, ancestor_id, distance + 1 from folder_paths
          where folder_id = ${p} and exists (select 1 from folders where id = ${m.id})`,
      ),
    );
  }
  stmts.push(
    audit(
      env,
      "folder.make",
      { type: "folder", id: m.id },
      userActor(m.spaceId),
      {
        spaceId: m.spaceId,
        detail: { kind: SEALED_KIND },
        when: {
          sql: "exists (select 1 from folders where id = ?)",
          args: [m.id],
        },
      },
    ),
  );
  return stmts;
}

export async function createSealedFolder(
  env: Env,
  ownerId: string,
  parentId: string | null,
  rawName: string,
  opts?: { writeGuard?: { sql: string; params: unknown[] } },
): Promise<FolderRow> {
  const name = folderName(rawName);
  const space = await env.DB.prepare(
    `select 1 from spaces where id = ? and kind = 'personal' and deleted_at is null
       and not exists (select 1 from users u where u.id = spaces.id and u.role = 'guest')`,
  )
    .bind(ownerId)
    .first();
  if (!space) throw notFound();
  let parent: FolderRow | null = null;
  if (parentId !== null) {
    parent = await readFolder(env, parentId);
    if (!parent) throw notFound();
    if (parent.spaceId !== ownerId || !isSealedKind(parent.kind))
      throw sealedRefusal("goes at the top or inside another sealed folder");
    if (parent.deletedAt !== null) throw parentInTrash();
    if (parent.depth >= MAX_FOLDER_DEPTH) throw tooDeep();
  }
  const sibling = await findSibling(env, ownerId, parentId, name);
  if (sibling) {
    if (isSealedKind(sibling.kind)) return sibling;
    throw nameTaken();
  }
  if (parentId === null) {
    // page-read-ok: writer createSealedFolder's one-Memory-folder test (a boolean) before the insert; names no page
    const root = await env.DB.prepare(
      `select 1 from folders where space_id = ? and ${sealedKindRaw("folders")}
         and parent_id is null and deleted_at is null`,
    )
      .bind(ownerId)
      .first();
    if (root) throw sealedRefusal("takes one Memory folder at the top");
  }
  const id = newId();
  const baseGuard = q`exists (select 1 from spaces sp where sp.id = ${ownerId} and sp.kind = 'personal' and sp.deleted_at is null)`;
  const fullGuard = opts?.writeGuard
    ? q`(${baseGuard} and (${opts.writeGuard}))`
    : baseGuard;
  try {
    await insertFolder(env, {
      id,
      spaceId: ownerId,
      parent,
      name,
      kind: SEALED_KIND,
      createdBy: ownerId,
      actor: userActor(ownerId),
      guard: fullGuard,
    });
  } catch (e) {
    // A racing create of the same sealed folder returns it.
    if (e instanceof ApiError && e.code === "folder_name_taken") {
      const again = await findSibling(env, ownerId, parentId, name);
      if (again && isSealedKind(again.kind)) return again;
    }
    throw e;
  }
  return (await readFolder(env, id)) as FolderRow;
}

/** The live sealed root (the one top-level Memory folder of their space), or null. */
export function sealedRoot(
  env: Env,
  spaceId: string,
): Promise<FolderRow | null> {
  // page-read-ok: not-page-data one folder row of the owner's own space (the Memory root); names nothing of a page
  return env.DB.prepare(
    `select ${COLS} from folders where space_id = ? and ${sealedKindRaw("folders")}
       and parent_id is null and deleted_at is null`,
  )
    .bind(spaceId)
    .first<FolderRow>();
}

function findSibling(
  env: Env,
  spaceId: string,
  parentId: string | null,
  name: string,
): Promise<FolderRow | null> {
  // page-read-ok: writer finds a live sibling folder by name for a make or a sealed make; names no page
  return env.DB.prepare(
    `select ${COLS} from folders where space_id = ? and coalesce(parent_id, '') = ?
       and name = ? collate nocase and deleted_at is null`,
  )
    .bind(spaceId, parentId ?? "", name)
    .first<FolderRow>();
}

/**
 * Makes a new private page in a sealed folder, with no share rows (a create
 * never adopts a page). Server only. The owner is the sealed folder's owner;
 * the insert re-checks that the folder is live, sealed and in their space.
 */
export async function createSealedPage(
  env: Env,
  owner: Member,
  folderId: string,
  input: Omit<PublishInput, "id" | "spaceId" | "visibility">,
  ctx?: Ctx,
  /** The agent that makes the page (save_memory), so the version carries it. */
  opts?: {
    agent?: AgentAttr | null;
    writeGuard?: {
      sql: string;
      params: unknown[];
      beforeCommit?: () => Promise<void>;
    };
    beforeStatements?: D1PreparedStatement[];
    afterStatements?: (args: {
      id: string;
      now: number;
      manifest: string;
      expectedNewVersion?: number;
    }) => D1PreparedStatement[];
    /** True when `beforeStatements` creates the sealed folder inside the same D1 batch. */
    pendingFolder?: boolean;
  },
): Promise<PublishResult> {
  // A guest has no Memory: the same 404 any non-member gets.
  if (isGuestRole(owner.role)) throw notFound();
  if (!opts?.pendingFolder) {
    const f = await readFolder(env, folderId);
    if (!f || f.spaceId !== owner.id) throw notFound();
    if (!isSealedKind(f.kind))
      throw sealedRefusal("page goes in a sealed folder");
    if (f.deletedAt !== null) throw parentInTrash();
  }
  const { publishNative } = await import("./version-writes.js");
  return publishNative(
    env,
    owner,
    { ...input, visibility: "private" } as PublishInput,
    opts?.agent ?? null,
    ctx,
    "create",
    {
      noCreator: true,
      sealedFolderId: folderId,
      writeGuard: opts?.writeGuard,
      beforeStatements: opts?.beforeStatements,
      pendingFolder: opts?.pendingFolder,
      afterStatements: opts?.afterStatements,
    },
  );
}

/**
 * #1499: directly trashed folders the caller may restore (`POST /folders/:id/restore`),
 * newest `deletedAt` first, cursor-paginated. Personal owner (including under a plan cap,
 * matching `authorizeFolder`) or shared-space Manager (uncapped). Excludes sealed folders,
 * subfolders taken with a trashed parent (`deleted_via = id`), and any folder that has a
 * trashed ancestor (since `restoreFolder` refuses restoring while an ancestor is trashed).
 */
export async function listTrashedFolders(
  env: Env,
  c: Caller,
  opts: { spaceId?: string; cursor?: string; limit?: number } = {},
): Promise<{ folders: TrashFolder[]; nextCursor: string | null }> {
  if (c.kind !== "user") return { folders: [], nextCursor: null };
  const { user } = c;
  const cap = capOfCaller(c);
  const on = spacesOn(env);
  const personalAllowed = cap === null || cap === "plan";
  const sharedAllowed = on && cap === null;

  let personal = personalAllowed;
  let sharedId: string | null = null;
  let allManaged = sharedAllowed;

  if (opts.spaceId !== undefined) {
    if (opts.spaceId === user.id) {
      allManaged = false;
    } else {
      personal = false;
      allManaged = false;
      if (!sharedAllowed) return { folders: [], nextCursor: null };
      sharedId = opts.spaceId;
    }
  }

  const branches: SQL[] = [];
  if (personal) {
    branches.push(
      and(eq(folders.spaceId, user.id), eq(spaces.kind, "personal")) as SQL,
    );
  }
  if (sharedId !== null) {
    branches.push(
      and(
        eq(folders.spaceId, sharedId),
        eq(spaces.kind, "shared"),
        sql`${roleRankSql(c, sql`${spaces.id}`)} = 3`,
      ) as SQL,
    );
  } else if (allManaged) {
    branches.push(
      and(
        eq(spaces.kind, "shared"),
        sql`${roleRankSql(c, sql`${spaces.id}`)} = 3`,
      ) as SQL,
    );
  }
  if (branches.length === 0) return { folders: [], nextCursor: null };

  const limit = Math.max(1, Math.min(100, opts.limit ?? 25));
  const trashMs = LIMITS.softDeleteDays * DAY;
  const cutoff = Date.now() - trashMs;
  const conds: (SQL | undefined)[] = [
    isNotNull(folders.deletedAt),
    eq(folders.deletedVia, folders.id),
    eq(folders.kind, "normal"),
    gte(folders.deletedAt, cutoff),
    // Exclude folders with any trashed ancestor (e.g. child trashed first, then parent trashed):
    // `restoreFolder` refuses restoring a folder while an ancestor is still in Trash.
    sql`not exists (select 1 from folder_paths fp join folders anc on anc.id = fp.ancestor_id where fp.folder_id = ${folders.id} and fp.distance > 0 and anc.deleted_at is not null)`,
    or(...branches),
  ];
  if (opts.cursor !== undefined) {
    const k = decodeCursor(opts.cursor);
    conds.push(
      sql`(${folders.deletedAt} < ${k.u} or (${folders.deletedAt} = ${k.u} and ${folders.id} < ${k.i}))`,
    );
  }
  // page-read-ok: system trashed folders the caller may restore (personal owner or shared-space Manager); names no page
  const rows = await pageDb(env)
    .select({
      id: folders.id,
      name: folders.name,
      spaceId: folders.spaceId,
      parentId: folders.parentId,
      deletedAt: folders.deletedAt,
      spaceKind: spaces.kind,
      spaceName: spaces.name,
    })
    .from(folders)
    .innerJoin(
      spaces,
      and(eq(spaces.id, folders.spaceId), isNull(spaces.deletedAt)),
    )
    .where(and(...conds))
    .orderBy(desc(folders.deletedAt), desc(folders.id))
    .limit(limit + 1);

  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  const nextCursor =
    rows.length > limit && last
      ? encodeCursor({ u: last.deletedAt as number, i: last.id })
      : null;

  return {
    folders: page.map((r): TrashFolder => {
      const own = r.spaceKind !== "shared";
      const deletedAt = r.deletedAt as number;
      return {
        id: r.id,
        name: r.name,
        spaceId: r.spaceId,
        parentId: r.parentId,
        deletedAt: new Date(deletedAt).toISOString(),
        purgeAt: new Date(deletedAt + trashMs).toISOString(),
        space: {
          id: r.spaceId,
          name: own ? "Personal" : r.spaceName,
          personal: own,
        },
      };
    }),
    nextCursor,
  };
}
