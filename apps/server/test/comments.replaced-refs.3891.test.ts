import { env } from "cloudflare:workers";
import {
  type Member,
  newId,
  R,
  type CommentThread as Thread,
} from "@oa/shared";
import { beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createPat } from "../src/auth/pat.js";
import type { Env } from "../src/env.js";
import { publish } from "../src/services/artifacts.js";
import {
  addThread,
  type CommentViewer,
  type CommentWho,
} from "../src/services/comments.js";
import { deleteShare, putShare } from "../src/services/shares.js";
import { getUser } from "../src/services/users.js";
import { insertFolder, strayOnSealed } from "./folder-fixtures.js";
import { api, login } from "./helpers.js";
import { close, connect, tool } from "./mcp-helpers.js";

// #3891: a replaced ask card names the card that replaced it on another page.
// Its ids (and title) reach a reader only when that reader can read that page
// now; everyone else, signed out included, sees only that it was withdrawn.

const E = env as unknown as Env;
const app = createApp();
const tag = newId().slice(0, 6).toLowerCase();
type U = { cookie: string; userId: string; member: Member; email: string };
const mk = async (prefix: string): Promise<U> => {
  const email = `${prefix}-${tag}@x.com`;
  const l = await login(email);
  return { ...l, member: (await getUser(E, l.userId)) as Member, email };
};
let owner: U;
let both: U;
let viewerBoth: U;
let onlyOld: U;
let commenter: U;
let oldPage: string;
let newPage: string;
let oldThread: string;

const bot: CommentWho = {
  kind: "user",
  id: "",
  agent: {
    name: "Bot",
    version: null,
    via: { kind: "token", id: "tok-3891" },
    identity: {
      identityId: `id-3891-${tag}`,
      namespace: "ns",
      name: "Bot",
      kind: "claude-code",
    },
  },
};
const OPTS = [
  { id: "a", label: "A" },
  { id: "b", label: "B" },
];
const art = (id: string) =>
  ({ id, format: "html", currentVersion: 1 }) as never;

beforeAll(async () => {
  owner = await mk("rr-owner");
  both = await mk("rr-both");
  viewerBoth = await mk("rr-vboth");
  onlyOld = await mk("rr-old");
  commenter = await mk("rr-cmt");
  bot.id = owner.userId;
  const page = async (title: string, visibility: "public" | "private") =>
    (
      await publish(
        E,
        owner.member,
        {
          title,
          format: "html",
          content: "<p>x</p>",
          comments: "everyone",
          visibility,
        } as never,
        null,
        undefined,
        "create",
      )
    ).id;
  oldPage = await page("Old page", "public");
  newPage = await page("Private new page", "private");
  await putShare(E, owner.member, oldPage, {
    email: onlyOld.email,
    role: "viewer",
  });
  await putShare(E, owner.member, oldPage, {
    email: both.email,
    role: "commenter",
  });
  await putShare(E, owner.member, newPage, {
    email: both.email,
    role: "commenter",
  });
  await putShare(E, owner.member, oldPage, {
    email: viewerBoth.email,
    role: "viewer",
  });
  await putShare(E, owner.member, newPage, {
    email: viewerBoth.email,
    role: "viewer",
  });
  await putShare(E, owner.member, newPage, {
    email: commenter.email,
    role: "commenter",
  });
  const v: CommentViewer = {
    userId: owner.userId,
    short: null,
    moderator: true,
    agent: bot.kind === "user" ? bot.agent : undefined,
  };
  const ask = async (id: string, extra: object = {}) =>
    (await addThread(
      E,
      art(id),
      bot,
      v,
      {
        anchor: { kind: "note" },
        body: "Which?",
        ask: {
          question: "Which one?",
          options: OPTS,
          to: [{ key: both.userId }],
          ...extra,
        },
      },
      { moderator: true },
    )) as Thread;
  const old = await ask(oldPage);
  oldThread = old.id;
  await ask(newPage, {
    replaces: {
      artifactId: oldPage,
      threadId: old.id,
      commentId: old.comments[0]?.id,
    },
  });
});

const ref = (threads: Thread[]) =>
  threads.find((t) => t.id === oldThread)?.comments[0]?.ask?.withdrawn;
const rest = async (cookie?: string) => {
  const r = await api(app, R.comments(oldPage), cookie ?? "");
  expect(r.status).toBe(200);
  return ((await r.json()) as { threads: Thread[] }).threads;
};

describe("replaced ask refs follow the reader's access to the other page", () => {
  it("REST, signed out on the public page: no ids, still withdrawn", async () => {
    const w = ref(await rest());
    expect(w?.at).toBeTruthy();
    expect(w?.replacedBy).toBeUndefined();
    expect(JSON.stringify(await rest())).not.toContain(newPage);
  });
  it("REST, a reader of the old page only: no ids", async () => {
    const w = ref(await rest(onlyOld.cookie));
    expect(w?.at).toBeTruthy();
    expect(w?.replacedBy).toBeUndefined();
  });
  it("REST, a pure Viewer of the private replacement page: no ids (#4201)", async () => {
    const w = ref(await rest(viewerBoth.cookie));
    expect(w?.at).toBeTruthy();
    expect(w?.replacedBy).toBeUndefined();
    const text = JSON.stringify(await rest(viewerBoth.cookie));
    expect(text).not.toContain(newPage);
    expect(text).not.toContain("Private new page");
  });
  it("REST, a reader of both pages: the ref and the title, as before", async () => {
    expect(ref(await rest(both.cookie))?.replacedBy).toMatchObject({
      artifactId: newPage,
      title: "Private new page",
    });
    expect(ref(await rest(owner.cookie))?.replacedBy?.artifactId).toBe(newPage);
  });
  it("MCP list_comments: the same", async () => {
    for (const [u, sees] of [
      [onlyOld, false],
      [viewerBoth, false],
      [both, true],
    ] as const) {
      const c = await connect((await createPat(E, u.userId, "m")).token);
      try {
        const r = await tool(c, "list_comments", { id: oldPage });
        const text = JSON.stringify(r);
        expect(text.includes(newPage)).toBe(sees);
      } finally {
        await close(c);
      }
    }
  });
  it("a page that is now in a sealed folder (Memory) names nothing to anyone but its owner", async () => {
    const page = async (title: string, visibility: "public" | "private") =>
      (
        await publish(
          E,
          owner.member,
          {
            title,
            format: "html",
            content: "<p>x</p>",
            comments: "everyone",
            visibility,
          } as never,
          null,
          undefined,
          "create",
        )
      ).id;
    const old2 = await page("Old page two", "public");
    const memory = await page("Memory page", "private");
    for (const id of [old2, memory])
      await putShare(E, owner.member, id, {
        email: both.email,
        role: "commenter",
      });
    await putShare(E, owner.member, memory, {
      email: viewerBoth.email,
      role: "viewer",
    });
    const v: CommentViewer = {
      userId: owner.userId,
      short: null,
      moderator: true,
      agent: bot.kind === "user" ? bot.agent : undefined,
    };
    const ask = async (id: string, extra: object = {}) =>
      (await addThread(
        E,
        art(id),
        bot,
        v,
        {
          anchor: { kind: "note" },
          body: "Which?",
          ask: {
            question: "Which one?",
            options: OPTS,
            to: [{ key: both.userId }],
            ...extra,
          },
        },
        { moderator: true },
      )) as Thread;
    const old = await ask(old2);
    await ask(memory, {
      replaces: {
        artifactId: old2,
        threadId: old.id,
        commentId: old.comments[0]?.id,
      },
    });
    const refOf = async (cookie: string) => {
      const r = await api(app, R.comments(old2), cookie);
      expect(r.status).toBe(200);
      const t = ((await r.json()) as { threads: Thread[] }).threads;
      return t.find((x) => x.id === old.id)?.comments[0]?.ask?.withdrawn;
    };
    // Before it is sealed, a commenter on both pages sees the ref (the control),
    // while a pure Viewer on the private replacement page does not (#4201).
    expect((await refOf(both.cookie))?.replacedBy?.title).toBe("Memory page");
    expect((await refOf(viewerBoth.cookie))?.replacedBy).toBeUndefined();
    // Sealed, with the stray rows no writer makes (a folder row, a page share
    // and a public visibility): Memory is its owner's alone.
    const sealedId = await insertFolder({
      spaceId: owner.userId,
      createdBy: owner.userId,
      kind: "sealed",
    });
    await E.DB.prepare("update artifacts set folder_id = ? where id = ?")
      .bind(sealedId, memory)
      .run();
    await strayOnSealed({
      sealedId,
      pageId: memory,
      ownerId: owner.userId,
      folderEditor: both.email,
      folderViewer: onlyOld.email,
      pageEditor: onlyOld.email,
    });
    const theirs = await refOf(both.cookie);
    expect(theirs?.at).toBeTruthy();
    expect(theirs?.replacedBy).toBeUndefined();
    const text = JSON.stringify(
      await (await api(app, R.comments(old2), both.cookie)).json(),
    );
    expect(text).not.toContain(memory);
    expect(text).not.toContain("Memory page");
    expect((await refOf(owner.cookie))?.replacedBy).toMatchObject({
      artifactId: memory,
      title: "Memory page",
    });
  });
});

describe("a commenter-only destination keeps the ref until the share is revoked", () => {
  const mcpSees = async (u: U) => {
    const c = await connect((await createPat(E, u.userId, "m")).token);
    try {
      return JSON.stringify(
        await tool(c, "list_comments", { id: oldPage }),
      ).includes(newPage);
    } finally {
      await close(c);
    }
  };
  it("REST and MCP show the id and title to the commenter, then drop them", async () => {
    expect(ref(await rest(commenter.cookie))?.replacedBy).toMatchObject({
      artifactId: newPage,
      title: "Private new page",
    });
    expect(await mcpSees(commenter)).toBe(true);
    await deleteShare(E, owner.member, newPage, commenter.email);
    const gone = ref(await rest(commenter.cookie));
    expect(gone?.at).toBeTruthy();
    expect(gone?.replacedBy).toBeUndefined();
    expect(await mcpSees(commenter)).toBe(false);
  });
});
