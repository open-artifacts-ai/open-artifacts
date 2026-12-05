// #1499 slice 1, PR 3: rule 10 and 11 of the share-row contract for the new
// reads and writes, and one folder read per request. A person who reaches a
// folder only through a share row learns nothing about the folders above it
// or the space it is in, from a `spaceId` sent with it, from `depth`, or from
// publish with an id.
import { env } from "cloudflare:workers";
import {
  type Folder,
  type FolderChildren,
  type FolderDetail,
  type Member,
  newId,
  R,
} from "@oa/shared";
import { beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { callerOf } from "../src/auth/authz.js";
import { createPat } from "../src/auth/pat.js";
import { getDb } from "../src/db/client.js";
import { spaceMembers, spaces } from "../src/db/schema.js";
import type { Env } from "../src/env.js";
import { getFolder, listFolderChildren } from "../src/services/folder-read.js";
import { getUser } from "../src/services/users.js";
import { insertShareRow } from "./folder-fixtures.js";
import { api, login } from "./helpers.js";
import { close, connect, tool } from "./mcp-helpers.js";

const app = createApp();
const tag = newId().slice(0, 6).toLowerCase();
const ON = {
  ...(env as object),
  PLAN: "paid",
  FEATURES: "spaces",
  // #1499: folders are runtime-flagged off in production; exercise the on path.
  FLAG_OVERRIDES: "folders.enabled=true",
} as Env;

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
  p: P,
  path: string,
  init: { method?: string; body?: unknown } = {},
  e: Env = ON,
) => api(app, path, p.cookie, init, e);
const json = async <T>(r: Response) => (await r.json()) as T;
async function mk(p: P, body: Record<string, unknown>): Promise<Folder> {
  const r = await call(p, R.folders, { method: "POST", body });
  expect(r.status).toBe(201);
  return json<Folder>(r);
}
const pub = (p: P, body: Record<string, unknown>) =>
  call(p, R.artifacts, {
    method: "POST",
    body: { title: "t", format: "markdown", content: "# hi", ...body },
  });

let own: P;
let rowOnly: P;
let stranger: P;
/** Top (1), mid (2), inner (3), leaf (4) in own's My Artifacts; rowOnly holds a row on leaf. */
let chain: Folder[];
let kid: Folder;
let hiddenShared: string;
let visibleShared: string;

beforeAll(async () => {
  own = await person("own");
  rowOnly = await person("rowonly");
  stranger = await person("stranger");
  chain = [];
  for (const n of ["top", "mid", "inner", "leaf"])
    chain.push(
      await mk(own, { name: `${n}-${tag}`, parentId: chain.at(-1)?.id }),
    );
  kid = await mk(own, { name: "kid", parentId: chain[3]?.id });
  await insertShareRow({
    resourceId: (chain[3] as Folder).id,
    granteeId: rowOnly.email,
    role: "editor",
    createdBy: own.id,
  });
  const db = getDb(env);
  const mkSpace = async (member?: P) => {
    const id = newId();
    await db.insert(spaces).values({
      id,
      kind: "shared",
      name: `sp-${id}`,
      allMembersRole: null,
      publicLinks: 1,
      createdAt: Date.now(),
    });
    if (member)
      await db.insert(spaceMembers).values({
        spaceId: id,
        userId: member.id,
        role: "viewer",
        source: "manual",
        createdAt: Date.now(),
      });
    return id;
  };
  hiddenShared = await mkSpace();
  visibleShared = await mkSpace(rowOnly);
});

const leaf = () => (chain[3] as Folder).id;

describe("a spaceId sent with a folderId (rule 10)", () => {
  // The spaces a row-only caller cannot see, the folder's own among them.
  const cannotSee = () => [own.id, newId(), hiddenShared];
  const surfaces = (spaceId: string) => [
    ["list", `${R.artifacts}?folderId=${leaf()}&spaceId=${spaceId}`],
    ["search", `${R.search}?folderId=${leaf()}&spaceId=${spaceId}`],
  ];

  it("gives a row-only caller one answer for every space they cannot see, the folder's included", async () => {
    for (const [name] of surfaces("x")) {
      const seen = new Set<string>();
      for (const id of cannotSee()) {
        const path = surfaces(id).find(([n]) => n === name)?.[1] as string;
        const r = await call(rowOnly, path);
        seen.add(`${r.status} ${await r.text()}`);
      }
      expect([name, [...seen].length]).toEqual([name, 1]);
      expect([...seen][0]).toMatch(/^404 /);
    }
  });

  it("a space the caller can see is the plain mismatch, and says nothing of the folder's", async () => {
    for (const [, path] of surfaces(visibleShared)) {
      const r = await call(rowOnly, path);
      expect(r.status).toBe(400);
      expect(await r.text()).not.toContain(own.id);
    }
    const own404 = await call(
      rowOnly,
      `${R.artifacts}?folderId=${leaf()}&spaceId=${rowOnly.id}`,
    );
    expect(own404.status).toBe(400);
  });

  it("publish, copy and make by parentId answer the same for any space the caller cannot see", async () => {
    const src = (await json<{ id: string }>(await pub(own, {}))).id;
    for (const send of [
      (spaceId: string) => pub(rowOnly, { folderId: leaf(), spaceId }),
      (spaceId: string) =>
        call(rowOnly, R.copyArtifact(src), {
          method: "POST",
          body: { folderId: leaf(), spaceId },
        }),
      (spaceId: string) =>
        call(rowOnly, R.folders, {
          method: "POST",
          body: { name: "x", parentId: leaf(), spaceId },
        }),
    ]) {
      const seen = new Set<string>();
      for (const id of cannotSee()) {
        const r = await send(id);
        seen.add(`${r.status} ${await r.text()}`);
      }
      expect([...seen].length).toBe(1);
    }
  });

  it("the same space check as a plain list of that space", async () => {
    const plain = await call(rowOnly, `${R.artifacts}?spaceId=${hiddenShared}`);
    const withFolder = await call(
      rowOnly,
      `${R.artifacts}?folderId=${leaf()}&spaceId=${hiddenShared}`,
    );
    expect(withFolder.status).toBe(plain.status);
  });

  it("the person who opens the space still gets the mismatch", async () => {
    const r = await call(
      own,
      `${R.artifacts}?folderId=${leaf()}&spaceId=${visibleShared}`,
    );
    expect(r.status).toBe(400);
    const same = await call(
      own,
      `${R.artifacts}?folderId=${leaf()}&spaceId=${own.id}`,
    );
    expect(same.status).toBe(200);
  });
});

describe("depth for a row-only caller (rule 10)", () => {
  it("counts from the highest folder they can open, never the hidden ones above", async () => {
    const got = await json<FolderDetail>(await call(rowOnly, R.folder(leaf())));
    expect(got.depth).toBe(1);
    const kids = await json<FolderChildren>(
      await call(rowOnly, R.folderChildren(leaf())),
    );
    expect(kids.folders.map((f) => [f.id, f.depth])).toEqual([[kid.id, 2]]);
    const deep = await json<FolderDetail>(
      await call(rowOnly, R.folder(kid.id)),
    );
    expect(deep.depth).toBe(2);
    expect(deep.breadcrumb.length).toBe(2);
  });

  it("MCP get_folder answers the same", async () => {
    const c = await connect((await createPat(env, rowOnly.id, "d")).token, {
      env: ON,
    });
    try {
      const r = await tool(c, "get_folder", { id: leaf() });
      const body = r.structuredContent as unknown as {
        folder: FolderDetail;
        folders: Folder[];
      };
      expect(body.folder.depth).toBe(1);
      expect(body.folders.map((f) => f.depth)).toEqual([2]);
    } finally {
      await close(c);
    }
  });

  it("the owner sees the real depth", async () => {
    const got = await json<FolderDetail>(await call(own, R.folder(leaf())));
    expect(got.depth).toBe(4);
    const kids = await json<FolderChildren>(
      await call(own, R.folderChildren(leaf())),
    );
    expect(kids.folders[0]?.depth).toBe(5);
  });
});

describe("publish with an id and a folderId or spaceId (rule 11)", () => {
  it("answers an unreadable artifact like a missing one", async () => {
    const theirs = (await json<{ id: string }>(await pub(own, {}))).id;
    const mine = await mk(stranger, { name: `mine-${tag}` });
    for (const extra of [
      { folderId: mine.id },
      { spaceId: stranger.id },
      { folderId: mine.id, spaceId: stranger.id },
    ]) {
      const hidden = await call(stranger, R.artifacts, {
        method: "POST",
        body: {
          title: "t",
          format: "markdown",
          content: "x",
          id: theirs,
          ...extra,
        },
      });
      const missing = await call(stranger, R.artifacts, {
        method: "POST",
        body: {
          title: "t",
          format: "markdown",
          content: "x",
          id: newId(),
          ...extra,
        },
      });
      expect([hidden.status, await hidden.text()]).toEqual([
        missing.status,
        await missing.text(),
      ]);
      expect(hidden.status).toBe(400);
    }
  });
});

describe("one folder read per request", () => {
  /** An env whose DB counts the folder snapshot statement (it carries the ancestor trail). */
  const counted = () => {
    const n = { reads: 0 };
    const DB = new Proxy(ON.DB, {
      get(t, k) {
        if (k === "prepare")
          return (sql: string) => {
            if (sql.includes("json_group_array(json_object")) n.reads++;
            return t.prepare(sql);
          };
        const v = Reflect.get(t, k) as unknown;
        return typeof v === "function" ? (v as () => unknown).bind(t) : v;
      },
    });
    return { n, e: { ...(ON as object), DB } as Env };
  };

  it("get, children and list by folderId read the folder once", async () => {
    const caller = callerOf(rowOnly.m);
    const a = counted();
    await getFolder(a.e, caller, leaf());
    expect(a.n.reads).toBe(1);
    const b = counted();
    await listFolderChildren(b.e, caller, leaf(), { limit: 10 });
    expect(b.n.reads).toBe(1);
    const c = counted();
    const r = await api(app, R.folder(leaf()), rowOnly.cookie, {}, c.e);
    expect(r.status).toBe(200);
    expect(c.n.reads).toBe(1);
  });

  it("MCP get_folder reads it once", async () => {
    const x = counted();
    const c = await connect((await createPat(env, rowOnly.id, "o")).token, {
      env: x.e,
    });
    try {
      x.n.reads = 0;
      const r = await tool(c, "get_folder", { id: leaf() });
      expect(r.isError).toBeFalsy();
      expect(x.n.reads).toBe(1);
    } finally {
      await close(c);
    }
  });
});

describe("child folders page with a seek", () => {
  it("walks mixed-case siblings once each, in name order", async () => {
    const f = await mk(own, { name: `many-${tag}` });
    const names: string[] = [];
    for (let i = 0; i < 12; i++) {
      const n = `${i % 2 ? "N" : "n"}${String(i).padStart(2, "0")}`;
      names.push(n);
      await mk(own, { name: n, parentId: f.id });
    }
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let round = 0; round < 10; round++) {
      const q: string = `limit=5${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
      const r = await json<FolderChildren>(
        await call(own, `${R.folderChildren(f.id)}?${q}`),
      );
      seen.push(...r.folders.map((x) => x.name));
      cursor = r.nextCursor;
      if (!cursor) break;
    }
    expect(seen).toEqual(names);
  });
});
