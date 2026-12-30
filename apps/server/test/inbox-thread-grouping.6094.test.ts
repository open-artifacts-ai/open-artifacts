import { env } from "cloudflare:workers";
import {
  type Inbox,
  InboxBulkResponseSchema,
  InboxSearchResponseSchema,
  type Me,
  type Member,
  newId,
  R,
} from "@oa/shared";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import type { Env } from "../src/env.js";
import { publish } from "../src/services/artifacts.js";
import {
  addReply,
  addThread,
  type CommentWho,
} from "../src/services/comments.js";
import { writeInboxItems } from "../src/services/inbox-items.js";
import { getUser } from "../src/services/users.js";
import { api, login } from "./helpers.js";

// #6094: Updates inbox groups thread-scoped items by (artifact_id, thread_id),
// counts distinct unread threads + non-thread items, and clears sibling unread
// entries up to the seen watermark on read/done without swallowing newer replies.

const app = createApp();
const after = { version: 1 };

type U = { cookie: string; userId: string; member: Member; email: string };

describe.each([undefined, "1"] as const)(
  "Updates thread grouping (#6094, HOSTED=%s)",
  (HOSTED) => {
    const E = { ...env, HOSTED } as Env;
    const tag = newId().slice(0, 6).toLowerCase();

    async function mk(prefix: string): Promise<U> {
      const email = `${prefix}-${tag}-${newId().slice(0, 4)}@x.com`;
      const l = await login(email, "member");
      const m = await getUser(E, l.userId);
      if (!m) throw new Error("missing user");
      return { ...l, member: m, email };
    }

    const who = (u: U): CommentWho => ({ kind: "user", id: u.userId });
    const view = (u: U) => ({ userId: u.userId, short: null, moderator: true });

    async function mkPage(owner: U, readers: U[], title = "Thread Doc") {
      const a = await publish(
        E,
        owner.member,
        { title, format: "html", content: "<p>body</p>" } as never,
        null,
        undefined,
        "create",
      );
      for (const u of readers) {
        await api(
          app,
          R.shares(a.id),
          owner.cookie,
          { method: "PUT", body: { email: u.email, role: "commenter" } },
          E,
        );
      }
      await E.DB.prepare("delete from inbox_items where artifact_id = ?")
        .bind(a.id)
        .run();
      return a.id;
    }

    const getInbox = async (u: U, q = "") => {
      const r = await api(app, `${R.meInbox}${q}`, u.cookie, undefined, E);
      expect(r.status).toBe(200);
      return (await r.json()) as Inbox;
    };

    const getMe = async (u: U) => {
      const r = await api(app, R.me, u.cookie, undefined, E);
      expect(r.status).toBe(200);
      return (await r.json()) as Me;
    };

    const searchUpdates = async (u: U, q = "") => {
      const sp = new URLSearchParams({ scope: "updates", limit: "50" });
      if (q) sp.set("q", q);
      const r = await api(
        app,
        `${R.inboxSearch}?${sp.toString()}`,
        u.cookie,
        undefined,
        E,
      );
      expect(r.status).toBe(200);
      return InboxSearchResponseSchema.parse(await r.json());
    };

    it("collapses multi-reply threads to 1 row, keeps non-thread shares, and matches unread counts everywhere", async () => {
      const owner = await mk("grp-owner");
      const alice = await mk("grp-alice");
      const bob = await mk("grp-bob");
      const pageId = await mkPage(owner, [alice, bob]);

      // Thread A: 3 replies/comments from alice & bob for owner
      const tA = await addThread(
        E,
        { id: pageId, format: "html", currentVersion: 1 } as never,
        who(alice),
        view(alice),
        { anchor: { kind: "note" }, body: "Thread A first" },
        { after },
      );
      await addReply(
        E,
        pageId,
        tA.id,
        who(bob),
        view(bob),
        "Thread A second",
        {},
        { after },
      );
      await addReply(
        E,
        pageId,
        tA.id,
        who(alice),
        view(alice),
        "Thread A latest",
        {},
        { after },
      );

      // Thread B: 2 messages
      const tB = await addThread(
        E,
        { id: pageId, format: "html", currentVersion: 1 } as never,
        who(bob),
        view(bob),
        { anchor: { kind: "note" }, body: "Thread B first" },
        { after },
      );
      await addReply(
        E,
        pageId,
        tB.id,
        who(alice),
        view(alice),
        "Thread B latest",
        {},
        { after },
      );

      // Two standalone share rows (thread_id IS NULL) on the same page
      const now = Date.now();
      await writeInboxItems(E, [
        {
          userId: owner.userId,
          kind: "share",
          key: `share:${pageId}:1`,
          artifactId: pageId,
          actor: { kind: "user", ref: alice.userId, name: "Alice" },
          excerpt: "Thread Doc",
          at: now - 5_000,
        },
        {
          userId: owner.userId,
          kind: "share",
          key: `share:${pageId}:2`,
          artifactId: pageId,
          actor: { kind: "user", ref: bob.userId, name: "Bob" },
          excerpt: "Thread Doc",
          at: now - 4_000,
        },
      ]);

      // 7 raw inbox_items rows collapse to 4 visible entries (2 threads + 2 shares).
      const rawCount = await E.DB.prepare(
        "select count(*) as n from inbox_items where user_id = ? and artifact_id = ?",
      )
        .bind(owner.userId, pageId)
        .first<{ n: number }>();
      expect(rawCount?.n).toBe(7);

      const all = await getInbox(owner);
      const unread = await getInbox(owner, "?unread=1");
      const me = await getMe(owner);
      const searchAll = await searchUpdates(owner);
      const searchUnread = await searchUpdates(owner, "is:unread");

      expect(all.updates).toHaveLength(4);
      expect(unread.updates).toHaveLength(4);
      expect(all.counts.unreadUpdates).toBe(4);
      expect(unread.counts.unreadUpdates).toBe(4);
      expect(me.inbox?.unreadUpdates).toBe(4);
      expect(searchAll.total).toBe(4);
      expect(searchUnread.total).toBe(4);

      const threadRows = all.updates.filter((i) => i.kind !== "share");
      expect(threadRows).toHaveLength(2);
      expect(threadRows.map((i) => i.excerpt).sort()).toEqual([
        "Thread A latest",
        "Thread B latest",
      ]);
      expect(all.updates.filter((i) => i.kind === "share")).toHaveLength(2);
    });

    it("paginates grouped threads stably across multiple pages with zero duplicates or skipped threads", async () => {
      const owner = await mk("pg-owner");
      const alice = await mk("pg-alice");
      const pageId = await mkPage(owner, [alice], "Pagination Doc");
      const base = Date.now() - 100_000;

      // 35 threads x 3 messages each (105 raw rows) + 2 standalone shares = 37 grouped rows.
      // Several threads intentionally share identical latest timestamps to test tie-breaking.
      const items = [];
      for (let t = 0; t < 35; t++) {
        const threadId = `th-${String(t).padStart(2, "0")}`;
        const latestAt = base + Math.floor(t / 3) * 1_000;
        for (let m = 0; m < 3; m++) {
          items.push({
            userId: owner.userId,
            kind: "reply" as const,
            key: `reply:${threadId}:${m}`,
            artifactId: pageId,
            threadId,
            commentId: `c-${threadId}-${m}`,
            actor: { kind: "user" as const, ref: alice.userId, name: "Alice" },
            excerpt: `${threadId} msg ${m}`,
            at: latestAt - (2 - m) * 10,
          });
        }
      }
      items.push(
        {
          userId: owner.userId,
          kind: "share" as const,
          key: `share:${pageId}:p1`,
          artifactId: pageId,
          actor: { kind: "user" as const, ref: alice.userId, name: "Alice" },
          excerpt: "Pagination Doc",
          at: base + 50_000,
        },
        {
          userId: owner.userId,
          kind: "share" as const,
          key: `share:${pageId}:p2`,
          artifactId: pageId,
          actor: { kind: "user" as const, ref: alice.userId, name: "Alice" },
          excerpt: "Pagination Doc",
          at: base - 50_000,
        },
      );
      await writeInboxItems(E, items);

      for (const query of ["", "?unread=1"]) {
        const seenIds = new Set<string>();
        const seenHrefs = new Set<string>();
        const collected: Inbox["updates"] = [];
        let cursor: string | null = null;
        let pages = 0;
        do {
          const sep = query ? "&" : "?";
          const url = cursor
            ? `${query}${sep}cursor=${encodeURIComponent(cursor)}`
            : query;
          const page = await getInbox(owner, url);
          expect(page.counts.unreadUpdates).toBe(37);
          pages += 1;
          for (const row of page.updates) {
            expect(seenIds.has(row.id)).toBe(false);
            seenIds.add(row.id);
            if (row.kind !== "share") {
              expect(seenHrefs.has(row.href)).toBe(false);
              seenHrefs.add(row.href);
              expect(row.excerpt).toMatch(/ msg 2$/);
            }
            collected.push(row);
          }
          cursor = page.cursor;
        } while (cursor);

        expect(pages).toBe(2);
        expect(collected).toHaveLength(37);
        // Verify monotonic descending order by (createdAt, id).
        for (let i = 1; i < collected.length; i++) {
          const prev = collected[i - 1];
          const cur = collected[i];
          if (!prev || !cur) throw new Error("missing row");
          expect(
            prev.createdAt > cur.createdAt ||
              (prev.createdAt === cur.createdAt && prev.id > cur.id),
          ).toBe(true);
        }
      }
    });

    it("clears older unread siblings on markRead without swallowing a newer reply, and resurfaces on a new reply", async () => {
      const owner = await mk("mr-owner");
      const alice = await mk("mr-alice");
      const pageId = await mkPage(owner, [alice], "Race Doc");
      const base = Date.now() - 20_000;

      // Thread 1: two unread rows (r1 at base, r2 at base+1000)
      // Thread 2: one unread row (at base+500)
      await writeInboxItems(E, [
        {
          userId: owner.userId,
          kind: "comment",
          key: `comment:t1-1`,
          artifactId: pageId,
          threadId: "t1",
          commentId: "c1",
          actor: { kind: "user", ref: alice.userId, name: "Alice" },
          excerpt: "First message",
          at: base,
        },
        {
          userId: owner.userId,
          kind: "reply",
          key: `reply:t1-2`,
          artifactId: pageId,
          threadId: "t1",
          commentId: "c2",
          actor: { kind: "user", ref: alice.userId, name: "Alice" },
          excerpt: "Second message",
          at: base + 1_000,
        },
        {
          userId: owner.userId,
          kind: "comment",
          key: `comment:t2-1`,
          artifactId: pageId,
          threadId: "t2",
          commentId: "c3",
          actor: { kind: "user", ref: alice.userId, name: "Alice" },
          excerpt: "Other thread",
          at: base + 500,
        },
      ]);

      const before = await getInbox(owner);
      expect(before.counts.unreadUpdates).toBe(2);
      const t1Row = before.updates.find((u) => u.href.includes("thread=t1"));
      expect(t1Row?.excerpt).toBe("Second message");
      if (!t1Row) throw new Error("missing t1Row");

      // Simulate a brand-new reply r3 arriving on t1 AFTER the user saw r2,
      // right before their markRead([r2.id]) reaches the server.
      await writeInboxItems(E, [
        {
          userId: owner.userId,
          kind: "reply",
          key: `reply:t1-3`,
          artifactId: pageId,
          threadId: "t1",
          commentId: "c4",
          actor: { kind: "user", ref: alice.userId, name: "Alice" },
          excerpt: "Brand new concurrent reply",
          at: base + 2_000,
        },
      ]);

      const markRes = await api(
        app,
        R.meInboxRead,
        owner.cookie,
        { method: "POST", body: { ids: [t1Row.id] } },
        E,
      );
      expect(markRes.status).toBe(200);
      // Both r1 and r2 are cleared; r3 is NOT swallowed.
      expect(await markRes.json()).toEqual({ read: 2 });

      const afterRace = await getInbox(owner, "?unread=1");
      expect(afterRace.counts.unreadUpdates).toBe(2);
      const t1After = afterRace.updates.find((u) =>
        u.href.includes("thread=t1"),
      );
      expect(t1After?.excerpt).toBe("Brand new concurrent reply");
      if (!t1After) throw new Error("missing t1After");

      // Now read the latest row r3 and thread t2 -> everything is read.
      const t2Row = afterRace.updates.find((u) => u.href.includes("thread=t2"));
      if (!t2Row) throw new Error("missing t2Row");
      const markRest = await api(
        app,
        R.meInboxRead,
        owner.cookie,
        { method: "POST", body: { ids: [t1After.id, t2Row.id] } },
        E,
      );
      expect(await markRest.json()).toEqual({ read: 2 });
      expect((await getMe(owner)).inbox?.unreadUpdates).toBe(0);
      expect((await searchUpdates(owner, "is:unread")).total).toBe(0);
      expect((await searchUpdates(owner, "is:read")).total).toBe(2);

      // A new reply on t2 resurfaces t2 to the top as ONE unread row.
      await writeInboxItems(E, [
        {
          userId: owner.userId,
          kind: "reply",
          key: `reply:t2-2`,
          artifactId: pageId,
          threadId: "t2",
          commentId: "c5",
          actor: { kind: "user", ref: alice.userId, name: "Alice" },
          excerpt: "Resurfaced reply on t2",
          at: base + 5_000,
        },
      ]);

      const resurfaced = await getInbox(owner);
      expect(resurfaced.counts.unreadUpdates).toBe(1);
      expect(resurfaced.updates[0]?.href).toContain("thread=t2");
      expect(resurfaced.updates[0]?.excerpt).toBe("Resurfaced reply on t2");
      expect(resurfaced.updates[0]?.readAt).toBeNull();
      expect(resurfaced.updates[1]?.href).toContain("thread=t1");
      expect(resurfaced.updates[1]?.readAt).not.toBeNull();
      expect((await searchUpdates(owner, "is:unread")).total).toBe(1);
      expect((await searchUpdates(owner, "is:read")).total).toBe(1);
    });

    it("surfaces a legacy mixed-state thread (older unread + newer read) as unread and clears it on markRead", async () => {
      const owner = await mk("leg-owner");
      const alice = await mk("leg-alice");
      const pageId = await mkPage(owner, [alice], "Legacy Doc");
      const base = Date.now() - 10_000;

      await writeInboxItems(E, [
        {
          userId: owner.userId,
          kind: "comment",
          key: "comment:leg-1",
          artifactId: pageId,
          threadId: "t-leg",
          commentId: "c-leg-1",
          actor: { kind: "user", ref: alice.userId, name: "Alice" },
          excerpt: "Older unread message",
          at: base,
        },
        {
          userId: owner.userId,
          kind: "reply",
          key: "reply:leg-2",
          artifactId: pageId,
          threadId: "t-leg",
          commentId: "c-leg-2",
          actor: { kind: "user", ref: alice.userId, name: "Alice" },
          excerpt: "Newer already-read message",
          at: base + 1_000,
        },
      ]);

      // Simulate pre-#6094 state: only the newer row was marked read.
      await E.DB.prepare(
        "update inbox_items set read_at = ? where user_id = ? and key = 'reply:leg-2'",
      )
        .bind(base + 1_500, owner.userId)
        .run();

      const all = await getInbox(owner);
      expect(all.updates).toHaveLength(1);
      expect(all.updates[0]?.excerpt).toBe("Newer already-read message");
      expect(all.updates[0]?.readAt).toBeNull();
      expect(all.counts.unreadUpdates).toBe(1);
      expect((await searchUpdates(owner, "is:unread")).total).toBe(1);
      expect((await searchUpdates(owner, "is:read")).total).toBe(0);

      // Marking the collapsed row read clears the older unread sibling.
      const legRow = all.updates[0];
      if (!legRow) throw new Error("missing legacy row");
      const res = await api(
        app,
        R.meInboxRead,
        owner.cookie,
        { method: "POST", body: { ids: [legRow.id] } },
        E,
      );
      expect(await res.json()).toEqual({ read: 1 });
      expect((await getMe(owner)).inbox?.unreadUpdates).toBe(0);
      expect((await searchUpdates(owner, "is:unread")).total).toBe(0);
      expect((await searchUpdates(owner, "is:read")).total).toBe(1);
    });

    it("bulk done, read, unread, and artifactId actions operate at thread granularity without negative skipped counts", async () => {
      const owner = await mk("blk-owner");
      const alice = await mk("blk-alice");
      const pageId = await mkPage(owner, [alice], "Bulk Doc");
      const base = Date.now() - 30_000;

      await writeInboxItems(E, [
        {
          userId: owner.userId,
          kind: "comment",
          key: "comment:b1-1",
          artifactId: pageId,
          threadId: "b1",
          commentId: "bc1",
          actor: { kind: "user", ref: alice.userId, name: "Alice" },
          excerpt: "B1 old",
          at: base,
        },
        {
          userId: owner.userId,
          kind: "reply",
          key: "reply:b1-2",
          artifactId: pageId,
          threadId: "b1",
          commentId: "bc2",
          actor: { kind: "user", ref: alice.userId, name: "Alice" },
          excerpt: "B1 latest",
          at: base + 1_000,
        },
        {
          userId: owner.userId,
          kind: "comment",
          key: "comment:b2-1",
          artifactId: pageId,
          threadId: "b2",
          commentId: "bc3",
          actor: { kind: "user", ref: alice.userId, name: "Alice" },
          excerpt: "B2 old",
          at: base + 2_000,
        },
        {
          userId: owner.userId,
          kind: "mention",
          key: "person:bc4",
          artifactId: pageId,
          threadId: "b2",
          commentId: "bc4",
          actor: { kind: "user", ref: alice.userId, name: "Alice" },
          excerpt: "B2 latest mention",
          at: base + 3_000,
        },
      ]);

      const before = await searchUpdates(owner);
      expect(before.total).toBe(2);
      const b1Row = before.items.find((i) => i.href.includes("thread=b1"));
      if (!b1Row) throw new Error("missing b1Row");

      // Bulk done on b1 clears BOTH b1-1 and b1-2, returning updated: 1, skipped: 0.
      const doneRes = await api(
        app,
        R.inboxBulk,
        owner.cookie,
        { method: "POST", body: { action: "done", itemIds: [b1Row.id] } },
        E,
      );
      expect(doneRes.status).toBe(200);
      expect(InboxBulkResponseSchema.parse(await doneRes.json())).toMatchObject(
        {
          ok: true,
          action: "done",
          updated: 1,
          skipped: 0,
        },
      );

      expect((await getMe(owner)).inbox?.unreadUpdates).toBe(1);
      expect((await searchUpdates(owner)).total).toBe(1);
      expect((await searchUpdates(owner, "is:done")).total).toBe(1);

      // Bulk unread (Undo) restores BOTH b1 rows, removing b1 from is:done cleanly.
      const undoRes = await api(
        app,
        R.inboxBulk,
        owner.cookie,
        { method: "POST", body: { action: "unread", itemIds: [b1Row.id] } },
        E,
      );
      expect(undoRes.status).toBe(200);
      expect(InboxBulkResponseSchema.parse(await undoRes.json())).toMatchObject(
        {
          ok: true,
          action: "unread",
          updated: 1,
          skipped: 0,
        },
      );
      expect((await getMe(owner)).inbox?.unreadUpdates).toBe(2);
      expect((await searchUpdates(owner, "is:done")).total).toBe(0);

      // Bulk read by artifactId collapses to 2 threads and marks all 4 rows read.
      const artReadRes = await api(
        app,
        R.inboxBulk,
        owner.cookie,
        { method: "POST", body: { action: "read", artifactId: pageId } },
        E,
      );
      expect(artReadRes.status).toBe(200);
      expect(
        InboxBulkResponseSchema.parse(await artReadRes.json()),
      ).toMatchObject({
        ok: true,
        action: "read",
        updated: 2,
        skipped: 0,
      });
      expect((await getMe(owner)).inbox?.unreadUpdates).toBe(0);
      expect((await searchUpdates(owner, "is:unread")).total).toBe(0);
      expect((await searchUpdates(owner, "is:read")).total).toBe(2);
    });

    it("viewer receipts with per-thread boundary preserve unseen replies at the exact same millisecond", async () => {
      const owner = await mk("tie-owner");
      const alice = await mk("tie-alice");
      const pageId = await mkPage(owner, [alice], "Same-ms Tie Doc");
      const olderMs = Date.now() - 10_000;
      const boundaryMs = olderMs + 1_000;

      // Thread t1: r1 (olderMs), r2 (boundaryMs, rendered), r3 (boundaryMs, UNSEEN with higher ID).
      // Thread t2: r4 (olderMs, rendered), r5 (olderMs, UNSEEN with higher ID).
      const actorJson = JSON.stringify({
        kind: "user",
        ref: alice.userId,
        name: "Alice",
      });
      await E.DB.batch([
        E.DB.prepare(
          `insert into inbox_items (id, user_id, kind, level, key, artifact_id, thread_id, comment_id, actor, excerpt, agent_name, created_at, read_at)
           values (?, ?, 'comment', 'update', ?, ?, 't1', 'c1', ?, 'Rendered older r1', null, ?, null)`,
        ).bind(
          `tie_${tag}_01`,
          owner.userId,
          `comment:tie-t1-1`,
          pageId,
          actorJson,
          olderMs,
        ),
        E.DB.prepare(
          `insert into inbox_items (id, user_id, kind, level, key, artifact_id, thread_id, comment_id, actor, excerpt, agent_name, created_at, read_at)
           values (?, ?, 'reply', 'update', ?, ?, 't1', 'c2', ?, 'Rendered boundary r2', null, ?, null)`,
        ).bind(
          `tie_${tag}_02`,
          owner.userId,
          `reply:tie-t1-2`,
          pageId,
          actorJson,
          boundaryMs,
        ),
        E.DB.prepare(
          `insert into inbox_items (id, user_id, kind, level, key, artifact_id, thread_id, comment_id, actor, excerpt, agent_name, created_at, read_at)
           values (?, ?, 'reply', 'update', ?, ?, 't1', 'c3', ?, 'Unseen same-ms r3', null, ?, null)`,
        ).bind(
          `tie_${tag}_03`,
          owner.userId,
          `reply:tie-t1-3`,
          pageId,
          actorJson,
          boundaryMs,
        ),
        E.DB.prepare(
          `insert into inbox_items (id, user_id, kind, level, key, artifact_id, thread_id, comment_id, actor, excerpt, agent_name, created_at, read_at)
           values (?, ?, 'comment', 'update', ?, ?, 't2', 'c4', ?, 'Rendered boundary r4', null, ?, null)`,
        ).bind(
          `tie_${tag}_04`,
          owner.userId,
          `comment:tie-t2-4`,
          pageId,
          actorJson,
          olderMs,
        ),
        E.DB.prepare(
          `insert into inbox_items (id, user_id, kind, level, key, artifact_id, thread_id, comment_id, actor, excerpt, agent_name, created_at, read_at)
           values (?, ?, 'reply', 'update', ?, ?, 't2', 'c5', ?, 'Unseen same-ms r5', null, ?, null)`,
        ).bind(
          `tie_${tag}_05`,
          owner.userId,
          `reply:tie-t2-5`,
          pageId,
          actorJson,
          olderMs,
        ),
      ]);

      // Single-thread viewer receipt for t1 rendered through (boundaryMs, c2):
      // r1 and r2 MUST clear ({ read: 2 }), while unseen same-ms r3 MUST stay unread.
      const r1 = await api(
        app,
        R.meInboxRead,
        owner.cookie,
        {
          method: "POST",
          body: {
            artifactId: pageId,
            threadId: "t1",
            seenThrough: new Date(boundaryMs).toISOString(),
            seenCommentIds: ["c2"],
          },
        },
        E,
      );
      expect(r1.status).toBe(200);
      expect(await r1.json()).toEqual({ read: 2 });

      const afterSingle = await getInbox(owner, "?unread=1");
      expect(afterSingle.counts.unreadUpdates).toBe(2);
      const t1Row = afterSingle.updates.find((u) =>
        u.href.includes("thread=t1"),
      );
      expect(t1Row?.excerpt).toBe("Unseen same-ms r3");

      // Multi-thread viewer receipt with per-thread `threads` boundaries:
      // t1 now includes c3 (clears r3), t2 renders c4 at olderMs (clears r4, keeps unseen r5).
      const r2 = await api(
        app,
        R.meInboxRead,
        owner.cookie,
        {
          method: "POST",
          body: {
            artifactId: pageId,
            threadIds: ["t1", "t2"],
            seenThrough: new Date(boundaryMs).toISOString(),
            threads: [
              {
                threadId: "t1",
                seenThrough: new Date(boundaryMs).toISOString(),
                seenCommentIds: ["c2", "c3"],
              },
              {
                threadId: "t2",
                seenThrough: new Date(olderMs).toISOString(),
                seenCommentIds: ["c4"],
              },
            ],
          },
        },
        E,
      );
      expect(r2.status).toBe(200);
      expect(await r2.json()).toEqual({ read: 2 });

      const afterMulti = await getInbox(owner, "?unread=1");
      expect(afterMulti.counts.unreadUpdates).toBe(1);
      expect(afterMulti.updates.map((u) => u.excerpt)).toEqual([
        "Unseen same-ms r5",
      ]);
      expect((await getMe(owner)).inbox?.unreadUpdates).toBe(1);
      expect((await searchUpdates(owner, "is:unread")).total).toBe(1);
    });
  },
);
