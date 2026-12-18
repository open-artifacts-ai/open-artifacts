import { env } from "cloudflare:workers";
import {
  type ArtifactSummary,
  type Folder,
  type FolderChildren,
  type FolderDetail,
  type Member,
  newId,
  type Page,
  R,
  type SearchHit,
} from "@oa/shared";
import { eq } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { withCap } from "../src/auth/authz.js";
import { createPat } from "../src/auth/pat.js";
import { getDb } from "../src/db/client.js";
import { spaceMembers, spaces } from "../src/db/schema.js";
import type { Env } from "../src/env.js";
import { ApiError } from "../src/http/errors.js";
import { publish } from "../src/services/artifacts.js";
import {
  createSealedFolder,
  makeFolder,
  renameFolder,
  restoreFolder,
  trashFolder,
} from "../src/services/folders.js";
import { getUser } from "../src/services/users.js";
import { closureProblems, insertShareRow } from "./folder-fixtures.js";
import { api, errOf, login } from "./helpers.js";
import { close, connect, type ToolResult, tool } from "./mcp-helpers.js";

// #1499 slice 1, PR 3: the folder routes, the MCP folder tools, folderId on
// publish, copy, list and search. Contract: "Who can do what with folders",
// "Placing pages: agent and list surfaces", "Lists and labels", "How access
// resolves" rules 9 to 11, "Trash and restore" and "The sealed folder".

const app = createApp();
const tag = newId().slice(0, 6).toLowerCase();
const ON = {
  ...(env as object),
  PLAN: "paid",
  FEATURES: "spaces",
  // #1499: folders are runtime-flagged off in production; exercise the on path.
  FLAG_OVERRIDES: "folders.enabled=true",
} as Env;
const NO_SPACES = {
  ...(env as object),
  PLAN: "paid",
  FEATURES: "",
  FLAG_OVERRIDES: "folders.enabled=true",
} as Env;
const db = () => getDb(env);

type P = { id: string; email: string; cookie: string; m: Member };
async function person(
  name: string,
  role: Member["role"] = "member",
): Promise<P> {
  const email = `${name}-${tag}@x.com`;
  const { userId, cookie } = await login(email, role);
  return {
    id: userId,
    email,
    cookie,
    m: (await getUser(env, userId)) as Member,
  };
}

async function sharedSpace(
  members: [P, "viewer" | "editor" | "manager"][],
): Promise<string> {
  const id = newId();
  await db()
    .insert(spaces)
    .values({
      id,
      kind: "shared",
      name: `sp-${id}`,
      allMembersRole: null,
      publicLinks: 1,
      createdAt: Date.now(),
    });
  for (const [p, role] of members)
    await db().insert(spaceMembers).values({
      spaceId: id,
      userId: p.id,
      role,
      source: "manual",
      createdAt: Date.now(),
    });
  return id;
}

const call = (
  p: P | null,
  path: string,
  init: { method?: string; body?: unknown } = {},
  e: Env = ON,
) => api(app, path, p?.cookie ?? null, init, e);
const json = async <T>(r: Response) => (await r.json()) as T;

const mk = (p: P, body: Record<string, unknown>) =>
  call(p, R.folders, { method: "POST", body });
async function mkOk(p: P, body: Record<string, unknown>): Promise<Folder> {
  const r = await mk(p, body);
  expect(r.status).toBe(201);
  return json<Folder>(r);
}
const pub = (p: P, body: Record<string, unknown>, e: Env = ON) =>
  call(
    p,
    R.artifacts,
    {
      method: "POST",
      body: { title: "t", format: "markdown", content: "# hi", ...body },
    },
    e,
  );
async function pubOk(p: P, body: Record<string, unknown>) {
  const r = await pub(p, body);
  expect(r.status).toBe(201);
  return json<{ id: string }>(r);
}

let own: P;
let stranger: P;
let rowOnly: P;
let guest: P;
let spEditor: P;
let spViewer: P;
let spManager: P;
let space: string;

beforeAll(async () => {
  own = await person("own");
  stranger = await person("stranger");
  rowOnly = await person("rowonly");
  guest = await person("guest", "guest");
  spEditor = await person("speditor");
  spViewer = await person("spviewer");
  spManager = await person("spmanager");
  space = await sharedSpace([
    [spEditor, "editor"],
    [spViewer, "viewer"],
    [spManager, "manager"],
  ]);
});

describe("folder routes in My Artifacts", () => {
  it("makes, reads, nests, renames, trashes and restores", async () => {
    const top = await mkOk(own, { name: "Speakers" });
    expect(top).toMatchObject({
      name: "Speakers",
      parentId: null,
      spaceId: own.id,
      kind: "normal",
      depth: 1,
      deletedAt: null,
    });
    const kid = await mkOk(own, { name: "Keynotes", parentId: top.id });
    expect(kid).toMatchObject({ parentId: top.id, depth: 2 });
    const got = await json<FolderDetail>(await call(own, R.folder(kid.id)));
    expect(got.access).toBe("owner");
    expect(got.breadcrumb.map((b) => b.name)).toEqual(["Speakers", "Keynotes"]);
    const ren = await call(own, R.folder(kid.id), {
      method: "PATCH",
      body: { name: "Talks" },
    });
    expect(ren.status).toBe(200);
    expect((await json<Folder>(ren)).name).toBe("Talks");
    const page = await pubOk(own, { folderId: top.id });
    const tr = await call(own, R.trashFolder(top.id), { method: "POST" });
    expect(tr.status).toBe(200);
    expect(await json<{ pages: number }>(tr)).toEqual({ pages: 1 });
    expect((await call(own, R.folder(top.id))).status).toBe(404);
    expect((await call(own, R.artifact(page.id))).status).toBe(404);
    const back = await call(own, R.restoreFolder(top.id), { method: "POST" });
    expect(back.status).toBe(200);
    expect((await json<Folder>(back)).deletedAt).toBeNull();
    expect((await call(own, R.artifact(page.id))).status).toBe(200);
    expect(await closureProblems()).toEqual([]);
  });

  it("a taken name is 409 folder_name_taken; a bad name is 400", async () => {
    await mkOk(own, { name: "Dup" });
    const r = await mk(own, { name: "dup" });
    expect(r.status).toBe(409);
    expect((await errOf(r)).code).toBe("folder_name_taken");
    for (const name of ["", "a/b", "x".repeat(121)]) {
      const bad = await mk(own, { name });
      expect(bad.status).toBe(400);
    }
    expect((await mk(own, { name: "ok", extra: 1 })).status).toBe(400);
  });

  it("makes with no spaces feature and no plan gate (personal space)", async () => {
    const r = await call(
      own,
      R.folders,
      { method: "POST", body: { name: `nogate-${tag}` } },
      NO_SPACES,
    );
    expect(r.status).toBe(201);
    const f = await json<Folder>(r);
    expect((await call(own, R.folder(f.id), {}, NO_SPACES)).status).toBe(200);
    const top = await call(own, R.folders, {}, NO_SPACES);
    expect(top.status).toBe(200);
  });

  it("lists the top folders of My Artifacts and a shared space", async () => {
    const f = await mkOk(own, { name: `top-${tag}` });
    const mine = await json<Page<Folder>>(await call(own, R.folders));
    expect(mine.items.map((x) => x.id)).toContain(f.id);
    expect(mine.items.every((x) => x.parentId === null)).toBe(true);
    expect(
      (await call(stranger, `${R.folders}?spaceId=${own.id}`)).status,
    ).toBe(404);
    const sf = await mkOk(spEditor, { name: "S top", spaceId: space });
    const sl = await json<Page<Folder>>(
      await call(spViewer, `${R.folders}?spaceId=${space}`),
    );
    expect(sl.items.map((x) => x.id)).toContain(sf.id);
    expect((await call(stranger, `${R.folders}?spaceId=${space}`)).status).toBe(
      404,
    );
  });

  it("anonymous callers get 401", async () => {
    const f = await mkOk(own, { name: `anon-${tag}` });
    expect((await call(null, R.folder(f.id))).status).toBe(401);
    expect((await call(null, R.folders)).status).toBe(401);
    expect(
      (await call(null, R.folders, { method: "POST", body: { name: "x" } }))
        .status,
    ).toBe(401);
  });

  it("a stranger gets the same 404 for a real and a missing folder, on every route", async () => {
    const f = await mkOk(own, { name: `hid-${tag}` });
    const missing = newId();
    for (const id of [f.id, missing]) {
      expect((await call(stranger, R.folder(id))).status).toBe(404);
      expect((await call(stranger, R.folderChildren(id))).status).toBe(404);
      expect(
        (
          await call(stranger, R.folder(id), {
            method: "PATCH",
            body: { name: "z" },
          })
        ).status,
      ).toBe(404);
      expect(
        (await call(stranger, R.trashFolder(id), { method: "POST" })).status,
      ).toBe(404);
      expect(
        (await call(stranger, R.restoreFolder(id), { method: "POST" })).status,
      ).toBe(404);
      expect((await mk(stranger, { name: "n", parentId: id })).status).toBe(
        404,
      );
      expect(
        (await call(stranger, `${R.artifacts}?folderId=${id}`)).status,
      ).toBe(404);
      expect((await call(stranger, `${R.search}?folderId=${id}`)).status).toBe(
        404,
      );
      expect((await pub(stranger, { folderId: id })).status).toBe(404);
    }
    const a = await errOf(await call(stranger, R.folder(f.id)));
    const b = await errOf(await call(stranger, R.folder(missing)));
    expect(a).toEqual(b);
  });

  it("a trashed folder is 404 to read and rename; a trashed parent refuses make and publish", async () => {
    const f = await mkOk(own, { name: `tr-${tag}` });
    await call(own, R.trashFolder(f.id), { method: "POST" });
    expect((await call(own, R.folderChildren(f.id))).status).toBe(404);
    expect(
      (
        await call(own, R.folder(f.id), {
          method: "PATCH",
          body: { name: "q" },
        })
      ).status,
    ).toBe(404);
    const make = await mk(own, { name: "kid", parentId: f.id });
    expect(make.status).toBe(409);
    expect((await errOf(make)).code).toBe("parent_in_trash");
    const p = await pub(own, { folderId: f.id });
    expect(p.status).toBe(409);
    expect((await errOf(p)).code).toBe("parent_in_trash");
  });

  it("restore with a trashed parent or a taken name is refused", async () => {
    const top = await mkOk(own, { name: `rp-${tag}` });
    const kid = await mkOk(own, { name: "kid", parentId: top.id });
    await call(own, R.trashFolder(kid.id), { method: "POST" });
    await call(own, R.trashFolder(top.id), { method: "POST" });
    const r = await call(own, R.restoreFolder(kid.id), { method: "POST" });
    expect(r.status).toBe(409);
    expect((await errOf(r)).code).toBe("parent_in_trash");
    await call(own, R.restoreFolder(top.id), { method: "POST" });
    await mkOk(own, { name: "kid", parentId: top.id });
    const taken = await call(own, R.restoreFolder(kid.id), { method: "POST" });
    expect(taken.status).toBe(409);
    expect((await errOf(taken)).code).toBe("folder_name_taken");
  });

  it("depth 20 is the limit", async () => {
    let parent: string | undefined;
    for (let i = 0; i < 20; i++)
      parent = (await mkOk(own, { name: `d${i}-${tag}`, parentId: parent })).id;
    const r = await mk(own, { name: "21", parentId: parent });
    expect(r.status).toBe(400);
    expect((await errOf(r)).code).toBe("folder_too_deep");
  });
});

describe("a person who holds only a share row (personal space)", () => {
  let top: Folder;
  let kid: Folder;
  beforeAll(async () => {
    top = await mkOk(own, { name: `row-${tag}` });
    kid = await mkOk(own, { name: "Inner", parentId: top.id });
    await insertShareRow({
      resourceId: top.id,
      granteeId: rowOnly.email,
      role: "editor",
      createdBy: own.id,
    });
    await insertShareRow({
      resourceId: top.id,
      granteeId: guest.email,
      role: "editor",
      createdBy: own.id,
    });
  });

  it("reads the folder without the space or an unreadable parent (rule 10)", async () => {
    const got = await json<FolderDetail>(await call(rowOnly, R.folder(top.id)));
    expect(got.access).toBe("editor");
    expect(got.spaceId).toBeUndefined();
    expect(got.parentId).toBeNull();
    expect(got.breadcrumb).toEqual([
      { id: top.id, name: top.name, parentId: null },
    ]);
    const child = await json<FolderDetail>(
      await call(rowOnly, R.folder(kid.id)),
    );
    expect(child.parentId).toBe(top.id);
    expect(child.breadcrumb.map((b) => b.id)).toEqual([top.id, kid.id]);
    expect(JSON.stringify(child)).not.toContain(own.id);
  });

  it("lists inside, folders then pages, with no space id", async () => {
    const page = await pubOk(own, { folderId: top.id });
    const kids = await json<FolderChildren>(
      await call(rowOnly, R.folderChildren(top.id)),
    );
    expect(kids.folders.map((f) => f.id)).toEqual([kid.id]);
    expect(kids.folders[0]?.spaceId).toBeUndefined();
    expect(kids.folders[0]?.parentId).toBe(top.id);
    expect(kids.items.map((a) => a.id)).toContain(page.id);
    const viaList = await json<FolderChildren>(
      await call(rowOnly, `${R.artifacts}?folderId=${top.id}`),
    );
    expect(viaList.items.map((a) => a.id)).toContain(page.id);
  });

  it("is refused make, add, rename and trash by name: folder_add_owner_only", async () => {
    for (const p of [rowOnly]) {
      const make = await mk(p, { name: "x", parentId: top.id });
      expect(make.status).toBe(403);
      expect((await errOf(make)).code).toBe("folder_add_owner_only");
      const add = await pub(p, { folderId: top.id });
      expect(add.status).toBe(403);
      expect((await errOf(add)).code).toBe("folder_add_owner_only");
      for (const r of [
        await call(p, R.folder(kid.id), {
          method: "PATCH",
          body: { name: "n" },
        }),
        await call(p, R.trashFolder(kid.id), { method: "POST" }),
      ]) {
        expect(r.status).toBe(403);
        expect((await errOf(r)).code).toBe("folder_add_owner_only");
      }
    }
  });

  it("a guest is read-only: HTTP writes are refused before the route, the service says why", async () => {
    expect((await mk(guest, { name: "g", parentId: top.id })).status).toBe(404);
    expect((await pub(guest, { folderId: top.id })).status).toBe(403);
    await expect(
      makeFolder(env, guest.m, { name: "g", parentId: top.id }),
    ).rejects.toMatchObject({ code: "folder_add_owner_only" });
    await expect(
      publish(
        ON,
        guest.m,
        { title: "p", format: "markdown", content: "x", folderId: top.id },
        null,
        undefined,
        "create",
      ),
    ).rejects.toMatchObject({ code: "folder_add_owner_only" });
  });

  it("a guest reads inside through the row", async () => {
    expect((await call(guest, R.folder(top.id))).status).toBe(200);
    expect((await call(guest, R.folderChildren(top.id))).status).toBe(200);
  });
});

describe("folders in a shared space", () => {
  let f: Folder;
  beforeAll(async () => {
    f = await mkOk(spEditor, { name: "Team", spaceId: space });
  });

  it("an Editor and a Manager make and rename; a Viewer is refused space_forbidden", async () => {
    expect(f.spaceId).toBe(space);
    expect((await mk(spManager, { name: "M", parentId: f.id })).status).toBe(
      201,
    );
    const v = await mk(spViewer, { name: "V", parentId: f.id });
    expect(v.status).toBe(403);
    expect((await errOf(v)).code).toBe("space_forbidden");
    expect(
      (
        await call(spEditor, R.folder(f.id), {
          method: "PATCH",
          body: { name: "Team 2" },
        })
      ).status,
    ).toBe(200);
    const vr = await call(spViewer, R.folder(f.id), {
      method: "PATCH",
      body: { name: "no" },
    });
    expect(vr.status).toBe(403);
  });

  it("trash and restore need the Manager", async () => {
    const g = await mkOk(spEditor, { name: "ToTrash", spaceId: space });
    const e = await call(spEditor, R.trashFolder(g.id), { method: "POST" });
    expect(e.status).toBe(403);
    expect((await errOf(e)).code).toBe("space_forbidden");
    expect(
      (await call(spManager, R.trashFolder(g.id), { method: "POST" })).status,
    ).toBe(200);
    expect(
      (await call(spEditor, R.restoreFolder(g.id), { method: "POST" })).status,
    ).toBe(404);
    expect(
      (await call(spManager, R.restoreFolder(g.id), { method: "POST" })).status,
    ).toBe(200);
  });

  it("a space Viewer reads and lists; a stranger gets 404", async () => {
    const got = await json<FolderDetail>(await call(spViewer, R.folder(f.id)));
    expect(got.access).toBe("viewer");
    expect(got.spaceId).toBe(space);
    expect((await call(stranger, R.folder(f.id))).status).toBe(404);
    expect((await mk(stranger, { name: "n", parentId: f.id })).status).toBe(
      404,
    );
  });

  it("the spaces feature gate: 404 with it off", async () => {
    expect((await call(spEditor, R.folder(f.id), {}, NO_SPACES)).status).toBe(
      404,
    );
    expect(
      (
        await call(
          spEditor,
          R.folders,
          { method: "POST", body: { name: "x", spaceId: space } },
          NO_SPACES,
        )
      ).status,
    ).toBe(404);
  });

  it("a space Viewer with a folder Editor row is an Editor on it but still cannot make or add", async () => {
    await insertShareRow({
      resourceId: f.id,
      granteeId: spViewer.email,
      role: "editor",
      createdBy: spManager.id,
    });
    const got = await json<FolderDetail>(await call(spViewer, R.folder(f.id)));
    expect(got.access).toBe("editor");
    const make = await mk(spViewer, { name: "still-no", parentId: f.id });
    expect(make.status).toBe(403);
    expect((await errOf(make)).code).toBe("space_forbidden");
    const add = await pub(spViewer, { folderId: f.id });
    expect(add.status).toBe(403);
    expect((await errOf(add)).code).toBe("space_forbidden");
  });

  it("a row-only person in a shared space is refused space_forbidden", async () => {
    const g = await mkOk(spEditor, { name: "RowShared", spaceId: space });
    await insertShareRow({
      resourceId: g.id,
      granteeId: rowOnly.email,
      role: "editor",
      createdBy: spManager.id,
    });
    expect((await call(rowOnly, R.folder(g.id))).status).toBe(200);
    const make = await mk(rowOnly, { name: "n", parentId: g.id });
    expect(make.status).toBe(403);
    expect((await errOf(make)).code).toBe("space_forbidden");
    const add = await pub(rowOnly, { folderId: g.id });
    expect(add.status).toBe(403);
    expect((await errOf(add)).code).toBe("space_forbidden");
  });
});

describe("publish and copy with folderId", () => {
  it("creates in the folder; folderId alone fixes the space", async () => {
    const f = await mkOk(own, { name: `pub-${tag}` });
    const a = await pubOk(own, { folderId: f.id });
    const kids = await json<FolderChildren>(
      await call(own, R.folderChildren(f.id)),
    );
    expect(kids.items.map((x) => x.id)).toEqual([a.id]);
    const sf = await mkOk(spEditor, { name: `pub-s-${tag}`, spaceId: space });
    const b = await pubOk(spEditor, { folderId: sf.id });
    const sum = await json<ArtifactSummary>(
      await call(spEditor, R.artifact(b.id)),
    );
    expect(sum.space?.id).toBe(space);
  });

  it("an existing id is 400 use_move; a spaceId naming another space is 400 folder_space_mismatch", async () => {
    const f = await mkOk(own, { name: `um-${tag}` });
    const a = await pubOk(own, {});
    const r = await pub(own, { id: a.id, folderId: f.id });
    expect(r.status).toBe(400);
    expect((await errOf(r)).code).toBe("use_move");
    const mm = await pub(own, { folderId: f.id, spaceId: space });
    expect(mm.status).toBe(400);
    expect(await errOf(mm)).toMatchObject({
      code: "bad_request",
      details: { reason: "folder_space_mismatch" },
    });
    const ok = await pub(own, { folderId: f.id, spaceId: own.id });
    expect(ok.status).toBe(201);
  });

  it("MCP publish with an existing id and folderId is use_move too", async () => {
    const f = await mkOk(own, { name: `um2-${tag}` });
    const a = await pubOk(own, {});
    const c = await connect((await createPat(env, own.id, "um")).token, {
      env: ON,
    });
    try {
      const r = await tool(c, "publish_artifact", {
        id: a.id,
        folderId: f.id,
        title: "x",
        format: "markdown",
        content: "y",
      });
      expect(r.isError).toBe(true);
      expect(JSON.stringify(r.content)).toContain("use_move");
    } finally {
      await close(c);
    }
  });

  it("a sealed folder takes nothing in, and is invisible to anyone else", async () => {
    const mem = await createSealedFolder(env, own.id, null, `Memory ${tag}`);
    const r = await pub(own, { folderId: mem.id });
    expect(r.status).toBe(403);
    expect((await errOf(r)).code).toBe("sealed_folder");
    const mk1 = await mk(own, { name: "in", parentId: mem.id });
    expect(mk1.status).toBe(403);
    expect((await errOf(mk1)).code).toBe("sealed_folder");
    expect((await pub(stranger, { folderId: mem.id })).status).toBe(404);
    expect((await call(stranger, R.folder(mem.id))).status).toBe(404);
    const t = await call(own, R.trashFolder(mem.id), { method: "POST" });
    expect(t.status).toBe(403);
    expect((await errOf(t)).code).toBe("sealed_folder");
    const src = await pubOk(own, {});
    const cp = await call(own, R.copyArtifact(src.id), {
      method: "POST",
      body: { folderId: mem.id },
    });
    expect(cp.status).toBe(403);
    expect((await errOf(cp)).code).toBe("sealed_folder");
  });

  it("copy files the copy in the folder", async () => {
    const f = await mkOk(own, { name: `cp-${tag}` });
    const src = await pubOk(own, {});
    const cp = await call(own, R.copyArtifact(src.id), {
      method: "POST",
      body: { folderId: f.id },
    });
    expect(cp.status).toBe(201);
    const copy = await json<ArtifactSummary>(cp);
    const kids = await json<FolderChildren>(
      await call(own, R.folderChildren(f.id)),
    );
    expect(kids.items.map((x) => x.id)).toEqual([copy.id]);
    const bad = await call(own, R.copyArtifact(src.id), {
      method: "POST",
      body: { folderId: newId() },
    });
    expect(bad.status).toBe(404);
  });

  it("a plan-locked owner still makes, renames, trashes and restores in My Artifacts", async () => {
    // Creating a page is artifact.create's, not folder.file's: publish and copy
    // with folderId are unchanged under the cap (folders.plan-cap.test.ts
    // pins the REST, PAT and MCP answers).
    const locked = withCap(own.m, "plan");
    const f = await makeFolder(env, locked, { name: `lock-${tag}` });
    const r = await renameFolder(env, locked, f.id, `lock2-${tag}`);
    expect(r.name).toBe(`lock2-${tag}`);
    await trashFolder(env, locked, f.id);
    const back = await restoreFolder(env, locked, f.id);
    expect(back.deletedAt).toBeNull();
  });

  it("a restricted or guest caller cannot make or add", async () => {
    const f = await mkOk(own, { name: `cap-${tag}` });
    for (const cap of ["restricted", "guest"] as const) {
      const capped = withCap(own.m, cap);
      await expect(
        makeFolder(env, capped, { name: `c-${cap}-${tag}` }),
      ).rejects.toMatchObject({ code: "folder_add_owner_only" });
      await expect(
        renameFolder(env, capped, f.id, "zz"),
      ).rejects.toBeInstanceOf(ApiError);
      await expect(
        publish(
          ON,
          capped,
          { title: "p", format: "markdown", content: "x", folderId: f.id },
          null,
          undefined,
          "create",
        ),
      ).rejects.toMatchObject({ code: "folder_add_owner_only" });
    }
  });
});

describe("caps and principals", () => {
  it("a restricted Editor of a shared space cannot make, rename, file or trash", async () => {
    const f = await mkOk(spEditor, { name: `rcap-${tag}`, spaceId: space });
    const restricted = withCap(spEditor.m, "restricted");
    await expect(
      makeFolder(env, restricted, { name: "r", parentId: f.id }),
    ).rejects.toBeInstanceOf(ApiError);
    await expect(
      renameFolder(env, restricted, f.id, "zz"),
    ).rejects.toBeInstanceOf(ApiError);
    await expect(
      publish(
        ON,
        restricted,
        { title: "p", format: "markdown", content: "x", folderId: f.id },
        null,
        undefined,
        "create",
      ),
    ).rejects.toBeInstanceOf(ApiError);
    await expect(trashFolder(env, restricted, f.id)).rejects.toBeInstanceOf(
      ApiError,
    );
  });

  it("cookie and PAT give the same member-visible folder", async () => {
    const f = await mkOk(own, { name: `pat-${tag}` });
    const viaCookie = await (await call(own, R.folder(f.id))).text();
    const token = (await createPat(env, own.id, "p")).token;
    const viaPat = await (await api(app, R.folder(f.id), token, {}, ON)).text();
    expect(viaPat).toBe(viaCookie);
    const made = await api(
      app,
      R.folders,
      token,
      { method: "POST", body: { name: `pat2-${tag}` } },
      ON,
    );
    expect(made.status).toBe(201);
  });

  it("a member who lost the space reads nothing more", async () => {
    const lost = await person("lost");
    const sp = await sharedSpace([[lost, "editor"]]);
    const f = await mkOk(lost, { name: `lost-${tag}`, spaceId: sp });
    expect((await call(lost, R.folder(f.id))).status).toBe(200);
    await db().delete(spaceMembers).where(eq(spaceMembers.userId, lost.id));
    expect((await call(lost, R.folder(f.id))).status).toBe(404);
    expect((await mk(lost, { name: "n", parentId: f.id })).status).toBe(404);
  });
});

describe("list and search by folderId", () => {
  let top: Folder;
  let sub: Folder;
  let word: string;
  const ids: Record<string, string> = {};
  beforeAll(async () => {
    word = `needle${tag}`.replace(/\d/g, "q");
    top = await mkOk(own, { name: `ls-${tag}` });
    sub = await mkOk(own, { name: "sub", parentId: top.id });
    ids.root = (await pubOk(own, { title: word })).id;
    ids.inTop = (await pubOk(own, { folderId: top.id, title: word })).id;
    ids.inSub = (await pubOk(own, { folderId: sub.id, title: word })).id;
  });

  it("list returns direct children only", async () => {
    const r = await json<FolderChildren>(
      await call(own, `${R.artifacts}?folderId=${top.id}`),
    );
    expect(r.folders.map((f) => f.id)).toEqual([sub.id]);
    expect(r.items.map((a) => a.id)).toEqual([ids.inTop]);
  });

  it("a spaceId that differs from the folder's is folder_space_mismatch", async () => {
    const r = await call(
      own,
      `${R.artifacts}?folderId=${top.id}&spaceId=${space}`,
    );
    expect(r.status).toBe(400);
    const s = await call(
      own,
      `${R.search}?folderId=${top.id}&spaceId=${space}`,
    );
    expect(s.status).toBe(400);
  });

  it("search filters to the whole subtree", async () => {
    const r = await json<Page<SearchHit>>(
      await call(own, `${R.search}?q=${word}&folderId=${top.id}`),
    );
    expect(r.items.map((a) => a.id).sort()).toEqual(
      [ids.inTop, ids.inSub].sort(),
    );
    const all = await json<Page<SearchHit>>(
      await call(own, `${R.search}?q=${word}`),
    );
    expect(all.items.map((a) => a.id)).toContain(ids.root);
  });

  it("a row-only person lists and searches inside; a page outside shows nothing", async () => {
    await insertShareRow({
      resourceId: top.id,
      granteeId: rowOnly.email,
      role: "viewer",
      createdBy: own.id,
    });
    const r = await json<FolderChildren>(
      await call(rowOnly, `${R.artifacts}?folderId=${top.id}`),
    );
    expect(r.items.map((a) => a.id)).toEqual([ids.inTop]);
    const s = await json<Page<SearchHit>>(
      await call(rowOnly, `${R.search}?q=${word}&folderId=${top.id}`),
    );
    expect(s.items.map((a) => a.id).sort()).toEqual(
      [ids.inTop, ids.inSub].sort(),
    );
    expect(s.items.map((a) => a.id)).not.toContain(ids.root);
  });

  it("paginates folders first, then pages", async () => {
    const f = await mkOk(own, { name: `pg-${tag}` });
    const subs = [];
    for (const n of ["b", "a", "c"])
      subs.push((await mkOk(own, { name: n, parentId: f.id })).id);
    const pages = [];
    for (let i = 0; i < 3; i++)
      pages.push((await pubOk(own, { folderId: f.id })).id);
    const seenFolders: string[] = [];
    const seenPages: string[] = [];
    let cursor: string | null = null;
    let rounds = 0;
    do {
      const q: string = `limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
      const r = await json<FolderChildren>(
        await call(own, `${R.folderChildren(f.id)}?${q}`),
      );
      expect(r.folders.length + r.items.length).toBeLessThanOrEqual(2);
      // Folders only ever come before pages.
      if (seenPages.length) expect(r.folders).toEqual([]);
      seenFolders.push(...r.folders.map((x) => x.name));
      seenPages.push(...r.items.map((x) => x.id));
      cursor = r.nextCursor;
      rounds++;
    } while (cursor && rounds < 10);
    expect(seenFolders).toEqual(["a", "b", "c"]);
    expect(seenPages.sort()).toEqual(pages.sort());
    expect(
      (await call(own, `${R.folderChildren(f.id)}?cursor=f.zz`)).status,
    ).toBe(400);
  });
});

describe("MCP parity", () => {
  const text = (r: ToolResult) => JSON.stringify(r.content);
  it("the folder tools agree with REST", async () => {
    const c = await connect((await createPat(env, own.id, "mcp")).token, {
      env: ON,
    });
    try {
      const made = await tool(c, "create_folder", { name: `mcp-${tag}` });
      expect(made.isError).toBeFalsy();
      const f = made.structuredContent as unknown as Folder;
      expect(f).toMatchObject({ name: `mcp-${tag}`, spaceId: own.id });
      const dup = await tool(c, "create_folder", { name: `MCP-${tag}` });
      expect(dup.isError).toBe(true);
      expect(text(dup)).toContain("folder_name_taken");
      const pubd = await tool(c, "publish_artifact", {
        title: "m",
        format: "markdown",
        content: "# m",
        folderId: f.id,
      });
      expect(pubd.isError).toBeFalsy();
      const pid = (pubd.structuredContent as { id: string }).id;
      const got = await tool(c, "get_folder", { id: f.id });
      const body = got.structuredContent as unknown as {
        folder: FolderDetail;
        items: ArtifactSummary[];
        folders: Folder[];
      };
      expect(body.folder.access).toBe("owner");
      expect(body.items.map((a) => a.id)).toEqual([pid]);
      const viaList = await tool(c, "list_artifacts", { folderId: f.id });
      expect(
        (viaList.structuredContent as unknown as FolderChildren).items.map(
          (a) => a.id,
        ),
      ).toEqual([pid]);
      const found = await tool(c, "search_artifacts", { folderId: f.id });
      expect(
        (found.structuredContent as unknown as Page<SearchHit>).items.map(
          (a) => a.id,
        ),
      ).toEqual([pid]);
      const ren = await tool(c, "rename_folder", { id: f.id, name: "Renamed" });
      expect((ren.structuredContent as unknown as Folder).name).toBe("Renamed");
      const tr = await tool(c, "trash_folder", { id: f.id });
      expect(tr.structuredContent).toEqual({ pages: 1 });
      expect((await tool(c, "get_folder", { id: f.id })).isError).toBe(true);
      const back = await tool(c, "restore_folder", { id: f.id });
      expect(
        (back.structuredContent as unknown as Folder).deletedAt,
      ).toBeNull();
    } finally {
      await close(c);
    }
  });

  it("a row-only person and a stranger see what REST shows", async () => {
    const f = await mkOk(own, { name: `mcprow-${tag}` });
    await insertShareRow({
      resourceId: f.id,
      granteeId: rowOnly.email,
      role: "editor",
      createdBy: own.id,
    });
    const row = await connect((await createPat(env, rowOnly.id, "r")).token, {
      env: ON,
    });
    const out = await connect((await createPat(env, stranger.id, "s")).token, {
      env: ON,
    });
    try {
      const got = await tool(row, "get_folder", { id: f.id });
      const detail = (
        got.structuredContent as unknown as { folder: FolderDetail }
      ).folder;
      expect(detail.spaceId).toBeUndefined();
      expect(detail.access).toBe("editor");
      const make = await tool(row, "create_folder", {
        name: "n",
        parentId: f.id,
      });
      expect(text(make)).toContain("folder_add_owner_only");
      const nope = await tool(out, "get_folder", { id: f.id });
      const missing = await tool(out, "get_folder", { id: newId() });
      expect(nope.isError).toBe(true);
      expect(text(nope)).toBe(text(missing));
      expect(
        (await tool(out, "list_artifacts", { folderId: f.id })).isError,
      ).toBe(true);
      expect(
        (await tool(out, "search_artifacts", { folderId: f.id })).isError,
      ).toBe(true);
      expect((await tool(out, "trash_folder", { id: f.id })).isError).toBe(
        true,
      );
    } finally {
      await close(row);
      await close(out);
    }
  });
});

describe("Trash folders pagination and ancestor filtering", () => {
  it("paginates trashed folders via folderCursor / nextFolderCursor and omits them when folders.enabled is false", async () => {
    const p = await person("trashpg");
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      const f = await mkOk(p, { name: `tp-${i}-${tag}` });
      const tr = await call(p, R.trashFolder(f.id), { method: "POST" });
      expect(tr.status).toBe(200);
      ids.push(f.id);
    }

    const seen: string[] = [];
    let folderCursor: string | null = null;
    let rounds = 0;
    do {
      const qs: string = `limit=2${folderCursor ? `&folderCursor=${encodeURIComponent(folderCursor)}` : ""}`;
      const r = await json<{
        items: unknown[];
        nextCursor: string | null;
        folders?: { id: string }[];
        nextFolderCursor?: string | null;
      }>(await call(p, `${R.trash}?${qs}`));
      expect(r.folders?.length ?? 0).toBeLessThanOrEqual(2);
      seen.push(...(r.folders ?? []).map((f) => f.id));
      folderCursor = r.nextFolderCursor ?? null;
      rounds++;
    } while (folderCursor && rounds < 10);

    expect(rounds).toBeGreaterThanOrEqual(3);
    expect(new Set(seen).size).toBe(5);
    expect(seen.sort()).toEqual(ids.sort());

    // Flag off: folders and nextFolderCursor are both omitted.
    const OFF = {
      ...(env as object),
      PLAN: "paid",
      FEATURES: "spaces",
      FLAG_OVERRIDES: "folders.enabled=false",
    } as Env;
    const offRes = await json<Record<string, unknown>>(
      await call(p, `${R.trash}?limit=2`, {}, OFF),
    );
    expect(offRes.folders).toBeUndefined();
    expect(offRes.nextFolderCursor).toBeUndefined();
  });

  it("hides a trashed child folder from Trash once its parent is also trashed", async () => {
    const p = await person("trashanc");
    const parent = await mkOk(p, { name: `parent-${tag}` });
    const child = await mkOk(p, {
      name: `child-${tag}`,
      parentId: parent.id,
    });

    // Trash child first: child appears in Trash.
    expect(
      (await call(p, R.trashFolder(child.id), { method: "POST" })).status,
    ).toBe(200);
    const afterChild = await json<{ folders?: { id: string }[] }>(
      await call(p, R.trash),
    );
    expect((afterChild.folders ?? []).map((f) => f.id)).toContain(child.id);

    // Then trash parent: only parent is directly restorable; child must not be listed.
    expect(
      (await call(p, R.trashFolder(parent.id), { method: "POST" })).status,
    ).toBe(200);
    const afterParent = await json<{ folders?: { id: string }[] }>(
      await call(p, R.trash),
    );
    const ids = (afterParent.folders ?? []).map((f) => f.id);
    expect(ids).toContain(parent.id);
    expect(ids).not.toContain(child.id);

    // Restoring parent makes the still-trashed child directly restorable again.
    expect(
      (await call(p, R.restoreFolder(parent.id), { method: "POST" })).status,
    ).toBe(200);
    const afterRestore = await json<{ folders?: { id: string }[] }>(
      await call(p, R.trash),
    );
    const idsAfterRestore = (afterRestore.folders ?? []).map((f) => f.id);
    expect(idsAfterRestore).not.toContain(parent.id);
    expect(idsAfterRestore).toContain(child.id);
  });
});
