import { env } from "cloudflare:workers";
import {
  type Inbox,
  type InboxBulkBody,
  InboxBulkResponseSchema,
  InboxSearchResponseSchema,
  type Me,
  type Member,
  newId,
  R,
} from "@oa/shared";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { createPat } from "../src/auth/pat.js";
import type { Env } from "../src/env.js";
import { publish } from "../src/services/artifacts.js";
import {
  addReply,
  addThread,
  answerAsk,
  type CommentWho,
  deleteComment,
  editComment,
} from "../src/services/comments.js";
import {
  itemExcerpt,
  recordCommentItems,
  writeInboxItems,
} from "../src/services/inbox-items.js";
import { DEFAULT_PREFS, putPrefs } from "../src/services/notification-prefs.js";
import { getUser } from "../src/services/users.js";
import { api, login } from "./helpers.js";

// #2512 S2: mentions and updates in the For you inbox.

const app = createApp();
const E = env as unknown as Env;
const tag = newId().slice(0, 6).toLowerCase();

type U = { cookie: string; userId: string; member: Member; email: string };
async function mk(prefix: string, role: "member" | "guest" = "member") {
  const email = `${prefix}-${tag}@x.com`;
  const l = await login(email, role);
  const m = await getUser(E, l.userId);
  if (!m) throw new Error("no user");
  return { ...l, member: m, email } as U;
}

let owner: U;
let me: U;
let other: U;
let guest: U;
beforeAll(async () => {
  owner = await mk("u-owner");
  me = await mk("u-me");
  other = await mk("u-other");
  guest = await mk("u-guest", "guest");
});

const who = (u: U): CommentWho => ({ kind: "user", id: u.userId });
const view = (u: U) => ({ userId: u.userId, short: null, moderator: true });
const after = { version: 1 };

async function mkArtifact(readers: U[] = [me, other, guest]) {
  const a = await publish(
    E,
    owner.member,
    { title: "doc", format: "html", content: "<p>x</p>" } as never,
    null,
    undefined,
    "create",
  );
  for (const u of readers)
    await api(app, R.shares(a.id), owner.cookie, {
      method: "PUT",
      body: { email: u.email, role: "commenter" },
    });
  // The shares above wrote their own share items; these tests start clean.
  await E.DB.prepare("delete from inbox_items where artifact_id = ?")
    .bind(a.id)
    .run();
  return a.id;
}
const art = (id: string) =>
  ({ id, format: "html", currentVersion: 1 }) as never;
const thread = (id: string, by: U, body = "hello") =>
  addThread(
    E,
    art(id),
    who(by),
    view(by),
    { anchor: { kind: "note" }, body },
    { after },
  );
const reply = (id: string, threadId: string, by: U, body = "re") =>
  addReply(E, id, threadId, who(by), view(by), body, {}, { after });

const inbox = async (u: U, q = "") => {
  const r = await api(app, `${R.meInbox}${q}`, u.cookie);
  expect(r.status).toBe(200);
  return (await r.json()) as Inbox;
};
const ups = async (u: U, id: string) =>
  (await inbox(u)).updates.filter((i) => i.artifact?.id === id);
const rowsOf = async (id: string) =>
  (
    await E.DB.prepare(
      "select user_id u, kind, level, key from inbox_items where artifact_id = ?",
    )
      .bind(id)
      .all<{ u: string; kind: string; level: string; key: string }>()
  ).results;

describe("inbox updates: what is written", () => {
  it("a new thread is a comment item for the owner, never the author", async () => {
    const id = await mkArtifact();
    const t = await thread(id, me, "<b>nice</b> page");
    const rows = await rowsOf(id);
    expect(rows).toEqual([
      {
        u: owner.userId,
        kind: "comment",
        level: "update",
        key: `comment:${t.comments[0]?.id}`,
      },
    ]);
    const [item] = await ups(owner, id);
    expect(item?.kind).toBe("comment");
    expect(item?.level).toBe("update");
    expect(item?.text).toContain("commented:");
    // A comment item carries the comment's plain text (tags kept as text, <= 120 chars).
    expect(item?.excerpt).toBe(itemExcerpt("<b>nice</b> page"));
    expect((item?.excerpt ?? "").length).toBeLessThanOrEqual(120);
    expect(item?.href).toBe(`/a/${id}?thread=${encodeURIComponent(t.id)}`);
    expect(item?.readAt).toBeNull();
    expect(await ups(me, id)).toEqual([]);
  });

  it("a reply tells the people in the thread (reply) and the owner (comment), not the replier", async () => {
    const id = await mkArtifact();
    const t = await thread(id, me);
    await reply(id, t.id, other);
    const by = new Map(
      (await rowsOf(id))
        .filter((r) => r.key.includes(""))
        .map((r) => [`${r.u}:${r.kind}`, r]),
    );
    expect(by.has(`${me.userId}:reply`)).toBe(true);
    expect(by.has(`${owner.userId}:comment`)).toBe(true);
    expect([...by.keys()].some((k) => k.startsWith(other.userId))).toBe(false);
    expect((await ups(me, id))[0]?.kind).toBe("reply");
    expect(typeof (await ups(me, id))[0]?.excerpt).toBe("string");
  });

  it("delivers an own-agent reply to Updates even at Everything (#4676)", async () => {
    const reader = await mk("own-reply");
    const id = await mkArtifact([reader]);
    const t = await thread(id, reader);
    const response = await addReply(
      E,
      id,
      t.id,
      {
        kind: "user",
        id: reader.userId,
        agent: { name: "Scout", version: null },
      },
      view(reader),
      "Ready to review.",
      {},
      { after },
    );
    expect((await rowsOf(id)).filter((r) => r.u === reader.userId)).toEqual([
      {
        u: reader.userId,
        kind: "reply",
        key: `reply:${response.id}`,
        level: "update",
      },
    ]);
    expect(await ups(reader, id)).toMatchObject([
      { kind: "reply", excerpt: "Ready to review.", readAt: null },
    ]);
    await putPrefs(E, reader.userId, {
      ...DEFAULT_PREFS,
      interrupt: "everything",
    });
    const data = await inbox(reader);
    expect(data.needsYou).toEqual([]);
    expect(data.updates).toMatchObject([{ kind: "reply", level: "update" }]);
    expect(data.counts).toEqual({ needsYou: 0, unreadUpdates: 1 });
  });

  it("keeps a human self-reply and an own-agent top-level note off the owner's inbox", async () => {
    const id = await mkArtifact([]);
    const t = await thread(id, owner);
    await reply(id, t.id, owner);
    await addThread(
      E,
      art(id),
      {
        kind: "user",
        id: owner.userId,
        agent: { name: "Scout", version: null },
      },
      view(owner),
      { anchor: { kind: "note" }, body: "New note" },
      { after },
    );
    expect(await rowsOf(id)).toEqual([]);
  });

  it("someone else's mention of your agent is an Update for its owner (not Needs you), and clears when read", async () => {
    const id = await mkArtifact();
    const mention = (author: { ref: string; name: string }) => ({
      id: `c-${newId()}`,
      body: "ping",
      author: { kind: "user", ...author },
      createdAt: new Date().toISOString(),
      editedAt: null,
      mentions: [
        { key: "k", name: "Scout", state: "queued", owner: me.userId },
      ],
    });
    await recordCommentItems(E, {
      artifactId: id,
      threadId: "th1",
      comment: mention({ ref: other.userId, name: "Sam" }) as never,
      reply: false,
    });
    const rows = (await rowsOf(id)).filter((r) => r.kind === "mention");
    expect(rows).toEqual([
      expect.objectContaining({ u: me.userId, level: "update" }),
    ]);
    const inb = await inbox(me);
    // Not in Needs you, not in its count.
    expect(inb.needsYou.filter((i) => i.artifact?.id === id)).toEqual([]);
    const m = inb.updates.find(
      (i) => i.artifact?.id === id && i.kind === "mention",
    );
    expect(m?.level).toBe("update");
    expect(m?.text).toMatch(/ mentioned Scout on doc$/);
    // The item carries the comment's text as its excerpt.
    expect(m?.excerpt).toBe("ping");
    // The stored excerpt is the comment's text; the agent has its own column.
    const stored = await E.DB.prepare(
      "select excerpt, agent_name from inbox_items where artifact_id = ? and kind = 'mention'",
    )
      .bind(id)
      .first<{ excerpt: string; agent_name: string | null }>();
    expect(stored).toEqual({ excerpt: "ping", agent_name: "Scout" });
    expect(inb.counts.unreadUpdates).toBeGreaterThanOrEqual(1);
    const r = await api(app, R.meInboxRead, me.cookie, {
      method: "POST",
      body: { ids: [m?.id] },
    });
    expect(await r.json()).toEqual({ read: 1 });
    expect(
      (await inbox(me)).updates.find((i) => i.id === m?.id)?.readAt,
    ).not.toBeNull();
  });

  it.each([false, true])(
    "your own mention of your own agent gives no item (by agent=%s)",
    async (byAgent) => {
      const id = await mkArtifact();
      await recordCommentItems(E, {
        artifactId: id,
        threadId: "th1",
        comment: {
          id: `c-${newId()}`,
          body: "ping",
          author: {
            kind: "user",
            ref: me.userId,
            name: "me",
            ...(byAgent ? { agent: { name: "Builder", via: null } } : {}),
          },
          createdAt: new Date().toISOString(),
          editedAt: null,
          mentions: [
            { key: "k", name: "Scout", state: "queued", owner: me.userId },
          ],
        } as never,
        reply: false,
      });
      expect(
        (await rowsOf(id)).filter(
          (r) => r.u === me.userId && r.kind === "mention",
        ),
      ).toEqual([]);
    },
  );

  it("a guest's comment mentions no agent's owner", async () => {
    const id = await mkArtifact();
    const c = {
      id: `c-${newId()}`,
      body: "ping",
      author: { kind: "guest", ref: "g1", name: "A guest" },
      createdAt: new Date().toISOString(),
      editedAt: null,
      mentions: [
        { key: "k", name: "Scout", state: "queued", owner: me.userId },
      ],
    };
    await recordCommentItems(E, {
      artifactId: id,
      threadId: "th1",
      comment: c as never,
      reply: false,
    });
    expect((await rowsOf(id)).filter((r) => r.u === me.userId)).toEqual([]);
  });

  it("a share with a member is an item for them; none for a non-member", async () => {
    const id = await mkArtifact([]);
    await api(app, R.shares(id), owner.cookie, {
      method: "PUT",
      body: { email: me.email, role: "viewer" },
    });
    await api(app, R.shares(id), owner.cookie, {
      method: "PUT",
      body: { email: `nobody-${tag}@x.com`, role: "viewer" },
    });
    const rows = await rowsOf(id);
    expect(rows.map((r) => [r.u, r.kind])).toEqual([[me.userId, "share"]]);
    const [item] = await ups(me, id);
    expect(item?.text).toContain("shared");
    // Only mention, reply and comment items carry an excerpt.
    expect(item?.excerpt).toBeUndefined();
    expect(item?.href).toBe(`/a/${id}`);
  });

  it("a decision tells those who weighed in and a follow-up reaches each human picker once", async () => {
    const id = await mkArtifact();
    const t = await addThread(
      E,
      art(id),
      {
        kind: "user",
        id: owner.userId,
        agent: { name: "Scout", version: null },
      },
      view(owner),
      {
        anchor: { kind: "note" },
        body: "q",
        ask: {
          question: "Which one?",
          options: [
            { id: "a", label: "A" },
            { id: "b", label: "B" },
          ],
          to: [{ key: me.userId }],
        },
      },
      { moderator: true },
    );
    const cid = t.comments[0]?.id as string;
    const pick = (u: U, opt: string) =>
      answerAsk(
        E,
        id,
        t.id,
        cid,
        who(u),
        view(u),
        opt,
        undefined,
        { interactive: true },
        { canDecide: true, guest: false },
      );
    await pick(me, "a"); // a weigh-in
    await pick(owner, "b"); // the decision
    const d = (await rowsOf(id)).filter((r) => r.kind === "decision");
    expect(d.map((r) => r.u)).toEqual([me.userId]);
    const [item] = await ups(me, id);
    expect(item?.kind).toBe("decision");
    expect(item?.text).toContain("Which one?");

    // Neither human authored a comment. The decider can occur in both
    // history and answer, and is also the page owner.
    await reply(id, t.id, other, "Following up.");
    expect(
      (await rowsOf(id))
        .filter((r) => r.kind === "reply")
        .map((r) => r.u)
        .sort(),
    ).toEqual([me.userId, owner.userId].sort());
  });
});

describe("inbox updates: rules", () => {
  it("nothing for a guest-role person and nothing from an agent's comment as 'in the thread'", async () => {
    const id = await mkArtifact();
    // `guest` here is a guest-role member with a share: reads allowed, but a
    // guest's own comment tells no agent's owner (above) and an agent-authored
    // comment does not put its person in the thread.
    const t = await addThread(
      E,
      art(id),
      { kind: "user", id: me.userId, agent: { name: "Scout", version: null } },
      view(me),
      { anchor: { kind: "note" }, body: "from my agent" },
      { after },
    );
    await reply(id, t.id, other);
    const kinds = (await rowsOf(id)).filter((r) => r.u === me.userId);
    expect(kinds).toEqual([]);
  });

  it("unreadable and deleted artifacts are skipped, and a lost share hides the item", async () => {
    const id = await mkArtifact([me]);
    await thread(id, owner, "one");
    await writeInboxItems(E, [
      {
        userId: me.userId,
        kind: "comment",
        key: "k1",
        artifactId: id,
        actor: { kind: "user", ref: owner.userId },
        excerpt: "x",
        at: Date.now(),
      },
    ]);
    expect((await ups(me, id)).length).toBe(1);
    await api(app, R.share(id, me.email), owner.cookie, { method: "DELETE" });
    // The write refuses someone who can no longer read it.
    await writeInboxItems(E, [
      {
        userId: me.userId,
        kind: "comment",
        key: "k2",
        artifactId: id,
        actor: { kind: "user", ref: owner.userId },
        excerpt: "y",
        at: Date.now(),
      },
    ]);
    expect(
      (await rowsOf(id)).filter((r) => r.u === me.userId && r.key === "k2"),
    ).toEqual([]);
    // The stored row is hidden on read while unreadable.
    expect(await ups(me, id)).toEqual([]);
    await E.DB.prepare("update artifacts set deleted_at = ? where id = ?")
      .bind(Date.now(), id)
      .run();
    expect(await ups(owner, id)).toEqual([]);
  });

  it("an idempotent retry writes one row", async () => {
    const id = await mkArtifact();
    const item = {
      userId: me.userId,
      kind: "reply" as const,
      key: "reply:same",
      artifactId: id,
      actor: { kind: "user" as const, ref: other.userId },
      excerpt: "x",
      at: Date.now(),
    };
    await writeInboxItems(E, [item]);
    await writeInboxItems(E, [item]);
    expect(
      (await rowsOf(id)).filter((r) => r.key === "reply:same"),
    ).toHaveLength(1);
  });

  it("the excerpt is plain text capped at 120", async () => {
    const id = await mkArtifact();
    await thread(id, me, `a‮b​\n\n${"x".repeat(300)}`);
    const row = await E.DB.prepare(
      "select excerpt from inbox_items where artifact_id = ?",
    )
      .bind(id)
      .first<{ excerpt: string }>();
    const e = row?.excerpt ?? "";
    expect([...e].length).toBeLessThanOrEqual(120);
    expect(e.startsWith("ab xxx")).toBe(true);
    expect(/[‮​\n]/.test(e)).toBe(false);
    expect(itemExcerpt("  a   b ")).toBe("a b");
  });
});

describe("inbox updates: reads", () => {
  it("shares existing cursors across All and Unread when timestamps tie", async () => {
    const reader = await mk("u-tied");
    const artifactId = await mkArtifact([reader]);
    // Fixed IDs exercise both URL-safe characters, omitted padding and embedded colons.
    const ids = Array.from(
      { length: 33 },
      (_, i) => `~bc?:row:${String(32 - i).padStart(2, "0")}`,
    );
    const insert = E.DB.prepare(
      `insert into inbox_items (id, user_id, kind, level, key, artifact_id, actor, excerpt, created_at)
       values (?, ?, 'comment', 'update', ?, ?, ?, 'note', 1700000000000)`,
    );
    const actor = JSON.stringify({ kind: "user", ref: owner.userId });
    await E.DB.batch(
      ids.map((id) => insert.bind(id, reader.userId, id, artifactId, actor)),
    );

    const all = await inbox(reader);
    expect(all.updates.map((u) => u.id)).toEqual(ids.slice(0, 30));
    expect(all.counts.unreadUpdates).toBe(33);
    expect(all.cursor).toBe("MTcwMDAwMDAwMDAwMDp-YmM_OnJvdzowMw");

    const marked = await api(app, R.meInboxRead, reader.cookie, {
      method: "POST",
      body: { ids: [ids[0]] },
    });
    expect(await marked.json()).toEqual({ read: 1 });
    const unread = await inbox(reader, "?unread=1");
    expect(unread.updates.map((u) => u.id)).toEqual(ids.slice(1, 31));
    expect(unread.cursor).toBe("MTcwMDAwMDAwMDAwMDp-YmM_OnJvdzowMg");
    expect(unread.counts.unreadUpdates).toBe(32);
    const me = (await (await api(app, R.me, reader.cookie)).json()) as Me;
    expect(me.inbox?.unreadUpdates).toBe(32);

    // Both views resume after the last row, even across a filter change.
    for (const filter of ["", "&unread=1"]) {
      const afterAll = await inbox(reader, `?cursor=${all.cursor}${filter}`);
      expect(afterAll.updates.map((u) => u.id)).toEqual(ids.slice(30));
      expect(afterAll.cursor).toBeNull();
      const afterUnread = await inbox(
        reader,
        `?cursor=${unread.cursor}${filter}`,
      );
      expect(afterUnread.updates.map((u) => u.id)).toEqual(ids.slice(31));
      expect(afterUnread.cursor).toBeNull();
    }
  });

  it("rejects malformed cursors identically for All and Unread", async () => {
    for (const cursor of ["!!", btoa("1:"), btoa("1.5:id")]) {
      for (const filter of ["", "&unread=1"]) {
        const r = await api(
          app,
          `${R.meInbox}?cursor=${cursor}${filter}`,
          me.cookie,
        );
        expect(r.status).toBe(400);
        expect(await r.json()).toEqual({
          error: { code: "bad_request", message: "Invalid cursor" },
        });
      }
    }
  });

  it("pages newest first by an opaque cursor, with read and read-all", async () => {
    const reader = await mk("u-page");
    const id = await mkArtifact([reader]);
    const base = Date.now();
    await writeInboxItems(
      E,
      Array.from({ length: 35 }, (_, i) => ({
        userId: reader.userId,
        kind: "comment" as const,
        key: `c:${i}`,
        artifactId: id,
        actor: { kind: "user" as const, ref: owner.userId },
        excerpt: `n${i}`,
        at: base + i,
      })),
    );
    const p1 = await inbox(reader);
    expect(p1.updates).toHaveLength(30);
    expect(p1.updates[0]?.text).toContain("n34");
    expect(p1.cursor).not.toBeNull();
    expect(p1.counts.unreadUpdates).toBe(35);
    const p2 = await inbox(
      reader,
      `?cursor=${encodeURIComponent(p1.cursor as string)}`,
    );
    expect(p2.updates).toHaveLength(5);
    expect(p2.updates[4]?.text).toContain("n0");
    expect(p2.cursor).toBeNull();
    const bad = await api(app, `${R.meInbox}?cursor=!!`, reader.cookie);
    expect(bad.status).toBe(400);

    // Someone else's ids (and asks) change nothing.
    const mine = p1.updates.slice(0, 3).map((i) => i.id);
    const foreign = await api(app, R.meInboxRead, other.cookie, {
      method: "POST",
      body: { ids: [...mine, "ask:zzz"] },
    });
    expect(await foreign.json()).toEqual({ read: 0 });
    expect((await inbox(reader)).counts.unreadUpdates).toBe(35);

    const r = await api(app, R.meInboxRead, reader.cookie, {
      method: "POST",
      body: { ids: mine },
    });
    expect(await r.json()).toEqual({ read: 3 });
    const after1 = await inbox(reader);
    expect(after1.counts.unreadUpdates).toBe(32);
    expect(after1.updates[0]?.readAt).not.toBeNull();
    const me1 = (await (await api(app, R.me, reader.cookie)).json()) as Me;
    expect(me1.inbox?.unreadUpdates).toBe(32);

    const all = await api(app, R.meInboxReadAll, reader.cookie, {
      method: "POST",
      body: {},
    });
    expect(await all.json()).toEqual({ read: 32 });
    expect((await inbox(reader)).counts.unreadUpdates).toBe(0);
    // Another person's inbox is untouched by it.
    expect((await inbox(other)).counts.unreadUpdates).toBeGreaterThanOrEqual(0);
  });

  it("is signed-in only", async () => {
    expect(
      (await api(app, R.meInboxReadAll, "", { method: "POST", body: {} }))
        .status,
    ).toBe(401);
  });

  it("guest comment update clears from ?unread=1 after marking read by id while staying in full history", async () => {
    const pageOwner = await mk("u-g-owner");
    const a = await publish(
      E,
      pageOwner.member,
      {
        title: "Public doc",
        format: "html",
        content: "<p>hi</p>",
        visibility: "public",
      } as never,
      null,
      undefined,
      "create",
    );
    const t = await addThread(
      E,
      art(a.id),
      { kind: "guest", short: "g-anon-1", rate: "ip:1.2.3.4", name: "Guest" },
      { userId: null, short: "g-anon-1", guest: true },
      { anchor: { kind: "note" }, body: "Guest feedback on hero" },
      { after },
    );

    const unreadBefore = await inbox(pageOwner, "?unread=1");
    const guestItem = unreadBefore.updates.find(
      (i) => i.artifact?.id === a.id && i.kind === "comment",
    );
    expect(guestItem).toBeDefined();
    expect(guestItem?.actor?.kind).toBe("guest");
    expect(guestItem?.text).toBe("Guest commented: Guest feedback on hero");
    expect(guestItem?.href).toBe(
      `/a/${a.id}?thread=${encodeURIComponent(t.id)}`,
    );
    expect(guestItem?.readAt).toBeNull();
    expect(unreadBefore.counts.unreadUpdates).toBe(1);

    const markRes = await api(app, R.meInboxRead, pageOwner.cookie, {
      method: "POST",
      body: { ids: [guestItem?.id] },
    });
    expect(markRes.status).toBe(200);
    expect(await markRes.json()).toEqual({ read: 1 });

    // Bell popover (?unread=1) no longer returns the read guest comment.
    const unreadAfter = await inbox(pageOwner, "?unread=1");
    expect(
      unreadAfter.updates.find((i) => i.id === guestItem?.id),
    ).toBeUndefined();
    expect(unreadAfter.counts.unreadUpdates).toBe(0);

    // /me badge count matches 0.
    const meAfter = (await (
      await api(app, R.me, pageOwner.cookie)
    ).json()) as Me;
    expect(meAfter.inbox?.unreadUpdates).toBe(0);

    // Full Inbox history (without ?unread=1) retains the read item with readAt set.
    const fullAfter = await inbox(pageOwner);
    expect(
      fullAfter.updates.find((i) => i.id === guestItem?.id)?.readAt,
    ).not.toBeNull();
  });

  it("viewing a thread marks guest comment updates read for that artifact/thread and legacy mentions without touching other threads", async () => {
    const pageOwner = await mk("u-v-owner");
    const teammate = await mk("u-v-mate");
    const makePublic = async (title: string) => {
      const a = await publish(
        E,
        pageOwner.member,
        {
          title,
          format: "html",
          content: "<p>x</p>",
          visibility: "public",
        } as never,
        null,
        undefined,
        "create",
      );
      await api(app, R.shares(a.id), pageOwner.cookie, {
        method: "PUT",
        body: { email: teammate.email, role: "viewer" },
      });
      await E.DB.prepare("delete from inbox_items where artifact_id = ?")
        .bind(a.id)
        .run();
      return a.id;
    };

    const artA = await makePublic("Page A");
    const artB = await makePublic("Page B");
    const t1 = await addThread(
      E,
      art(artA),
      { kind: "guest", short: "g-v1", rate: "ip:1.2.3.5", name: "Guest" },
      { userId: null, short: "g-v1", guest: true },
      { anchor: { kind: "note" }, body: "First guest comment" },
      { after },
    );
    const t2 = await addThread(
      E,
      art(artA),
      { kind: "guest", short: "g-v2", rate: "ip:1.2.3.6", name: "Guest" },
      { userId: null, short: "g-v2", guest: true },
      { anchor: { kind: "note" }, body: "Second guest comment" },
      { after },
    );
    const t3 = await addThread(
      E,
      art(artB),
      { kind: "guest", short: "g-v3", rate: "ip:1.2.3.7", name: "Guest" },
      { userId: null, short: "g-v3", guest: true },
      { anchor: { kind: "note" }, body: "Other page guest comment" },
      { after },
    );
    // Include a pre-#4676 personal mention in t1.
    await writeInboxItems(E, [
      {
        userId: pageOwner.userId,
        kind: "mention",
        key: `person:c-keep-${t1.id}`,
        artifactId: artA,
        threadId: t1.id,
        commentId: `c-keep-${t1.id}`,
        actor: { kind: "user", ref: teammate.userId, name: "Mate" },
        excerpt: "please review",
        at: Date.now(),
      },
    ]);

    await E.DB.prepare(
      "update inbox_items set level='needs_you' where user_id=? and kind='mention'",
    )
      .bind(pageOwner.userId)
      .run();
    // Three distinct unread threads (t1 collapses its comment + mention into 1).
    expect((await inbox(pageOwner, "?unread=1")).counts).toEqual({
      needsYou: 0,
      unreadUpdates: 3,
    });

    // Another user cannot mark pageOwner's updates read.
    const foreign = await api(app, R.meInboxRead, teammate.cookie, {
      method: "POST",
      body: { artifactId: artA, threadId: t1.id },
    });
    expect(foreign.status).toBe(200);
    expect(await foreign.json()).toEqual({ read: 0 });
    expect((await inbox(pageOwner, "?unread=1")).counts.unreadUpdates).toBe(3);

    // Viewing thread t1 marks both t1 updates read and leaves t2 and t3 alone.
    const r1 = await api(app, R.meInboxRead, pageOwner.cookie, {
      method: "POST",
      body: { artifactId: artA, threadId: t1.id },
    });
    expect(r1.status).toBe(200);
    expect(await r1.json()).toEqual({ read: 2 });

    const after1 = await inbox(pageOwner, "?unread=1");
    expect(after1.counts).toEqual({ needsYou: 0, unreadUpdates: 2 });
    expect(after1.updates.map((u) => u.text)).not.toContain(
      "Guest commented: First guest comment",
    );
    expect(after1.updates.map((u) => u.text)).toContain(
      "Guest commented: Second guest comment",
    );
    expect(after1.updates.map((u) => u.text)).toContain(
      "Guest commented: Other page guest comment",
    );

    // Viewing visible threads [t1, t2] on artA marks only the remaining unread t2.
    const r2 = await api(app, R.meInboxRead, pageOwner.cookie, {
      method: "POST",
      body: { artifactId: artA, threadIds: [t1.id, t2.id] },
    });
    expect(r2.status).toBe(200);
    expect(await r2.json()).toEqual({ read: 1 });

    const after2 = await inbox(pageOwner, "?unread=1");
    expect(after2.counts).toEqual({ needsYou: 0, unreadUpdates: 1 });
    expect(after2.updates.map((u) => u.text)).toEqual([
      "Guest commented: Other page guest comment",
    ]);
    const me2 = (await (await api(app, R.me, pageOwner.cookie)).json()) as Me;
    expect(me2.inbox).toEqual({
      needsYou: 0,
      unreadUpdates: 1,
      openDecisions: 0,
    });

    // PAT cannot call artifact/thread mark-read either (interactive browser only).
    const pat = (await createPat(E, pageOwner.userId, "inbox-art")).token;
    const viaPat = await api(app, R.meInboxRead, pat, {
      method: "POST",
      body: { artifactId: artB, threadId: t3.id },
    });
    expect(viaPat.status).toBe(404);
  });

  it("denies artifact mark-read (404) and leaves retained rows untouched when caller access is revoked", async () => {
    const reader = await mk("u-revoked-reader");
    const privId = await mkArtifact([reader]);
    const t = await thread(privId, reader, "original");
    await reply(privId, t.id, owner, "owner reply");

    // Reader currently has 1 unread reply row on privId.
    const before = await E.DB.prepare(
      "select id, read_at from inbox_items where artifact_id = ? and user_id = ? and level = 'update'",
    )
      .bind(privId, reader.userId)
      .all<{ id: string; read_at: number | null }>();
    expect(before.results).toHaveLength(1);
    expect(before.results[0]?.read_at).toBeNull();

    // Revoke reader's share on privId.
    const revoke = await api(app, R.share(privId, reader.email), owner.cookie, {
      method: "DELETE",
    });
    expect(revoke.status).toBe(204);

    // Reader cannot probe or mutate retained inbox_items for the revoked artifact.
    const byThread = await api(app, R.meInboxRead, reader.cookie, {
      method: "POST",
      body: { artifactId: privId, threadId: t.id },
    });
    expect(byThread.status).toBe(404);

    const byArtifact = await api(app, R.meInboxRead, reader.cookie, {
      method: "POST",
      body: { artifactId: privId },
    });
    expect(byArtifact.status).toBe(404);

    // Retained row remains untouched (read_at is still NULL).
    const afterRevoke = await E.DB.prepare(
      "select id, read_at from inbox_items where artifact_id = ? and user_id = ? and level = 'update'",
    )
      .bind(privId, reader.userId)
      .all<{ id: string; read_at: number | null }>();
    expect(afterRevoke.results).toHaveLength(1);
    expect(afterRevoke.results[0]?.read_at).toBeNull();
  });

  it("seenThrough watermark preserves brand-new replies arriving after the rendered snapshot", async () => {
    const watcher = await mk("u-watermark");
    const id = await mkArtifact([watcher]);
    const t = await thread(id, watcher, "initial note");
    const baseMs = Date.parse(t.createdAt);
    const seenAtMs = baseMs + 1_000;
    const newerAtMs = baseMs + 5_000;

    await writeInboxItems(E, [
      {
        userId: watcher.userId,
        kind: "reply",
        key: `reply:seen-${t.id}`,
        artifactId: id,
        threadId: t.id,
        commentId: `c-seen-${t.id}`,
        actor: { kind: "user", ref: other.userId, name: "Other" },
        excerpt: "already rendered reply",
        at: seenAtMs,
      },
      {
        userId: watcher.userId,
        kind: "reply",
        key: `reply:newer-${t.id}`,
        artifactId: id,
        threadId: t.id,
        commentId: `c-newer-${t.id}`,
        actor: { kind: "user", ref: other.userId, name: "Other" },
        excerpt: "brand-new unseen reply",
        at: newerAtMs,
      },
    ]);

    // Both replies belong to the same thread, so they collapse to 1 unread thread.
    expect((await inbox(watcher, "?unread=1")).counts.unreadUpdates).toBe(1);

    // Mark read through seenAtMs: only the older reply clears; the newer reply stays unread.
    const r1 = await api(app, R.meInboxRead, watcher.cookie, {
      method: "POST",
      body: {
        artifactId: id,
        threadIds: [t.id],
        seenThrough: new Date(seenAtMs).toISOString(),
      },
    });
    expect(r1.status).toBe(200);
    expect(await r1.json()).toEqual({ read: 1 });

    const mid = await inbox(watcher, "?unread=1");
    expect(mid.counts.unreadUpdates).toBe(1);
    expect(mid.updates.map((u) => u.excerpt)).toEqual([
      "brand-new unseen reply",
    ]);

    // Marking through newerAtMs clears the remaining reply.
    const r2 = await api(app, R.meInboxRead, watcher.cookie, {
      method: "POST",
      body: {
        artifactId: id,
        threadIds: [t.id],
        seenThrough: new Date(newerAtMs).toISOString(),
      },
    });
    expect(r2.status).toBe(200);
    expect(await r2.json()).toEqual({ read: 1 });
    expect((await inbox(watcher, "?unread=1")).counts.unreadUpdates).toBe(0);
  });

  it("accepts up to 500 threadIds (matching COMMENTS_MAX_THREADS) and marks threads beyond 200 read", async () => {
    const reader = await mk("u-500-threads");
    const id = await mkArtifact([reader]);
    const threadIds = Array.from({ length: 500 }, (_, i) => `th-bulk-${i + 1}`);
    const targetThread = threadIds[499] as string;
    const at = Date.now();

    await writeInboxItems(E, [
      {
        userId: reader.userId,
        kind: "comment",
        key: `comment:${targetThread}`,
        artifactId: id,
        threadId: targetThread,
        commentId: `c-${targetThread}`,
        actor: { kind: "guest", ref: "g-500", name: "Guest" },
        excerpt: "thread 500 comment",
        at,
      },
    ]);

    // 501 threadIds exceeds INBOX_READ_MAX_THREADS and is rejected with 400.
    const tooMany = await api(app, R.meInboxRead, reader.cookie, {
      method: "POST",
      body: { artifactId: id, threadIds: [...threadIds, "th-bulk-501"] },
    });
    expect(tooMany.status).toBe(400);

    // 500 distinct threadIds + a 501st distinct threadId is also rejected with 400.
    const combinedTooMany = await api(app, R.meInboxRead, reader.cookie, {
      method: "POST",
      body: { artifactId: id, threadId: "th-bulk-501", threadIds },
    });
    expect(combinedTooMany.status).toBe(400);

    // 500 threadIds + duplicate threadId (500 distinct combined) succeeds and marks the 500th thread read.
    const ok = await api(app, R.meInboxRead, reader.cookie, {
      method: "POST",
      body: {
        artifactId: id,
        threadId: targetThread,
        threadIds,
        seenThrough: new Date(at).toISOString(),
      },
    });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ read: 1 });
    expect((await inbox(reader, "?unread=1")).counts.unreadUpdates).toBe(0);
  });

  it("enforces ACL atomically on every UPDATE chunk so revocation mid-batch never marks or counts subsequent chunks", async () => {
    const reader = await mk("u-midbatch-revoke");
    const privId = await mkArtifact([reader]);
    const threadIds = Array.from({ length: 65 }, (_, i) => `th-chunk-${i + 1}`);
    const at = Date.now();

    await writeInboxItems(
      E,
      threadIds.map((tid) => ({
        userId: reader.userId,
        kind: "comment" as const,
        key: `comment:${tid}`,
        artifactId: privId,
        threadId: tid,
        commentId: `c-${tid}`,
        actor: { kind: "user" as const, ref: owner.userId, name: "Owner" },
        excerpt: `note on ${tid}`,
        at,
      })),
    );

    // Intercept D1 prepared statements so right after the first 50-thread UPDATE
    // chunk completes (and before the second chunk executes), reader's share is revoked.
    const origPrepare = E.DB.prepare.bind(E.DB);
    let updateChunksRun = 0;
    const prepareSpy = vi
      .spyOn(E.DB, "prepare")
      .mockImplementation((query: string) => {
        const st = origPrepare(query);
        if (/^\s*update\s+"?inbox_items"?/i.test(query)) {
          const origBind = st.bind.bind(st);
          st.bind = (...values: unknown[]) => {
            const bound = origBind(...values);
            const wrap = <M extends "run" | "all" | "raw">(method: M) => {
              const orig = bound[method].bind(bound) as (
                ...a: unknown[]
              ) => Promise<unknown>;
              bound[method] = (async (...args: unknown[]) => {
                const res = await orig(...args);
                updateChunksRun += 1;
                if (updateChunksRun === 1) {
                  await origPrepare(
                    "delete from shares where artifact_id = ? and email = ?",
                  )
                    .bind(privId, reader.email)
                    .run();
                }
                return res;
              }) as never;
            };
            wrap("run");
            wrap("all");
            wrap("raw");
            return bound;
          };
        }
        return st;
      });

    try {
      const res = await api(app, R.meInboxRead, reader.cookie, {
        method: "POST",
        body: { artifactId: privId, threadIds },
      });
      expect(res.status).toBe(200);
      // Only the first 50-thread chunk executed while access was valid; chunk 2
      // saw the revoked share atomically inside its UPDATE WHERE EXISTS guard.
      expect(await res.json()).toEqual({ read: 50 });
      expect(updateChunksRun).toBe(2);
    } finally {
      prepareSpy.mockRestore();
    }

    const unreadAfter = await E.DB.prepare(
      "select thread_id from inbox_items where artifact_id = ? and user_id = ? and read_at is null order by thread_id",
    )
      .bind(privId, reader.userId)
      .all<{ thread_id: string }>();
    expect(unreadAfter.results.map((r) => r.thread_id)).toEqual(
      threadIds.slice(50).sort(),
    );
  });

  it("?unread=1 pages strictly over unread updates even when newer updates are already read", async () => {
    const reader = await mk("u-unread-page");
    const id = await mkArtifact([reader]);
    const base = Date.now();
    await writeInboxItems(
      E,
      Array.from({ length: 35 }, (_, i) => ({
        userId: reader.userId,
        kind: "comment" as const,
        key: `up:${i}`,
        artifactId: id,
        actor: { kind: "guest" as const, ref: `g-${i}`, name: "Guest" },
        excerpt: `note-${i}`,
        at: base + i,
      })),
    );
    // Mark the newest 30 updates as read; oldest 5 remain unread.
    const allPage1 = await inbox(reader);
    expect(allPage1.updates).toHaveLength(30);
    const markRes = await api(app, R.meInboxRead, reader.cookie, {
      method: "POST",
      body: { ids: allPage1.updates.map((u) => u.id) },
    });
    expect(await markRes.json()).toEqual({ read: 30 });

    // ?unread=1 returns the 5 older unread items on page 1 with no stale cursor.
    const unreadPage = await inbox(reader, "?unread=1");
    expect(unreadPage.counts.unreadUpdates).toBe(5);
    expect(unreadPage.updates).toHaveLength(5);
    expect(unreadPage.cursor).toBeNull();
    expect(unreadPage.updates.every((u) => u.readAt === null)).toBe(true);
    expect(unreadPage.updates[0]?.text).toBe("Guest commented: note-4");
    expect(unreadPage.updates[4]?.text).toBe("Guest commented: note-0");
  });

  it("#4201: downgraded viewer on a private page cannot see comment updates in ?unread=1 or mark comment threads read", async () => {
    const reader = await mk("u-viewer-downgraded");
    const privId = await mkArtifact([reader]);
    const t = await thread(privId, reader, "before downgrade");
    await reply(privId, t.id, owner, "secret owner reply");
    await writeInboxItems(E, [
      {
        userId: reader.userId,
        kind: "share",
        key: `share:${privId}:downgrade-test`,
        artifactId: privId,
        actor: { kind: "user", ref: owner.userId, name: "Owner" },
        excerpt: "doc",
        at: Date.now(),
      },
    ]);

    // Downgrade reader from commenter to viewer on the private page.
    const downgrade = await api(app, R.shares(privId), owner.cookie, {
      method: "PUT",
      body: { email: reader.email, role: "viewer" },
    });
    expect(downgrade.status).toBe(200);

    // ?unread=1 hides comment/reply updates and only returns share updates.
    const unread = await inbox(reader, "?unread=1");
    expect(
      unread.updates
        .filter((u) => u.artifact?.id === privId)
        .map((u) => u.kind),
    ).toEqual(["share"]);
    expect(unread.counts.unreadUpdates).toBe(1);

    // Thread-scoped mark-read is denied (404) for a private-page viewer.
    const byThread = await api(app, R.meInboxRead, reader.cookie, {
      method: "POST",
      body: { artifactId: privId, threadId: t.id },
    });
    expect(byThread.status).toBe(404);

    // Artifact-scoped mark-read marks only the readable share update, leaving the retained reply untouched.
    const byArtifact = await api(app, R.meInboxRead, reader.cookie, {
      method: "POST",
      body: { artifactId: privId },
    });
    expect(byArtifact.status).toBe(200);
    expect(await byArtifact.json()).toEqual({ read: 1 });

    const rowsAfter = await E.DB.prepare(
      "select kind, read_at from inbox_items where artifact_id = ? and user_id = ? and level = 'update' order by kind",
    )
      .bind(privId, reader.userId)
      .all<{ kind: string; read_at: number | null }>();
    const replyRow = rowsAfter.results.find((r) => r.kind === "reply");
    const shareRow = rowsAfter.results.find((r) => r.kind === "share");
    expect(replyRow?.read_at).toBeNull();
    expect(shareRow?.read_at).not.toBeNull();
  });
});

describe("inbox items follow their comment, and the read routes are for a person", () => {
  const rowsFor = async (id: string, u: U) =>
    (
      await E.DB.prepare(
        "select kind, excerpt, comment_id c from inbox_items where artifact_id = ? and user_id = ? order by created_at, id",
      )
        .bind(id, u.userId)
        .all<{ kind: string; excerpt: string; c: string }>()
    ).results;

  it("an edited comment's items show the new text", async () => {
    const id = await mkArtifact();
    const t = await thread(id, me, "hello");
    const cid = t.comments[0]?.id as string;
    expect((await rowsFor(id, owner)).map((r) => r.excerpt)).toEqual(["hello"]);
    await editComment(E, id, t.id, cid, who(me), view(me), "changed text");
    expect((await rowsFor(id, owner)).map((r) => r.excerpt)).toEqual([
      "changed text",
    ]);
    const [item] = await ups(owner, id);
    expect(item?.excerpt).toBe("changed text");
  });

  it("a deleted reply takes its items; the thread's other items stay", async () => {
    const id = await mkArtifact();
    const t = await thread(id, me, "root");
    const r = await reply(id, t.id, other, "second");
    const rid = r.id as string;
    expect((await rowsFor(id, me)).map((x) => x.kind)).toEqual(["reply"]);
    await deleteComment(E, id, t.id, rid, who(other), false);
    expect((await rowsFor(id, me)).filter((x) => x.c === rid)).toEqual([]);
    expect((await rowsFor(id, owner)).map((x) => x.excerpt)).toEqual(["root"]);
  });

  it("deleting one's own root removes its inbox items but keeps reply items", async () => {
    const id = await mkArtifact();
    const t = await thread(id, me, "root");
    const r = await reply(id, t.id, other, "second");
    const cid = t.comments[0].id;
    expect((await rowsFor(id, owner)).map((item) => item.c)).toContain(cid);
    await deleteComment(E, id, t.id, cid, who(me), false);
    expect((await rowsFor(id, owner)).map((item) => item.c)).not.toContain(cid);
    expect(await rowsFor(id, me)).toContainEqual({
      kind: "reply",
      excerpt: "second",
      c: r.id,
    });
  });

  it("moderating a thread takes every item of the thread", async () => {
    const id = await mkArtifact();
    const t = await thread(id, me, "root");
    await reply(id, t.id, other, "second");
    expect((await rowsOf(id)).length).toBeGreaterThan(0);
    await deleteComment(
      E,
      id,
      t.id,
      t.comments[0]?.id as string,
      who(owner),
      true,
    );
    expect(await rowsOf(id)).toEqual([]);
  });

  it("read and read-all are refused to a personal token, allowed to a session", async () => {
    const pat = (await createPat(E, me.userId, "inbox")).token;
    for (const [path, body] of [
      [R.meInboxRead, { ids: ["x"] }],
      [R.meInboxReadAll, {}],
    ] as const) {
      const viaToken = await api(app, path, pat, { method: "POST", body });
      expect(viaToken.status, path).toBe(404);
      const viaSession = await api(app, path, me.cookie, {
        method: "POST",
        body,
      });
      expect(viaSession.status, path).toBe(200);
    }
  });

  it("a thread with 60 participants writes every item in a few D1 round trips", async () => {
    const crowd: U[] = [];
    for (let i = 0; i < 60; i++) crowd.push(await mk(`u-crowd-${i}`));
    const a = await publish(
      E,
      owner.member,
      {
        title: "crowd",
        format: "html",
        content: "<p>x</p>",
        visibility: "team",
      } as never,
      null,
      undefined,
      "create",
    );
    await E.DB.prepare("delete from inbox_items where artifact_id = ?")
      .bind(a.id)
      .run();
    const proto = Object.getPrototypeOf(E.DB.prepare("select 1"));
    const spies = ["first", "all", "run", "raw"].map((m) => vi.spyOn(proto, m));
    const batch = vi.spyOn(E.DB, "batch");
    try {
      await writeInboxItems(
        E,
        crowd.map((u, i) => ({
          userId: u.userId,
          kind: "reply" as const,
          key: `reply:crowd-${i}`,
          artifactId: a.id,
          actor: { kind: "user" as const, ref: owner.userId, name: "Owner" },
          excerpt: "hi",
          at: Date.now(),
        })),
      );
      const single = spies.reduce((n, s) => n + s.mock.calls.length, 0);
      // Members, access and inserts each go in batches of 50: well under one call per recipient.
      expect(batch.mock.calls.length).toBeLessThanOrEqual(8);
      expect(single).toBeLessThanOrEqual(8);
    } finally {
      for (const s of spies) s.mockRestore();
      batch.mockRestore();
    }
    const n = await E.DB.prepare(
      "select count(*) n from inbox_items where artifact_id = ?",
    )
      .bind(a.id)
      .first<{ n: number }>();
    expect(n?.n).toBe(60);
  });
});

describe.each([undefined, "1"])("#4789 Updates (HOSTED=%s)", (HOSTED) => {
  it("keeps receipts in Updates, archives read and unread rows, and restores from is:done", async () => {
    const u = await mk(HOSTED ? "hosted-read" : "self-read");
    const artifactId = await mkArtifact([u]);
    const mode = { ...E, HOSTED };
    const call = async (path: string, body?: unknown, cookie = u.cookie) => {
      const r = await api(
        app,
        path,
        cookie,
        body ? { method: "POST", body } : {},
        mode,
      );
      expect(r.status).toBe(200);
      return r.json();
    };
    const search = async (q = "") =>
      InboxSearchResponseSchema.parse(
        await call(`${R.inboxSearch}?scope=updates&q=${encodeURIComponent(q)}`),
      ).items;
    const bulk = async (body: InboxBulkBody, cookie?: string) =>
      InboxBulkResponseSchema.parse(await call(R.inboxBulk, body, cookie));
    const counts = async () => ((await call(R.me)) as Me).inbox;
    const now = Date.now();
    await writeInboxItems(
      E,
      (["reply", "share", "mention", "comment"] as const).map((kind, i) => ({
        userId: u.userId,
        kind,
        key: `${kind}:${artifactId}`,
        artifactId,
        actor: { kind: "user", ref: owner.userId },
        threadId: kind === "share" ? undefined : kind,
        excerpt: kind,
        at: now - i,
      })),
    );
    const rows = await search();
    const ids = rows.map((r) => r.id);
    expect(rows.map((r) => r.kind)).toEqual([
      "reply",
      "share",
      "mention",
      "comment",
    ]);
    expect(await counts()).toMatchObject({ needsYou: 0, unreadUpdates: 4 });
    expect(
      await call(R.meInboxRead, { artifactId, threadId: "reply" }),
    ).toEqual({ read: 1 });
    expect(await call(R.meInboxRead, { artifactId })).toEqual({ read: 1 });
    const mention = rows.find((r) => r.kind === "mention")?.id;
    if (!mention) throw new Error("Missing mention");
    const read = await bulk({ action: "read", itemIds: [mention] });
    const active = await search();
    expect(active.map((r) => r.id)).toEqual(ids);
    expect(active.every((r) => r.doneAt === null)).toBe(true);
    expect(active.find((r) => r.id === mention)?.readAt).toBe(read.updatedAt);
    expect((await search("is:read")).map((r) => r.id)).toEqual(ids.slice(0, 3));
    expect((await search("is:unread")).map((r) => r.id)).toEqual(ids.slice(3));
    expect(await search("is:done")).toEqual([]);
    expect(await counts()).toMatchObject({ needsYou: 0, unreadUpdates: 1 });

    await E.DB.prepare(
      "INSERT INTO inbox_later (user_id,item_id,until,created_at) VALUES (?,?,?,?)",
    )
      .bind(u.userId, `mention:${mention}`, now + 60000, now)
      .run();
    const done = await bulk({ action: "done", artifactId });
    expect(done).toMatchObject({ updated: 4, skipped: 0 });
    expect(
      await E.DB.prepare("SELECT 1 FROM inbox_later WHERE user_id = ?")
        .bind(u.userId)
        .first(),
    ).toBeNull();
    expect(await search()).toEqual([]);
    expect(await search("is:done is:unread")).toEqual([]);
    expect(((await call(R.meInbox)) as Inbox).updates).toEqual([]);
    expect(await counts()).toMatchObject({ needsYou: 0, unreadUpdates: 0 });
    expect(await bulk({ action: "done", itemIds: ids })).toMatchObject({
      updated: 0,
      skipped: 4,
    });
    expect(
      await call(R.meInboxRead, { artifactId, threadId: "reply" }),
    ).toEqual({ read: 0 });
    const archived = await search("is:done is:read");
    expect(archived.map((r) => [r.id, r.readAt, r.doneAt])).toEqual(
      active.map((r) => [r.id, r.readAt ?? done.updatedAt, done.updatedAt]),
    );

    expect(
      await bulk({ action: "unread", itemIds: ids }, other.cookie),
    ).toMatchObject({ updated: 0, skipped: 4 });
    expect(
      await bulk({ action: "unread", itemIds: [mention, mention, "unknown"] }),
    ).toMatchObject({
      updated: 1,
      skipped: 2,
      updatedIds: [mention],
    });
    expect(await search("-is:done")).toMatchObject([
      { id: mention, doneAt: null, readAt: null },
    ]);
    expect((await search("is:done")).map((r) => r.id)).toEqual(
      ids.filter((id) => id !== mention),
    );
    expect(await counts()).toMatchObject({ needsYou: 0, unreadUpdates: 1 });
    expect(
      ((await call(`${R.meInbox}?unread=1`)) as Inbox).updates.map((r) => r.id),
    ).toEqual([mention]);
  });
});

describe("#4676 interactive receipts", () => {
  it("opening a page clears only that page's shares and leaves discussions unread", async () => {
    const u = await mk("view-shared");
    const id = await mkArtifact([u]);
    const second = await mkArtifact([u]);
    const actor = { kind: "user" as const, ref: owner.userId };
    await writeInboxItems(
      E,
      [id, second].flatMap((artifactId) =>
        (["share", "reply", "comment", "mention", "decision"] as const).map(
          (kind) => ({
            userId: u.userId,
            kind,
            artifactId,
            key: `${kind}:${artifactId}`,
            actor,
            excerpt: kind,
            at: Date.now(),
            threadId: kind === "share" ? undefined : "shared-thread",
          }),
        ),
      ),
    );
    const read = async (threadId?: string) =>
      (
        await api(app, R.meInboxRead, u.cookie, {
          method: "POST",
          body: { artifactId: id, threadId },
        })
      ).json();
    expect((await api(app, R.artifact(id), u.cookie)).status).toBe(200);
    // 2 pages x (1 share + 1 collapsed thread) = 4 unread updates.
    expect((await inbox(u)).counts.unreadUpdates).toBe(4);
    expect(await read()).toEqual({ read: 1 });
    expect(await read()).toEqual({ read: 0 });
    expect(
      (await ups(u, id)).filter((i) => i.readAt).map((i) => i.kind),
    ).toEqual(["share"]);
    // Viewing the thread clears all 4 thread-scoped updates (reply, comment, mention, decision).
    expect(await read("shared-thread")).toEqual({ read: 4 });
    expect((await ups(u, id)).filter((i) => !i.readAt)).toEqual([]);
    expect((await ups(u, second)).every((i) => !i.readAt)).toBe(true);
  });

  it("reply and resolve clear the interactive author's thread, never a PAT's or an unrelated thread", async () => {
    const u = await mk("thread-action");
    const id = await mkArtifact([u]);
    const a = await thread(id, u),
      b = await thread(id, u);
    await reply(id, a.id, owner);
    await reply(id, b.id, owner);
    const count = async () => (await inbox(u)).counts.unreadUpdates;
    expect(await count()).toBe(2);
    const post = (auth: string) =>
      api(app, R.commentReplies(id, a.id), auth, {
        method: "POST",
        body: { body: "My response" },
      });
    expect(
      (await post((await createPat(E, u.userId, "reader")).token)).status,
    ).toBe(201);
    // The PAT response is a new own-agent reply on thread a. Neither original
    // row was read, and thread a stays collapsed as 1 unread thread (total 2).
    expect(await count()).toBe(2);
    expect((await inbox(u, "?unread=1")).updates[0]?.excerpt).toBe(
      "My response",
    );
    expect((await post(u.cookie)).status).toBe(201);
    expect((await inbox(u, "?unread=1")).updates.map((i) => i.href)).toEqual([
      `/a/${id}?thread=${b.id}`,
    ]);
    const resolved = await api(app, R.commentThread(id, b.id), u.cookie, {
      method: "PATCH",
      body: { status: "resolved" },
    });
    expect(resolved.status).toBe(200);
    expect(await count()).toBe(0);
  });
});

describe("#5258 resolving a thread marks the resolving user's inbox items Done", () => {
  const itemState = async (
    artifactId: string,
    userId: string,
    threadId: string,
  ) =>
    (
      await E.DB.prepare(
        "select id, kind, read_at as readAt, done_at as doneAt from inbox_items where artifact_id = ? and user_id = ? and thread_id = ? order by created_at asc, id asc",
      )
        .bind(artifactId, userId, threadId)
        .all<{
          id: string;
          kind: string;
          readAt: number | null;
          doneAt: number | null;
        }>()
    ).results;

  it("marks matching open items Done and Read (preserving earlier read_at), clears snoozes, and leaves other threads and users untouched", async () => {
    const resolver = await mk("res-human");
    const bystander = await mk("res-other");
    const id = await mkArtifact([resolver, bystander]);
    const t1 = await thread(id, resolver, "thread one");
    const t2 = await thread(id, resolver, "thread two");

    // Bystander participates in t1 so both resolver and bystander have open items on t1.
    await reply(id, t1.id, bystander, "bystander joined");
    // Owner replies on both t1 and t2 so resolver has unread items on both.
    const r1 = await reply(id, t1.id, owner, "owner reply t1");
    await reply(id, t2.id, owner, "owner reply t2");

    // Add a second item on t1 for resolver that was ALREADY read at an earlier timestamp.
    const earlierReadAt = 1_700_000_000_000;
    const preReadId = newId();
    await E.DB.prepare(
      `insert into inbox_items (id, user_id, kind, level, key, artifact_id, thread_id, comment_id, actor, excerpt, agent_name, created_at, read_at, done_at)
       values (?, ?, 'mention', 'update', ?, ?, ?, ?, ?, 'pre-read', null, ?, ?, null)`,
    )
      .bind(
        preReadId,
        resolver.userId,
        `person:${preReadId}`,
        id,
        t1.id,
        r1.id,
        JSON.stringify({ kind: "user", ref: owner.userId }),
        earlierReadAt,
        earlierReadAt,
      )
      .run();

    // Also add legacy inbox_later mention snoozes on both t1 and t2 for resolver.
    const t1ItemsBefore = await itemState(id, resolver.userId, t1.id);
    const t2ItemsBefore = await itemState(id, resolver.userId, t2.id);
    const t1Unread = t1ItemsBefore.find((x) => x.id !== preReadId);
    const t2Unread = t2ItemsBefore[0];
    expect(t1Unread).toBeDefined();
    expect(t2Unread).toBeDefined();
    const snoozeUntil = Date.now() + 3_600_000;
    for (const itemId of [
      `mention:${t1Unread?.id}`,
      `mention:${t2Unread?.id}`,
    ]) {
      await E.DB.prepare(
        "insert into inbox_later (user_id, item_id, until, used, created_at) values (?, ?, ?, 1, ?)",
      )
        .bind(resolver.userId, itemId, snoozeUntil, Date.now())
        .run();
    }

    const res = await api(app, R.commentThread(id, t1.id), resolver.cookie, {
      method: "PATCH",
      body: { status: "resolved" },
    });
    expect(res.status).toBe(200);

    // Resolver's t1 items are BOTH Done and Read; earlier read_at is preserved.
    const t1After = await itemState(id, resolver.userId, t1.id);
    expect(t1After.length).toBeGreaterThanOrEqual(2);
    for (const row of t1After) {
      expect(row.doneAt).not.toBeNull();
      expect(row.readAt).not.toBeNull();
    }
    expect(t1After.find((x) => x.id === preReadId)?.readAt).toBe(earlierReadAt);
    expect(t1After.find((x) => x.id === t1Unread?.id)?.readAt).toBe(
      t1After.find((x) => x.id === t1Unread?.id)?.doneAt,
    );

    // Resolver's t2 items are untouched (still open & unread).
    const t2After = await itemState(id, resolver.userId, t2.id);
    expect(t2After).toHaveLength(1);
    expect(t2After[0]?.doneAt).toBeNull();
    expect(t2After[0]?.readAt).toBeNull();

    // Bystander's t1 items are untouched (still open & unread).
    const bystanderAfter = await itemState(id, bystander.userId, t1.id);
    expect(bystanderAfter.length).toBeGreaterThanOrEqual(1);
    for (const row of bystanderAfter) {
      expect(row.doneAt).toBeNull();
      expect(row.readAt).toBeNull();
    }

    // Legacy snooze on t1 is cleared; t2's snooze stays.
    const laterRows = (
      await E.DB.prepare(
        "select item_id as itemId from inbox_later where user_id = ? order by item_id asc",
      )
        .bind(resolver.userId)
        .all<{ itemId: string }>()
    ).results.map((r) => r.itemId);
    expect(laterRows).toEqual([`mention:${t2Unread?.id}`]);
  });

  it("does not mark the human user's inbox items Done or Read when an agent (PAT) resolves a thread", async () => {
    const u = await mk("res-pat");
    const id = await mkArtifact([u]);
    const t = await thread(id, u, "agent resolve target");
    await reply(id, t.id, owner, "human reply waiting for u");

    const before = await itemState(id, u.userId, t.id);
    expect(before).toHaveLength(1);
    expect(before[0]?.doneAt).toBeNull();
    expect(before[0]?.readAt).toBeNull();

    const pat = await createPat(E, u.userId, "resolver-agent");
    const res = await api(app, R.commentThread(id, t.id), pat.token, {
      method: "PATCH",
      body: { status: "resolved" },
    });
    expect(res.status).toBe(200);

    const afterPat = await itemState(id, u.userId, t.id);
    expect(afterPat).toHaveLength(1);
    expect(afterPat[0]?.doneAt).toBeNull();
    expect(afterPat[0]?.readAt).toBeNull();
  });

  it("reopens cleanly and creates a fresh inbox item on a subsequent reply", async () => {
    const u = await mk("res-reopen");
    const id = await mkArtifact([u]);
    const t = await thread(id, u, "reopen target");
    await reply(id, t.id, owner, "first reply");

    const resolveRes = await api(app, R.commentThread(id, t.id), u.cookie, {
      method: "PATCH",
      body: { status: "resolved" },
    });
    expect(resolveRes.status).toBe(200);
    const afterResolve = await itemState(id, u.userId, t.id);
    expect(afterResolve).toHaveLength(1);
    expect(afterResolve[0]?.doneAt).not.toBeNull();

    const reopenRes = await api(app, R.commentThread(id, t.id), u.cookie, {
      method: "PATCH",
      body: { status: "open" },
    });
    expect(reopenRes.status).toBe(200);
    // Previously Done item stays Done after reopen.
    const afterReopen = await itemState(id, u.userId, t.id);
    expect(afterReopen).toHaveLength(1);
    expect(afterReopen[0]?.doneAt).not.toBeNull();

    // A new reply on the reopened thread creates a fresh open, unread Inbox item.
    await reply(id, t.id, owner, "follow-up after reopen");
    const afterReply = await itemState(id, u.userId, t.id);
    expect(afterReply).toHaveLength(2);
    expect(afterReply[0]?.doneAt).not.toBeNull();
    expect(afterReply[1]?.doneAt).toBeNull();
    expect(afterReply[1]?.readAt).toBeNull();
    expect((await inbox(u, "?unread=1")).updates.map((i) => i.href)).toEqual([
      `/a/${id}?thread=${t.id}`,
    ]);
  });
});
