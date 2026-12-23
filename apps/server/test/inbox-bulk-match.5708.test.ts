// #5708 Slice 1: query-scoped ("select all matching") bulk inbox triage and the
// exact total on search. Covers done/read/unread/snooze by `matchQuery`,
// `excludedIds`, q/scope scoping, multi-batch runs, the 500-row bound, tenant
// and ACL isolation, the stricter rate limit, and the typed refusal of
// mute_source/withdraw/unsnooze in matchQuery mode.
import { env } from "cloudflare:workers";
import {
  INBOX_BULK_MATCH_ACTION_REFUSED_CODE,
  INBOX_BULK_MATCH_MAX_ITEMS,
  INBOX_BULK_MAX_ITEMS,
  InboxBulkBodySchema,
  InboxBulkResponseSchema,
  InboxSearchResponseSchema,
  type Member,
  newId,
  R,
} from "@oa/shared";
import { beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { createApp } from "../src/app.js";
import { createPat } from "../src/auth/pat.js";
import type { Env } from "../src/env.js";
import { publish } from "../src/services/artifacts.js";
import { addThread, type CommentWho } from "../src/services/comments.js";
import {
  INBOX_BULK_MATCH_WRITES_PER_MIN,
  INBOX_BULK_WRITES_PER_MIN,
} from "../src/services/inbox-bulk.js";
import { writeInboxItems } from "../src/services/inbox-items.js";
import { deleteShare, putShare } from "../src/services/shares.js";
import { getUser } from "../src/services/users.js";
import { api, login } from "./helpers.js";

const app = createApp();
const E = env as unknown as Env;
const tag = newId().slice(0, 6).toLowerCase();

type U = {
  cookie: string;
  userId: string;
  member: Member;
  email: string;
  pat: string;
};

async function mk(prefix: string, role: "member" | "guest" = "member") {
  const email = `${prefix}-${tag}@x.com`;
  const l = await login(email, role);
  const member = await getUser(E, l.userId);
  if (!member) throw new Error("no user");
  const pat = (await createPat(E, l.userId, `${prefix}-full`)).token;
  return { ...l, member, email, pat };
}

async function mkPage(owner: U, title: string): Promise<string> {
  const a = await publish(
    E,
    owner.member,
    {
      title,
      format: "html",
      content: "<p>hello</p>",
      comments: true,
      visibility: "private",
    } as never,
    null,
    undefined,
    "create",
  );
  return a.id;
}

async function mkAsk(pageId: string, owner: U, question: string) {
  const who: CommentWho = { kind: "user", id: owner.userId, typed: true };
  const t = await addThread(
    E,
    { id: pageId, format: "html", currentVersion: 1 } as never,
    who,
    { userId: owner.userId, short: null, owner: true, moderator: true },
    {
      anchor: { kind: "note" },
      body: question,
      ask: {
        question,
        options: [
          { id: "yes", label: "Yes" },
          { id: "no", label: "No" },
        ],
        to: [{ key: owner.userId }],
      },
    },
    { moderator: true },
  );
  return `ask:${t.comments[0]?.id ?? ""}`;
}

/** Seeds `count` unread comment updates for `user` on `pageId`. */
async function seedUpdates(
  user: U,
  from: U,
  pageId: string,
  word: string,
  count: number,
): Promise<string[]> {
  const now = Date.now();
  await writeInboxItems(
    E,
    Array.from({ length: count }, (_, i) => ({
      userId: user.userId,
      kind: "comment" as const,
      key: `comment:${word}-${tag}-${i}`,
      artifactId: pageId,
      actor: { kind: "user" as const, ref: from.userId, name: "Sender" },
      excerpt: `${word} update ${i}`,
      at: now - (count - i) * 1000,
    })),
  );
  const rows = await E.DB.prepare(
    "select id from inbox_items where user_id = ?1 and key like ?2 order by key",
  )
    .bind(user.userId, `comment:${word}-${tag}-%`)
    .all<{ id: string }>();
  return rows.results.map((r) => r.id);
}

type ItemState = { read_at: number | null; done_at: number | null };
async function stateOf(id: string): Promise<ItemState> {
  const row = await E.DB.prepare(
    "select read_at, done_at from inbox_items where id = ?1",
  )
    .bind(id)
    .first<ItemState>();
  if (!row) throw new Error(`missing ${id}`);
  return row;
}
async function states(ids: readonly string[]): Promise<ItemState[]> {
  return Promise.all(ids.map(stateOf));
}

async function bulk(user: U, body: unknown) {
  return api(app, R.inboxBulk, user.cookie, { method: "POST", body }, E);
}
async function bulkOk(user: U, body: unknown) {
  const r = await bulk(user, body);
  expect(r.status, JSON.stringify(body)).toBe(200);
  return InboxBulkResponseSchema.parse(await r.json());
}
async function search(user: U, params: Record<string, string | number>) {
  const qs = new URLSearchParams(
    Object.entries(params).map(([k, v]) => [k, String(v)]),
  );
  const r = await api(app, `${R.inboxSearch}?${qs}`, user.cookie, {}, E);
  expect(r.status).toBe(200);
  return InboxSearchResponseSchema.parse(await r.json());
}

// Keep the charge and any retry in the same UTC minute without sleeping.
function freezeAtMinuteEnd() {
  const now = new Date();
  now.setUTCSeconds(59, 999);
  vi.useFakeTimers({ now, toFake: ["Date"] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
}

describe("#5708 query-scoped bulk triage and exact search total", () => {
  let bob: U;
  let aliceFrom: U;

  beforeAll(async () => {
    bob = await mk("m5708-bob");
    aliceFrom = await mk("m5708-from");
  });

  describe("schema", () => {
    const base = { q: "", scope: "all" as const };

    it("accepts matchQuery with excludedIds for done, read, unread and snooze", () => {
      for (const action of ["done", "read", "unread"] as const) {
        expect(
          InboxBulkBodySchema.safeParse({
            action,
            matchQuery: base,
            excludedIds: ["a"],
          }).success,
        ).toBe(true);
      }
      expect(
        InboxBulkBodySchema.safeParse({
          action: "snooze",
          until: "1h",
          matchQuery: { q: "is:unread" },
        }).success,
      ).toBe(true);
    });

    it("refuses mute_source, withdraw and unsnooze with a typed issue", () => {
      for (const body of [
        { action: "mute_source", matchQuery: base },
        { action: "withdraw", matchQuery: base },
        { action: "unsnooze", matchQuery: base },
      ]) {
        const r = InboxBulkBodySchema.safeParse(body);
        expect(r.success, body.action).toBe(false);
        const issue = r.error?.issues.find((i) => i.path[0] === "matchQuery");
        expect(issue?.message).toContain(body.action);
        expect(
          (issue as { params?: { code?: string } } | undefined)?.params?.code,
        ).toBe(INBOX_BULK_MATCH_ACTION_REFUSED_CODE);
      }
    });

    it("requires exactly one target and keeps excludedIds with matchQuery", () => {
      for (const bad of [
        { action: "done", matchQuery: base, itemIds: ["a"] },
        { action: "done", matchQuery: base, artifactId: "x" },
        { action: "done" },
        { action: "done", itemIds: ["a"], excludedIds: ["b"] },
        {
          action: "done",
          matchQuery: base,
          excludedIds: Array.from({ length: 501 }, (_, i) => `x${i}`),
        },
        { action: "done", matchQuery: { q: "x".repeat(501) } },
        { action: "done", matchQuery: { q: "", scope: "nope" } },
        { action: "done", matchQuery: { ...base, extra: 1 } },
      ]) {
        expect(
          InboxBulkBodySchema.safeParse(bad).success,
          JSON.stringify(bad).slice(0, 80),
        ).toBe(false);
      }
    });

    it("defaults q and scope", () => {
      const r = InboxBulkBodySchema.parse({ action: "read", matchQuery: {} });
      expect(r.matchQuery).toEqual({ q: "", scope: "all" });
    });
  });

  it("refuses mute_source and withdraw in matchQuery mode with a 400 and touches nothing", async () => {
    const user = await mk("m5708-refuse");
    const page = await mkPage(user, "Refuse page");
    const ids = await seedUpdates(user, aliceFrom, page, "refuse", 3);
    for (const action of ["mute_source", "withdraw", "unsnooze"]) {
      const r = await bulk(user, {
        action,
        matchQuery: { q: "", scope: "all" },
      });
      expect(r.status, action).toBe(400);
      const body = (await r.json()) as {
        error: { code: string; details?: { message?: string }[] };
      };
      expect(body.error.code).toBe("bad_request");
    }
    expect((await states(ids)).every((s) => s.read_at === null)).toBe(true);
    const mutes = await E.DB.prepare(
      "select count(*) as n from inbox_mutes where user_id = ?1",
    )
      .bind(user.userId)
      .first<{ n: number }>();
    expect(mutes?.n ?? 0).toBe(0);
  });

  it("marks every match read, done and unread across several batches and reports exact counts", async () => {
    const user = await mk("m5708-multi");
    const page = await mkPage(user, "Multi page");
    const total = INBOX_BULK_MAX_ITEMS * 2 + 20; // three batches
    const ids = await seedUpdates(user, aliceFrom, page, "multi", total);

    const before = await search(user, { scope: "updates", q: "is:unread" });
    expect(before.total).toBe(total);
    expect(before.totalExact).toBe(true);

    const read = await bulkOk(user, {
      action: "read",
      matchQuery: { q: "is:unread", scope: "updates" },
    });
    expect(read).toMatchObject({
      ok: true,
      action: "read",
      updated: total,
      affected: total,
      skipped: 0,
      matched: total,
      remaining: 0,
    });
    expect(read.updatedIds?.slice().sort()).toEqual(ids.slice().sort());
    expect(read.updatedAt).toEqual(expect.any(String));
    expect((await states(ids)).every((s) => s.read_at !== null)).toBe(true);
    expect(
      (await search(user, { scope: "updates", q: "is:unread" })).total,
    ).toBe(0);

    // Done archives the rows (and keeps them read); unread is its undo, so it
    // targets what `is:done` matches.
    const done = await bulkOk(user, {
      action: "done",
      matchQuery: { q: "", scope: "updates" },
    });
    expect(done).toMatchObject({
      updated: total,
      matched: total,
      remaining: 0,
    });
    expect(
      (await states(ids)).every(
        (s) => s.done_at !== null && s.read_at !== null,
      ),
    ).toBe(true);
    expect((await search(user, { scope: "updates" })).total).toBe(0);

    const unread = await bulkOk(user, {
      action: "unread",
      matchQuery: { q: "is:done", scope: "updates" },
    });
    expect(unread).toMatchObject({ updated: total, matched: total });
    expect(
      (await states(ids)).every(
        (s) => s.done_at === null && s.read_at === null,
      ),
    ).toBe(true);
  });

  it("leaves excludedIds untouched and counts matches after exclusion", async () => {
    const user = await mk("m5708-excl");
    const page = await mkPage(user, "Exclude page");
    const ids = await seedUpdates(user, aliceFrom, page, "excl", 12);
    const excluded = [ids[0] as string, ids[5] as string];

    const res = await bulkOk(user, {
      action: "done",
      matchQuery: { q: "excl", scope: "updates" },
      excludedIds: [...excluded, "not-a-match", `ask:${newId()}`],
    });
    expect(res).toMatchObject({
      updated: 10,
      skipped: 0,
      matched: 10,
      remaining: 0,
    });
    const after = await states(ids);
    ids.forEach((id, i) => {
      const isExcluded = excluded.includes(id);
      expect(after[i]?.done_at === null, `row ${i}`).toBe(isExcluded);
    });
    expect(res.updatedIds).not.toContain(excluded[0]);
  });

  it("scopes by q text, tab and filters: unmatched rows stay untouched", async () => {
    const user = await mk("m5708-scope");
    const pageA = await mkPage(user, "Scope alpha page");
    const pageB = await mkPage(user, "Scope beta page");
    const alpha = await seedUpdates(user, aliceFrom, pageA, "alphaword", 6);
    const beta = await seedUpdates(user, aliceFrom, pageB, "betaword", 4);

    // free text
    const r1 = await bulkOk(user, {
      action: "read",
      matchQuery: { q: "alphaword", scope: "updates" },
    });
    expect(r1.updated).toBe(6);
    expect((await states(alpha)).every((s) => s.read_at !== null)).toBe(true);
    expect((await states(beta)).every((s) => s.read_at === null)).toBe(true);

    // page: qualifier plus negated is:
    const r2 = await bulkOk(user, {
      action: "read",
      matchQuery: { q: `page:${pageB} -is:read`, scope: "updates" },
    });
    expect(r2.updated).toBe(4);
    expect((await states(beta)).every((s) => s.read_at !== null)).toBe(true);

    // another tab matches none of these rows (updates are not decisions)
    await bulkOk(user, {
      action: "unread",
      matchQuery: { q: "", scope: "updates" },
    });
    const none = await bulkOk(user, {
      action: "done",
      matchQuery: { q: "", scope: "decisions" },
    });
    expect(none).toMatchObject({ updated: 0, matched: 0, remaining: 0 });
    expect(
      (await states([...alpha, ...beta])).every((s) => s.done_at === null),
    ).toBe(true);

    // a query that matches nothing is a clean no-op
    const empty = await bulkOk(user, {
      action: "done",
      matchQuery: { q: "zzznomatchzzz", scope: "all" },
    });
    expect(empty).toMatchObject({ updated: 0, skipped: 0, matched: 0 });
    expect(empty.updatedIds).toBeUndefined();
  });

  it("snoozes every matching ask and hides them from the unsnoozed list", async () => {
    const user = await mk("m5708-snooze");
    const page = await mkPage(user, "Snooze page");
    const asks: string[] = [];
    for (let i = 0; i < 4; i++)
      asks.push(await mkAsk(page, user, `Snooze ask ${i}?`));

    const res = await bulkOk(user, {
      action: "snooze",
      until: "4h",
      matchQuery: { q: "type:ask", scope: "needs_you" },
    });
    expect(res).toMatchObject({
      action: "snooze",
      updated: 4,
      skipped: 0,
      matched: 4,
      remaining: 0,
    });
    expect(res.updatedIds?.slice().sort()).toEqual(asks.slice().sort());

    const snoozed = await search(user, {
      scope: "needs_you",
      q: "is:snoozed",
    });
    expect(snoozed.items.map((i) => i.id).sort()).toEqual(asks.slice().sort());
    const live = await search(user, { scope: "needs_you", q: "-is:snoozed" });
    expect(live.items.some((i) => asks.includes(i.id))).toBe(false);

    // an invalid snooze time is refused before the search runs
    const bad = await bulk(user, {
      action: "snooze",
      until: new Date(Date.now() - 60_000).toISOString(),
      matchQuery: { q: "", scope: "all" },
    });
    expect(bad.status).toBe(400);
  });

  it("never touches another user's rows or rows on pages the caller lost access to", async () => {
    const owner = await mk("m5708-acl-owner");
    const peer = await mk("m5708-acl-peer");
    const ownerPage = await mkPage(owner, "ACL owner page");
    const sharedPage = await mkPage(owner, "ACL shared page");
    await putShare(E, owner.member, sharedPage, {
      email: peer.email,
      role: "commenter",
    });

    const ownerItems = await seedUpdates(
      owner,
      aliceFrom,
      ownerPage,
      "aclown",
      5,
    );
    const peerItems = await seedUpdates(peer, owner, sharedPage, "aclpeer", 3);

    // The peer selects everything. Only the peer's own rows are reachable.
    const first = await bulkOk(peer, {
      action: "done",
      matchQuery: { q: "", scope: "all" },
    });
    // The three updates plus the share notice for the page shared with them.
    expect(first.updated).toBe(4);
    expect((await states(ownerItems)).every((s) => s.done_at === null)).toBe(
      true,
    );
    expect((await states(peerItems)).every((s) => s.done_at !== null)).toBe(
      true,
    );

    // Owner's excludedIds cannot be used to reach the peer's rows either.
    await bulkOk(owner, {
      action: "unread",
      matchQuery: { q: "", scope: "all" },
      excludedIds: peerItems,
    });
    expect((await states(peerItems)).every((s) => s.done_at !== null)).toBe(
      true,
    );

    // Revoke the peer's access, restore their rows, then select all again.
    await E.DB.prepare(
      "update inbox_items set done_at = null, read_at = null where user_id = ?1",
    )
      .bind(peer.userId)
      .run();
    await deleteShare(E, owner.member, sharedPage, peer.email);
    const revoked = await bulkOk(peer, {
      action: "done",
      matchQuery: { q: "", scope: "all" },
    });
    expect(revoked).toMatchObject({ updated: 0, matched: 0 });
    expect(
      (await states(peerItems)).every(
        (s) => s.done_at === null && s.read_at === null,
      ),
    ).toBe(true);

    // The owner still acts only on their own rows.
    const own = await bulkOk(owner, {
      action: "read",
      matchQuery: { q: "aclown", scope: "updates" },
    });
    expect(own.updated).toBe(5);

    // A user with no inbox gets a clean zero, not an error or a leak.
    const empty = await bulkOk(bob, {
      action: "done",
      matchQuery: { q: "aclown", scope: "all" },
    });
    expect(empty).toMatchObject({ updated: 0, matched: 0, remaining: 0 });
  });

  it("bounds one request to the match cap, reports remaining and finishes on the next", async () => {
    const user = await mk("m5708-cap");
    const page = await mkPage(user, "Cap page");
    const total = INBOX_BULK_MATCH_MAX_ITEMS + 25;
    const ids = await seedUpdates(user, aliceFrom, page, "cap", total);

    // The default scan stops at its row cap and says so; exactTotal lifts it.
    const capped = await search(user, {
      scope: "updates",
      q: "is:unread",
      limit: 1,
    });
    expect(capped).toMatchObject({ total: 500, totalExact: false });
    const exact = await search(user, {
      scope: "updates",
      q: "is:unread",
      limit: 1,
      exactTotal: 1,
    });
    expect(exact).toMatchObject({ total, totalExact: true, hasMore: true });

    const first = await bulkOk(user, {
      action: "read",
      matchQuery: { q: "is:unread", scope: "updates" },
    });
    expect(first).toMatchObject({
      updated: INBOX_BULK_MATCH_MAX_ITEMS,
      matched: total,
      remaining: 25,
    });
    expect(first.updatedIds).toHaveLength(INBOX_BULK_MATCH_MAX_ITEMS);
    // Newest first: the oldest rows are what remain.
    const read = (await states(ids)).filter((s) => s.read_at !== null);
    expect(read).toHaveLength(INBOX_BULK_MATCH_MAX_ITEMS);

    const second = await bulkOk(user, {
      action: "read",
      matchQuery: { q: "is:unread", scope: "updates" },
    });
    expect(second).toMatchObject({ updated: 25, matched: 25, remaining: 0 });
    expect((await states(ids)).every((s) => s.read_at !== null)).toBe(true);
  });

  it("applies the stricter per-minute match limit and the shared bulk limit", async () => {
    const user = await mk("m5708-rate");
    freezeAtMinuteEnd();
    const body = { action: "read", matchQuery: { q: "", scope: "all" } };
    for (let i = 0; i < INBOX_BULK_MATCH_WRITES_PER_MIN; i++) {
      expect((await bulk(user, body)).status, `call ${i}`).toBe(200);
    }
    const limited = await bulk(user, body);
    expect(limited.status).toBe(429);
    expect(
      ((await limited.json()) as { error: { code: string } }).error.code,
    ).toBe("rate_limited");

    // A refused match request burns no slot of the shared bucket, so explicit
    // itemIds triage is still allowed under the shared cap.
    const explicit = await bulk(user, { action: "read", itemIds: ["x"] });
    expect(explicit.status).toBe(200);

    // The shared bucket also stops match requests, and is per user.
    const other = await mk("m5708-rate2");
    await bulk(other, { action: "read", itemIds: ["x"] });
    await E.DB.prepare("update counters set n = ? where key = ?")
      .bind(INBOX_BULK_WRITES_PER_MIN, `inbox_bulk:${other.userId}`)
      .run();
    expect((await bulk(other, body)).status).toBe(429);
    expect((await bulk(bob, body)).status).toBe(200);
  });

  it("is refused for anonymous callers (401), full PATs and guests (404) and touches nothing", async () => {
    const user = await mk("m5708-authz");
    const page = await mkPage(user, "Authz page");
    const ids = await seedUpdates(user, aliceFrom, page, "authz", 2);
    const body = { action: "done", matchQuery: { q: "", scope: "all" } };
    const anon = await api(app, R.inboxBulk, null, { method: "POST", body }, E);
    expect(anon.status).toBe(401);
    const viaPat = await api(
      app,
      R.inboxBulk,
      user.pat,
      { method: "POST", body },
      E,
    );
    expect(viaPat.status).toBe(404);
    const guest = await mk("m5708-guest", "guest");
    const asGuest = await bulk(guest, body);
    expect(asGuest.status).toBe(404);
    expect((await states(ids)).every((s) => s.done_at === null)).toBe(true);
  });

  it("applies excludedIds across the whole match set, even past the 500-row window", async () => {
    const user = await mk("m5708-excl-far");
    const page = await mkPage(user, "Far exclusion page");
    const total = INBOX_BULK_MATCH_MAX_ITEMS + 20;
    const ids = await seedUpdates(user, aliceFrom, page, "farx", total);
    // seedUpdates returns keys in order; index 0 is the oldest row, so these
    // are the last rows a newest-first scan reaches.
    const excluded = ids.slice(0, 3);
    const q = { q: "farx is:unread", scope: "updates" as const };

    const first = await bulkOk(user, {
      action: "read",
      matchQuery: q,
      excludedIds: excluded,
    });
    expect(first).toMatchObject({
      updated: INBOX_BULK_MATCH_MAX_ITEMS,
      matched: total - 3,
      remaining: 17,
    });
    const second = await bulkOk(user, {
      action: "read",
      matchQuery: q,
      excludedIds: excluded,
    });
    expect(second).toMatchObject({ updated: 17, matched: 17, remaining: 0 });
    const after = await states(ids);
    expect(after.slice(0, 3).every((s) => s.read_at === null)).toBe(true);
    expect(after.slice(3).every((s) => s.read_at !== null)).toBe(true);
  });

  describe("search total", () => {
    it("is exact at exactly the 500-row scan cap and inexact one row past it", async () => {
      const user = await mk("m5708-boundary");
      const page = await mkPage(user, "Boundary page");
      await seedUpdates(user, aliceFrom, page, "edge", 500);
      const atCap = await search(user, {
        scope: "updates",
        q: "edge",
        limit: 1,
      });
      expect(atCap).toMatchObject({ total: 500, totalExact: true });

      await seedUpdates(user, aliceFrom, page, "edgeb", 1);
      const past = await search(user, { scope: "updates", limit: 1 });
      expect(past).toMatchObject({ total: 500, totalExact: false });
      const exact = await search(user, {
        scope: "updates",
        limit: 1,
        exactTotal: 1,
      });
      expect(exact).toMatchObject({ total: 501, totalExact: true });
    });

    it("returns an exact total, totalExact and a hasMore that tracks the page", async () => {
      const user = await mk("m5708-total");
      const page = await mkPage(user, "Total page");
      await seedUpdates(user, aliceFrom, page, "totalword", 30);

      const p1 = await search(user, {
        scope: "updates",
        q: "totalword",
        limit: 25,
      });
      expect(p1).toMatchObject({
        total: 30,
        totalExact: true,
        page: 1,
        hasMore: true,
      });
      expect(p1.items).toHaveLength(25);

      const p2 = await search(user, {
        scope: "updates",
        q: "totalword",
        limit: 25,
        page: 2,
      });
      expect(p2).toMatchObject({ total: 30, totalExact: true, hasMore: false });
      expect(p2.items).toHaveLength(5);

      // exactTotal is accepted on any tab and keeps the total exact, also with
      // a non-empty Decisions tab (an open ask).
      await mkAsk(page, user, "Total decision?");
      const withAsk = await search(user, { scope: "decisions", q: "" });
      expect(withAsk).toMatchObject({ total: 1, totalExact: true });
      const exact = await search(user, {
        scope: "decisions",
        q: "",
        exactTotal: 1,
        limit: 1,
      });
      expect(exact.totalExact).toBe(true);
    });
  });
});
