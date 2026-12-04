import { env } from "cloudflare:workers";
import { newId } from "@oa/shared";
import { eq } from "drizzle-orm";
import { getDb } from "../src/db/client.js";
import {
  artifacts,
  folderPaths,
  folders,
  shareRows,
  shares,
} from "../src/db/schema.js";

// #1499 slice 1, stage B: no folder service exists yet, so the access tests
// write folders and share rows directly. insertFolder keeps folder_paths
// consistent (the closure of parent_id, distances included, and depth).

export type FolderSeed = {
  id?: string;
  spaceId: string;
  parentId?: string | null;
  name?: string;
  kind?: "normal" | "sealed";
  createdBy: string;
  deletedAt?: number | null;
};

/** Inserts a folder and its closure rows; returns its id. */
export async function insertFolder(f: FolderSeed): Promise<string> {
  const db = getDb(env);
  const id = f.id ?? newId();
  const parent = f.parentId
    ? (
        await db
          .select({ depth: folders.depth })
          .from(folders)
          .where(eq(folders.id, f.parentId))
      )[0]
    : undefined;
  if (f.parentId && !parent) throw new Error(`no parent folder ${f.parentId}`);
  const now = Date.now();
  await db.insert(folders).values({
    id,
    spaceId: f.spaceId,
    parentId: f.parentId ?? null,
    name: f.name ?? `folder-${id}`,
    kind: f.kind ?? "normal",
    depth: (parent?.depth ?? 0) + 1,
    createdBy: f.createdBy,
    createdAt: now,
    updatedAt: now,
    deletedAt: f.deletedAt ?? null,
  });
  await db
    .insert(folderPaths)
    .values({ folderId: id, ancestorId: id, distance: 0 });
  if (f.parentId) {
    const above = await db
      .select()
      .from(folderPaths)
      .where(eq(folderPaths.folderId, f.parentId));
    for (const a of above)
      await db.insert(folderPaths).values({
        folderId: id,
        ancestorId: a.ancestorId,
        distance: a.distance + 1,
      });
  }
  return id;
}

/** Inserts one share row (an email grantee on a folder unless told otherwise). */
export async function insertShareRow(r: {
  resourceId: string;
  granteeId: string;
  role: "viewer" | "commenter" | "editor";
  createdBy: string;
  resourceKind?: "folder" | "artifact";
  granteeKind?: "email" | "group" | "remote";
}): Promise<string> {
  const id = newId();
  await getDb(env)
    .insert(shareRows)
    .values({
      id,
      resourceKind: r.resourceKind ?? "folder",
      resourceId: r.resourceId,
      granteeKind: r.granteeKind ?? "email",
      granteeId: r.granteeId,
      role: r.role,
      createdBy: r.createdBy,
      createdAt: Date.now(),
    });
  return id;
}

/** The invariant a folder write must keep: folder_paths is the closure of parent_id, depth matches. */
export async function closureProblems(): Promise<string[]> {
  const { results: fs } = await env.DB.prepare(
    "select id, parent_id as parentId, depth from folders",
  ).all<{ id: string; parentId: string | null; depth: number }>();
  const { results: ps } = await env.DB.prepare(
    "select folder_id as f, ancestor_id as a, distance as d from folder_paths",
  ).all<{ f: string; a: string; d: number }>();
  const byId = new Map(fs.map((f) => [f.id, f]));
  const want = new Set<string>();
  const problems: string[] = [];
  for (const f of fs) {
    let cur: string | null = f.id;
    let d = 0;
    while (cur) {
      want.add(`${f.id}|${cur}|${d}`);
      cur = byId.get(cur)?.parentId ?? null;
      d++;
    }
    if (f.depth !== d) problems.push(`depth of ${f.id}: ${f.depth} not ${d}`);
  }
  const have = new Set(ps.map((p) => `${p.f}|${p.a}|${p.d}`));
  for (const w of want) if (!have.has(w)) problems.push(`missing ${w}`);
  for (const h of have) if (!want.has(h)) problems.push(`extra ${h}`);
  return problems;
}

/**
 * The inconsistent Memory data every sealed-reader test uses (#1499): no
 * writer makes these states (a sealed folder takes no row, a sealed page no
 * share or visibility), so a stray one must open Memory to nobody but the
 * owner. One fixture for the point read, the inbox, the library, search and
 * the guest rules.
 */
export async function strayOnSealed(s: {
  sealedId: string;
  pageId: string;
  ownerId: string;
  folderEditor: string;
  folderViewer: string;
  pageEditor: string;
}): Promise<void> {
  const db = getDb(env);
  for (const [granteeId, role] of [
    [s.folderEditor, "editor"],
    [s.folderViewer, "viewer"],
  ] as const)
    await insertShareRow({
      resourceId: s.sealedId,
      granteeId,
      role,
      createdBy: s.ownerId,
    });
  await db.insert(shares).values({
    artifactId: s.pageId,
    email: s.pageEditor,
    role: "editor",
    canComment: 0,
    createdBy: s.ownerId,
    createdAt: Date.now(),
  });
  await db
    .update(artifacts)
    .set({ visibility: "public" })
    .where(eq(artifacts.id, s.pageId));
}
