import { env } from "cloudflare:workers";
import {
  InboxFacetsResponseSchema,
  InboxSchema,
  InboxSearchResponseSchema,
  type Me,
  newId,
  R,
} from "@oa/shared";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { callerOf } from "../src/auth/authz.js";
import type { Env } from "../src/env.js";
import { runtimeStub } from "../src/runtime/do.js";
import {
  addReply,
  addThread,
  type CommentExtras,
  type CommentWho,
  deleteComment,
  withdrawAsk,
} from "../src/services/comments.js";
import { scanFirstComments } from "../src/services/first-comment-scan.js";
import {
  awayCount,
  recordCommentItems,
  writeInboxItems,
} from "../src/services/inbox-items.js";
import { getUser } from "../src/services/users.js";
import { api, login } from "./helpers.js";

const app = createApp();
const member = () => login(`inbox-${newId()}@x.com`);
const agent = (id: string, name: string) =>
  ({ kind: "user", id, agent: { name, version: null } }) as const;
const view = (userId: string) => ({ userId, short: null, moderator: true });
const opts = { moderator: true, after: { version: 1 } };

async function setup(HOSTED?: string) {
  const e = { ...env, HOSTED } as Env;
  const owner = await member();
  const peer = await member();
  const call = async (path: string, cookie = owner.cookie) => {
    const res = await api(app, path, cookie, {}, e);
    expect(res.status, path).toBe(200);
    return res.json();
  };
  const page = await api(
    app,
    R.artifacts,
    owner.cookie,
    {
      method: "POST",
      body: {
        title: "Proof",
        format: "html",
        content: "<p>Proof</p>",
        visibility: "team",
      },
    },
    e,
  );
  expect(page.status).toBe(201);
  const { id } = (await page.json()) as { id: string };
  const builder = agent(peer.userId, "Builder");
  const reviewer = agent(peer.userId, "Reviewer");
  const thread = (body: string, extras: CommentExtras = {}) =>
    addThread(
      e,
      { id, format: "html", currentVersion: 1 },
      builder,
      view(peer.userId),
      { anchor: { kind: "note" }, body, ...extras },
      opts,
    );
  const reply = (
    threadId: string,
    by: Extract<CommentWho, { kind: "user" }>,
    body: string,
    extras: CommentExtras = {},
  ) => addReply(e, id, threadId, by, view(by.id), body, extras, opts);
  const inbox = async (suffix = "", cookie = owner.cookie) =>
    InboxSchema.parse(await call(R.meInbox + suffix, cookie));
  const search = async (q = "", scope = "updates") =>
    InboxSearchResponseSchema.parse(
      await call(`${R.inboxSearch}?${new URLSearchParams({ q, scope })}`),
    );
  return {
    e,
    owner,
    peer,
    id,
    builder,
    reviewer,
    thread,
    reply,
    call,
    inbox,
    search,
  };
}

describe.each([undefined, "1"])(
  "agent-only Inbox threads (#4935, HOSTED=%s)",
  (hosted) => {
    it("omits comments and mentions of agents across Updates, counts, search and facets until a human joins", async () => {
      const { e, id, owner, peer, reviewer, reply, inbox, search, call } =
        await setup(hosted);
      // A real agent target, distinct from a resolved person mention.
      const t = await runtimeStub(e, id).commentsAdd({
        actor: {
          kind: "user",
          ref: peer.userId,
          agent: { name: "Builder", via: null },
        },
        rate: peer.userId,
        anchor: { kind: "note" },
        version: 1,
        body: "@Reviewer review this",
        extras: {
          mentions: [
            {
              kind: "agent",
              name: "Reviewer",
              key: "review",
              owner: owner.userId,
            },
          ],
        },
      });
      const root = t.comments[0];
      if (!root) throw new Error("Missing root");
      await recordCommentItems(e, {
        artifactId: id,
        threadId: t.id,
        comment: root,
        reply: false,
      });
      await reply(t.id, reviewer, "Looks good");
      const rows = await e.DB.prepare(
        "select kind from inbox_items where user_id = ? and artifact_id = ? order by kind",
      )
        .bind(owner.userId, id)
        .all();
      expect(rows.results).toEqual([{ kind: "comment" }, { kind: "mention" }]);
      for (const suffix of ["", "?unread=1"]) {
        expect(await inbox(suffix)).toMatchObject({
          updates: [],
          counts: { unreadUpdates: 0 },
          cursor: null,
        });
      }
      expect(((await call(R.me)) as Me).inbox?.unreadUpdates).toBe(0);
      expect((await search()).total).toBe(0);
      expect((await search("is:unread")).total).toBe(0);
      expect((await search("review", "all")).total).toBe(0);
      const facets = InboxFacetsResponseSchema.parse(
        await call(`${R.inboxFacets}?scope=updates&kind=page`),
      );
      expect(facets.facets).toEqual([]);

      // A page owner's own comment generates no self-notification.
      const by = { kind: "user", id: owner.userId, typed: true } as const;
      const human = await reply(t.id, by, "Thanks");
      expect((await inbox()).updates.map((i) => i.kind).sort()).toEqual([
        "comment",
        "mention",
      ]);
      expect((await search()).total).toBe(2);
      expect(((await call(R.me)) as Me).inbox?.unreadUpdates).toBe(2);
      await deleteComment(e, id, t.id, human.id, by, false);
      expect((await inbox()).updates).toEqual([]);
    });

    it("keeps the whole thread for a personal mention, including from the recipient's own agent (#3717)", async () => {
      const { e, owner, peer, id, thread, reply, reviewer, inbox, search } =
        await setup(hosted);
      const t = await thread("Root");
      await reply(t.id, agent(owner.userId, "Scout"), "Your call", {
        people: [owner.userId],
      });
      await reply(t.id, reviewer, "Follow-up");
      const other = await thread("For someone else", { people: [peer.userId] });
      expect((await inbox("", peer.cookie)).updates).toMatchObject([
        { kind: "mention", excerpt: "For someone else" },
      ]);
      expect(other.id).not.toBe(t.id);
      const shown = (await inbox()).updates;
      expect(shown.map((i) => i.excerpt).sort()).toEqual([
        "Follow-up",
        "Root",
        "Your call",
      ]);
      expect(shown.find((i) => i.kind === "mention")?.text).toContain(
        "mentioned you",
      );
      // Filtering the mention out of this slice must not hide sibling rows.
      await e.DB.prepare(
        "update inbox_items set level='needs_you', read_at=1, done_at=1 where artifact_id=? and user_id=? and kind='mention'",
      )
        .bind(id, owner.userId)
        .run();
      expect((await inbox("?unread=1")).counts.unreadUpdates).toBe(2);
      expect((await search("is:unread")).total).toBe(2);
      expect((await search("is:done")).items).toMatchObject([
        { kind: "mention" },
      ]);
    });

    it("honors the Ask addressee on any reply, even after the Ask closes", async () => {
      const { owner, peer, thread, reply, reviewer, inbox, search, e, id } =
        await setup(hosted);
      const ask = (key: string) => ({
        question: "Ready?",
        to: [{ key }],
        options: [
          { id: "yes", label: "Ready" },
          { id: "no", label: "Wait" },
        ],
      });
      const t = await thread("Root");
      const card = await reply(t.id, reviewer, "Decision", {
        ask: ask(owner.userId),
      });
      await thread("Unrelated", { ask: ask(peer.userId) });
      const data = await inbox();
      expect(data.needsYou).toMatchObject([
        { kind: "ask", id: `ask:${card.id}` },
      ]);
      expect(data.updates.map((i) => i.excerpt).sort()).toEqual([
        "Decision",
        "Root",
      ]);
      expect((await search()).total).toBe(2);
      const res = await api(
        app,
        R.commentAnswer(id, t.id, card.id),
        owner.cookie,
        {
          method: "POST",
          body: { optionId: "yes" },
        },
        e,
      );
      expect(res.status).toBe(200);
      expect((await inbox()).needsYou).toEqual([]);
      expect((await search()).total).toBe(2);

      // Withdrawal takes the Ask out of Needs You, but the comment still
      // addresses the person. The other messages in the thread stay visible.
      const another = await thread("New question");
      const written = await reply(another.id, reviewer, "Another decision", {
        ask: ask(owner.userId),
      });
      await withdrawAsk(e, id, another.id, written.id, reviewer, null);
      expect((await inbox()).needsYou).toEqual([]);
      expect((await search()).total).toBe(4);
    });

    it("never hides an owner's reply behind a failed word-index update", async () => {
      const { e, owner, thread, reply, inbox } = await setup(hosted);
      const t = await thread("Review");
      expect((await inbox()).updates).toHaveLength(0);
      await e.DB.prepare(`create trigger block_words before insert on user_words
        when new.text='My silent reply' begin select raise(abort,'interrupted'); end`).run();
      try {
        await reply(
          t.id,
          { kind: "user", id: owner.userId, typed: true },
          "My silent reply",
        );
        expect((await inbox()).updates).toMatchObject([{ excerpt: "Review" }]);
      } finally {
        await e.DB.prepare("drop trigger block_words").run();
      }
    });

    it("keeps other people's comments and guest replies, including an agent follow-up", async () => {
      const { id, e, thread, reviewer, reply, inbox } = await setup(hosted);
      const t = await thread("Review");
      const human = await member();
      await reply(t.id, { kind: "user", id: human.userId }, "Question");
      await reply(t.id, reviewer, "Answer");
      const second = await thread("Feedback");
      await addReply(
        e,
        id,
        second.id,
        { kind: "guest", short: "guest", rate: "ip:test" },
        { userId: null, short: "guest", guest: true },
        "Guest reply",
        {},
        { after: opts.after },
      );
      expect((await inbox()).updates.map((i) => i.excerpt).sort()).toEqual([
        "Answer",
        "Feedback",
        "Guest reply",
        "Question",
        "Review",
      ]);
    });

    it("filters before the page, search and bulk limits without changing hidden receipts", async () => {
      const { id, e, thread, owner, peer, inbox, search } = await setup(hosted);
      const quiet = await thread("Agent only");
      const now = Date.now();
      // Fill the newest 500 slots with agent notifications. The older rows
      // must survive even the search window, and still paginate normally.
      await e.DB.prepare(`with recursive n(i) as (
          values(1) union all select i+1 from n where i<500
        ) insert into inbox_items (id,user_id,kind,level,key,artifact_id,thread_id,actor,excerpt,created_at)
          select id||i,user_id,'reply',level,key||i,artifact_id,thread_id,actor,excerpt,created_at
          from inbox_items, n where artifact_id=? and thread_id=?`)
        .bind(id, quiet.id)
        .run();
      const human = { kind: "user", ref: peer.userId } as const;
      const bot = { ...human, agent: { name: "Scout", via: null } };
      await writeInboxItems(
        e,
        Array.from({ length: 31 }, (_, i) => ({
          userId: owner.userId,
          artifactId: id,
          kind: i === 0 ? "share" : i === 1 ? "decision" : "reply",
          key: `visible:${i}`,
          threadId: i === 1 ? quiet.id : undefined,
          actor: i < 2 ? bot : human,
          excerpt: `older ${i}`,
          at: now - 60_000 + i,
        })),
      );
      const first = await inbox();
      expect(first.updates).toHaveLength(30);
      expect(first.updates.at(-1)?.kind).toBe("decision");
      expect(first.counts.unreadUpdates).toBe(31);
      expect(first.cursor).toBeTruthy();
      expect(await inbox(`?cursor=${first.cursor}`)).toMatchObject({
        updates: [{ kind: "share" }],
        cursor: null,
      });
      expect((await inbox("?unread=1")).updates).toHaveLength(30);
      expect((await search()).total).toBe(31);
      const caller = callerOf(await getUser(e, owner.userId));
      if (caller.kind !== "user") throw new Error("Missing owner");
      expect(await awayCount(e, caller, now - 120_000, now + 1)).toEqual({
        count: 31,
        pages: 1,
      });
      const all = await api(
        app,
        R.meInboxReadAll,
        owner.cookie,
        { method: "POST", body: {} },
        e,
      );
      expect(await all.json()).toEqual({ read: 31 });
      const done = await api(
        app,
        R.inboxBulk,
        owner.cookie,
        {
          method: "POST",
          body: { action: "done", artifactId: id },
        },
        e,
      );
      expect(await done.json()).toMatchObject({ updated: 31, skipped: 0 });
      expect(
        await e.DB.prepare(
          "select count(*) as n from inbox_items where artifact_id=? and read_at is null and done_at is null",
        )
          .bind(id)
          .first(),
      ).toEqual({ n: 501 });
    });

    it("checks legacy threads against page comments before filtering any of them", async () => {
      const { id, e, owner, thread, reply, inbox } = await setup(hosted);
      await thread("Quiet");
      const mixed = await thread("Mixed");
      await reply(
        mixed.id,
        { kind: "user", id: owner.userId, typed: true },
        "I was here",
      );
      await thread("Addressed", { people: [owner.userId] });
      // Simulate the upgrade with no evidence yet for any of the three threads.
      await e.DB.batch([
        e.DB.prepare(`insert or replace into inbox_agent_threads (artifact_id, thread_id)
          select distinct artifact_id, thread_id from inbox_items where artifact_id = ?`).bind(
          id,
        ),
        e.DB.prepare(
          "insert into settings (key, value) values ('inbox_threads_backfill','')",
        ),
      ]);
      expect((await inbox()).updates).toHaveLength(3);
      await scanFirstComments(e);
      expect((await inbox()).updates.map((u) => u.excerpt).sort()).toEqual([
        "Addressed",
        "Mixed",
      ]);
      await scanFirstComments(e);
      expect(
        await e.DB.prepare(
          "select key from settings where key='inbox_threads_backfill'",
        ).first(),
      ).toBeNull();
    });
  },
);
