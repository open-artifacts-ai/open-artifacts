// #1499 Slice 1 PR 4: Same-space folder move & page-into-folder move
// (preview & confirmation, closure integrity, depth cap, cycle prevention,
// cross-space refusal, sealed rejection, revocation outbox, authz).
import { env } from "cloudflare:workers";
import {
  type AccessChangePreview,
  type ArtifactSummary,
  type Folder,
  newId,
  R,
} from "@oa/shared";
import { beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { withCred } from "../src/auth/cred.js";
import { createPat } from "../src/auth/pat.js";
import type { Env } from "../src/env.js";
import {
  moveArtifactFolder,
  moveFolder,
  widenBounds,
} from "../src/page-reads/index.js";
import { requestDrainer } from "../src/runtime/revoke-outbox.js";
import {
  createSealedFolder,
  createSealedPage,
  MAX_FOLDER_DEPTH,
} from "../src/services/folders.js";
import { getUser } from "../src/services/users.js";
import { api, errOf, login } from "./helpers.js";
import { APP, callWorker, MCP_URL, oauthToken } from "./mcp-helpers.js";

const app = createApp();
const ON = {
  ...(env as object),
  FLAG_OVERRIDES: "folders.enabled=true",
  FEATURES: "spaces",
} as Env;

const tag = newId().slice(0, 6).toLowerCase();
let ownerCookie: string;
let ownerId: string;
let ownerPat: string;
let editorCookie: string;
let editorId: string;
let viewerCookie: string;
let viewerId: string;
let viewerEmail: string;
let granteeCookie: string;
let granteeId: string;
let granteeEmail: string;
let spaceId: string;

async function makeFolderApi(
  cookie: string,
  body: { name: string; parentId?: string; spaceId?: string },
) {
  const r = await api(app, R.folders, cookie, { method: "POST", body }, ON);
  expect(r.status).toBe(201);
  return (await r.json()) as Folder;
}

async function makePage(
  cookie: string,
  title: string,
  folderId?: string,
  spaceIdArg?: string,
) {
  const r = await api(
    app,
    R.artifacts,
    cookie,
    {
      method: "POST",
      body: {
        title,
        format: "markdown",
        content: `# ${title}`,
        ...(folderId ? { folderId } : {}),
        ...(spaceIdArg ? { spaceId: spaceIdArg } : {}),
      },
    },
    ON,
  );
  expect(r.status).toBe(201);
  return (await r.json()) as { id: string };
}

async function shareFolder(
  cookie: string,
  folderId: string,
  email: string,
  role: "viewer" | "commenter" | "editor",
) {
  const p = await api(
    app,
    R.folderShares(folderId),
    cookie,
    { method: "PUT", body: { email, role } },
    ON,
  );
  expect(p.status).toBe(200);
  const { confirmToken } = (await p.json()) as AccessChangePreview;
  const c = await api(
    app,
    R.folderShares(folderId),
    cookie,
    { method: "PUT", body: { email, role, confirmToken } },
    ON,
  );
  expect(c.status).toBe(200);
}

async function moveFolderConfirmed(
  cookie: string,
  folderId: string,
  parentId: string | null,
): Promise<{ preview: AccessChangePreview; folder: Folder }> {
  const p = await api(
    app,
    R.moveFolder(folderId),
    cookie,
    { method: "POST", body: { parentId } },
    ON,
  );
  expect(p.status).toBe(200);
  const preview = (await p.json()) as AccessChangePreview;
  expect(preview.preview).toBe(true);
  expect(preview.confirmToken).toBeTruthy();

  const c = await api(
    app,
    R.moveFolder(folderId),
    cookie,
    { method: "POST", body: { parentId, confirmToken: preview.confirmToken } },
    ON,
  );
  expect(c.status).toBe(200);
  const folder = (await c.json()) as Folder;
  return { preview, folder };
}

async function movePageConfirmed(
  cookie: string,
  artifactId: string,
  folderId: string | null,
): Promise<{ preview: AccessChangePreview; page: ArtifactSummary }> {
  const p = await api(
    app,
    R.moveArtifactFolder(artifactId),
    cookie,
    { method: "POST", body: { folderId } },
    ON,
  );
  expect(p.status).toBe(200);
  const preview = (await p.json()) as AccessChangePreview;
  expect(preview.preview).toBe(true);
  expect(preview.confirmToken).toBeTruthy();

  const c = await api(
    app,
    R.moveArtifactFolder(artifactId),
    cookie,
    { method: "POST", body: { folderId, confirmToken: preview.confirmToken } },
    ON,
  );
  expect(c.status).toBe(200);
  const page = (await c.json()) as ArtifactSummary;
  return { preview, page };
}

/**
 * Verifies invariant 4: `folder_paths` equals the exact closure of `parent_id`
 * (distances included) and `folders.depth` matches for every folder in `space`.
 */
async function assertClosureIntegrity(space: string) {
  const { results: allFolders } = await env.DB.prepare(
    "select id, parent_id as parentId, depth from folders where space_id = ?",
  )
    .bind(space)
    .all<{ id: string; parentId: string | null; depth: number }>();

  const byId = new Map(allFolders.map((f) => [f.id, f]));
  const expected = new Set<string>();
  for (const f of allFolders) {
    let cur: string | null = f.id;
    let dist = 0;
    while (cur !== null) {
      expected.add(`${f.id}|${cur}|${dist}`);
      cur = byId.get(cur)?.parentId ?? null;
      dist++;
    }
    expect(f.depth, `depth of ${f.id}`).toBe(dist);
  }

  const { results: actualRows } = await env.DB.prepare(
    `select fp.folder_id as f, fp.ancestor_id as a, fp.distance as d
     from folder_paths fp join folders fl on fl.id = fp.folder_id
     where fl.space_id = ?`,
  )
    .bind(space)
    .all<{ f: string; a: string; d: number }>();

  const actual = new Set(actualRows.map((r) => `${r.f}|${r.a}|${r.d}`));
  expect(actual).toEqual(expected);
}

beforeAll(async () => {
  ({ cookie: ownerCookie, userId: ownerId } = await login(
    `fmove-owner-${tag}@x.com`,
    "owner",
  ));
  ownerPat = (await createPat(env, ownerId, "fmove-pat")).token;

  ({ cookie: editorCookie, userId: editorId } = await login(
    `fmove-editor-${tag}@x.com`,
    "member",
  ));
  viewerEmail = `fmove-viewer-${tag}@x.com`;
  ({ cookie: viewerCookie, userId: viewerId } = await login(
    viewerEmail,
    "member",
  ));
  granteeEmail = `fmove-grantee-${tag}@x.com`;
  ({ cookie: granteeCookie, userId: granteeId } = await login(
    granteeEmail,
    "member",
  ));

  const sp = await api(
    app,
    R.spaces,
    ownerCookie,
    { method: "POST", body: { name: `fmove-space-${tag}` } },
    ON,
  );
  expect(sp.status).toBe(201);
  spaceId = ((await sp.json()) as { id: string }).id;

  await api(
    app,
    R.spaceMember(spaceId, editorId),
    ownerCookie,
    { method: "PUT", body: { role: "editor" } },
    ON,
  );
});

describe("same-space folder move", () => {
  it("moves a folder subtree into a shared parent and back to root, updating closure, depth, access and outbox", async () => {
    const dest = await makeFolderApi(ownerCookie, { name: `dest-${tag}` });
    const src = await makeFolderApi(ownerCookie, { name: `src-${tag}` });
    const child = await makeFolderApi(ownerCookie, {
      name: `child-${tag}`,
      parentId: src.id,
    });
    const page = await makePage(ownerCookie, `mv-page-${tag}`, child.id);

    // Share dest with viewerEmail.
    await shareFolder(ownerCookie, dest.id, viewerEmail, "viewer");

    // Before move: viewer cannot see src, child, or page.
    expect(
      (await api(app, R.artifact(page.id), viewerCookie, {}, ON)).status,
    ).toBe(404);

    // Move src under dest -> viewer gains access to 2 folders + 1 page.
    const { preview, folder: moved } = await moveFolderConfirmed(
      ownerCookie,
      src.id,
      dest.id,
    );
    expect(preview.gains).toEqual([
      { role: "viewer", people: 1, pages: 1, folders: 2 },
    ]);
    expect(moved.parentId).toBe(dest.id);
    expect(moved.depth).toBe(2);
    await assertClosureIntegrity(ownerId);

    // Viewer can now open src, child, and page.
    expect(
      (await api(app, R.folder(src.id), viewerCookie, {}, ON)).status,
    ).toBe(200);
    expect(
      (await api(app, R.artifact(page.id), viewerCookie, {}, ON)).status,
    ).toBe(200);

    // Move src back to root -> viewer loses access & revoke_outbox captures viewerId!
    const origRun = requestDrainer.run;
    requestDrainer.run = async () => ({
      closed: 0,
      failed: 0,
      remaining: true,
    });
    try {
      await env.DB.prepare("delete from revoke_outbox where target_id = ?")
        .bind(viewerId)
        .run();

      const { preview: pOut, folder: atRoot } = await moveFolderConfirmed(
        ownerCookie,
        src.id,
        null,
      );
      expect(pOut.losses).toEqual({ people: 1, pages: 1, folders: 2 });
      expect(atRoot.parentId).toBeNull();
      expect(atRoot.depth).toBe(1);
      await assertClosureIntegrity(ownerId);

      const outbox = await env.DB.prepare(
        "select count(*) as n from revoke_outbox where kind = 'user' and target_id = ?",
      )
        .bind(viewerId)
        .first<{ n: number }>();
      expect(outbox?.n).toBeGreaterThanOrEqual(1);
    } finally {
      requestDrainer.run = origRun;
    }

    // Viewer immediately loses access.
    expect(
      (await api(app, R.artifact(page.id), viewerCookie, {}, ON)).status,
    ).toBe(404);
  });

  it("captures both parent and grandparent grantees in revoke_outbox when moving out of nested shared folders", async () => {
    const gp = await makeFolderApi(ownerCookie, { name: `gp-${tag}` });
    const p = await makeFolderApi(ownerCookie, {
      name: `p-${tag}`,
      parentId: gp.id,
    });
    const leaf = await makeFolderApi(ownerCookie, {
      name: `leaf-${tag}`,
      parentId: p.id,
    });
    await shareFolder(ownerCookie, gp.id, viewerEmail, "viewer");
    await shareFolder(ownerCookie, p.id, granteeEmail, "viewer");

    const origRun = requestDrainer.run;
    requestDrainer.run = async () => ({
      closed: 0,
      failed: 0,
      remaining: true,
    });
    try {
      await env.DB.prepare(
        "delete from revoke_outbox where target_id in (?, ?)",
      )
        .bind(viewerId, granteeId)
        .run();

      const { preview } = await moveFolderConfirmed(ownerCookie, leaf.id, null);
      expect(preview.losses).toEqual({ people: 2, pages: 0, folders: 1 });

      const { results } = await env.DB.prepare(
        "select distinct target_id as id from revoke_outbox where kind = 'user' and target_id in (?, ?)",
      )
        .bind(viewerId, granteeId)
        .all<{ id: string }>();
      expect(results.map((r) => r.id).sort()).toEqual(
        [viewerId, granteeId].sort(),
      );
    } finally {
      requestDrainer.run = origRun;
    }
    await assertClosureIntegrity(ownerId);
  });

  it("rejects stale move preview when destination gets a new share between preview and commit", async () => {
    const dest = await makeFolderApi(ownerCookie, { name: `sd-${tag}` });
    const item = await makeFolderApi(ownerCookie, { name: `si-${tag}` });

    const p = await api(
      app,
      R.moveFolder(item.id),
      ownerCookie,
      { method: "POST", body: { parentId: dest.id } },
      ON,
    );
    const preview = (await p.json()) as AccessChangePreview;
    expect(preview.gains).toEqual([]);

    // Someone shares dest before commit!
    await shareFolder(ownerCookie, dest.id, granteeEmail, "viewer");

    const commit = await api(
      app,
      R.moveFolder(item.id),
      ownerCookie,
      {
        method: "POST",
        body: { parentId: dest.id, confirmToken: preview.confirmToken },
      },
      ON,
    );
    expect(commit.status).toBe(409);
    expect((await errOf(commit)).code).toBe("preview_stale");

    // Fresh preview now reports the new viewer!
    const { preview: fresh } = await moveFolderConfirmed(
      ownerCookie,
      item.id,
      dest.id,
    );
    expect(fresh.gains).toEqual([
      { role: "viewer", people: 1, pages: 0, folders: 1 },
    ]);
  });

  it("refuses PAT commit with 403 confirm_in_app", async () => {
    const dest = await makeFolderApi(ownerCookie, { name: `pd-${tag}` });
    const item = await makeFolderApi(ownerCookie, { name: `pi-${tag}` });
    const p = await api(
      app,
      R.moveFolder(item.id),
      ownerCookie,
      { method: "POST", body: { parentId: dest.id } },
      ON,
    );
    const { confirmToken } = (await p.json()) as AccessChangePreview;

    const r = await app.fetch(
      new Request(`http://localhost${R.moveFolder(item.id)}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${ownerPat}`,
        },
        body: JSON.stringify({ parentId: dest.id, confirmToken }),
      }),
      ON,
    );
    expect(r.status).toBe(403);
    expect((await errOf(r)).code).toBe("confirm_in_app");
  });

  it("refuses cycles, depth > 20, cross-space moves, name clashes, trashed dest, sealed folders, and non-Manager editors", async () => {
    const a = await makeFolderApi(ownerCookie, { name: `cyc-a-${tag}` });
    const b = await makeFolderApi(ownerCookie, {
      name: `cyc-b-${tag}`,
      parentId: a.id,
    });

    // Self cycle
    const selfCyc = await api(
      app,
      R.moveFolder(a.id),
      ownerCookie,
      { method: "POST", body: { parentId: a.id } },
      ON,
    );
    expect(selfCyc.status).toBe(400);
    expect((await errOf(selfCyc)).code).toBe("folder_cycle");

    // Descendant cycle
    const descCyc = await api(
      app,
      R.moveFolder(a.id),
      ownerCookie,
      { method: "POST", body: { parentId: b.id } },
      ON,
    );
    expect(descCyc.status).toBe(400);
    expect((await errOf(descCyc)).code).toBe("folder_cycle");

    // Cross-space move refused (Leo's same-space pick)
    const spFolder = await makeFolderApi(ownerCookie, {
      name: `sp-dest-${tag}`,
      spaceId,
    });
    const cross = await api(
      app,
      R.moveFolder(a.id),
      ownerCookie,
      { method: "POST", body: { parentId: spFolder.id } },
      ON,
    );
    expect(cross.status).toBe(400);
    expect((await errOf(cross)).code).toBe("bad_request");

    // Trashed destination refused
    const trashedDest = await makeFolderApi(ownerCookie, {
      name: `tr-dest-${tag}`,
    });
    await api(
      app,
      R.trashFolder(trashedDest.id),
      ownerCookie,
      { method: "POST" },
      ON,
    );
    const intoTrash = await api(
      app,
      R.moveFolder(a.id),
      ownerCookie,
      { method: "POST", body: { parentId: trashedDest.id } },
      ON,
    );
    expect(intoTrash.status).toBe(409);
    expect((await errOf(intoTrash)).code).toBe("parent_in_trash");

    // Name clash refused
    const clashParent = await makeFolderApi(ownerCookie, {
      name: `clash-p-${tag}`,
    });
    await makeFolderApi(ownerCookie, {
      name: `cyc-a-${tag}`,
      parentId: clashParent.id,
    });
    const clash = await api(
      app,
      R.moveFolder(a.id),
      ownerCookie,
      { method: "POST", body: { parentId: clashParent.id } },
      ON,
    );
    expect(clash.status).toBe(409);
    expect((await errOf(clash)).code).toBe("folder_name_taken");

    // Depth > MAX_FOLDER_DEPTH refused: build a chain of depth 19, try to move a 2-high subtree (a->b) into it (19 + 2 = 21 > 20)
    let cur = await makeFolderApi(ownerCookie, { name: `d1-${tag}` });
    for (let i = 2; i <= MAX_FOLDER_DEPTH - 1; i++) {
      cur = await makeFolderApi(ownerCookie, {
        name: `d${i}-${tag}`,
        parentId: cur.id,
      });
    }
    const tooDeepRes = await api(
      app,
      R.moveFolder(a.id),
      ownerCookie,
      { method: "POST", body: { parentId: cur.id } },
      ON,
    );
    expect(tooDeepRes.status).toBe(400);
    expect((await errOf(tooDeepRes)).code).toBe("folder_too_deep");

    // Sealed folder refused as source and destination
    const sealed = await createSealedFolder(
      env,
      ownerId,
      null,
      `Memory-mv-${tag}`,
    );
    const moveSealed = await api(
      app,
      R.moveFolder(sealed.id),
      ownerCookie,
      { method: "POST", body: { parentId: a.id } },
      ON,
    );
    expect(moveSealed.status).toBe(403);
    expect((await errOf(moveSealed)).code).toBe("sealed_folder");

    const intoSealed = await api(
      app,
      R.moveFolder(a.id),
      ownerCookie,
      { method: "POST", body: { parentId: sealed.id } },
      ON,
    );
    expect(intoSealed.status).toBe(403);
    expect((await errOf(intoSealed)).code).toBe("sealed_folder");

    // Shared space Editor (non-Manager) gets 403 move_needs_share_right
    const spFolder2 = await makeFolderApi(ownerCookie, {
      name: `sp-src-${tag}`,
      spaceId,
    });
    const edMove = await api(
      app,
      R.moveFolder(spFolder2.id),
      editorCookie,
      { method: "POST", body: { parentId: spFolder.id } },
      ON,
    );
    expect(edMove.status).toBe(403);
    expect((await errOf(edMove)).code).toBe("move_needs_share_right");

    await assertClosureIntegrity(ownerId);
    await assertClosureIntegrity(spaceId);
  });
});

describe("same-space page-into-folder move", () => {
  it("moves a page into a shared folder and back to root, updating access and outbox", async () => {
    const f = await makeFolderApi(ownerCookie, { name: `pf-${tag}` });
    await shareFolder(ownerCookie, f.id, granteeEmail, "viewer");
    const page = await makePage(ownerCookie, `loose-${tag}`);

    expect(
      (await api(app, R.artifact(page.id), granteeCookie, {}, ON)).status,
    ).toBe(404);

    // Move page into shared folder -> grantee gains access.
    const { preview: pIn } = await movePageConfirmed(
      ownerCookie,
      page.id,
      f.id,
    );
    expect(pIn.gains).toEqual([
      { role: "viewer", people: 1, pages: 1, folders: 0 },
    ]);
    expect(
      (await api(app, R.artifact(page.id), granteeCookie, {}, ON)).status,
    ).toBe(200);

    // Move page back to root -> grantee loses access and outbox captures granteeId.
    const origRun = requestDrainer.run;
    requestDrainer.run = async () => ({
      closed: 0,
      failed: 0,
      remaining: true,
    });
    try {
      await env.DB.prepare("delete from revoke_outbox where target_id = ?")
        .bind(granteeId)
        .run();

      const { preview: pOut } = await movePageConfirmed(
        ownerCookie,
        page.id,
        null,
      );
      expect(pOut.losses).toEqual({ people: 1, pages: 1, folders: 0 });

      const outbox = await env.DB.prepare(
        "select count(*) as n from revoke_outbox where kind = 'user' and target_id = ?",
      )
        .bind(granteeId)
        .first<{ n: number }>();
      expect(outbox?.n).toBeGreaterThanOrEqual(1);
    } finally {
      requestDrainer.run = origRun;
    }

    expect(
      (await api(app, R.artifact(page.id), granteeCookie, {}, ON)).status,
    ).toBe(404);

    // deleted_via stays null on live page.
    const row = await env.DB.prepare(
      "select folder_id as f, deleted_via as dv from artifacts where id = ?",
    )
      .bind(page.id)
      .first<{ f: string | null; dv: string | null }>();
    expect(row).toEqual({ f: null, dv: null });
  });

  it("refuses cross-space folder, sealed page/folder, PAT commit, and non-Manager in shared space", async () => {
    const spFolder = await makeFolderApi(ownerCookie, {
      name: `pf-sp-${tag}`,
      spaceId,
    });
    const myPage = await makePage(ownerCookie, `my-p-${tag}`);

    // Cross-space folder refused
    const cross = await api(
      app,
      R.moveArtifactFolder(myPage.id),
      ownerCookie,
      { method: "POST", body: { folderId: spFolder.id } },
      ON,
    );
    expect(cross.status).toBe(400);
    expect((await errOf(cross)).code).toBe("bad_request");

    // Sealed page cannot be moved out
    const sealed = await createSealedFolder(
      env,
      ownerId,
      null,
      `Memory-mv-${tag}`,
    );
    const ownerMember = await getUser(env, ownerId);
    expect(ownerMember).toBeTruthy();
    if (!ownerMember) throw new Error("ownerMember missing");
    const sealedPage = await createSealedPage(env, ownerMember, sealed.id, {
      title: `sp-${tag}`,
      format: "markdown",
      content: "# secret",
    });
    const outSealed = await api(
      app,
      R.moveArtifactFolder(sealedPage.id),
      ownerCookie,
      { method: "POST", body: { folderId: null } },
      ON,
    );
    expect(outSealed.status).toBe(403);
    expect((await errOf(outSealed)).code).toBe("sealed_folder");

    // Moving normal page into sealed folder refused
    const intoSealed = await api(
      app,
      R.moveArtifactFolder(myPage.id),
      ownerCookie,
      { method: "POST", body: { folderId: sealed.id } },
      ON,
    );
    expect(intoSealed.status).toBe(403);
    expect((await errOf(intoSealed)).code).toBe("sealed_folder");

    // Shared space Editor cannot file a page into a folder
    const spPage = await makePage(
      ownerCookie,
      `sp-p-${tag}`,
      undefined,
      spaceId,
    );
    const edMove = await api(
      app,
      R.moveArtifactFolder(spPage.id),
      editorCookie,
      { method: "POST", body: { folderId: spFolder.id } },
      ON,
    );
    expect(edMove.status).toBe(403);
    expect((await errOf(edMove)).code).toBe("move_needs_share_right");
  });

  it("aborts folder move atomically with 409 preview_stale when a concurrent move already set the same parent", async () => {
    const dest = await makeFolderApi(ownerCookie, { name: `cas-dest-${tag}` });
    const src = await makeFolderApi(ownerCookie, { name: `cas-src-${tag}` });
    await makeFolderApi(ownerCookie, {
      name: `cas-child-${tag}`,
      parentId: src.id,
    });

    // Preview moving src -> dest.
    const p = await api(
      app,
      R.moveFolder(src.id),
      ownerCookie,
      { method: "POST", body: { parentId: dest.id } },
      ON,
    );
    expect(p.status).toBe(200);
    const prev = (await p.json()) as AccessChangePreview;
    expect(prev.confirmToken).toBeTruthy();

    const ownerMember = await getUser(ON, ownerId);
    expect(ownerMember).toBeTruthy();
    if (!ownerMember) throw new Error("ownerMember missing");

    // Simulate a concurrent move that ALREADY moved src -> dest (updating
    // parent_id, updated_at, folder_paths, and depth) right before moveFolder's
    // D1 batch executes, so parent CAS matches 0 rows even though parent_id == dest.id!
    let raced = false;
    const racingDb = new Proxy(ON.DB, {
      get(target, prop, receiver) {
        if (prop === "batch") {
          return async (stmts: D1PreparedStatement[]) => {
            if (!raced) {
              raced = true;
              await moveFolderConfirmed(ownerCookie, src.id, dest.id);
            }
            return target.batch(stmts);
          };
        }
        const val = Reflect.get(target, prop, receiver);
        return typeof val === "function" ? val.bind(target) : val;
      },
    });

    await expect(
      moveFolder(
        { ...ON, DB: racingDb } as Env,
        ownerMember,
        src.id,
        { parentId: dest.id, confirmToken: prev.confirmToken ?? undefined },
        { interactive: true },
      ),
    ).rejects.toMatchObject({ code: "preview_stale" });

    // Closure and depth must remain completely intact.
    await assertClosureIntegrity(ownerId);

    // Exactly ONE folder.move audit row (from the winning move), not two!
    const audits = await env.DB.prepare(
      "select count(*) as n from audit_events where action = 'folder.move' and target_id = ?",
    )
      .bind(src.id)
      .first<{ n: number }>();
    expect(audits?.n).toBe(1);
  });

  it("enforces widening size bounds (live + trashed) inside folder move preview and commit batches", async () => {
    const dest = await makeFolderApi(ownerCookie, { name: `mb-dest-${tag}` });
    const src = await makeFolderApi(ownerCookie, { name: `mb-src-${tag}` });
    await makePage(ownerCookie, `mb-p1-${tag}`, src.id);
    const p2 = await makePage(ownerCookie, `mb-p2-${tag}`, src.id);
    await api(app, R.artifact(p2.id), ownerCookie, { method: "DELETE" }, ON);

    const origPages = widenBounds.pages;
    try {
      widenBounds.pages = 2;
      const p = await api(
        app,
        R.moveFolder(src.id),
        ownerCookie,
        { method: "POST", body: { parentId: dest.id } },
        ON,
      );
      expect(p.status).toBe(200);
      const prev = (await p.json()) as AccessChangePreview;
      expect(prev.confirmToken).toBeTruthy();

      // Add a 3rd page between preview and commit -> 409 folder_too_large.
      await makePage(ownerCookie, `mb-p3-${tag}`, src.id);
      const cOver = await api(
        app,
        R.moveFolder(src.id),
        ownerCookie,
        {
          method: "POST",
          body: { parentId: dest.id, confirmToken: prev.confirmToken },
        },
        ON,
      );
      expect(cOver.status).toBe(409);
      expect((await errOf(cOver)).code).toBe("folder_too_large");

      // Folder did not move.
      const row = await env.DB.prepare(
        "select parent_id as p from folders where id = ?",
      )
        .bind(src.id)
        .first<{ p: string | null }>();
      expect(row?.p).toBeNull();
    } finally {
      widenBounds.pages = origPages;
    }
  });

  it("verifies real authenticated OAuth & PAT bearer contract on folder move and page move (preview -> 200, commit -> 403 confirm_in_app)", async () => {
    const ownerEmail = `fmove-owner-${tag}@x.com`;
    const { accessToken } = await oauthToken(
      ownerEmail,
      "Move Agent",
      { cookie: ownerCookie, userId: ownerId },
      ON,
    );
    const grantId = accessToken.split(":")[1] ?? "grant";

    // Prove the issued OAuth bearer token is genuinely authenticated against /mcp
    // and that NO folder share/move MCP tools are listed (docs/design/share-row.md).
    const mcpCheck = await callWorker(
      new Request(MCP_URL, {
        method: "POST",
        headers: {
          authorization: `Bearer ${accessToken}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
      ON,
    );
    expect(mcpCheck.status).toBe(200);
    const mcpText = await mcpCheck.text();
    const mcpJsonLine = mcpText
      .split("\n")
      .map((l) => (l.startsWith("data:") ? l.slice(5).trim() : l.trim()))
      .find((l) => l.startsWith("{"));
    const mcpPayload = JSON.parse(mcpJsonLine ?? "{}") as {
      result?: { tools?: Array<{ name: string }> };
    };
    const toolNames = (mcpPayload.result?.tools ?? []).map((t) => t.name);
    expect(toolNames.length).toBeGreaterThan(0);
    // Folder sharing has no MCP tool; folder/page moves expose preview + Ask-card confirmation only (never direct commit).
    for (const name of toolNames) {
      expect(name).not.toMatch(/folder.*share|share.*folder/i);
    }
    expect(toolNames).toContain("move_artifact_folder");
    expect(toolNames).toContain("move_folder");

    const patHdr = {
      "content-type": "application/json",
      authorization: `Bearer ${ownerPat}`,
    };
    const dest = await makeFolderApi(ownerCookie, { name: `oa-dest-${tag}` });
    const src = await makeFolderApi(ownerCookie, { name: `oa-src-${tag}` });
    const page = await makePage(ownerCookie, `oa-pg-${tag}`);
    const ownerMember = await getUser(ON, ownerId);
    expect(ownerMember).toBeTruthy();
    if (!ownerMember) throw new Error("ownerMember missing");

    // 1. Folder move: PAT preview -> 200, PAT commit -> 403 confirm_in_app.
    const fpPat = await app.fetch(
      new Request(`${APP}${R.moveFolder(src.id)}`, {
        method: "POST",
        headers: patHdr,
        body: JSON.stringify({ parentId: dest.id }),
      }),
      ON,
    );
    expect(fpPat.status).toBe(200);
    const fPrevPat = (await fpPat.json()) as AccessChangePreview;
    expect(fPrevPat.confirmToken).toBeTruthy();

    const fcPat = await app.fetch(
      new Request(`${APP}${R.moveFolder(src.id)}`, {
        method: "POST",
        headers: patHdr,
        body: JSON.stringify({
          parentId: dest.id,
          confirmToken: fPrevPat.confirmToken,
        }),
      }),
      ON,
    );
    expect(fcPat.status).toBe(403);
    expect((await errOf(fcPat)).code).toBe("confirm_in_app");

    // 2. Folder move: authenticated OAuth caller preview -> succeeds, commit -> 403 confirm_in_app.
    // Pass { interactive: true } to prove moveFolder itself enforces currentCred().
    const fPrevOAuth = (await withCred(
      { kind: "oauth_grant", id: grantId },
      () =>
        moveFolder(
          ON,
          ownerMember,
          src.id,
          { parentId: dest.id },
          { interactive: true },
        ),
    )) as AccessChangePreview;
    expect(fPrevOAuth.preview).toBe(true);
    expect(fPrevOAuth.confirmToken).toBeTruthy();

    await expect(
      withCred({ kind: "oauth_grant", id: grantId }, () =>
        moveFolder(
          ON,
          ownerMember,
          src.id,
          {
            parentId: dest.id,
            confirmToken: fPrevOAuth.confirmToken ?? undefined,
          },
          { interactive: true },
        ),
      ),
    ).rejects.toMatchObject({ code: "confirm_in_app" });

    // OAuth bearer token sent directly to REST /api/v1/folders/*/move is refused 401.
    const restFolderMoveOAuth = await callWorker(
      new Request(`${APP}${R.moveFolder(src.id)}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${accessToken}`,
          cookie: ownerCookie,
        },
        body: JSON.stringify({
          parentId: dest.id,
          confirmToken: fPrevOAuth.confirmToken,
        }),
      }),
      ON,
    );
    expect(restFolderMoveOAuth.status).toBe(401);

    // 3. Page move: PAT preview -> 200, PAT commit -> 403 confirm_in_app.
    const ppPat = await app.fetch(
      new Request(`${APP}${R.moveArtifactFolder(page.id)}`, {
        method: "POST",
        headers: patHdr,
        body: JSON.stringify({ folderId: dest.id }),
      }),
      ON,
    );
    expect(ppPat.status).toBe(200);
    const pPrevPat = (await ppPat.json()) as AccessChangePreview;
    expect(pPrevPat.confirmToken).toBeTruthy();

    const pcPat = await app.fetch(
      new Request(`${APP}${R.moveArtifactFolder(page.id)}`, {
        method: "POST",
        headers: patHdr,
        body: JSON.stringify({
          folderId: dest.id,
          confirmToken: pPrevPat.confirmToken,
        }),
      }),
      ON,
    );
    expect(pcPat.status).toBe(403);
    expect((await errOf(pcPat)).code).toBe("confirm_in_app");

    // 4. Page move: authenticated OAuth caller preview -> succeeds, commit -> 403 confirm_in_app.
    // Pass { interactive: true } to prove moveArtifactFolder itself enforces currentCred().
    const pPrevOAuth = (await withCred(
      { kind: "oauth_grant", id: grantId },
      () =>
        moveArtifactFolder(
          ON,
          ownerMember,
          page.id,
          { folderId: dest.id },
          { interactive: true },
        ),
    )) as AccessChangePreview;
    expect(pPrevOAuth.preview).toBe(true);
    expect(pPrevOAuth.confirmToken).toBeTruthy();

    await expect(
      withCred({ kind: "oauth_grant", id: grantId }, () =>
        moveArtifactFolder(
          ON,
          ownerMember,
          page.id,
          {
            folderId: dest.id,
            confirmToken: pPrevOAuth.confirmToken ?? undefined,
          },
          { interactive: true },
        ),
      ),
    ).rejects.toMatchObject({ code: "confirm_in_app" });

    // OAuth bearer token sent directly to REST /api/v1/artifacts/*/folder is refused 401.
    const restPageMoveOAuth = await callWorker(
      new Request(`${APP}${R.moveArtifactFolder(page.id)}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${accessToken}`,
          cookie: ownerCookie,
        },
        body: JSON.stringify({
          folderId: dest.id,
          confirmToken: pPrevOAuth.confirmToken,
        }),
      }),
      ON,
    );
    expect(restPageMoveOAuth.status).toBe(401);
  });
});
