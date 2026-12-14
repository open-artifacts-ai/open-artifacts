// #4198: Folder-scoped search (`GET /api/v1/search?folderId=...`) — subtree
// inclusion across nested descendants, trashed subfolder exclusion, authz /
// fail-closed guarantees, and `folders.enabled` flag gating.
import { env } from "cloudflare:workers";
import {
  type Folder,
  type FolderChildren,
  type Member,
  newId,
  type Page,
  R,
  type SearchHit,
} from "@oa/shared";
import { eq } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { getDb } from "../src/db/client.js";
import { folders, spaceMembers, spaces } from "../src/db/schema.js";
import type { Env } from "../src/env.js";
import { createSealedFolder } from "../src/services/folders.js";
import { getUser } from "../src/services/users.js";
import { insertShareRow } from "./folder-fixtures.js";
import { api, errOf, login } from "./helpers.js";

const app = createApp();
const tag = newId().slice(0, 6).toLowerCase();
const word = `fsearch${tag}`.replace(/\d/g, "x");

const ON = {
  ...(env as object),
  PLAN: "paid",
  FEATURES: "spaces",
  FLAG_OVERRIDES: "folders.enabled=true",
} as Env;
const OFF = {
  ...(env as object),
  PLAN: "paid",
  FEATURES: "spaces",
  // Kill-switch: folders are GA (default on), so off must be explicit.
  FLAG_OVERRIDES: "folders.enabled=false",
} as Env;

const db = () => getDb(env);

type P = { id: string; email: string; cookie: string; m: Member };
async function person(name: string): Promise<P> {
  const email = `${name}-${tag}@x.com`;
  const { userId, cookie } = await login(email, "member");
  return {
    id: userId,
    email,
    cookie,
    m: (await getUser(env, userId)) as Member,
  };
}

const call = (
  p: P | null,
  path: string,
  init: { method?: string; body?: unknown } = {},
  e: Env = ON,
) => api(app, path, p?.cookie ?? null, init, e);
const json = async <T>(r: Response) => (await r.json()) as T;

async function mkOk(p: P, body: Record<string, unknown>): Promise<Folder> {
  const r = await call(p, R.folders, { method: "POST", body });
  expect(r.status).toBe(201);
  return json<Folder>(r);
}

async function pubOk(p: P, body: Record<string, unknown>) {
  const r = await call(p, R.artifacts, {
    method: "POST",
    body: { title: word, format: "markdown", content: `# ${word}`, ...body },
  });
  expect(r.status).toBe(201);
  return json<{ id: string }>(r);
}

let own: P;
let stranger: P;
let rowOnly: P;
let spViewer: P;
let spEditor: P;
let sharedSpaceId: string;

beforeAll(async () => {
  own = await person("fsown");
  stranger = await person("fsstranger");
  rowOnly = await person("fsrowonly");
  spViewer = await person("fsspviewer");
  spEditor = await person("fsspeditor");

  sharedSpaceId = newId();
  await db()
    .insert(spaces)
    .values({
      id: sharedSpaceId,
      kind: "shared",
      name: `fs-sp-${tag}`,
      allMembersRole: null,
      publicLinks: 1,
      createdAt: Date.now(),
    });
  for (const [p, role] of [
    [spViewer, "viewer"],
    [spEditor, "editor"],
  ] as const) {
    await db().insert(spaceMembers).values({
      spaceId: sharedSpaceId,
      userId: p.id,
      role,
      source: "manual",
      createdAt: Date.now(),
    });
  }
});

describe("folder-scoped search (#4198)", () => {
  it("matches artifacts in the folder and nested descendants while excluding outside and trashed subfolders", async () => {
    const top = await mkOk(own, { name: `Top-${tag}` });
    const child = await mkOk(own, { name: "Child", parentId: top.id });
    const grand = await mkOk(own, { name: "Grand", parentId: child.id });
    const sibling = await mkOk(own, { name: `Sibling-${tag}` });
    const trashable = await mkOk(own, { name: "Trashable", parentId: top.id });
    const orphanTrashed = await mkOk(own, {
      name: "OrphanTrashed",
      parentId: top.id,
    });
    // 3-level fixture: Root (top) -> TrashedMiddle -> LiveGrandchild (live artifact inside)
    const trashedMiddle = await mkOk(own, {
      name: "TrashedMiddle",
      parentId: top.id,
    });
    const liveGrandchild = await mkOk(own, {
      name: "LiveGrandchild",
      parentId: trashedMiddle.id,
    });

    const pRoot = (await pubOk(own, { title: `${word} root` })).id;
    const pSibling = (
      await pubOk(own, { folderId: sibling.id, title: `${word} sibling` })
    ).id;
    const pTop = (await pubOk(own, { folderId: top.id, title: `${word} top` }))
      .id;
    const pChild = (
      await pubOk(own, { folderId: child.id, title: `${word} child` })
    ).id;
    const pGrand = (
      await pubOk(own, { folderId: grand.id, title: `${word} grand` })
    ).id;
    const pTrashable = (
      await pubOk(own, { folderId: trashable.id, title: `${word} trashable` })
    ).id;
    const pOrphan = (
      await pubOk(own, {
        folderId: orphanTrashed.id,
        title: `${word} orphan`,
      })
    ).id;
    const pLiveGrandchild = (
      await pubOk(own, {
        folderId: liveGrandchild.id,
        title: `${word} livegrandchild`,
      })
    ).id;

    // Trash `trashable` normally (marks folder + artifact deleted).
    expect(
      (await call(own, R.trashFolder(trashable.id), { method: "POST" })).status,
    ).toBe(200);
    // Searching a trashed folder directly fails closed with 404.
    expect(
      (await call(own, `${R.search}?q=${word}&folderId=${trashable.id}`))
        .status,
    ).toBe(404);

    // Defense-in-depth: even if a folder row is trashed while an artifact row or
    // nested grandchild folder remains live, folderSubtreeSql must exclude both.
    await db()
      .update(folders)
      .set({ deletedAt: Date.now() })
      .where(eq(folders.id, orphanTrashed.id));
    await db()
      .update(folders)
      .set({ deletedAt: Date.now() })
      .where(eq(folders.id, trashedMiddle.id));

    const scoped = await json<Page<SearchHit>>(
      await call(own, `${R.search}?q=${word}&folderId=${top.id}`),
    );
    const scopedIds = scoped.items.map((a) => a.id).sort();
    expect(scopedIds).toEqual([pTop, pChild, pGrand].sort());
    expect(scoped.items.find((a) => a.id === pTop)?.folder?.id).toBe(top.id);
    expect(scoped.items.find((a) => a.id === pChild)?.folder?.id).toBe(
      child.id,
    );
    expect(scoped.items.find((a) => a.id === pGrand)?.folder?.id).toBe(
      grand.id,
    );
    expect(scopedIds).not.toContain(pRoot);
    expect(scopedIds).not.toContain(pSibling);
    expect(scopedIds).not.toContain(pTrashable);
    expect(scopedIds).not.toContain(pOrphan);
    expect(scopedIds).not.toContain(pLiveGrandchild);

    // Searching directly under LiveGrandchild (whose ancestor TrashedMiddle is trashed)
    // must also exclude the live grandchild artifact.
    const underTrashedAncRes = await call(
      own,
      `${R.search}?q=${word}&folderId=${liveGrandchild.id}`,
    );
    if (underTrashedAncRes.status === 200) {
      const body = await json<Page<SearchHit>>(underTrashedAncRes);
      expect(body.items.map((a) => a.id)).not.toContain(pLiveGrandchild);
    } else {
      expect(underTrashedAncRes.status).toBe(404);
    }

    // GET /api/v1/artifacts?folderId=... WITHOUT `q` keeps direct children only (no descendants).
    const directChildren = await json<FolderChildren>(
      await call(own, `${R.artifacts}?folderId=${top.id}`),
    );
    expect(directChildren.folders.map((f) => f.id)).toContain(child.id);
    expect(directChildren.items.map((a) => a.id)).toEqual([pTop]);

    // GET /api/v1/artifacts?folderId=...&q=... WITH non-empty `q` runs subtree search
    // matching GET /api/v1/search?folderId=...&q=... (including descendants, excluding trashed ancestors).
    const artifactsSubtreeRes = await call(
      own,
      `${R.artifacts}?folderId=${top.id}&q=${word}`,
    );
    expect(artifactsSubtreeRes.status).toBe(200);
    const artifactsSubtree = await json<Page<SearchHit>>(artifactsSubtreeRes);
    const artifactsSubtreeIds = artifactsSubtree.items.map((a) => a.id).sort();
    expect(artifactsSubtreeIds).toEqual([pTop, pChild, pGrand].sort());
    expect(
      artifactsSubtree.items.find((a) => a.id === pChild)?.folder?.id,
    ).toBe(child.id);
    expect(artifactsSubtreeIds).not.toContain(pRoot);
    expect(artifactsSubtreeIds).not.toContain(pSibling);
    expect(artifactsSubtreeIds).not.toContain(pTrashable);
    expect(artifactsSubtreeIds).not.toContain(pOrphan);
    expect(artifactsSubtreeIds).not.toContain(pLiveGrandchild);

    // Subtree search rooted at `child` only includes `child` + `grand` (not `top`).
    const childScoped = await json<Page<SearchHit>>(
      await call(own, `${R.search}?q=${word}&folderId=${child.id}`),
    );
    expect(childScoped.items.map((a) => a.id).sort()).toEqual(
      [pChild, pGrand].sort(),
    );

    // Restoring `trashable` brings its artifact back into `top` search results.
    expect(
      (await call(own, R.restoreFolder(trashable.id), { method: "POST" }))
        .status,
    ).toBe(200);
    const afterRestore = await json<Page<SearchHit>>(
      await call(own, `${R.search}?q=${word}&folderId=${top.id}`),
    );
    expect(afterRestore.items.map((a) => a.id).sort()).toEqual(
      [pTop, pChild, pGrand, pTrashable].sort(),
    );

    // Unscoped search finds root and sibling items as well.
    const unscoped = await json<Page<SearchHit>>(
      await call(own, `${R.search}?q=${word}`),
    );
    const unscopedIds = unscoped.items.map((a) => a.id);
    expect(unscopedIds).toContain(pRoot);
    expect(unscopedIds).toContain(pSibling);
    expect(unscopedIds).toContain(pGrand);
  });

  it("enforces authz and fails closed on unauthorized, nonexistent, sealed, and flag-off requests", async () => {
    const sharedTop = await mkOk(spEditor, {
      name: `TeamTop-${tag}`,
      spaceId: sharedSpaceId,
    });
    const sharedSub = await mkOk(spEditor, {
      name: "TeamSub",
      parentId: sharedTop.id,
    });
    const teamWord = `teamhit${tag}`.replace(/\d/g, "z");
    const pTeam = (
      await pubOk(spEditor, { folderId: sharedSub.id, title: teamWord })
    ).id;
    const pPersonalOutside = (await pubOk(own, { title: teamWord })).id;

    // Shared space Viewer can search inside the shared folder subtree.
    const viewerRes = await call(
      spViewer,
      `${R.search}?q=${teamWord}&folderId=${sharedTop.id}`,
    );
    expect(viewerRes.status).toBe(200);
    expect(
      (await json<Page<SearchHit>>(viewerRes)).items.map((a) => a.id),
    ).toEqual([pTeam]);

    // Stranger gets uniform 404 for both real shared folder and nonexistent folder.
    const missingId = newId();
    const realDenied = await call(
      stranger,
      `${R.search}?q=${teamWord}&folderId=${sharedTop.id}`,
    );
    const missingDenied = await call(
      stranger,
      `${R.search}?q=${teamWord}&folderId=${missingId}`,
    );
    expect(realDenied.status).toBe(404);
    expect(missingDenied.status).toBe(404);
    expect(await errOf(realDenied)).toEqual(await errOf(missingDenied));

    // Row-only grantee can search inside granted folder subtree without seeing outside pages.
    await insertShareRow({
      resourceId: sharedTop.id,
      granteeId: rowOnly.email,
      role: "viewer",
      createdBy: spEditor.id,
    });
    const granteeRes = await call(
      rowOnly,
      `${R.search}?q=${teamWord}&folderId=${sharedTop.id}`,
    );
    expect(granteeRes.status).toBe(200);
    const granteeIds = (await json<Page<SearchHit>>(granteeRes)).items.map(
      (a) => a.id,
    );
    expect(granteeIds).toEqual([pTeam]);
    expect(granteeIds).not.toContain(pPersonalOutside);

    // Sealed folder fails closed with 404 to non-owner.
    const sealed = await createSealedFolder(env, own.id, null, `Sealed-${tag}`);
    expect(
      (await call(stranger, `${R.search}?q=${word}&folderId=${sealed.id}`))
        .status,
    ).toBe(404);

    // Flag off (`folders.enabled=false`) fails closed with 404 on folderId search,
    // while unscoped search still returns 200.
    const flagOffScoped = await call(
      spViewer,
      `${R.search}?q=${teamWord}&folderId=${sharedTop.id}`,
      {},
      OFF,
    );
    expect(flagOffScoped.status).toBe(404);
    const flagOffArtifactsScoped = await call(
      spViewer,
      `${R.artifacts}?folderId=${sharedTop.id}&q=${teamWord}`,
      {},
      OFF,
    );
    expect(flagOffArtifactsScoped.status).toBe(404);
    // Authz parity on GET /api/v1/artifacts?folderId=...&q=...
    expect(
      (
        await call(
          stranger,
          `${R.artifacts}?folderId=${sharedTop.id}&q=${teamWord}`,
        )
      ).status,
    ).toBe(404);
    const artifactsViewerRes = await call(
      spViewer,
      `${R.artifacts}?folderId=${sharedTop.id}&q=${teamWord}`,
    );
    expect(artifactsViewerRes.status).toBe(200);
    expect(
      (await json<Page<SearchHit>>(artifactsViewerRes)).items.map((a) => a.id),
    ).toEqual([pTeam]);
    const flagOffUnscoped = await call(
      spViewer,
      `${R.search}?q=${teamWord}`,
      {},
      OFF,
    );
    expect(flagOffUnscoped.status).toBe(200);
    const flagOffHits = await json<Page<SearchHit>>(flagOffUnscoped);
    expect(
      flagOffHits.items.find((a) => a.id === pTeam)?.folder,
    ).toBeUndefined();
  });
});
