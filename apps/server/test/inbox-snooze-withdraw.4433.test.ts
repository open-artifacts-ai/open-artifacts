// #4433: snoozed items hidden from Needs you > All by default, unsnooze bulk
// action, snoozedUntil field in search results, Done skips asks.
import { env } from "cloudflare:workers";
import {
  InboxBulkResponseSchema,
  InboxSchema,
  type InboxSearchResponse,
  InboxSearchResponseSchema,
  type Member,
  newId,
  R,
} from "@oa/shared";
import { beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import type { Env } from "../src/env.js";
import { publish } from "../src/services/artifacts.js";
import { addThread } from "../src/services/comments.js";
import { writeInboxItems } from "../src/services/inbox-items.js";
import { getUser } from "../src/services/users.js";
import { api, login } from "./helpers.js";

const app = createApp();
const E = env as unknown as Env;
const E_ON = {
  ...E,
  FLAG_OVERRIDES: "inbox.search_v2=true,asks.phase2=true",
} as Env;

const tag = newId().slice(0, 6).toLowerCase();

type U = { cookie: string; userId: string; member: Member; email: string };
async function mk(prefix: string): Promise<U> {
  const email = `${prefix}-${tag}@x.com`;
  const l = await login(email);
  const m = await getUser(E, l.userId);
  if (!m) throw new Error("no user");
  return { ...l, member: m, email };
}

const OPTS = [
  { id: "yes", label: "Yes" },
  { id: "no", label: "No" },
];

async function mkPage(owner: U, title: string): Promise<string> {
  const a = await publish(
    E_ON,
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

async function mkAsk(
  pageId: string,
  owner: U,
  question: string,
): Promise<{ threadId: string; commentId: string }> {
  const t = await addThread(
    E_ON,
    { id: pageId, format: "html", currentVersion: 1 } as never,
    { kind: "user", id: owner.userId, typed: true },
    { userId: owner.userId, short: null, owner: true, moderator: true },
    {
      anchor: { kind: "note" },
      body: question,
      ask: {
        question,
        options: OPTS,
        to: [{ key: owner.userId }],
      },
    },
    { moderator: true },
  );
  return { threadId: t.id, commentId: t.comments[0]?.id ?? "" };
}

async function search(
  cookie: string,
  q: string,
  scope = "needs_you",
): Promise<InboxSearchResponse> {
  const res = await api(
    app,
    `${R.inboxSearch}?q=${encodeURIComponent(q)}&scope=${scope}`,
    cookie,
    {},
    E_ON,
  );
  return InboxSearchResponseSchema.parse(await res.json());
}

describe("#4433: Snoozed items hidden from Needs you, unsnooze, snoozedUntil", () => {
  let owner: U;
  let peer: U;
  let page: string;
  let askId: string;
  let mentionId: string;

  beforeAll(async () => {
    owner = await mk("s4433-owner");
    peer = await mk("s4433-peer");
    page = await mkPage(owner, "Snooze Test Page");

    const ask = await mkAsk(page, owner, "Ship this?");
    askId = `ask:${ask.commentId}`;

    await writeInboxItems(E_ON, [
      {
        userId: owner.userId,
        kind: "mention",
        key: `person:s4433-m1-${tag}`,
        artifactId: page,
        actor: { kind: "user", ref: peer.userId, name: "Peer" },
        excerpt: "@owner check this",
        at: Date.now() - 2000,
      },
    ]);

    const rows = (
      await E.DB.prepare("select id, key from inbox_items where user_id = ?1")
        .bind(owner.userId)
        .all<{ id: string; key: string }>()
    ).results;
    mentionId = rows.find((r) => r.key === `person:s4433-m1-${tag}`)?.id ?? "";
  });

  it("needs_you includes both items before snooze", async () => {
    const res = await search(owner.cookie, "");
    const ids = res.items.map((i) => i.id);
    expect(ids).toContain(askId);
    expect(ids).toContain(mentionId);
  });

  it("snoozing hides items from needs_you by default", async () => {
    const snoozeRes = await api(
      app,
      R.inboxBulk,
      owner.cookie,
      {
        method: "POST",
        body: {
          action: "snooze",
          until: "4h",
          timeZone: "UTC",
          itemIds: [askId, mentionId],
        },
      },
      E_ON,
    );
    expect(snoozeRes.status).toBe(200);
    expect(InboxBulkResponseSchema.parse(await snoozeRes.json())).toEqual({
      ok: true,
      action: "snooze",
      updated: 2,
      skipped: 0,
    });

    const after = await search(owner.cookie, "");
    expect(after.items.map((i) => i.id)).not.toContain(askId);
    expect(after.items.map((i) => i.id)).not.toContain(mentionId);
  });

  it("is:snoozed shows snoozed items with snoozedUntil", async () => {
    const res = await search(owner.cookie, "is:snoozed");
    const ask = res.items.find((i) => i.id === askId);
    const mention = res.items.find((i) => i.id === mentionId);
    expect(ask).toBeDefined();
    expect(mention).toBeDefined();
    expect(ask?.snoozed).toBe(true);
    expect(ask?.snoozedUntil).toBeTruthy();
    expect(mention?.snoozed).toBe(true);
    expect(mention?.snoozedUntil).toBeTruthy();
  });

  it("re-snoozes a returned ask and mention together and replaces their wake times (#4664)", async () => {
    const itemIds = [askId, mentionId];
    await E.DB.prepare("update inbox_later set until = ? where user_id = ?")
      .bind(Date.now() - 1000, owner.userId)
      .run();
    const returned = await search(owner.cookie, "");
    expect(
      returned.items
        .filter((i) => i.backFromLater)
        .map((i) => i.id)
        .sort(),
    ).toEqual([...itemIds].sort());
    const until = new Date(Date.now() + 3600000).toISOString();
    const res = await api(
      app,
      R.inboxBulk,
      owner.cookie,
      { method: "POST", body: { action: "snooze", itemIds, until } },
      E_ON,
    );
    expect(await res.json()).toMatchObject({ updated: 2, skipped: 0 });
    expect((await search(owner.cookie, "")).total).toBe(0);
    const later = await search(owner.cookie, "is:snoozed");
    expect(later.items.map((i) => i.id).sort()).toEqual([...itemIds].sort());
    for (const item of later.items) {
      expect(item.snoozedUntil).toBe(until);
      expect(item.backFromLater).toBeUndefined();
    }
  });

  it("unsnooze bulk action restores items to needs_you", async () => {
    const unsnoozeRes = await api(
      app,
      R.inboxBulk,
      owner.cookie,
      {
        method: "POST",
        body: {
          action: "unsnooze",
          itemIds: [askId, mentionId],
        },
      },
      E_ON,
    );
    expect(unsnoozeRes.status).toBe(200);
    expect(InboxBulkResponseSchema.parse(await unsnoozeRes.json())).toEqual({
      ok: true,
      action: "unsnooze",
      updated: 2,
      skipped: 0,
    });

    const after = await search(owner.cookie, "");
    expect(after.items.map((i) => i.id)).toContain(askId);
    expect(after.items.map((i) => i.id)).toContain(mentionId);

    const snoozed = await search(owner.cookie, "is:snoozed");
    expect(snoozed.items.map((i) => i.id)).not.toContain(askId);
    expect(snoozed.items.map((i) => i.id)).not.toContain(mentionId);
  });

  it("done on ask items is skipped (asks only clear via answer or withdraw)", async () => {
    const doneRes = await api(
      app,
      R.inboxBulk,
      owner.cookie,
      {
        method: "POST",
        body: {
          action: "done",
          itemIds: [askId],
        },
      },
      E_ON,
    );
    expect(doneRes.status).toBe(200);
    const body = InboxBulkResponseSchema.parse(await doneRes.json());
    expect(body.updated).toBe(0);
    expect(body.skipped).toBe(1);

    const after = await search(owner.cookie, "");
    expect(after.items.map((i) => i.id)).toContain(askId);
  });

  it("done on mention items succeeds", async () => {
    const doneRes = await api(
      app,
      R.inboxBulk,
      owner.cookie,
      {
        method: "POST",
        body: {
          action: "done",
          itemIds: [mentionId],
        },
      },
      E_ON,
    );
    expect(doneRes.status).toBe(200);
    const body = InboxBulkResponseSchema.parse(await doneRes.json());
    expect(body.updated).toBe(1);
    expect(body.skipped).toBe(0);
  });

  it("canWithdraw is true for asks authored by the caller", async () => {
    const res = await search(owner.cookie, "");
    const askItem = res.items.find((i) => i.id === askId);
    expect(askItem).toBeDefined();
    expect(askItem?.canWithdraw).toBe(true);
    expect(askItem?.withdrawTarget?.threadId).toBeTruthy();
    expect(askItem?.withdrawTarget?.commentId).toBeTruthy();
  });

  it("splitLiveAway counts exclude snoozed items", async () => {
    // Re-add mention (done cleared it)
    await writeInboxItems(E_ON, [
      {
        userId: owner.userId,
        kind: "mention",
        key: `person:s4433-m2-${tag}`,
        artifactId: page,
        actor: { kind: "user", ref: peer.userId, name: "Peer" },
        excerpt: "@owner check again",
        at: Date.now(),
      },
    ]);

    const rows = (
      await E.DB.prepare("select id, key from inbox_items where user_id = ?1")
        .bind(owner.userId)
        .all<{ id: string; key: string }>()
    ).results;
    const m2Id = rows.find((r) => r.key === `person:s4433-m2-${tag}`)?.id ?? "";

    // Snooze the new mention
    await api(
      app,
      R.inboxBulk,
      owner.cookie,
      {
        method: "POST",
        body: {
          action: "snooze",
          until: "4h",
          timeZone: "UTC",
          itemIds: [m2Id],
        },
      },
      E_ON,
    );

    const res = await search(owner.cookie, "");
    const split = res.splitLiveAway;
    expect(split).toBeDefined();
    // Count of live + away should equal items count (snoozed excluded from both)
    expect((split?.liveCount ?? 0) + (split?.awayCount ?? 0)).toBe(
      res.items.length,
    );
    // The snoozed mention should not be in the items
    expect(res.items.map((i) => i.id)).not.toContain(m2Id);

    // Clean up
    await api(
      app,
      R.inboxBulk,
      owner.cookie,
      {
        method: "POST",
        body: { action: "unsnooze", itemIds: [m2Id] },
      },
      E_ON,
    );
  });
});

it("keeps Later out of default search, preset totals, page groups, facets and open decisions until wake or expiry", async () => {
  const owner = await mk("later-owner");
  const peer = await mk("later-peer");
  const page = await mkPage(owner, "Deferred checklist");
  const active = await mkPage(owner, "Active checklist");
  const ask = await mkAsk(page, owner, "Defer this?");
  const askId = `ask:${ask.commentId}`;
  await writeInboxItems(E_ON, [
    {
      userId: owner.userId,
      kind: "mention",
      key: `person:later-${tag}`,
      artifactId: page,
      actor: { kind: "user", ref: peer.userId },
      excerpt: "@owner check",
      at: Date.now(),
    },
    ...(["comment", "decision"] as const).map((kind, index) => ({
      userId: owner.userId,
      kind,
      key: `${kind}:later-${tag}`,
      artifactId: active,
      actor: { kind: "user" as const, ref: peer.userId },
      excerpt: "Update",
      at: Date.now() - 1000 - index * 1000,
    })),
  ]);
  const get = async (url: string) => {
    const res = await api(app, url, owner.cookie, {}, E_ON);
    expect(res.status).toBe(200);
    return res.json();
  };
  const initial = InboxSchema.parse(await get(R.meInbox));
  const mention = initial.needsYou.find((i) => i.kind === "mention");
  if (!mention) throw new Error("Missing mention");
  const updates = initial.updates.map((i) => i.id);
  expect(updates).toHaveLength(2);
  const hidden = [askId, mention.id];
  const snooze = await api(
    app,
    R.inboxBulk,
    owner.cookie,
    {
      method: "POST",
      body: { action: "snooze", until: "4h", itemIds: [...hidden, ...updates] },
    },
    E_ON,
  );
  // Ordinary updates, including decision notifications, cannot be snoozed.
  expect(await snooze.json()).toMatchObject({ updated: 2, skipped: 2 });
  for (const suffix of ["", "?unread=1"]) {
    const inbox = InboxSchema.parse(await get(R.meInbox + suffix));
    expect(inbox.needsYou).toEqual([]);
    expect(inbox.later.map((i) => i.id).sort()).toEqual([...hidden].sort());
    expect(inbox.updates.map((i) => i.id)).toEqual(updates);
    expect(inbox.counts).toEqual({ needsYou: 0, unreadUpdates: 2 });
  }
  expect(await get(R.me)).toMatchObject({
    inbox: { needsYou: 0, unreadUpdates: 2, openDecisions: 0 },
  });

  for (const [scope, q] of [
    ["needs_you", ""],
    ["needs_you", "agent:live"],
    ["needs_you", "type:ask agent:live"],
    ["needs_you", "is:approval is:unread"],
    ["all", "type:mention"],
    ["decisions", "is:open"],
  ] as const) {
    const result = await get(
      `${R.inboxSearch}?scope=${scope}&q=${encodeURIComponent(q)}&limit=1`,
    );
    expect
      .soft(result, `${scope} ${q}`)
      .toMatchObject({ items: [], total: 0, hasMore: false });
  }
  expect.soft(await get(R.meDecisions)).toMatchObject({ items: [] });
  for (const scope of ["needs_you", "all", "decisions"]) {
    expect
      .soft(await get(`${R.inboxFacets}?scope=${scope}&kind=page&q=Deferred`))
      .toMatchObject({ facets: [] });
    const later = await search(owner.cookie, "is:snoozed", scope);
    expect(later.items.map((i) => i.id).sort()).toEqual(
      scope === "decisions" ? [askId] : [...hidden].sort(),
    );
  }
  for (const [idx, id] of updates.entries()) {
    const result = await get(
      `${R.inboxSearch}?group=page&limit=1&page=${idx + 1}`,
    );
    expect.soft(result).toMatchObject({
      total: 2,
      hasMore: idx === 0,
      items: [{ id }],
      groups: [{ totalInGroup: 2, items: [{ id }] }],
    });
  }

  await E.DB.prepare(
    "update inbox_later set until = ? where user_id = ? and item_id = ?",
  )
    .bind(Date.now(), owner.userId, askId)
    .run();
  expect(await get(R.me)).toMatchObject({
    inbox: { needsYou: 1, openDecisions: 1 },
  });
  expect(await search(owner.cookie, "", "decisions")).toMatchObject({
    total: 1,
    items: [{ id: askId, snoozed: false }],
  });
  expect(await search(owner.cookie, "is:snoozed")).toMatchObject({
    total: 1,
    items: [{ id: mention.id }],
  });
  const wake = await api(
    app,
    R.inboxBulk,
    owner.cookie,
    {
      method: "POST",
      body: { action: "unsnooze", itemIds: [mention.id] },
    },
    E_ON,
  );
  expect(await wake.json()).toMatchObject({ updated: 1 });
  expect(await get(R.me)).toMatchObject({
    inbox: { needsYou: 2, openDecisions: 1, unreadUpdates: 2 },
  });
  expect(await search(owner.cookie, "type:mention", "all")).toMatchObject({
    total: 1,
    items: [{ id: mention.id }],
  });
  expect(await get(R.inboxSearch)).toMatchObject({ total: 4 });
});

it("does not present every ask as active when the Later read fails", async () => {
  const owner = await mk("later-failure");
  const page = await mkPage(owner, "Checklist");
  const ask = await mkAsk(page, owner, "Snoozed?");
  const moved = await api(
    app,
    R.meInboxLater(`ask:${ask.commentId}`),
    owner.cookie,
    {
      method: "POST",
      body: { until: "hour" },
    },
    E_ON,
  );
  expect(moved.status).toBe(200);
  const DB = new Proxy(E_ON.DB, {
    get(target, prop) {
      if (prop === "prepare")
        return (query: string) => {
          if (query.includes("select item_id, until from inbox_later"))
            throw new Error("Later read unavailable");
          return target.prepare(query);
        };
      const value = Reflect.get(target, prop);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const result = await api(
    app,
    `${R.inboxSearch}?scope=needs_you`,
    owner.cookie,
    {},
    { ...E_ON, DB },
  );
  expect(result.status).toBe(500);
});
