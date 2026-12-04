import {
  LIMITS,
  type Member,
  newId,
  type PublishInput,
  type PublishResult,
  stripNameControls,
} from "@oa/shared";
import {
  type Caller,
  callerOf,
  capOfCaller,
  RANK_ROLE,
  roleRankQuery,
} from "../auth/authz.js";
import { type FolderAccess, folderLevel } from "../auth/folders.js";
import { orgCan } from "../auth/policy.js";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import { logError } from "../log.js";
import { withRevokeDrain } from "../runtime/revoke-outbox.js";
import { enqueueIndex, publish, purgeNow } from "./artifacts.js";
import { invalidateAskSlotsCacheAll } from "./ask-slots-cache.js";
import { type AuditActor, audit, userActor } from "./audit.js";
import { seedSearchWhereSql } from "./search.js";
import { spacesOn } from "./spaces.js";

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
/** Trashed folders one purge run removes. */
export const PURGE_FOLDER_BATCH = 100;

const DAY = 86_400_000;

export type FolderRow = {
  id: string;
  spaceId: string;
  parentId: string | null;
  name: string;
  kind: "normal" | "sealed";
  depth: number;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
  deletedAt: number | null;
  deletedVia: string | null;
};

const COLS = `id, space_id as spaceId, parent_id as parentId, name, kind, depth,
  created_by as createdBy, created_at as createdAt, updated_at as updatedAt,
  deleted_at as deletedAt, deleted_via as deletedVia`;

async function readFolder(env: Env, id: string): Promise<FolderRow | null> {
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
const prep = (env: Env, f: Frag): D1PreparedStatement =>
  env.DB.prepare(f.sql).bind(...f.params);

/**
 * The caller's right in `spaceId`, as SQL: the owner of that personal space,
 * or a shared space role of at least `need` (2 editor, 3 manager), from the
 * same rank the page writes use (`roleRankQuery`, so `allMembersRole` counts).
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
  return q`((exists (select 1 from spaces sp where sp.id = ${spaceId} and sp.kind = 'personal' and sp.deleted_at is null) and ${spaceId} = ${userId})
    or (exists (select 1 from spaces sp where sp.id = ${spaceId} and sp.kind = 'shared' and sp.deleted_at is null) and ${rank} >= ${need}))`;
}

/** The pages (live ones) under folder `f`, as a FROM and WHERE tail. */
const subtreePages = (f: string, space: string): Frag =>
  q`from folder_paths fp join artifacts a on a.folder_id = fp.folder_id and a.deleted_at is null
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
  const access = await folderLevel(env, who, folderId, {
    allowDeleted: true,
  });
  if (!access) throw notFound();
  if (!access.personal && !spacesOn(env)) throw notFound();
  // A trashed folder is the trash's: only restore (and its purge) touch it.
  if (access.folder.deletedAt !== null && action !== "restore")
    throw notFound();
  await requireRight(env, who, user, access.folder.spaceId, NEED[action], true);
  if (access.folder.kind === "sealed")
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
    // owner's own page edit; guests and restricted members are capped.
    if (cap !== null && cap !== "plan") throw ownerOnly();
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
    if (input.spaceId !== undefined && input.spaceId !== parent.spaceId)
      throw new ApiError("bad_request", "That folder is in another space", {
        path: "spaceId",
        reason: "folder_space_mismatch",
      });
    spaceId = parent.spaceId;
  }
  await requireRight(env, who, user, spaceId, 2, parent !== null);
  if (parent) {
    if (parent.kind === "sealed") throw sealedRefusal("takes nothing in");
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
  kind: "normal" | "sealed";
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
  const parentOk = q`(${p} is null or exists (select 1 from folders pf where pf.id = ${p}
      and pf.space_id = ${m.spaceId} and pf.deleted_at is null and pf.kind = ${m.kind}
      and pf.depth < ${MAX_FOLDER_DEPTH}))`;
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
  if (p)
    stmts.push(
      prep(
        env,
        q`insert into folder_paths (folder_id, ancestor_id, distance)
          select ${m.id}, ancestor_id, distance + 1 from folder_paths
          where folder_id = ${p} and exists (select 1 from folders where id = ${m.id})`,
      ),
    );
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

/** Which unique index refused, as the error it means. */
async function uniqueRefusal(env: Env, m: Insert, e: unknown): Promise<Error> {
  if (/folders_sealed_root/.test(String((e as Error)?.message)))
    return sealedRefusal("takes one Memory folder at the top");
  return nameTaken();
}

// ----------------------------------------------------------------- rename

/** Renames a folder (the right of a make). 409 `folder_name_taken`. */
export async function renameFolder(
  env: Env,
  user: Member,
  id: string,
  rawName: string,
): Promise<FolderRow> {
  const name = folderName(rawName);
  const { who, folder } = await authorizeFolder(env, user, id, "rename");
  if (folder.name === name) return folder;
  const now = Date.now();
  let out: D1Result[];
  try {
    out = await env.DB.batch([
      prep(
        env,
        q`update folders set name = ${name}, updated_at = ${now}
          where id = ${id} and deleted_at is null and kind = 'normal'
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
 * Trashes a folder with everything live inside it: ONE D1 batch of six
 * statements whatever its size (outbox, search rows, follows, pages, folders,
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
): Promise<{ pages: number }> {
  const { who, folder } = await authorizeFolder(env, user, id, "trash");
  const S = folder.spaceId;
  const T = Date.now();
  const right = rightFrag(env, who, user.id, S, 3);
  const live = q`exists (select 1 from folders g where g.id = ${id} and g.space_id = ${S}
    and g.deleted_at is null and g.kind = 'normal' and ${right})`;
  const pages = subtreePages(id, S);
  const stmts = [
    // Capture first: every live page below, as artifact entries.
    prep(
      env,
      q`insert into revoke_outbox (id, kind, target_id, reason, created_at)
        select lower(hex(randomblob(16))), 'artifact', a.id, 'folder_trash', ${T}
        ${pages} and ${live}`,
    ),
    prep(
      env,
      q`delete from artifact_search where rowid in (select a.rowid ${pages} and ${live})`,
    ),
    prep(
      env,
      q`delete from follows where artifact_id in (select a.id ${pages} and ${live})`,
    ),
    prep(
      env,
      q`update artifacts set deleted_at = ${T}, deleted_via = ${id}, purge_attempts = 0, purge_after = null
        where id in (select a.id ${pages} and ${live})`,
    ),
    // The folders: F and every live folder below it. Live ones only: a
    // folder trashed earlier keeps its own deleted_at and deleted_via.
    prep(
      env,
      q`update folders set deleted_at = ${T}, deleted_via = ${id}, updated_at = ${T}
        where id in (select folder_id from folder_paths where ancestor_id = ${id})
          and space_id = ${S} and deleted_at is null and ${right}`,
    ),
    audit(env, "folder.trash", { type: "folder", id }, userActor(user.id), {
      spaceId: S,
      detailSql: {
        sql: "json_object('pages', (select count(*) from artifacts where deleted_via = ? and deleted_at = ?))",
        args: [id, T],
      },
      when: { sql: "changes() > 0", args: [] },
    }),
  ];
  const out = await withRevokeDrain(env, ctx, () => env.DB.batch(stmts));
  if (!out[4]?.meta.changes) {
    const now2 = await readFolder(env, id);
    if (!now2 || now2.deletedAt !== null) throw notFound();
    throw conflict();
  }
  invalidateAskSlotsCacheAll();
  return { pages: out[3]?.meta.changes ?? 0 };
}

// ---------------------------------------------------------------- restore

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
): Promise<FolderRow> {
  const { who, folder } = await authorizeFolder(env, user, id, "restore");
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
  const taken = await env.DB.prepare(
    `select 1 from folders where space_id = ? and coalesce(parent_id, '') = ?
       and name = ? collate nocase and deleted_at is null`,
  )
    .bind(S, folder.parentId ?? "", folder.name)
    .first();
  if (taken) throw nameTaken();
  const now = Date.now();
  const right = rightFrag(env, who, user.id, S, 3);
  const eligible = q`exists (select 1 from folders g where g.id = ${id} and g.space_id = ${S}
    and g.deleted_at = ${T} and g.deleted_via = ${id} and ${T} >= ${cutoff}
    and (g.parent_id is null or exists (select 1 from folders p where p.id = g.parent_id and p.deleted_at is null))
    and ${right})`;
  const tree = q`select folder_id from folder_paths where ancestor_id = ${id}`;
  const mine = q`a.folder_id in (${tree}) and a.space_id = ${S} and a.deleted_at is null and a.updated_at = ${now}`;
  let out: D1Result[];
  try {
    out = await env.DB.batch([
      prep(
        env,
        q`update artifacts set deleted_at = null, deleted_via = null, updated_at = ${now}
          where deleted_via = ${id} and deleted_at = ${T} and space_id = ${S} and ${eligible}`,
      ),
      prep(
        env,
        q`update versions set text_indexed = 0, index_failed = 0
          where (artifact_id, version) in (select a.id, a.current_version from artifacts a where ${mine})`,
      ),
      env.DB.prepare(seedSearchWhereSql(mine.sql)).bind(...mine.params),
      prep(
        env,
        q`update folders set deleted_at = null, deleted_via = null, updated_at = ${now}
          where deleted_via = ${id} and deleted_at = ${T} and space_id = ${S}
            and (id <> ${id} or parent_id is null
              or exists (select 1 from folders p where p.id = folders.parent_id and p.deleted_at is null))
            and ${right}`,
      ),
      audit(env, "folder.restore", { type: "folder", id }, userActor(user.id), {
        spaceId: S,
        detailSql: {
          sql: "json_object('pages', (select count(*) from artifacts a where a.folder_id in (select folder_id from folder_paths where ancestor_id = ?) and a.updated_at = ? and a.deleted_at is null))",
          args: [id, now],
        },
        when: { sql: "changes() > 0", args: [] },
      }),
    ]);
  } catch (e) {
    if (isUnique(e)) throw nameTaken();
    throw e;
  }
  if (!out[3]?.meta.changes) {
    const now2 = await readFolder(env, id);
    if (now2 && now2.deletedAt === null) return now2;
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
 * PURGE_FOLDER_BATCH. Leaves first, so a tree empties from the bottom in at
 * most MAX_FOLDER_DEPTH passes. Returns the number purged.
 */
export async function purgeFolders(env: Env, now: number): Promise<number> {
  const cutoff = now - LIMITS.softDeleteDays * DAY;
  let purged = 0;
  for (let pass = 0; pass < MAX_FOLDER_DEPTH; pass++) {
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
    const out = await purgeFolderIds(env, results, cutoff);
    purged += out;
    if (out === 0) break;
  }
  return purged;
}

/** The rows of the named folders that still qualify (a leaf, trashed past `cutoff`). */
const LEAF = `id in (select value from json_each(?1)) and deleted_at is not null and deleted_at < ?2
  and not exists (select 1 from artifacts a where a.folder_id = folders.id and a.deleted_at is not null)
  and not exists (select 1 from artifacts a where a.folder_id = folders.id and a.deleted_at is null)
  and not exists (select 1 from folders c where c.parent_id = folders.id)`;

async function purgeFolderIds(
  env: Env,
  rows: { id: string; spaceId: string }[],
  cutoff: number,
): Promise<number> {
  const ids = JSON.stringify(rows.map((r) => r.id));
  const sys: AuditActor = { kind: "system", id: null };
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
    // Audit next, while the rows exist; each only when its folder still qualifies.
    ...rows.map((r) =>
      audit(env, "folder.purge", { type: "folder", id: r.id }, sys, {
        spaceId: r.spaceId,
        when: {
          sql: "exists (select 1 from folders where id = ? and deleted_at is not null and deleted_at < ?)",
          args: [r.id, cutoff],
        },
      }),
    ),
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
  const out = await withRevokeDrain(env, undefined, () => env.DB.batch(stmts));
  return out[out.length - 1]?.meta.changes ?? 0;
}

/**
 * Member erase (#1204, contract "The sealed folder"): deletes the person's
 * sealed folders and every page in them, trash included, by the purge that
 * empties the trash, before erase's nothing-left check. Returns the number
 * of pages purged. A page that cannot be purged stays, and the check refuses.
 */
export async function purgeSealedOf(env: Env, userId: string): Promise<number> {
  const { results: pages } = await env.DB.prepare(
    `select a.id from artifacts a join folders f on f.id = a.folder_id
      where f.kind = 'sealed' and f.space_id = ?1 limit 5000`,
  )
    .bind(userId)
    .all<{ id: string }>();
  let n = 0;
  for (const p of pages) if (await purgeNow(env, p.id)) n++;
  // Folders, deepest first, so no child outlives its parent.
  const { results: fs } = await env.DB.prepare(
    `select id from folders where kind = 'sealed' and space_id = ?1 order by depth desc`,
  )
    .bind(userId)
    .all<{ id: string }>();
  for (const f of fs)
    await withRevokeDrain(env, undefined, () =>
      env.DB.batch([
        env.DB.prepare(
          `insert into revoke_outbox (id, kind, target_id, reason, created_at)
         select lower(hex(randomblob(16))), 'user', u.id, 'folder_purge', ?2
         from share_rows sr join users u on u.email = sr.grantee_id
         where sr.resource_kind = 'folder' and sr.resource_id = ?1 and sr.grantee_kind = 'email'`,
        ).bind(f.id, Date.now()),
        env.DB.prepare(
          `delete from share_rows where resource_kind = 'folder' and resource_id = ?1
          and not exists (select 1 from artifacts where folder_id = ?1)`,
        ).bind(f.id),
        env.DB.prepare(
          `delete from folder_paths where folder_id = ?1
          and not exists (select 1 from artifacts where folder_id = ?1)
          and not exists (select 1 from folders where parent_id = ?1)`,
        ).bind(f.id),
        env.DB.prepare(
          `delete from folders where id = ?1
          and not exists (select 1 from artifacts where folder_id = ?1)
          and not exists (select 1 from folders where parent_id = ?1)`,
        ).bind(f.id),
      ]),
    );
  return n;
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
export async function createSealedFolder(
  env: Env,
  ownerId: string,
  parentId: string | null,
  rawName: string,
): Promise<FolderRow> {
  const name = folderName(rawName);
  const space = await env.DB.prepare(
    "select 1 from spaces where id = ? and kind = 'personal' and deleted_at is null",
  )
    .bind(ownerId)
    .first();
  if (!space) throw notFound();
  let parent: FolderRow | null = null;
  if (parentId !== null) {
    parent = await readFolder(env, parentId);
    if (!parent) throw notFound();
    if (parent.spaceId !== ownerId || parent.kind !== "sealed")
      throw sealedRefusal("goes at the top or inside another sealed folder");
    if (parent.deletedAt !== null) throw parentInTrash();
    if (parent.depth >= MAX_FOLDER_DEPTH) throw tooDeep();
  }
  const sibling = await findSibling(env, ownerId, parentId, name);
  if (sibling) {
    if (sibling.kind === "sealed") return sibling;
    throw nameTaken();
  }
  if (parentId === null) {
    const root = await env.DB.prepare(
      `select 1 from folders where space_id = ? and kind = 'sealed'
         and parent_id is null and deleted_at is null`,
    )
      .bind(ownerId)
      .first();
    if (root) throw sealedRefusal("takes one Memory folder at the top");
  }
  const id = newId();
  try {
    await insertFolder(env, {
      id,
      spaceId: ownerId,
      parent,
      name,
      kind: "sealed",
      createdBy: ownerId,
      actor: userActor(ownerId),
      guard: q`exists (select 1 from spaces sp where sp.id = ${ownerId} and sp.kind = 'personal' and sp.deleted_at is null)`,
    });
  } catch (e) {
    // A racing create of the same sealed folder returns it.
    if (e instanceof ApiError && e.code === "folder_name_taken") {
      const again = await findSibling(env, ownerId, parentId, name);
      if (again?.kind === "sealed") return again;
    }
    throw e;
  }
  return (await readFolder(env, id)) as FolderRow;
}

function findSibling(
  env: Env,
  spaceId: string,
  parentId: string | null,
  name: string,
): Promise<FolderRow | null> {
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
): Promise<PublishResult> {
  const f = await readFolder(env, folderId);
  if (!f || f.spaceId !== owner.id) throw notFound();
  if (f.kind !== "sealed") throw sealedRefusal("page goes in a sealed folder");
  if (f.deletedAt !== null) throw parentInTrash();
  return publish(
    env,
    owner,
    { ...input, visibility: "private" } as PublishInput,
    null,
    ctx,
    "create",
    { noCreator: true, sealedFolderId: folderId },
  );
}
