// #4333: a memory item's comment thread is not memory content. Its owner and
// the owner's own agents (PAT or OAuth grant) may comment, reply, react,
// edit their comment, resolve and withdraw their ask on it; every content
// write (publish, edit_doc, PATCH, DELETE, move, share, visibility, ask slots)
// stays refused with memory_folder, and nobody else reaches the page at all.
import { env } from "cloudflare:workers";
import { newId, R } from "@oa/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createPat } from "../src/auth/pat.js";
import type { Env } from "../src/env.js";
import { memoryTargets } from "../src/mcp/memory-guard.js";
import { refuseMemoryWrite } from "../src/page-reads/index.js";
import { publish } from "../src/services/artifacts.js";
import {
  createSealedFolder,
  createSealedPage,
  makeFolder,
} from "../src/services/folders.js";
import { getUser } from "../src/services/users.js";
import { api, errOf, login } from "./helpers.js";
import {
  close,
  connect,
  oauthToken,
  type ToolResult,
  textOf,
  tool,
} from "./mcp-helpers.js";

const app = createApp();
const E = env as unknown as Env;
const tag = newId().slice(0, 6).toLowerCase();
type Member = NonNullable<Awaited<ReturnType<typeof getUser>>>;
type Client = Awaited<ReturnType<typeof connect>>;
type Posted = { threadId: string; commentId: string; status?: string };

const REFUSAL = "use the memory tools to change memory";
const ASK = (to: string) => ({
  question: "Keep this memory?",
  options: [
    { id: "keep", label: "Keep it" },
    { id: "drop", label: "Drop it" },
  ],
  to: [{ key: to }],
});

let owner: { cookie: string; userId: string; email: string; member: Member };
let stranger: { cookie: string; userId: string; email: string };
let ownerPat: string;
let strangerPat: string;
let root: string;
let mem: string; // the owner's memory item
let normal: string; // the owner's ordinary page
let plainFolder: string;
let patClient: Client; // the owner's agent over a PAT
let grantClient: Client; // the owner's agent over an OAuth grant
let strangerClient: Client;
let strangerGrantClient: Client;

const ok = <T = Posted>(r: ToolResult, what: string): T => {
  expect(r.isError ?? false, `${what}: ${textOf(r)}`).toBe(false);
  return r.structuredContent as T;
};
const memoryRefused = (r: ToolResult, what: string) => {
  expect(r.isError, `${what}: ${textOf(r)}`).toBe(true);
  expect(textOf(r), what).toContain("memory_folder");
  expect(textOf(r), what).toContain(REFUSAL);
};
const memoryRefusedRest = async (r: Response, what: string) => {
  expect(r.status, `${what}: ${await r.clone().text()}`).toBe(403);
  const e = await errOf(r);
  expect(e.code, what).toBe("memory_folder");
  expect(e.message, what).toContain(REFUSAL);
};
const threadsOf = async (id: string) => {
  const r = await api(app, R.comments(id), owner.cookie);
  expect(r.status).toBe(200);
  return (
    (await r.json()) as {
      threads: {
        id: string;
        status: string;
        comments: {
          id: string;
          body: string;
          reactions?: { emoji: string }[];
          ask?: { withdrawn?: unknown };
        }[];
      }[];
    }
  ).threads;
};
const memoryBody = async () =>
  (await E.DB.prepare(
    "select title, current_version v, visibility, folder_id f, deleted_at d from artifacts where id = ?",
  )
    .bind(mem)
    .first<{
      title: string;
      v: number;
      visibility: string;
      f: string;
      d: number | null;
    }>()) ?? null;

beforeAll(async () => {
  const o = await login(`m4333-owner-${tag}@x.com`, "member");
  owner = {
    ...o,
    email: `m4333-owner-${tag}@x.com`,
    member: (await getUser(E, o.userId)) as Member,
  };
  const s = await login(`m4333-stranger-${tag}@x.com`, "member");
  stranger = { ...s, email: `m4333-stranger-${tag}@x.com` };
  ownerPat = (await createPat(E, owner.userId, "m4333")).token;
  strangerPat = (await createPat(E, stranger.userId, "m4333")).token;
  root = (await createSealedFolder(E, owner.userId, null, "Memory")).id;
  mem = (
    await createSealedPage(E, owner.member, root, {
      title: "memory item",
      format: "markdown",
      entry: "memory.md",
      content: "remember the milk",
    } as never)
  ).id;
  normal = (
    await publish(
      E,
      owner.member,
      { title: "ordinary", format: "markdown", content: "x" } as never,
      null,
      undefined,
      "create",
    )
  ).id;
  plainFolder = (await makeFolder(E, owner.member, { name: "plain 4333" })).id;
  patClient = await connect(ownerPat);
  const grant = await oauthToken(owner.email, "Memory Commenter", owner);
  grantClient = await connect(grant.accessToken);
  strangerClient = await connect(strangerPat);
  const sg = await oauthToken(stranger.email, "Stranger Agent", stranger);
  strangerGrantClient = await connect(sg.accessToken);
});

afterAll(async () => {
  for (const c of [patClient, grantClient, strangerClient, strangerGrantClient])
    if (c) await close(c);
});

describe("the owner's agents may use a memory item's comment thread (MCP)", () => {
  for (const [label, client] of [
    ["PAT", () => patClient],
    ["OAuth grant", () => grantClient],
  ] as const) {
    it(`${label}: add_comment, reply, react, edit, resolve and reopen succeed`, async () => {
      const c = client();
      const before = await memoryBody();
      const t = ok(
        await tool(c, "add_comment", { id: mem, body: `${label} note` }),
        "add_comment",
      );
      expect(t.threadId).toBeTruthy();
      const reply = ok(
        await tool(c, "add_comment", {
          id: mem,
          threadId: t.threadId,
          body: `${label} reply`,
        }),
        "reply",
      );
      ok(
        await tool(c, "react_to_comment", {
          id: mem,
          threadId: t.threadId,
          commentId: t.commentId,
          emoji: "👀",
        }),
        "react_to_comment",
      );
      ok(
        await tool(c, "edit_comment", {
          id: mem,
          threadId: t.threadId,
          commentId: reply.commentId,
          body: `${label} reply, edited`,
        }),
        "edit_comment",
      );
      const resolved = ok(
        await tool(c, "resolve_comment", { id: mem, threadId: t.threadId }),
        "resolve_comment",
      );
      expect(resolved.status).toBe("resolved");
      const reopened = ok(
        await tool(c, "resolve_comment", {
          id: mem,
          threadId: t.threadId,
          resolved: false,
        }),
        "reopen",
      );
      expect(reopened.status).toBe("open");

      const thread = (await threadsOf(mem)).find((x) => x.id === t.threadId);
      expect(thread?.comments.map((x) => x.body)).toEqual([
        `${label} note`,
        `${label} reply, edited`,
      ]);
      expect(thread?.comments[0]?.reactions?.map((x) => x.emoji)).toContain(
        "👀",
      );
      // The thread changed; the memory content did not.
      expect(await memoryBody()).toEqual(before);
    });
  }

  it("an agent can post an ask on its owner's memory item, then withdraw it", async () => {
    const posted = ok(
      await tool(patClient, "add_comment", {
        id: mem,
        body: "Keep this?",
        ask: ASK("me"),
      }),
      "add_comment ask",
    );
    ok(
      await tool(patClient, "withdraw_ask", {
        id: mem,
        threadId: posted.threadId,
        commentId: posted.commentId,
      }),
      "withdraw_ask",
    );
    const thread = (await threadsOf(mem)).find((x) => x.id === posted.threadId);
    expect(thread?.comments[0]?.ask?.withdrawn).toBeTruthy();
  });

  it("list_comments shows the owner's agent the thread it wrote", async () => {
    const r = await tool(grantClient, "list_comments", { id: mem });
    expect(r.isError ?? false, textOf(r)).toBe(false);
    expect(JSON.stringify(r.structuredContent)).toContain("OAuth grant note");
  });
});

describe("the owner's token may use a memory item's comment thread (REST)", () => {
  it("POST comment, reply, reaction; PATCH comment and thread status succeed", async () => {
    const before = await memoryBody();
    const t = await api(app, R.comments(mem), ownerPat, {
      method: "POST",
      body: { anchor: { kind: "note" }, body: "rest note" },
    });
    expect(t.status, await t.clone().text()).toBe(201);
    const thread = (await t.json()) as {
      id: string;
      comments: { id: string }[];
    };
    const root0 = thread.comments[0]?.id ?? "";
    const reply = await api(app, R.commentReplies(mem, thread.id), ownerPat, {
      method: "POST",
      body: { body: "rest reply" },
    });
    expect(reply.status, await reply.clone().text()).toBe(201);
    const replyId = ((await reply.json()) as { id: string }).id;
    const react = await api(
      app,
      R.commentReactions(mem, thread.id, root0),
      ownerPat,
      { method: "POST", body: { emoji: "✅" } },
    );
    expect(react.status, await react.clone().text()).toBe(200);
    const edit = await api(app, R.comment(mem, thread.id, replyId), ownerPat, {
      method: "PATCH",
      body: { body: "rest reply, edited" },
    });
    expect(edit.status, await edit.clone().text()).toBe(200);
    const resolve = await api(app, R.commentThread(mem, thread.id), ownerPat, {
      method: "PATCH",
      body: { status: "resolved" },
    });
    expect(resolve.status, await resolve.clone().text()).toBe(200);

    const got = (await threadsOf(mem)).find((x) => x.id === thread.id);
    expect(got?.status).toBe("resolved");
    expect(got?.comments.map((x) => x.body)).toEqual([
      "rest note",
      "rest reply, edited",
    ]);
    expect(await memoryBody()).toEqual(before);
  });

  it("POST withdraw of the owner's own ask succeeds", async () => {
    const posted = ok(
      await tool(patClient, "add_comment", {
        id: mem,
        body: "Keep it (rest)?",
        ask: ASK("me"),
      }),
      "add_comment ask",
    );
    const r = await api(
      app,
      R.commentWithdraw(mem, posted.threadId, posted.commentId),
      ownerPat,
      { method: "POST", body: {} },
    );
    expect(r.status, await r.clone().text()).toBe(200);
  });

  it("a token still cannot share the page by mentioning people in a comment", async () => {
    const r = await api(app, R.comments(mem), ownerPat, {
      method: "POST",
      body: {
        anchor: { kind: "note" },
        body: "look",
        people: [stranger.userId],
        sharePeople: "viewer",
      },
    });
    expect(r.status).toBe(400);
    const shares = await E.DB.prepare(
      "select count(*) n from shares where artifact_id = ?",
    )
      .bind(mem)
      .first<{ n: number }>();
    expect(shares?.n ?? 0).toBe(0);
    expect((await api(app, R.artifact(mem), strangerPat)).status).toBe(404);
  });
});

describe("nobody but the owner reaches a memory item's comments", () => {
  it("a stranger's agent (PAT or grant) gets the same not_found as for a missing page", async () => {
    let threadId = "";
    let commentId = "";
    {
      const p = ok(
        await tool(patClient, "add_comment", { id: mem, body: "private" }),
        "seed",
      );
      threadId = p.threadId;
      commentId = p.commentId;
    }
    const calls: [string, (id: string) => Record<string, unknown>][] = [
      ["add_comment", (id) => ({ id, body: "hi" })],
      ["add_comment", (id) => ({ id, threadId, body: "hi" })],
      ["react_to_comment", (id) => ({ id, threadId, commentId, emoji: "👍" })],
      ["edit_comment", (id) => ({ id, threadId, commentId, body: "pwn" })],
      ["resolve_comment", (id) => ({ id, threadId })],
      ["withdraw_ask", (id) => ({ id, threadId, commentId })],
      ["list_comments", (id) => ({ id })],
    ];
    for (const c of [strangerClient, strangerGrantClient])
      for (const [name, args] of calls) {
        const a = await tool(c, name, args(mem));
        const b = await tool(c, name, args(newId()));
        expect(a.isError, `${name}: ${textOf(a)}`).toBe(true);
        expect(textOf(a), name).toContain("not_found");
        expect(textOf(a), name).not.toContain("memory_folder");
        expect(textOf(a), name).toBe(textOf(b));
      }
    const t = (await threadsOf(mem)).find((x) => x.id === threadId);
    expect(t?.status).toBe("open");
    expect(t?.comments.map((x) => x.body)).toEqual(["private"]);
    expect(t?.comments[0]?.reactions ?? []).toEqual([]);
  });

  it("a stranger's token and cookie get 404 on every REST thread write", async () => {
    const seeded = ok(
      await tool(patClient, "add_comment", { id: mem, body: "private rest" }),
      "seed",
    );
    const reqs: [string, (id: string) => string, unknown][] = [
      ["POST", (id) => R.comments(id), { anchor: { kind: "note" }, body: "x" }],
      ["POST", (id) => R.commentReplies(id, seeded.threadId), { body: "x" }],
      [
        "POST",
        (id) => R.commentReactions(id, seeded.threadId, seeded.commentId),
        { emoji: "👍" },
      ],
      [
        "PATCH",
        (id) => R.comment(id, seeded.threadId, seeded.commentId),
        { body: "x" },
      ],
      [
        "PATCH",
        (id) => R.commentThread(id, seeded.threadId),
        { status: "resolved" },
      ],
    ];
    for (const auth of [strangerPat, stranger.cookie])
      for (const [method, path, body] of reqs) {
        const a = await api(app, path(mem), auth, { method, body });
        const b = await api(app, path(newId()), auth, { method, body });
        expect(a.status, `${method} ${path(mem)}`).toBe(404);
        expect(await a.text()).toBe(await b.text());
      }
    const t = (await threadsOf(mem)).find((x) => x.id === seeded.threadId);
    expect(t?.status).toBe("open");
    expect(t?.comments.map((x) => x.body)).toEqual(["private rest"]);
  });
});

describe("content writes on the same memory item stay sealed", () => {
  it("MCP: publish, delete, move, ask slots and chat are memory_folder", async () => {
    const before = await memoryBody();
    const calls: [string, Record<string, unknown>][] = [
      ["publish_artifact", { id: mem, content: "new", format: "markdown" }],
      ["publish_artifact", { id: mem, title: "renamed" }],
      ["delete_artifact", { id: mem }],
      ["move_artifact_folder", { id: mem, folderId: plainFolder }],
      [
        "place_ask",
        {
          id: mem,
          key: "k",
          homeArtifactId: mem,
          threadId: newId(),
          commentId: "c",
        },
      ],
      ["post_chat", { id: mem, text: "hi" }],
    ];
    for (const client of [patClient, grantClient])
      for (const [name, args] of calls)
        memoryRefused(await tool(client, name, args), name);
    expect(await memoryBody()).toEqual(before);
  });

  it("MCP: share and visibility stay refused (the sealed-folder rule answers first)", async () => {
    const before = await memoryBody();
    const calls: [string, Record<string, unknown>][] = [
      ["share_artifact", { id: mem, email: stranger.email, role: "viewer" }],
      ["set_visibility", { id: mem, visibility: "team" }],
    ];
    for (const client of [patClient, grantClient])
      for (const [name, args] of calls) {
        const r = await tool(client, name, args);
        expect(r.isError, `${name}: ${textOf(r)}`).toBe(true);
        expect(textOf(r), name).toMatch(/^(memory_folder|sealed_folder):/);
      }
    expect(await memoryBody()).toEqual(before);
    expect((await api(app, R.artifact(mem), strangerPat)).status).toBe(404);
  });

  it("edit_doc (behind the docs switch here) still names the memory item and is refused", async () => {
    const ids = memoryTargets("tool", "edit_doc", { input: { id: mem } });
    expect(ids).toEqual([mem]);
    await expect(refuseMemoryWrite(E, owner.userId, ids)).rejects.toMatchObject(
      { code: "memory_folder" },
    );
  });

  it("REST: PATCH title/visibility, DELETE, versions and doc ops are memory_folder", async () => {
    const before = await memoryBody();
    const reqs: [string, string, unknown?][] = [
      ["PATCH", R.artifact(mem), { title: "renamed" }],
      ["PATCH", R.artifact(mem), { visibility: "team" }],
      ["DELETE", R.artifact(mem)],
      [
        "POST",
        R.versions(mem),
        { format: "markdown", entry: "memory.md", content: "y" },
      ],
      [
        "POST",
        R.docOps(mem),
        { ops: [{ op: "replace", quote: "milk", with: "oat" }] },
      ],
    ];
    for (const [method, path, b] of reqs)
      await memoryRefusedRest(
        await api(app, path, ownerPat, {
          method,
          ...(b === undefined ? {} : { body: b }),
        }),
        `${method} ${path}`,
      );
    expect(await memoryBody()).toEqual(before);
  });

  it("REST: move, folder and shares stay refused (the sealed-folder rule answers first)", async () => {
    const before = await memoryBody();
    const reqs: [string, string, unknown][] = [
      ["POST", `${R.artifact(mem)}/move`, { folderId: plainFolder }],
      ["POST", `${R.artifact(mem)}/folder`, { folderId: plainFolder }],
      ["PUT", R.shares(mem), { email: stranger.email, role: "viewer" }],
    ];
    for (const [method, path, body] of reqs) {
      const r = await api(app, path, ownerPat, { method, body });
      expect(r.status, `${method} ${path}`).toBe(403);
      expect(["memory_folder", "sealed_folder"]).toContain(
        (await errOf(r)).code,
      );
    }
    expect(await memoryBody()).toEqual(before);
  });

  it("a cross-page ask replace that names a memory item, either way, stays memory_folder", async () => {
    const onMem = ok(
      await tool(patClient, "add_comment", {
        id: mem,
        body: "On memory",
        ask: ASK("me"),
      }),
      "seed memory ask",
    );
    const onNormal = ok(
      await tool(patClient, "add_comment", {
        id: normal,
        body: "On a page",
        ask: ASK("me"),
      }),
      "seed page ask",
    );
    // A page's card replacing (withdrawing) the memory card.
    memoryRefused(
      await tool(patClient, "add_comment", {
        id: normal,
        body: "Replaces memory",
        ask: {
          ...ASK("me"),
          replaces: {
            artifactId: mem,
            threadId: onMem.threadId,
            commentId: onMem.commentId,
          },
        },
      }),
      "add_comment page->memory replace",
    );
    // A memory card replacing a page's card would leave a memory reference there.
    memoryRefused(
      await tool(patClient, "add_comment", {
        id: mem,
        body: "Replaces page",
        ask: {
          ...ASK("me"),
          replaces: {
            artifactId: normal,
            threadId: onNormal.threadId,
            commentId: onNormal.commentId,
          },
        },
      }),
      "add_comment memory->page replace",
    );
    memoryRefused(
      await tool(patClient, "withdraw_ask", {
        id: normal,
        threadId: onNormal.threadId,
        commentId: onNormal.commentId,
        replacedBy: {
          artifactId: mem,
          threadId: onMem.threadId,
          commentId: onMem.commentId,
        },
      }),
      "withdraw_ask replacedBy memory",
    );
    memoryRefused(
      await tool(patClient, "withdraw_ask", {
        id: mem,
        threadId: onMem.threadId,
        commentId: onMem.commentId,
        replacedBy: {
          artifactId: normal,
          threadId: onNormal.threadId,
          commentId: onNormal.commentId,
        },
      }),
      "withdraw_ask memory replacedBy page",
    );
    await memoryRefusedRest(
      await api(
        app,
        R.commentWithdraw(mem, onMem.threadId, onMem.commentId),
        ownerPat,
        {
          method: "POST",
          body: {
            replacedBy: {
              artifactId: normal,
              threadId: onNormal.threadId,
              commentId: onNormal.commentId,
            },
          },
        },
      ),
      "REST withdraw memory replacedBy page",
    );
    // Neither card was withdrawn.
    const memCard = (await threadsOf(mem)).find((x) => x.id === onMem.threadId);
    expect(memCard?.comments[0]?.ask?.withdrawn).toBeFalsy();
    const pageCard = (await threadsOf(normal)).find(
      (x) => x.id === onNormal.threadId,
    );
    expect(pageCard?.comments[0]?.ask?.withdrawn).toBeFalsy();
  });
});
