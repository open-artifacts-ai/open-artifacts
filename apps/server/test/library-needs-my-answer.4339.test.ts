// #4339: `asks=for_me` ("Needs my answer") on the Library list, a folder's
// children (and the flat folder list) and search. Same semantics as
// filter=needs_answer (#1623): an open ask addressed to the caller, on a page
// the caller may read comments on.
import { env } from "cloudflare:workers";
import {
  type ArtifactSummary,
  type Folder,
  type FolderChildren,
  type Member,
  newId,
  type Page,
  R,
  type SearchHit,
} from "@oa/shared";
import { beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import type { Env } from "../src/env.js";
import {
  addThread,
  answerAsk,
  type CommentWho,
} from "../src/services/comments.js";
import { getUser } from "../src/services/users.js";
import { api, login } from "./helpers.js";

const app = createApp();
const tag = newId().slice(0, 6).toLowerCase();
const word = `needsme${tag}`.replace(/\d/g, "x");

const ON = {
  ...(env as object),
  PLAN: "paid",
  FEATURES: "spaces",
  FLAG_OVERRIDES: "folders.enabled=true",
} as Env;

type U = { cookie: string; userId: string; member: Member; email: string };
async function mk(prefix: string): Promise<U> {
  const email = `${prefix}-${tag}@x.com`;
  const l = await login(email, "member");
  const m = await getUser(ON, l.userId);
  if (!m) throw new Error("no user");
  return { ...l, member: m, email };
}

let owner: U;
let reader: U;
let other: U;
let stranger: U;
beforeAll(async () => {
  owner = await mk("n-owner");
  reader = await mk("n-reader");
  other = await mk("n-other");
  stranger = await mk("n-stranger");
});

const call = (
  u: U | null,
  path: string,
  init: { method?: string; body?: unknown } = {},
) => api(app, path, u?.cookie ?? null, init, ON);
const json = async <T>(r: Response) => (await r.json()) as T;
const who = (u: U): CommentWho => ({ kind: "user", id: u.userId });
const view = (u: U) => ({ userId: u.userId, short: null, moderator: true });
const OPTS = [
  { id: "a", label: "Option A" },
  { id: "b", label: "Option B" },
];

/** A page the reader and the other person may both comment on. */
async function page(
  body: { title?: string; format?: string; folderId?: string } = {},
): Promise<string> {
  const format = body.format ?? "markdown";
  const r = await call(owner, R.artifacts, {
    method: "POST",
    body: {
      title: body.title ?? `${word} page`,
      format,
      content: format === "html" ? `<p>${word}</p>` : `# ${word}`,
      ...(body.folderId ? { folderId: body.folderId } : {}),
    },
  });
  expect(r.status).toBe(201);
  const { id } = await json<{ id: string }>(r);
  for (const u of [reader, other])
    await call(owner, R.shares(id), {
      method: "PUT",
      body: { email: u.email, role: "commenter" },
    });
  return id;
}

/** The owner's ask on `id`, addressed to `to`. */
async function ask(id: string, to: U[]) {
  const t = await addThread(
    ON,
    { id, format: "markdown", currentVersion: 1 } as never,
    who(owner),
    view(owner),
    {
      anchor: { kind: "note" },
      body: "Which one?",
      ask: {
        question: "Which one do we ship?",
        options: OPTS,
        to: to.map((u) => ({ key: u.userId })),
      },
    },
    { moderator: true },
  );
  return { tid: t.id, cid: t.comments[0]?.id as string };
}

async function folder(name: string, parentId?: string): Promise<Folder> {
  const r = await call(owner, R.folders, {
    method: "POST",
    body: { name: `${name} ${tag}`, ...(parentId ? { parentId } : {}) },
  });
  expect(r.status).toBe(201);
  return json<Folder>(r);
}

async function list(u: U, qs: string) {
  const r = await call(u, `${R.artifacts}?${qs}`);
  expect(r.status).toBe(200);
  return json<Page<ArtifactSummary>>(r);
}
const ids = (p: { items: { id: string }[] }) => p.items.map((a) => a.id);

describe("GET /api/v1/artifacts?asks=for_me", () => {
  let mine: string;
  let othersOnly: string;
  let answered: string;
  let withdrawn: string;
  let trashed: string;
  let plain: string;
  beforeAll(async () => {
    mine = await page({ title: `${word} mine`, format: "html" });
    await ask(mine, [reader]);
    othersOnly = await page({ title: `${word} others` });
    await ask(othersOnly, [other]);
    answered = await page({ title: `${word} answered` });
    const a = await ask(answered, [reader]);
    await answerAsk(
      ON,
      answered,
      a.tid,
      a.cid,
      who(reader),
      view(reader),
      "a",
      undefined,
      { interactive: true },
      { canDecide: true, guest: false },
    );
    withdrawn = await page({ title: `${word} withdrawn` });
    const w = await ask(withdrawn, [reader]);
    expect(
      (
        await call(owner, R.commentWithdraw(withdrawn, w.tid, w.cid), {
          method: "POST",
          body: {},
        })
      ).status,
    ).toBe(200);
    trashed = await page({ title: `${word} trashed` });
    await ask(trashed, [reader]);
    expect(
      (await call(owner, R.artifact(trashed), { method: "DELETE" })).status,
    ).toBe(204);
    plain = await page({ title: `${word} plain` });
  });

  it("lists only pages with an open ask addressed to the caller", async () => {
    const got = ids(await list(reader, "asks=for_me&limit=100"));
    expect(got).toContain(mine);
    for (const id of [othersOnly, answered, withdrawn, trashed, plain])
      expect(got).not.toContain(id);
    // The person asked elsewhere sees only their own.
    const theirs = ids(await list(other, "asks=for_me&limit=100"));
    expect(theirs).toContain(othersOnly);
    expect(theirs).not.toContain(mine);
  });

  it("matches filter=needs_answer exactly", async () => {
    const a = ids(await list(reader, "asks=for_me&limit=100"));
    const b = ids(await list(reader, "filter=needs_answer&limit=100"));
    expect(a).toEqual(b);
  });

  it("composes with format and sort, and pages with the cursor", async () => {
    const more = await page({ title: `${word} aaa more`, format: "markdown" });
    await ask(more, [reader]);
    const html = ids(await list(reader, "asks=for_me&format=html&limit=100"));
    expect(html).toContain(mine);
    expect(html).not.toContain(more);
    const md = ids(await list(reader, "asks=for_me&format=markdown&limit=100"));
    expect(md).toContain(more);
    expect(md).not.toContain(mine);

    const byTitle = ids(await list(reader, "asks=for_me&sort=title&limit=100"));
    expect(byTitle.indexOf(more)).toBeLessThan(byTitle.indexOf(mine));

    const seen: string[] = [];
    let cursor: string | null = null;
    let rounds = 0;
    do {
      const p = await list(
        reader,
        `asks=for_me&limit=1${cursor ? `&cursor=${cursor}` : ""}`,
      );
      for (const a of p.items) expect(a.asksForYou).toBeGreaterThan(0);
      seen.push(...ids(p));
      cursor = p.nextCursor;
      rounds++;
    } while (cursor && rounds < 50);
    expect(seen).toContain(mine);
    expect(seen).toContain(more);
    expect(new Set(seen).size).toBe(seen.length);
    expect(rounds).toBeGreaterThan(1);
  });

  it("never leaks a page the caller cannot open, and is 401 signed out", async () => {
    // The stranger was never shared: nothing, even though nobody asked them.
    expect(ids(await list(stranger, "asks=for_me&limit=100"))).not.toContain(
      mine,
    );
    expect((await call(null, `${R.artifacts}?asks=for_me`)).status).toBe(401);
  });

  it("refuses an unknown asks value", async () => {
    expect((await call(reader, `${R.artifacts}?asks=everyone`)).status).toBe(
      400,
    );
  });
});

describe("GET /api/v1/folders/:id/children?asks=for_me", () => {
  let top: Folder;
  let sub: Folder;
  let quiet: Folder;
  let inTop: string;
  let plainInTop: string;
  let inSub: string;
  beforeAll(async () => {
    top = await folder("Projects");
    sub = await folder("Nested", top.id);
    quiet = await folder("Archive");
    // The owner is asked here: folders open to their owner at every depth.
    inTop = await page({ title: `${word} top asked`, folderId: top.id });
    await ask(inTop, [owner]);
    plainInTop = await page({ title: `${word} top plain`, folderId: top.id });
    inSub = await page({ title: `${word} sub asked`, folderId: sub.id });
    await ask(inSub, [owner]);
    // No ask at all: the asker's own user decides, so an ask the owner
    // placed would wait on them too (#2381).
    await page({ title: `${word} quiet`, folderId: quiet.id });
  });

  const children = async (f: Folder, qs = "") => {
    const r = await call(owner, `${R.folderChildren(f.id)}?${qs}`);
    expect(r.status).toBe(200);
    return json<FolderChildren>(r);
  };

  it("lists only the folder's direct matching pages, and no subfolders", async () => {
    const all = await children(top);
    expect(all.folders.map((f) => f.id)).toContain(sub.id);
    expect(ids(all)).toEqual(expect.arrayContaining([inTop, plainInTop]));

    const only = await children(top, "asks=for_me");
    expect(only.folders).toEqual([]);
    expect(ids(only)).toEqual([inTop]);
    expect(only.nextCursor).toBeNull();
  });

  it("works at any depth", async () => {
    const only = await children(sub, "asks=for_me");
    expect(ids(only)).toEqual([inSub]);
  });

  it("is empty for a folder where nothing waits on the caller", async () => {
    const only = await children(quiet, "asks=for_me");
    expect(only).toEqual({ folders: [], items: [], nextCursor: null });
  });

  it("pages with the cursor", async () => {
    const extra = await page({
      title: `${word} top asked 2`,
      folderId: top.id,
    });
    await ask(extra, [owner]);
    const first = await children(top, "asks=for_me&limit=1");
    expect(first.folders).toEqual([]);
    expect(first.items).toHaveLength(1);
    expect(first.nextCursor).not.toBeNull();
    const second = await children(
      top,
      `asks=for_me&limit=1&cursor=${first.nextCursor}`,
    );
    expect([...ids(first), ...ids(second)].sort()).toEqual(
      [inTop, extra].sort(),
    );
  });

  it("the flat list by folderId filters the same way", async () => {
    const p = await list(owner, `folderId=${top.id}&asks=for_me&limit=100`);
    expect(ids(p)).toContain(inTop);
    expect(ids(p)).not.toContain(plainInTop);
  });

  it("is 404 for a folder the caller cannot open, and 401 signed out", async () => {
    expect(
      (await call(stranger, `${R.folderChildren(top.id)}?asks=for_me`)).status,
    ).toBe(404);
    expect(
      (await call(null, `${R.folderChildren(top.id)}?asks=for_me`)).status,
    ).toBe(401);
  });
});

describe("GET /api/v1/search?asks=for_me", () => {
  let asked: string;
  let askedMd: string;
  let notAsked: string;
  beforeAll(async () => {
    asked = await page({ title: `${word} search asked`, format: "html" });
    await ask(asked, [reader]);
    askedMd = await page({ title: `${word} search asked md` });
    await ask(askedMd, [reader]);
    notAsked = await page({ title: `${word} search other` });
    await ask(notAsked, [other]);
  });

  const search = async (u: U, qs: string) => {
    const r = await call(u, `${R.search}?${qs}`);
    expect(r.status).toBe(200);
    return json<Page<SearchHit>>(r);
  };

  it("keeps only hits with an open ask for the caller", async () => {
    const all = ids(await search(reader, `q=${word}&limit=100`));
    expect(all).toEqual(expect.arrayContaining([asked, askedMd, notAsked]));
    const only = ids(await search(reader, `q=${word}&asks=for_me&limit=100`));
    expect(only).toEqual(expect.arrayContaining([asked, askedMd]));
    expect(only).not.toContain(notAsked);
  });

  it("is a filter on its own, and composes with format", async () => {
    const alone = ids(await search(reader, "asks=for_me&limit=100"));
    expect(alone).toEqual(expect.arrayContaining([asked, askedMd]));
    expect(alone).not.toContain(notAsked);
    const html = ids(
      await search(reader, `q=${word}&asks=for_me&format=html&limit=100`),
    );
    expect(html).toContain(asked);
    expect(html).not.toContain(askedMd);
  });

  it("never leaks to someone else, and is 401 signed out", async () => {
    const theirs = ids(await search(other, `q=${word}&asks=for_me&limit=100`));
    expect(theirs).toContain(notAsked);
    expect(theirs).not.toContain(asked);
    expect(
      ids(await search(stranger, `q=${word}&asks=for_me&limit=100`)),
    ).toEqual([]);
    expect((await call(null, `${R.search}?asks=for_me`)).status).toBe(401);
  });
});
