// #4372: `GET /api/v1/artifacts?unfiled=true` is the Library root: only pages
// in no folder. It composes with scope (all, mine, space), sort and keyset
// cursors; moving a page into a folder drops it, moving it back restores it.
// Without it (the default, Shared with me, Search, a folder list, MCP) the
// list stays cross-folder.
import { env } from "cloudflare:workers";
import {
  type AccessChangePreview,
  type ArtifactSummary,
  type Folder,
  ListQuerySchema,
  McpListQuerySchema,
  newId,
  type Page,
  R,
  type SearchHit,
} from "@oa/shared";
import { beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { getDb } from "../src/db/client.js";
import { spaceMembers, spaces } from "../src/db/schema.js";
import type { Env } from "../src/env.js";
import { api, login } from "./helpers.js";

const app = createApp();
const tag = newId().slice(0, 6).toLowerCase();
const word = `unfiled${tag}`.replace(/\d/g, "q");

const ON = {
  ...(env as object),
  PLAN: "paid",
  FEATURES: "spaces",
  FLAG_OVERRIDES: "folders.enabled=true",
} as Env;

type Who = { cookie: string; userId: string; email: string };
const person = async (name: string): Promise<Who> => {
  const email = `unf-${name}-${tag}@x.com`;
  return { ...(await login(email, "member")), email };
};

const call = (
  who: Who,
  path: string,
  init: { method?: string; body?: unknown } = {},
) => api(app, path, who.cookie, init, ON);

async function page(
  who: Who,
  title: string,
  extra: Record<string, unknown> = {},
): Promise<string> {
  const r = await call(who, R.artifacts, {
    method: "POST",
    body: {
      title: `${word} ${title}`,
      format: "markdown",
      content: `# ${word} ${title}`,
      visibility: "private",
      ...extra,
    },
  });
  expect(r.status, await r.clone().text()).toBe(201);
  return ((await r.json()) as { id: string }).id;
}

async function folder(who: Who, body: Record<string, unknown>) {
  const r = await call(who, R.folders, { method: "POST", body });
  expect(r.status, await r.clone().text()).toBe(201);
  return (await r.json()) as Folder;
}

async function movePage(who: Who, id: string, folderId: string | null) {
  const p = await call(who, R.moveArtifactFolder(id), {
    method: "POST",
    body: { folderId },
  });
  expect(p.status, await p.clone().text()).toBe(200);
  const preview = (await p.json()) as AccessChangePreview;
  if (!preview.confirmToken) return;
  const c = await call(who, R.moveArtifactFolder(id), {
    method: "POST",
    body: { folderId, confirmToken: preview.confirmToken },
  });
  expect(c.status).toBe(200);
}

/** Every page of the list for `query`, in order, following `nextCursor`. */
async function all(who: Who, query: string, limit = 100): Promise<string[]> {
  const out: string[] = [];
  let cursor: string | null = null;
  do {
    const r = await call(
      who,
      `${R.artifacts}?limit=${limit}&${query}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
    );
    expect(r.status, await r.clone().text()).toBe(200);
    const p = (await r.json()) as Page<ArtifactSummary>;
    out.push(...p.items.map((i) => i.id));
    cursor = p.nextCursor;
  } while (cursor);
  return out;
}

let owner: Who;
let friend: Who;
let roots: string[];
let filed: string;
let nested: string;
let top: Folder;
let child: Folder;

beforeAll(async () => {
  owner = await person("owner");
  friend = await person("friend");
  top = await folder(owner, { name: `Top ${tag}` });
  child = await folder(owner, { name: "Child", parentId: top.id });
  roots = [
    await page(owner, "root a"),
    await page(owner, "root b"),
    await page(owner, "root c"),
  ];
  filed = await page(owner, "filed", { folderId: top.id });
  nested = await page(owner, "nested", { folderId: child.id });
});

describe("unfiled=true (#4372)", () => {
  it("keeps agentVia last and stays REST-only (MCP list_artifacts unchanged)", () => {
    const keys = Object.keys(ListQuerySchema.shape);
    expect(keys.at(-1)).toBe("agentVia");
    expect(keys).toContain("unfiled");
    expect(Object.keys(McpListQuerySchema.shape)).not.toContain("unfiled");
    // MCP input drops the key: list_artifacts stays cross-folder.
    expect(McpListQuerySchema.parse({ unfiled: true })).not.toHaveProperty(
      "unfiled",
    );
  });

  it("lists only root pages for scope=all and scope=mine", async () => {
    for (const scope of ["all", "mine"]) {
      const ids = await all(owner, `scope=${scope}&unfiled=true`);
      expect(ids).toEqual(expect.arrayContaining(roots));
      expect(ids).not.toContain(filed);
      expect(ids).not.toContain(nested);
    }
  });

  it("defaults to cross-folder without it, and with unfiled=false", async () => {
    for (const q of ["scope=all", "scope=mine", "scope=all&unfiled=false"]) {
      const ids = await all(owner, q);
      expect(ids).toEqual(expect.arrayContaining([...roots, filed, nested]));
    }
  });

  it("composes with every sort and keyset pagination", async () => {
    for (const sort of ["updated", "created", "title"]) {
      const paged = await all(owner, `scope=mine&unfiled=true&sort=${sort}`, 1);
      const whole = await all(owner, `scope=mine&unfiled=true&sort=${sort}`);
      expect(paged).toEqual(whole);
      expect(new Set(paged).size).toBe(paged.length);
      expect(paged).toEqual(expect.arrayContaining(roots));
      expect(paged).not.toContain(filed);
      expect(paged).not.toContain(nested);
    }
  });

  it("drops a page moved into a folder and restores it when moved back", async () => {
    const id = await page(owner, "mover");
    expect(await all(owner, "scope=all&unfiled=true")).toContain(id);
    await movePage(owner, id, top.id);
    expect(await all(owner, "scope=all&unfiled=true")).not.toContain(id);
    expect(await all(owner, "scope=all")).toContain(id);
    await movePage(owner, id, null);
    expect(await all(owner, "scope=all&unfiled=true")).toContain(id);
  });

  it("is ignored by a folder's own list", async () => {
    const r = await call(
      owner,
      `${R.artifacts}?folderId=${top.id}&unfiled=true`,
    );
    expect(r.status, await r.clone().text()).toBe(200);
    const p = (await r.json()) as Page<ArtifactSummary>;
    expect(p.items.map((i) => i.id)).toContain(filed);
  });

  it("leaves Shared with me and Search cross-folder", async () => {
    const theirs = await folder(friend, { name: `Theirs ${tag}` });
    const sharedFiled = await page(friend, "shared filed", {
      folderId: theirs.id,
    });
    const s = await api(
      app,
      R.shares(sharedFiled),
      friend.cookie,
      { method: "PUT", body: { email: owner.email, role: "viewer" } },
      ON,
    );
    expect(s.status, await s.clone().text()).toBe(200);
    expect(await all(owner, "scope=shared")).toContain(sharedFiled);
    // Owner cannot see friend's personal folder, so the shared doc must stay
    // visible on owner's "All" root while remaining hidden on friend's root.
    expect(await all(owner, "scope=all&unfiled=true")).toContain(sharedFiled);
    expect(await all(friend, "scope=all&unfiled=true")).not.toContain(
      sharedFiled,
    );

    const r = await call(owner, `${R.search}?q=${word}&limit=50`);
    expect(r.status).toBe(200);
    const hits = ((await r.json()) as Page<SearchHit>).items.map((h) => h.id);
    expect(hits).toEqual(expect.arrayContaining([filed, nested]));
  });

  it("narrows a shared space's root to its unfiled pages", async () => {
    const spaceId = newId();
    const db = getDb(env);
    await db.insert(spaces).values({
      id: spaceId,
      kind: "shared",
      name: `unf-sp-${tag}`,
      allMembersRole: null,
      publicLinks: 1,
      createdAt: Date.now(),
    });
    await db.insert(spaceMembers).values({
      spaceId,
      userId: owner.userId,
      role: "editor",
      source: "manual",
      createdAt: Date.now(),
    });
    const team = await folder(owner, { name: `Team ${tag}`, spaceId });
    const spRoot = await page(owner, "space root", { spaceId });
    const spFiled = await page(owner, "space filed", {
      spaceId,
      folderId: team.id,
    });
    const q = `scope=space&spaceId=${spaceId}`;
    const rootOnly = await all(owner, `${q}&unfiled=true`, 1);
    expect(rootOnly).toEqual([spRoot]);
    expect(await all(owner, q)).toEqual(
      expect.arrayContaining([spRoot, spFiled]),
    );
  });
});
