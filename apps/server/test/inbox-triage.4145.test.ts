// #4145 Slice 2: Saved Filters (D1) CRUD & Bulk Triage API behind Quonfig
// `inbox.search_v2` (fail-closed 404 when off, authn/CSRF/session/cross-user/ACL
// isolation, validation, 50-filter cap, all 4 bulk actions by itemIds and
// artifactId, 50-item bulk cap, and per-user rate limiting).
import {
  createExecutionContext,
  waitOnExecutionContext,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import {
  INBOX_BULK_MAX_ITEMS,
  INBOX_SAVED_FILTERS_MAX,
  InboxBulkResponseSchema,
  InboxSavedFilterSchema,
  InboxSavedFiltersResponseSchema,
  InboxSearchResponseSchema,
  type Member,
  newId,
  R,
  type CommentThread as Thread,
} from "@oa/shared";
import { beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { createApp } from "../src/app.js";
import { callerOf } from "../src/auth/authz.js";
import { createPat } from "../src/auth/pat.js";
import type { Env } from "../src/env.js";
import { mintRequestCaller } from "../src/page-reads/caller.js";
import { readInboxAskForSnoozeNotice } from "../src/page-reads/index.js";
import { publish } from "../src/services/artifacts.js";
import * as notices from "../src/services/comment-agents.js";
import { addThread, type CommentWho } from "../src/services/comments.js";
import { awayItem } from "../src/services/inbox-away.js";
import {
  INBOX_BULK_WRITES_PER_MIN,
  resolveSnoozeUntilMs,
} from "../src/services/inbox-bulk.js";
import { awayReadKey, writeInboxItems } from "../src/services/inbox-items.js";
import { laterWhen } from "../src/services/inbox-later.js";
import { listMutes } from "../src/services/inbox-mutes.js";
import { DEFAULT_PREFS } from "../src/services/notification-prefs.js";
import { deleteShare, putShare } from "../src/services/shares.js";
import { getUser } from "../src/services/users.js";
import { api, deferred, login } from "./helpers.js";

const app = createApp();
const E = env as unknown as Env;
const E_ON = {
  ...E,
  FLAG_OVERRIDES: "inbox.search_v2=true",
} as Env;
// Kill-switch: inbox.search_v2 is GA (default on), so off must be explicit.
const E_OFF = { ...E, FLAG_OVERRIDES: "inbox.search_v2=false" } as Env;
const tag = newId().slice(0, 6).toLowerCase();

// Keep the initial charge and the capped retry in the same UTC minute.
function freezeAtMinuteEnd() {
  const now = new Date();
  now.setUTCSeconds(59, 999);
  vi.useFakeTimers({ now, toFake: ["Date"] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
}

// Fill the bucket charged by the API without changing its minute.
async function fillBulkBucket(userId: string) {
  await E.DB.prepare("update counters set n = ? where key = ?")
    .bind(INBOX_BULK_WRITES_PER_MIN, `inbox_bulk:${userId}`)
    .run();
}

type U = {
  cookie: string;
  userId: string;
  member: Member;
  email: string;
  pat: string;
  readPat: string;
};

async function mk(
  prefix: string,
  role: "member" | "guest" = "member",
): Promise<U> {
  const email = `${prefix}-${tag}@x.com`;
  const l = await login(email, role);
  const member = await getUser(E, l.userId);
  if (!member) throw new Error("no user");
  const pat = (await createPat(E, l.userId, `${prefix}-full`)).token;
  const readPat = (await createPat(E, l.userId, `${prefix}-read`, "read"))
    .token;
  return { ...l, member, email, pat, readPat };
}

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

const OPTS = [
  { id: "yes", label: "Yes" },
  { id: "no", label: "No" },
];

async function mkAsk(
  pageId: string,
  owner: U,
  question: string,
  who?: CommentWho,
): Promise<{ threadId: string; commentId: string }> {
  const t = await addThread(
    E_ON,
    { id: pageId, format: "html", currentVersion: 1 } as never,
    who ?? { kind: "user", id: owner.userId, typed: true },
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

describe("Inbox Saved Filters & Bulk Triage API behind inbox.search_v2 (#4145 Slice 2)", () => {
  let alice: U;
  let bob: U;
  let guest: U;

  beforeAll(async () => {
    alice = await mk("s2-alice");
    bob = await mk("s2-bob");
    guest = await mk("s2-guest", "guest");
  });

  // ----------------------------------------------------------------- Flag off
  it("fails closed with 404 on ALL new routes when inbox.search_v2 is OFF", async () => {
    const probes: { method: string; path: string; body?: unknown }[] = [
      { method: "GET", path: R.inboxFilters },
      {
        method: "POST",
        path: R.inboxFilters,
        body: { name: "Unread", query: "is:unread" },
      },
      {
        method: "PATCH",
        path: R.inboxFilter("f_nonexistent"),
        body: { name: "Renamed" },
      },
      { method: "DELETE", path: R.inboxFilter("f_nonexistent") },
      {
        method: "POST",
        path: R.inboxBulk,
        body: { action: "read", itemIds: ["item_1"] },
      },
      {
        method: "POST",
        path: R.inboxBulk,
        body: { action: "unread", itemIds: ["item_1"] },
      },
    ];

    for (const p of probes) {
      for (const auth of [alice.cookie, alice.pat, alice.readPat, null]) {
        const res = await api(
          app,
          p.path,
          auth,
          { method: p.method, ...(p.body ? { body: p.body } : {}) },
          E_OFF,
        );
        expect(res.status, `${p.method} ${p.path} (auth=${!!auth})`).toBe(404);
      }
    }

    // Existing /api/v1/me/inbox stays untouched.
    expect((await api(app, R.meInbox, alice.cookie, {}, E_OFF)).status).toBe(
      200,
    );
  });

  // ------------------------------------------------ Authn, CSRF, PAT, Guest
  it("enforces authentication (401), CSRF X-OA-Request (403), interactive session on mutations, read-only PAT refusal (403), and guest read-only cap (404)", async () => {
    // Unauthenticated -> 401 on all 5 routes when flag is ON
    expect((await api(app, R.inboxFilters, null, {}, E_ON)).status).toBe(401);
    expect(
      (
        await api(
          app,
          R.inboxFilters,
          null,
          { method: "POST", body: { name: "X", query: "is:unread" } },
          E_ON,
        )
      ).status,
    ).toBe(401);
    expect(
      (
        await api(
          app,
          R.inboxFilter("f1"),
          null,
          { method: "PATCH", body: { name: "Y" } },
          E_ON,
        )
      ).status,
    ).toBe(401);
    expect(
      (await api(app, R.inboxFilter("f1"), null, { method: "DELETE" }, E_ON))
        .status,
    ).toBe(401);
    expect(
      (
        await api(
          app,
          R.inboxBulk,
          null,
          { method: "POST", body: { action: "read", itemIds: ["i1"] } },
          E_ON,
        )
      ).status,
    ).toBe(401);

    // Missing X-OA-Request on cookie mutations -> 403 csrf
    for (const [method, path, body] of [
      ["POST", R.inboxFilters, { name: "X", query: "is:unread" }],
      ["PATCH", R.inboxFilter("f1"), { name: "Y" }],
      ["DELETE", R.inboxFilter("f1"), undefined],
      ["POST", R.inboxBulk, { action: "read", itemIds: ["i1"] }],
    ] as const) {
      const res = await app.fetch(
        new Request(`http://app.test${path}`, {
          method,
          headers: {
            cookie: alice.cookie,
            ...(body ? { "content-type": "application/json" } : {}),
          },
          ...(body ? { body: JSON.stringify(body) } : {}),
        }),
        E_ON,
      );
      expect(res.status, `CSRF ${method} ${path}`).toBe(403);
      const err = (await res.json()) as { error: { code: string } };
      expect(err.error.code).toBe("csrf");
    }

    // Read-only PAT -> 403 insufficient_scope on all 5 routes
    for (const [method, path, body] of [
      ["GET", R.inboxFilters, undefined],
      ["POST", R.inboxFilters, { name: "X", query: "is:unread" }],
      ["PATCH", R.inboxFilter("f1"), { name: "Y" }],
      ["DELETE", R.inboxFilter("f1"), undefined],
      ["POST", R.inboxBulk, { action: "read", itemIds: ["i1"] }],
    ] as const) {
      const res = await api(
        app,
        path,
        alice.readPat,
        { method, ...(body ? { body } : {}) },
        E_ON,
      );
      expect(res.status, `readPat ${method} ${path}`).toBe(403);
      const err = (await res.json()) as { error: { code: string } };
      expect(err.error.code).toBe("insufficient_scope");
    }

    // Full PAT: GET /filters succeeds (read-only), all mutations refuse with 404 (interactive browser session only)
    expect((await api(app, R.inboxFilters, alice.pat, {}, E_ON)).status).toBe(
      200,
    );
    expect(
      (
        await api(
          app,
          R.inboxFilters,
          alice.pat,
          { method: "POST", body: { name: "X", query: "is:unread" } },
          E_ON,
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await api(
          app,
          R.inboxFilter("f1"),
          alice.pat,
          { method: "PATCH", body: { name: "Y" } },
          E_ON,
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await api(
          app,
          R.inboxFilter("f1"),
          alice.pat,
          { method: "DELETE" },
          E_ON,
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await api(
          app,
          R.inboxBulk,
          alice.pat,
          { method: "POST", body: { action: "read", itemIds: ["i1"] } },
          E_ON,
        )
      ).status,
    ).toBe(404);

    // Guest (read-capped): GET /filters returns 200 empty, mutations return 404
    const guestGet = await api(app, R.inboxFilters, guest.cookie, {}, E_ON);
    expect(guestGet.status).toBe(200);
    expect(
      InboxSavedFiltersResponseSchema.parse(await guestGet.json()),
    ).toEqual({ filters: [] });
    expect(
      (
        await api(
          app,
          R.inboxFilters,
          guest.cookie,
          { method: "POST", body: { name: "X", query: "is:unread" } },
          E_ON,
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await api(
          app,
          R.inboxBulk,
          guest.cookie,
          { method: "POST", body: { action: "read", itemIds: ["i1"] } },
          E_ON,
        )
      ).status,
    ).toBe(404);
  });

  // ------------------------------------------------ Saved Filters CRUD + ACL
  it("supports saved filters CRUD with deterministic ordering, validation, cross-user isolation, and 50-filter cap", async () => {
    const fUserA = await mk("s2-crud-a");
    const fUserB = await mk("s2-crud-b");

    // Empty initially
    const emptyRes = await api(app, R.inboxFilters, fUserA.cookie, {}, E_ON);
    expect(emptyRes.status).toBe(200);
    expect(
      InboxSavedFiltersResponseSchema.parse(await emptyRes.json()),
    ).toEqual({ filters: [] });

    // Create 3 filters (auto position 0, 1, and explicit position 0 to test ordering)
    const c1 = await api(
      app,
      R.inboxFilters,
      fUserA.cookie,
      {
        method: "POST",
        body: { name: "  Open Asks  ", query: "  is:open type:ask  " },
      },
      E_ON,
    );
    expect(c1.status).toBe(201);
    const f1 = InboxSavedFilterSchema.parse(await c1.json());
    expect(f1.name).toBe("Open Asks");
    expect(f1.query).toBe("is:open type:ask");
    expect(f1.position).toBe(0);

    const c2 = await api(
      app,
      R.inboxFilters,
      fUserA.cookie,
      {
        method: "POST",
        body: { name: "Live Agents", query: "agent:live -is:snoozed" },
      },
      E_ON,
    );
    expect(c2.status).toBe(201);
    const f2 = InboxSavedFilterSchema.parse(await c2.json());
    expect(f2.position).toBe(1);

    const c3 = await api(
      app,
      R.inboxFilters,
      fUserA.cookie,
      {
        method: "POST",
        body: { name: "Pinned Top", query: "is:unread", position: 0 },
      },
      E_ON,
    );
    expect(c3.status).toBe(201);
    const f3 = InboxSavedFilterSchema.parse(await c3.json());
    expect(f3.position).toBe(0);

    // List ordered by position ASC, created_at ASC, id ASC
    const list1 = InboxSavedFiltersResponseSchema.parse(
      await (await api(app, R.inboxFilters, fUserA.cookie, {}, E_ON)).json(),
    );
    expect(list1.filters.map((f) => f.id)).toEqual([f1.id, f3.id, f2.id]);

    // PATCH name, query, and position
    const patchRes = await api(
      app,
      R.inboxFilter(f2.id),
      fUserA.cookie,
      {
        method: "PATCH",
        body: {
          name: "High Priority",
          query: "is:approval type:ask",
          position: 0,
        },
      },
      E_ON,
    );
    expect(patchRes.status).toBe(200);
    const f2Updated = InboxSavedFilterSchema.parse(await patchRes.json());
    expect(f2Updated.name).toBe("High Priority");
    expect(f2Updated.query).toBe("is:approval type:ask");
    expect(f2Updated.position).toBe(0);

    // Cross-user isolation: fUserB cannot see, PATCH, or DELETE fUserA's filters (404, no leak)
    const bList = InboxSavedFiltersResponseSchema.parse(
      await (await api(app, R.inboxFilters, fUserB.cookie, {}, E_ON)).json(),
    );
    expect(bList.filters).toEqual([]);

    const bPatch = await api(
      app,
      R.inboxFilter(f1.id),
      fUserB.cookie,
      { method: "PATCH", body: { name: "Hacked" } },
      E_ON,
    );
    expect(bPatch.status).toBe(404);

    const bDel = await api(
      app,
      R.inboxFilter(f1.id),
      fUserB.cookie,
      { method: "DELETE" },
      E_ON,
    );
    expect(bDel.status).toBe(404);

    // Verify fUserA's filter was completely untouched
    const aAfter = InboxSavedFiltersResponseSchema.parse(
      await (await api(app, R.inboxFilters, fUserA.cookie, {}, E_ON)).json(),
    );
    expect(aAfter.filters.find((f) => f.id === f1.id)?.name).toBe("Open Asks");

    // Validation errors -> 400
    for (const badBody of [
      { name: "", query: "is:unread" },
      { name: "a".repeat(65), query: "is:unread" },
      { name: "Bad", query: "" },
      { name: "Bad", query: "a".repeat(501) },
      { name: "Bad", query: "nonexistent:qualifier" },
      { name: "Bad", query: "is:not_a_real_state" },
      { name: "Bad", query: 'is:unread "unclosed' },
      { name: "Bad", query: "updated:99-99-99" },
      {
        name: "Bad",
        query: Array.from({ length: 21 }, (_, i) => `word${i}`).join(" "),
      },
    ]) {
      const r = await api(
        app,
        R.inboxFilters,
        fUserA.cookie,
        { method: "POST", body: badBody },
        E_ON,
      );
      expect(r.status, JSON.stringify(badBody)).toBe(400);
    }

    // Empty PATCH body -> 400
    expect(
      (
        await api(
          app,
          R.inboxFilter(f1.id),
          fUserA.cookie,
          { method: "PATCH", body: {} },
          E_ON,
        )
      ).status,
    ).toBe(400);

    // DELETE own filter -> 204, second DELETE -> 404
    expect(
      (
        await api(
          app,
          R.inboxFilter(f3.id),
          fUserA.cookie,
          { method: "DELETE" },
          E_ON,
        )
      ).status,
    ).toBe(204);
    expect(
      (
        await api(
          app,
          R.inboxFilter(f3.id),
          fUserA.cookie,
          { method: "DELETE" },
          E_ON,
        )
      ).status,
    ).toBe(404);

    // Per-user cap (50 saved filters): fill fUserB to 50, verify 51st fails cleanly with 409
    const nowIso = new Date().toISOString();
    const stmts = Array.from({ length: INBOX_SAVED_FILTERS_MAX }, (_, i) =>
      E.DB.prepare(
        "insert into inbox_saved_filters (id, user_id, name, query, position, created_at, updated_at) values (?, ?, ?, ?, ?, ?, ?)",
      ).bind(
        `cap-${tag}-${i}`,
        fUserB.userId,
        `Filter ${i}`,
        "is:unread",
        i,
        nowIso,
        nowIso,
      ),
    );
    await E.DB.batch(stmts);

    const overCap = await api(
      app,
      R.inboxFilters,
      fUserB.cookie,
      { method: "POST", body: { name: "51st", query: "is:unread" } },
      E_ON,
    );
    expect(overCap.status).toBe(409);
    const overErr = (await overCap.json()) as {
      error: { code: string; details?: { reason?: string; limit?: number } };
    };
    expect(overErr.error.code).toBe("conflict");
    expect(overErr.error.details).toEqual({
      reason: "filter_limit",
      limit: INBOX_SAVED_FILTERS_MAX,
    });

    // Deleting 1 lets fUserB create again
    expect(
      (
        await api(
          app,
          R.inboxFilter(`cap-${tag}-0`),
          fUserB.cookie,
          { method: "DELETE" },
          E_ON,
        )
      ).status,
    ).toBe(204);
    expect(
      (
        await api(
          app,
          R.inboxFilters,
          fUserB.cookie,
          { method: "POST", body: { name: "Replacement", query: "is:open" } },
          E_ON,
        )
      ).status,
    ).toBe(201);
  });

  // ------------------------------------------------ Bulk Triage: all 4 actions
  it("executes bulk read, done, snooze (presets + ISO), and mute_source (page + agent) by itemIds AND artifactId", async () => {
    const owner = await mk("s2-bulk-a");
    const peer = await mk("s2-bulk-b");

    const pageA = await mkPage(owner, "Bulk Page A");
    const pageB = await mkPage(owner, "Bulk Page B");
    const pageC = await mkPage(owner, "Bulk Page C");

    const now = Date.now();
    const agentIdentity = `ag-bulk-${tag}`;
    const agentWho: CommentWho = {
      kind: "user",
      id: owner.userId,
      agent: {
        name: "Triage Bot",
        version: null,
        identity: {
          identityId: agentIdentity,
          namespace: "ns",
          kind: "claude-code",
          name: "Triage Bot",
        },
      },
    };

    const askA = await mkAsk(pageA, owner, "Ship page A?", agentWho);
    const askB1 = await mkAsk(pageB, owner, "Ship page B1?", agentWho);
    await mkAsk(pageB, owner, "Ship page B2?");
    const askC = await mkAsk(pageC, owner, "Ship page C?", agentWho);

    await writeInboxItems(E_ON, [
      {
        userId: owner.userId,
        kind: "reply",
        key: `reply:bulk-a1-${tag}`,
        artifactId: pageA,
        actor: { kind: "user", ref: peer.userId, name: "Peer" },
        excerpt: "Reply on A1",
        at: now - 5000,
      },
      {
        userId: owner.userId,
        kind: "comment",
        key: `comment:bulk-a2-${tag}`,
        artifactId: pageA,
        actor: { kind: "user", ref: peer.userId, name: "Peer" },
        excerpt: "Comment on A2",
        at: now - 4000,
      },
      {
        userId: owner.userId,
        kind: "mention",
        key: `person:bulk-m1-${tag}`,
        artifactId: pageA,
        actor: { kind: "user", ref: peer.userId, name: "Peer" },
        excerpt: "@owner please check A",
        at: now - 3000,
      },
      {
        userId: owner.userId,
        kind: "reply",
        key: `reply:bulk-b1-${tag}`,
        artifactId: pageB,
        actor: { kind: "user", ref: peer.userId, name: "Peer" },
        excerpt: "Reply on B1",
        at: now - 2000,
      },
      {
        userId: owner.userId,
        kind: "mention",
        key: `person:bulk-b2-${tag}`,
        artifactId: pageB,
        actor: { kind: "user", ref: peer.userId, name: "Peer" },
        excerpt: "@owner check B",
        at: now - 1000,
      },
    ]);

    const itemRows = (
      await E.DB.prepare("select id, key from inbox_items where user_id = ?1")
        .bind(owner.userId)
        .all<{ id: string; key: string }>()
    ).results;
    const idOf = (key: string) => {
      const id = itemRows.find((r) => r.key === key)?.id;
      if (!id) throw new Error(`missing inbox item ${key}`);
      return id;
    };

    const replyA1Id = idOf(`reply:bulk-a1-${tag}`);
    const commentA2Id = idOf(`comment:bulk-a2-${tag}`);
    const mentionAId = idOf(`person:bulk-m1-${tag}`);
    const replyB1Id = idOf(`reply:bulk-b1-${tag}`);
    const mentionBId = idOf(`person:bulk-b2-${tag}`);

    // 1. Bulk validation -> 400
    for (const bad of [
      { action: "read", itemIds: [] },
      {
        action: "read",
        itemIds: Array.from(
          { length: INBOX_BULK_MAX_ITEMS + 1 },
          (_, i) => `id-${i}`,
        ),
      },
      { action: "read", itemIds: [replyA1Id], artifactId: pageA },
      { action: "read" },
      {
        action: "snooze",
        until: "bad_preset",
        itemIds: [`ask:${askA.commentId}`],
      },
      {
        action: "snooze",
        until: new Date(now - 60_000).toISOString(),
        itemIds: [`ask:${askA.commentId}`],
      },
      {
        action: "snooze",
        until: new Date(now + 400 * 86_400_000).toISOString(),
        itemIds: [`ask:${askA.commentId}`],
      },
    ]) {
      const r = await api(
        app,
        R.inboxBulk,
        owner.cookie,
        { method: "POST", body: bad },
        E_ON,
      );
      expect(r.status, JSON.stringify(bad)).toBe(400);
    }

    // 2. Action "read" by itemIds: marks replyA1Id read; skips open ask and unknown id
    const readRes = await api(
      app,
      R.inboxBulk,
      owner.cookie,
      {
        method: "POST",
        body: {
          action: "read",
          itemIds: [replyA1Id, `ask:${askA.commentId}`, "does-not-exist"],
        },
      },
      E_ON,
    );
    expect(readRes.status).toBe(200);
    expect(InboxBulkResponseSchema.parse(await readRes.json())).toEqual({
      ok: true,
      action: "read",
      updated: 1,
      updatedAt: expect.any(String),
      updatedIds: [replyA1Id],
      skipped: 2,
    });

    // Idempotent repeat -> updated 0, skipped 1
    const readAgain = await api(
      app,
      R.inboxBulk,
      owner.cookie,
      { method: "POST", body: { action: "read", itemIds: [replyA1Id] } },
      E_ON,
    );
    expect(InboxBulkResponseSchema.parse(await readAgain.json())).toEqual({
      ok: true,
      action: "read",
      updated: 0,
      skipped: 1,
    });

    // 3. Action "snooze" by itemIds: only askA is eligible
    const snoozeIdsRes = await api(
      app,
      R.inboxBulk,
      owner.cookie,
      {
        method: "POST",
        body: {
          action: "snooze",
          until: "4h",
          timeZone: "Europe/Paris",
          itemIds: [`ask:${askA.commentId}`, mentionAId, commentA2Id],
        },
      },
      E_ON,
    );
    expect(snoozeIdsRes.status).toBe(200);
    expect(InboxBulkResponseSchema.parse(await snoozeIdsRes.json())).toEqual({
      ok: true,
      action: "snooze",
      updated: 1,
      updatedIds: [`ask:${askA.commentId}`],
      skipped: 2,
    });

    // Verify askA appears in is:snoozed search
    const snoozedSearch = InboxSearchResponseSchema.parse(
      await (
        await api(
          app,
          `${R.inboxSearch}?q=${encodeURIComponent("is:snoozed")}&scope=needs_you`,
          owner.cookie,
          {},
          E_ON,
        )
      ).json(),
    );
    expect(
      snoozedSearch.items.some((i) => i.id === `ask:${askA.commentId}`),
    ).toBe(true);
    expect(snoozedSearch.items.some((i) => i.id === mentionAId)).toBe(false);

    // An explicit target can change its active wake time.
    const snoozeRepeat = await api(
      app,
      R.inboxBulk,
      owner.cookie,
      {
        method: "POST",
        body: {
          action: "snooze",
          until: "1h",
          itemIds: [`ask:${askA.commentId}`],
        },
      },
      E_ON,
    );
    expect(InboxBulkResponseSchema.parse(await snoozeRepeat.json())).toEqual({
      ok: true,
      action: "snooze",
      updated: 1,
      skipped: 0,
    });

    // 4. Action "done" by itemIds: marks commentA2 & mentionA done,
    //    and leaves open askA untouched (open=1)!
    const doneIdsRes = await api(
      app,
      R.inboxBulk,
      owner.cookie,
      {
        method: "POST",
        body: {
          action: "done",
          itemIds: [commentA2Id, mentionAId, `ask:${askA.commentId}`],
        },
      },
      E_ON,
    );
    expect(doneIdsRes.status).toBe(200);
    expect(InboxBulkResponseSchema.parse(await doneIdsRes.json())).toEqual({
      ok: true,
      action: "done",
      updated: 2,
      updatedAt: expect.any(String),
      updatedIds: expect.arrayContaining([commentA2Id, mentionAId]),
      skipped: 1,
    });

    // Verify mentionA's inbox_later row was cleaned up while askA remains open
    const mentionLater = await E.DB.prepare(
      "select 1 from inbox_later where user_id = ?1 and item_id = ?2",
    )
      .bind(owner.userId, `mention:${mentionAId}`)
      .first();
    expect(mentionLater).toBeNull();
    const askStillOpen = await E.DB.prepare(
      "select open from artifact_asks where comment_id = ?1 and addressee = ?2",
    )
      .bind(askA.commentId, owner.userId)
      .first<{ open: number }>();
    expect(askStillOpen?.open).toBe(1);

    // 5. Action "snooze" by artifactId with explicit ISO timestamp (pageB has askB1, askB2, mentionB)
    const explicitUntil = new Date(Date.now() + 2 * 3600_000).toISOString();
    const snoozeArtRes = await api(
      app,
      R.inboxBulk,
      owner.cookie,
      {
        method: "POST",
        body: {
          action: "snooze",
          until: explicitUntil,
          artifactId: pageB,
        },
      },
      E_ON,
    );
    expect(snoozeArtRes.status).toBe(200);
    expect(InboxBulkResponseSchema.parse(await snoozeArtRes.json())).toEqual({
      ok: true,
      action: "snooze",
      updated: 2,
      skipped: 0,
    });

    // Verify exact until timestamp persisted in inbox_later
    const laterRowB1 = await E.DB.prepare(
      "select until from inbox_later where user_id = ?1 and item_id = ?2",
    )
      .bind(owner.userId, `ask:${askB1.commentId}`)
      .first<{ until: number }>();
    expect(laterRowB1?.until).toBe(Date.parse(explicitUntil));

    // Also test "tomorrow" and "next_week" presets on pageC
    const snoozeNextWeek = await api(
      app,
      R.inboxBulk,
      owner.cookie,
      {
        method: "POST",
        body: {
          action: "snooze",
          until: "next_week",
          timeZone: "America/New_York",
          itemIds: [`ask:${askC.commentId}`],
        },
      },
      E_ON,
    );
    expect(snoozeNextWeek.status).toBe(200);
    expect(InboxBulkResponseSchema.parse(await snoozeNextWeek.json())).toEqual({
      ok: true,
      action: "snooze",
      updated: 1,
      skipped: 0,
    });

    // 6. Action "done" by artifactId on pageB: clears replyB1 + mentionB (2 unread inbox_items)
    const doneArtRes = await api(
      app,
      R.inboxBulk,
      owner.cookie,
      { method: "POST", body: { action: "done", artifactId: pageB } },
      E_ON,
    );
    expect(doneArtRes.status).toBe(200);
    expect(InboxBulkResponseSchema.parse(await doneArtRes.json())).toEqual({
      ok: true,
      action: "done",
      updated: 2,
      updatedAt: expect.any(String),
      skipped: 0,
    });
    const b1Row = await E.DB.prepare(
      "select read_at from inbox_items where id = ?1",
    )
      .bind(replyB1Id)
      .first<{ read_at: number | null }>();
    expect(b1Row?.read_at).not.toBeNull();
    expect(mentionBId).toBeTruthy();

    // 7. Action "mute_source" by itemIds (page mute, deduplicating same page)
    const muteIdsRes = await api(
      app,
      R.inboxBulk,
      owner.cookie,
      {
        method: "POST",
        body: {
          action: "mute_source",
          itemIds: [`ask:${askA.commentId}`, replyA1Id, "unknown-id"],
        },
      },
      E_ON,
    );
    expect(muteIdsRes.status).toBe(200);
    expect(InboxBulkResponseSchema.parse(await muteIdsRes.json())).toEqual({
      ok: true,
      action: "mute_source",
      updated: 1,
      skipped: 2,
    });

    // Action "mute_source" by artifactId (pageB)
    const muteArtRes = await api(
      app,
      R.inboxBulk,
      owner.cookie,
      { method: "POST", body: { action: "mute_source", artifactId: pageB } },
      E_ON,
    );
    expect(muteArtRes.status).toBe(200);
    expect(InboxBulkResponseSchema.parse(await muteArtRes.json())).toEqual({
      ok: true,
      action: "mute_source",
      updated: 1,
      skipped: 0,
    });
    // Repeat -> already muted -> updated 0, skipped 1
    const muteArtRepeat = await api(
      app,
      R.inboxBulk,
      owner.cookie,
      { method: "POST", body: { action: "mute_source", artifactId: pageB } },
      E_ON,
    );
    expect(InboxBulkResponseSchema.parse(await muteArtRepeat.json())).toEqual({
      ok: true,
      action: "mute_source",
      updated: 0,
      skipped: 1,
    });

    // Action "mute_source" with muteKind: "agent" by itemIds
    const muteAgentRes = await api(
      app,
      R.inboxBulk,
      owner.cookie,
      {
        method: "POST",
        body: {
          action: "mute_source",
          muteKind: "agent",
          itemIds: [`ask:${askA.commentId}`],
        },
      },
      E_ON,
    );
    expect(muteAgentRes.status).toBe(200);
    expect(InboxBulkResponseSchema.parse(await muteAgentRes.json())).toEqual({
      ok: true,
      action: "mute_source",
      updated: 1,
      skipped: 0,
    });

    const mutes = await listMutes(E_ON, owner.member);
    expect(mutes.items.some((m) => m.kind === "page" && m.id === pageA)).toBe(
      true,
    );
    expect(mutes.items.some((m) => m.kind === "page" && m.id === pageB)).toBe(
      true,
    );
    expect(
      mutes.items.some((m) => m.kind === "agent" && m.id === agentIdentity),
    ).toBe(true);
  });

  // ------------------------------------------------ Cross-user & ACL isolation
  it("strictly enforces cross-user and revoked-share ACL isolation on bulk triage (no mutation, no existence oracle)", async () => {
    const privatePage = await mkPage(alice, "Alice Secret Bulk Page");
    const sharedPage = await mkPage(alice, "Alice Shared Revocable Page");
    await putShare(E_ON, alice.member, sharedPage, {
      email: bob.email,
      role: "commenter",
    });

    const aliceAsk = await mkAsk(privatePage, alice, "Alice private ask");
    const now = Date.now();
    await writeInboxItems(E_ON, [
      {
        userId: alice.userId,
        kind: "comment",
        key: `comment:acl-alice-${tag}`,
        artifactId: privatePage,
        actor: { kind: "user", ref: bob.userId, name: "Bob" },
        excerpt: "Alice secret update",
        at: now - 1000,
      },
      {
        userId: bob.userId,
        kind: "comment",
        key: `comment:acl-bob-${tag}`,
        artifactId: sharedPage,
        actor: { kind: "user", ref: alice.userId, name: "Alice" },
        excerpt: "Bob shared update",
        at: now - 1000,
      },
    ]);

    const aliceItem = await E.DB.prepare(
      "select id from inbox_items where user_id = ?1 and key = ?2",
    )
      .bind(alice.userId, `comment:acl-alice-${tag}`)
      .first<{ id: string }>();
    const bobItem = await E.DB.prepare(
      "select id from inbox_items where user_id = ?1 and key = ?2",
    )
      .bind(bob.userId, `comment:acl-bob-${tag}`)
      .first<{ id: string }>();
    if (!aliceItem || !bobItem) throw new Error("missing seeded items");

    // 1. Bob tries bulk read/done/snooze/mute_source with Alice's itemIds -> identical to nonexistent IDs, zero changes
    for (const body of [
      { action: "read", itemIds: [aliceItem.id] },
      { action: "done", itemIds: [aliceItem.id] },
      { action: "unread", itemIds: [aliceItem.id] },
      { action: "snooze", until: "1h", itemIds: [`ask:${aliceAsk.commentId}`] },
      { action: "mute_source", itemIds: [aliceItem.id] },
    ]) {
      const r = await api(
        app,
        R.inboxBulk,
        bob.cookie,
        { method: "POST", body },
        E_ON,
      );
      expect(r.status).toBe(200);
      const parsed = InboxBulkResponseSchema.parse(await r.json());
      expect(parsed.updated).toBe(0);
      expect(parsed.skipped).toBe(1);
    }

    // Verify Alice's item is still unread and Alice's ask is not snoozed
    const aliceItemAfter = await E.DB.prepare(
      "select read_at from inbox_items where id = ?1",
    )
      .bind(aliceItem.id)
      .first<{ read_at: number | null }>();
    expect(aliceItemAfter?.read_at).toBeNull();
    const bobMutes = await listMutes(E_ON, bob.member);
    expect(bobMutes.items.some((m) => m.id === privatePage)).toBe(false);

    // 2. Bob tries bulk triage on Alice's private artifactId -> uniform 404 (identical to nonexistent artifactId)
    for (const targetArtifact of [privatePage, "nonexistent_art_id"]) {
      const r = await api(
        app,
        R.inboxBulk,
        bob.cookie,
        {
          method: "POST",
          body: { action: "read", artifactId: targetArtifact },
        },
        E_ON,
      );
      expect(r.status).toBe(404);
    }

    // 3. Alice revokes Bob's share on sharedPage -> Bob can NO LONGER triage bobItem by artifactId OR itemIds
    await deleteShare(E_ON, alice.member, sharedPage, bob.email);
    const revokedArt = await api(
      app,
      R.inboxBulk,
      bob.cookie,
      { method: "POST", body: { action: "read", artifactId: sharedPage } },
      E_ON,
    );
    expect(revokedArt.status).toBe(404);

    const revokedId = await api(
      app,
      R.inboxBulk,
      bob.cookie,
      { method: "POST", body: { action: "read", itemIds: [bobItem.id] } },
      E_ON,
    );
    expect(revokedId.status).toBe(200);
    expect(InboxBulkResponseSchema.parse(await revokedId.json())).toEqual({
      ok: true,
      action: "read",
      updated: 0,
      skipped: 1,
    });
  });

  describe("bulk withdraw (#4674)", () => {
    const withdraw = (
      user: U,
      target: { itemIds?: string[]; artifactId?: string },
    ) =>
      api(
        app,
        R.inboxBulk,
        user.cookie,
        { method: "POST", body: { action: "withdraw", ...target } },
        E_ON,
      );
    const get = async (user: U, path: string) =>
      (await api(app, path, user.cookie, {}, E_ON)).json();

    it("withdraws multiple live cards, clears Later and updates the badge", async () => {
      const me = await mk("withdraw");
      const page = await mkPage(me, "Launch");
      const a = await mkAsk(page, me, "Publish?");
      const b = await mkAsk(page, me, "Proceed?", {
        kind: "user",
        id: me.userId,
        agent: { name: "Triage Bot", version: null },
      });
      const itemIds = [a, b].map((x) => `ask:${x.commentId}`);
      const post = { method: "POST", body: { action: "withdraw", itemIds } };
      const token = await api(app, R.inboxBulk, me.pat, post, E_ON);
      expect(token.status).toBe(404);
      const embed = await api(
        app,
        R.inboxBulk,
        me.cookie,
        { ...post, headers: { "x-oa-embed": "1" } },
        E_ON,
      );
      expect(embed.status).toBe(401); // Embed requests are anonymous.
      expect(
        (
          await api(
            app,
            R.inboxBulk,
            me.cookie,
            {
              method: "POST",
              body: { action: "snooze", itemIds: [itemIds[1]], until: "hour" },
            },
            E_ON,
          )
        ).status,
      ).toBe(200);
      expect(await get(me, R.me)).toMatchObject({
        inbox: { needsYou: 1, openDecisions: 1 },
      });
      expect(await (await withdraw(me, { itemIds })).json()).toEqual({
        ok: true,
        action: "withdraw",
        updated: 2,
        skipped: 0,
      });
      const { threads } = (await get(me, R.comments(page))) as {
        threads: Thread[];
      };
      expect(threads).toHaveLength(2);
      for (const t of threads)
        expect(t.comments[0]?.ask?.withdrawn?.at).toEqual(expect.any(String));
      expect(
        await E.DB.prepare("select 1 from inbox_later where user_id = ?")
          .bind(me.userId)
          .first(),
      ).toBeNull();
      expect(
        await E.DB.prepare(
          "select 1 from artifact_asks where artifact_id = ? and open = 1",
        )
          .bind(page)
          .first(),
      ).toBeNull();
      expect(await get(me, R.me)).toMatchObject({
        inbox: { needsYou: 0, openDecisions: 0 },
      });
      expect(await (await withdraw(me, { itemIds })).json()).toMatchObject({
        updated: 0,
        skipped: 2,
      });
    });

    it("skips a different asker on my page, an answer, a duplicate, a mention and an inaccessible card", async () => {
      const page = await mkPage(alice, "Mixed");
      await putShare(E_ON, alice.member, page, {
        email: bob.email,
        role: "commenter",
      });
      const foreign = await mkAsk(page, alice, "Bob asks Alice?", {
        kind: "user",
        id: bob.userId,
        typed: true,
      });
      const privateAsk = await mkAsk(
        await mkPage(bob, "Private"),
        bob,
        "Private?",
      );
      const answered = await mkAsk(page, alice, "Answered?");
      expect(
        (
          await api(
            app,
            R.commentAnswer(page, answered.threadId, answered.commentId),
            alice.cookie,
            { method: "POST", body: { optionId: "yes" } },
            E_ON,
          )
        ).status,
      ).toBe(200);
      const live = await mkAsk(page, alice, "Still open?");
      const key = `person:withdraw-${tag}`;
      await writeInboxItems(E_ON, [
        {
          userId: alice.userId,
          kind: "mention",
          key,
          artifactId: page,
          actor: { kind: "user", ref: bob.userId, name: "Bob" },
          excerpt: "Review",
          at: Date.now(),
        },
      ]);
      const mention = await E.DB.prepare(
        "select id from inbox_items where user_id = ? and key = ?",
      )
        .bind(alice.userId, key)
        .first<string>("id");
      if (!mention) throw new Error("Missing mention");
      const itemIds = [foreign, privateAsk, answered, live, live]
        .map((x) => `ask:${x.commentId}`)
        .concat(mention);
      expect(await (await withdraw(alice, { itemIds })).json()).toEqual({
        ok: true,
        action: "withdraw",
        updated: 1,
        updatedIds: [`ask:${live.commentId}`],
        skipped: 5,
      });
      const { threads } = (await get(alice, R.comments(page))) as {
        threads: Thread[];
      };
      expect(
        threads.filter((t) => t.comments[0]?.ask?.withdrawn).map((t) => t.id),
      ).toEqual([live.threadId]);
      expect(
        await E.DB.prepare(
          "select open from artifact_asks where comment_id = ?",
        )
          .bind(foreign.commentId)
          .first("open"),
      ).toBe(1);
    });

    it("scopes artifact mode, validates the cap and charges the existing per-user limit", async () => {
      const me = await mk("withdraw-page");
      const page = await mkPage(me, "First");
      await mkAsk(page, me, "One?");
      await mkAsk(page, me, "Two?");
      await mkAsk(await mkPage(me, "Second"), me, "Three?");
      expect((await withdraw(bob, { artifactId: page })).status).toBe(404);
      expect(
        (
          await withdraw(me, {
            itemIds: Array(INBOX_BULK_MAX_ITEMS + 1).fill("ask:a"),
          })
        ).status,
      ).toBe(400);
      expect(
        (await withdraw(me, { itemIds: ["ask:a"], artifactId: page })).status,
      ).toBe(400);
      freezeAtMinuteEnd();
      expect(await (await withdraw(me, { artifactId: page })).json()).toEqual({
        ok: true,
        action: "withdraw",
        updated: 2,
        skipped: 0,
      });
      expect(await get(me, R.me)).toMatchObject({ inbox: { needsYou: 1 } });
      await fillBulkBucket(me.userId);
      expect((await withdraw(me, { artifactId: page })).status).toBe(429);

      // The same request gets a fresh bucket across 59.999 → 00.001.
      vi.setSystemTime(Date.now() + 2);
      expect((await withdraw(me, { artifactId: page })).status).toBe(200);
    });
  });

  // ------------------------------------------------ Artifact 50-cap & Rate limit
  it("caps artifactId bulk triage at 50 items per request and enforces per-user rate limiting", async () => {
    const capUser = await mk("s2-cap");
    const otherUser = await mk("s2-cap-other");
    const bigPage = await mkPage(capUser, "High Volume Page");

    const now = Date.now();
    await writeInboxItems(
      E_ON,
      Array.from({ length: 55 }, (_, i) => ({
        userId: capUser.userId,
        kind: "comment" as const,
        key: `comment:vol-${tag}-${i}`,
        artifactId: bigPage,
        actor: { kind: "user" as const, ref: otherUser.userId, name: "Other" },
        excerpt: `Comment #${i}`,
        at: now - (60 - i) * 1000,
      })),
    );

    freezeAtMinuteEnd();
    // First call processes exactly 50 items
    const batch1 = await api(
      app,
      R.inboxBulk,
      capUser.cookie,
      { method: "POST", body: { action: "read", artifactId: bigPage } },
      E_ON,
    );
    expect(batch1.status).toBe(200);
    expect(InboxBulkResponseSchema.parse(await batch1.json())).toEqual({
      ok: true,
      action: "read",
      updated: INBOX_BULK_MAX_ITEMS,
      updatedAt: expect.any(String),
      skipped: 0,
    });

    // Second call processes the remaining 5 items
    const batch2 = await api(
      app,
      R.inboxBulk,
      capUser.cookie,
      { method: "POST", body: { action: "read", artifactId: bigPage } },
      E_ON,
    );
    expect(batch2.status).toBe(200);
    expect(InboxBulkResponseSchema.parse(await batch2.json())).toEqual({
      ok: true,
      action: "read",
      updated: 5,
      updatedAt: expect.any(String),
      skipped: 0,
    });

    await fillBulkBucket(capUser.userId);
    const limited = await api(
      app,
      R.inboxBulk,
      capUser.cookie,
      { method: "POST", body: { action: "read", itemIds: ["x"] } },
      E_ON,
    );
    expect(limited.status).toBe(429);
    const err = (await limited.json()) as { error: { code: string } };
    expect(err.error.code).toBe("rate_limited");

    // Another user is unaffected by capUser's rate limit
    const otherOk = await api(
      app,
      R.inboxBulk,
      otherUser.cookie,
      { method: "POST", body: { action: "read", itemIds: ["x"] } },
      E_ON,
    );
    expect(otherOk.status).toBe(200);
  });

  // ------------------------------------------------ Codex v1 regression tests
  it("commits one D1 batch before responding and delivers one alarm and all ask notices in waitUntil", async () => {
    const owner = await mk("batch");
    const page = await mkPage(owner, "Batch");
    const ids: string[] = [];
    for (let i = 0; i < 6; i++) {
      const ask = await mkAsk(page, owner, `Question ${i}?`, {
        kind: "user",
        id: owner.userId,
        agent: {
          name: "BatchBot",
          version: null,
          identity: {
            identityId: `batch-${tag}`,
            namespace: "ns",
            kind: "claude-code",
            name: "BatchBot",
          },
        },
      });
      ids.push(`ask:${ask.commentId}`);
    }
    const release = deferred<void>();
    const pushEvent = vi.fn(() => release.promise);
    const notice = vi
      .spyOn(notices, "notifyAskLater")
      .mockImplementation(() => release.promise);
    const batch = vi.spyOn(E.DB, "batch");
    const env = {
      ...E_ON,
      ARTIFACT_RUNTIME: {
        get: E.ARTIFACT_RUNTIME.get.bind(E.ARTIFACT_RUNTIME),
        idFromName: E.ARTIFACT_RUNTIME.idFromName.bind(E.ARTIFACT_RUNTIME),
        getByName: (name: string) =>
          name === `push:${owner.userId}`
            ? { pushEvent }
            : E.ARTIFACT_RUNTIME.getByName(name),
      },
    } as unknown as Env;
    const ctx = createExecutionContext();
    const post = (itemIds = ids) =>
      app.fetch(
        new Request(`http://app.localhost${R.inboxBulk}`, {
          method: "POST",
          headers: {
            cookie: owner.cookie,
            "x-oa-request": "1",
            "content-type": "application/json",
          },
          body: JSON.stringify({ action: "snooze", itemIds, until: "1h" }),
        }),
        env,
        ctx,
      );
    try {
      const response = await post();
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ updated: 6, skipped: 0 });
      expect(
        batch.mock.calls.filter(([statements]) => statements.length === 6),
      ).toHaveLength(1);
      const rows = await E.DB.prepare(
        "select item_id, until from inbox_later where user_id=?",
      )
        .bind(owner.userId)
        .all();
      expect(rows.results.map((r) => r.item_id).sort()).toEqual(
        [...ids].sort(),
      );
      expect(pushEvent).toHaveBeenCalledExactlyOnceWith(
        owner.userId,
        undefined,
        rows.results[0]?.until,
      );
      expect(await (await post(["ask:missing"])).json()).toMatchObject({
        updated: 0,
        skipped: 1,
      });
      expect(pushEvent).toHaveBeenCalledTimes(1);
      expect(notice.mock.calls.length).toBeLessThanOrEqual(4);
      release.resolve();
      await waitOnExecutionContext(ctx);
      expect(notice.mock.calls.map((args) => `ask:${args[4]}`).sort()).toEqual(
        [...ids].sort(),
      );
    } finally {
      release.resolve();
      batch.mockRestore();
      notice.mockRestore();
    }
  });

  it("scopes snooze notice lookup by (artifactId, threadId, commentId) and rechecks caller readability", async () => {
    const noticeOwner = await mk("s2-notice-owner");
    const noticeReader = await mk("s2-notice-reader");
    const page1 = await mkPage(noticeOwner, "Notice Page 1");
    const page2 = await mkPage(noticeOwner, "Notice Page 2");

    await putShare(E_ON, noticeOwner.member, page1, {
      email: noticeReader.email,
      role: "commenter",
    });
    await putShare(E_ON, noticeOwner.member, page2, {
      email: noticeReader.email,
      role: "commenter",
    });

    const agentWho: CommentWho = {
      kind: "user",
      id: noticeOwner.userId,
      agent: {
        name: "NoticeBot",
        version: null,
        identity: {
          identityId: `idn_notice_${tag}`,
          namespace: "ns",
          kind: "claude-code",
          name: "NoticeBot",
        },
      },
    };

    const askOnPage1 = await addThread(
      E_ON,
      { id: page1, format: "html", currentVersion: 1 } as never,
      agentWho,
      { userId: noticeOwner.userId, short: null, owner: true, moderator: true },
      {
        anchor: { kind: "note" },
        body: "Page 1 ask",
        ask: {
          question: "Page 1 ask",
          options: OPTS,
          to: [{ key: noticeReader.userId }],
        },
      },
      { moderator: true },
    );
    const ask1CommentId = askOnPage1.comments[0]?.id ?? "";

    const askOnPage2 = await addThread(
      E_ON,
      { id: page2, format: "html", currentVersion: 1 } as never,
      agentWho,
      { userId: noticeOwner.userId, short: null, owner: true, moderator: true },
      {
        anchor: { kind: "note" },
        body: "Page 2 ask",
        ask: {
          question: "Page 2 ask",
          options: OPTS,
          to: [{ key: noticeReader.userId }],
        },
      },
      { moderator: true },
    );
    const ask2CommentId = askOnPage2.comments[0]?.id ?? "";

    // Simulate a matching/reused comment_id on page1 (PK is (artifact_id, comment_id, addressee))
    await E.DB.prepare(
      `insert into artifact_asks (artifact_id, thread_id, comment_id, addressee, open, answered, question, asker, asked_at)
       values (?1, ?2, ?3, ?4, 1, 0, 'Colliding ask', ?5, ?6)`,
    )
      .bind(
        page1,
        askOnPage1.id,
        ask2CommentId,
        noticeReader.userId,
        JSON.stringify({ kind: "user", ref: noticeOwner.userId }),
        new Date().toISOString(),
      )
      .run();

    const readerCaller = mintRequestCaller(
      callerOf(noticeReader.member),
    ) as Extract<ReturnType<typeof mintRequestCaller>, { kind: "user" }>;

    // Scoped lookup for page2 MUST return page2 (never page1 despite colliding comment_id)
    const foundPage2 = await readInboxAskForSnoozeNotice(E_ON, readerCaller, {
      artifactId: page2,
      threadId: askOnPage2.id,
      commentId: ask2CommentId,
    });
    expect(foundPage2).not.toBeNull();
    expect(foundPage2?.artifactId).toBe(page2);
    expect(foundPage2?.threadId).toBe(askOnPage2.id);
    expect(foundPage2?.commentId).toBe(ask2CommentId);

    // Readable ask on page1 succeeds while shared
    const foundPage1 = await readInboxAskForSnoozeNotice(E_ON, readerCaller, {
      artifactId: page1,
      threadId: askOnPage1.id,
      commentId: ask1CommentId,
    });
    expect(foundPage1).not.toBeNull();
    expect(foundPage1?.artifactId).toBe(page1);

    // Revoke reader's share on page1 -> notice lookup MUST return null (never read DO or notify)
    await deleteShare(E_ON, noticeOwner.member, page1, noticeReader.email);
    const revokedPage1 = await readInboxAskForSnoozeNotice(E_ON, readerCaller, {
      artifactId: page1,
      threadId: askOnPage1.id,
      commentId: ask1CommentId,
    });
    expect(revokedPage1).toBeNull();

    // Unrelated user (no access to page2) MUST also get null
    const bobCaller = mintRequestCaller(callerOf(bob.member)) as Extract<
      ReturnType<typeof mintRequestCaller>,
      { kind: "user" }
    >;
    const foreignLookup = await readInboxAskForSnoozeNotice(E_ON, bobCaller, {
      artifactId: page2,
      threadId: askOnPage2.id,
      commentId: ask2CommentId,
    });
    expect(foreignLookup).toBeNull();
  });

  it("skips forged future away: IDs without advancing the away read marker, while accepting the real visible away summary", async () => {
    const awayUser = await mk("s2-away");
    const awayPage = await mkPage(awayUser, "Away Summary Page");
    const forgedId = "away:9999-01-01T00:00:00.000Z";

    // 1. Forged future away: ID on both "read" and "done" when no away summary exists -> skipped, no settings row
    for (const action of ["read", "done"] as const) {
      const r = await api(
        app,
        R.inboxBulk,
        awayUser.cookie,
        { method: "POST", body: { action, itemIds: [forgedId] } },
        E_ON,
      );
      expect(r.status).toBe(200);
      expect(InboxBulkResponseSchema.parse(await r.json())).toEqual({
        ok: true,
        action,
        updated: 0,
        skipped: 1,
      });
    }

    const markerBefore = await E.DB.prepare(
      "select value from settings where key = ?1",
    )
      .bind(awayReadKey(awayUser.userId))
      .first<{ value: string }>();
    expect(markerBefore).toBeNull();

    // 2. Configure quiet hours that ended 1 hour ago and seed an unread update inside that window
    const now = Date.now();
    const HOUR = 3_600_000;
    const hhmm = (ms: number) => new Date(ms).toISOString().slice(11, 16);
    const prefsRes = await api(
      app,
      R.meNotificationPrefs,
      awayUser.cookie,
      {
        method: "PUT",
        body: {
          ...DEFAULT_PREFS,
          timeZone: "UTC",
          quietHours: { start: hhmm(now - 3 * HOUR), end: hhmm(now - HOUR) },
        },
      },
      E_ON,
    );
    expect(prefsRes.status).toBe(200);

    await writeInboxItems(E_ON, [
      {
        userId: awayUser.userId,
        kind: "comment",
        key: `comment:away-${tag}`,
        artifactId: awayPage,
        actor: { kind: "user", ref: bob.userId, name: "Bob" },
        excerpt: "Arrived during quiet hours",
        at: now - 2 * HOUR,
      },
    ]);

    const awayCaller = mintRequestCaller(callerOf(awayUser.member)) as Extract<
      ReturnType<typeof mintRequestCaller>,
      { kind: "user" }
    >;
    const realAway = await awayItem(E_ON, awayCaller, now);
    expect(realAway).not.toBeNull();
    const realAwayId = realAway?.id ?? "";

    // Sending both realAwayId and forged future away ID updates ONLY the real away summary
    const mixedRes = await api(
      app,
      R.inboxBulk,
      awayUser.cookie,
      {
        method: "POST",
        body: { action: "read", itemIds: [realAwayId, forgedId] },
      },
      E_ON,
    );
    expect(mixedRes.status).toBe(200);
    expect(InboxBulkResponseSchema.parse(await mixedRes.json())).toEqual({
      ok: true,
      action: "read",
      updated: 1,
      updatedAt: expect.any(String),
      updatedIds: [realAwayId],
      skipped: 1,
    });

    const markerAfter = await E.DB.prepare(
      "select value from settings where key = ?1",
    )
      .bind(awayReadKey(awayUser.userId))
      .first<{ value: string }>();
    expect(markerAfter?.value).toBe(
      String(Date.parse(realAwayId.slice("away:".length))),
    );
    expect(Number(markerAfter?.value)).toBeLessThan(
      Date.parse("9999-01-01T00:00:00.000Z"),
    );

    // Repeating realAwayId after it is already read skips it cleanly
    const repeatRes = await api(
      app,
      R.inboxBulk,
      awayUser.cookie,
      { method: "POST", body: { action: "done", itemIds: [realAwayId] } },
      E_ON,
    );
    expect(InboxBulkResponseSchema.parse(await repeatRes.json())).toEqual({
      ok: true,
      action: "done",
      updated: 0,
      skipped: 1,
    });
  });

  it("artifact snooze ignores personal mentions even after 50 already-snoozed asks", async () => {
    const snzUser = await mk("s2-snz50");
    const snzPage = await mkPage(snzUser, "50 Snoozed Asks + Mentions Page");
    const now = Date.now();
    const laterUntilMs = now + 4 * 3_600_000;

    // Seed 50 open asks on snzPage that are ALREADY snoozed in inbox_later
    const askerJson = JSON.stringify({
      kind: "user",
      ref: alice.userId,
      name: "Alice",
    });
    for (let i = 0; i < INBOX_BULK_MAX_ITEMS; i++) {
      const cid = `snz50_${tag}_${String(i).padStart(2, "0")}`;
      await E.DB.prepare(
        `insert into artifact_asks (artifact_id, thread_id, comment_id, addressee, open, answered, question, asker, asked_at)
         values (?1, ?2, ?3, ?4, 1, 0, ?5, ?6, ?7)`,
      )
        .bind(
          snzPage,
          `thr_${cid}`,
          cid,
          snzUser.userId,
          `Already snoozed ask #${i}`,
          askerJson,
          new Date(now - (100 - i) * 1000).toISOString(),
        )
        .run();
      await E.DB.prepare(
        "insert into inbox_later (user_id, item_id, until, used, created_at) values (?1, ?2, ?3, 1, ?4)",
      )
        .bind(snzUser.userId, `ask:${cid}`, laterUntilMs, now - 5000)
        .run();
    }

    // Seed 2 eligible unread personal mentions on the SAME artifact
    await writeInboxItems(E_ON, [
      {
        userId: snzUser.userId,
        kind: "mention",
        key: `person:snz50-m1-${tag}`,
        artifactId: snzPage,
        actor: { kind: "user", ref: alice.userId, name: "Alice" },
        excerpt: "@snzUser eligible mention 1",
        at: now - 2000,
      },
      {
        userId: snzUser.userId,
        kind: "mention",
        key: `person:snz50-m2-${tag}`,
        artifactId: snzPage,
        actor: { kind: "user", ref: alice.userId, name: "Alice" },
        excerpt: "@snzUser eligible mention 2",
        at: now - 1000,
      },
    ]);

    const mentionRows = await E.DB.prepare(
      "select id from inbox_items where user_id = ?1 and artifact_id = ?2 and level = 'update' and kind = 'mention'",
    )
      .bind(snzUser.userId, snzPage)
      .all<{ id: string }>();
    expect(mentionRows.results).toHaveLength(2);

    // Artifact snooze MUST skip the 50 already-snoozed asks before LIMIT 50 and ignore both mentions
    const snzRes = await api(
      app,
      R.inboxBulk,
      snzUser.cookie,
      {
        method: "POST",
        body: { action: "snooze", until: "4h", artifactId: snzPage },
      },
      E_ON,
    );
    expect(snzRes.status).toBe(200);
    expect(InboxBulkResponseSchema.parse(await snzRes.json())).toEqual({
      ok: true,
      action: "snooze",
      updated: 0,
      skipped: 0,
    });

    for (const row of mentionRows.results) {
      const laterRow = await E.DB.prepare(
        "select until from inbox_later where user_id = ?1 and item_id = ?2",
      )
        .bind(snzUser.userId, `mention:${row.id}`)
        .first<{ until: number }>();
      expect(laterRow).toBeNull();
    }

    // Second call with everything already snoozed returns updated: 0 cleanly
    const snzRepeat = await api(
      app,
      R.inboxBulk,
      snzUser.cookie,
      {
        method: "POST",
        body: { action: "snooze", until: "4h", artifactId: snzPage },
      },
      E_ON,
    );
    expect(snzRepeat.status).toBe(200);
    expect(InboxBulkResponseSchema.parse(await snzRepeat.json())).toEqual({
      ok: true,
      action: "snooze",
      updated: 0,
      skipped: 0,
    });
  });

  it("artifact mute_source (muteKind: agent) prioritizes unsnoozed unmuted asks so 50 older snoozed/already-muted asks cannot displace an active ask's agent", async () => {
    const muteUser = await mk("s2-mute50");
    const mutePage = await mkPage(muteUser, "50 Snoozed Asks + Active Agent");
    const now = Date.now();
    const laterUntilMs = now + 4 * 3_600_000;

    const snoozedAgentId = `ag-snz50-${tag}`;
    const activeAgentId = `ag-act50-${tag}`;
    const thirdAgentId = `ag-third50-${tag}`;

    const mkAskerJson = (identityId: string, name: string) =>
      JSON.stringify({
        kind: "user",
        ref: alice.userId,
        name: "Alice",
        agent: {
          name,
          version: null,
          identity: {
            identityId,
            namespace: "ns",
            kind: "claude-code",
            name,
          },
        },
      });

    // Seed 50 OLDER snoozed asks on mutePage from snoozedAgentId
    const snoozedAskerJson = mkAskerJson(snoozedAgentId, "Snoozed Bot");
    for (let i = 0; i < INBOX_BULK_MAX_ITEMS; i++) {
      const cid = `mute50_snz_${tag}_${String(i).padStart(2, "0")}`;
      await E.DB.prepare(
        `insert into artifact_asks (artifact_id, thread_id, comment_id, addressee, open, answered, question, asker, asked_at)
         values (?1, ?2, ?3, ?4, 1, 0, ?5, ?6, ?7)`,
      )
        .bind(
          mutePage,
          `thr_${cid}`,
          cid,
          muteUser.userId,
          `Older snoozed ask #${i}`,
          snoozedAskerJson,
          new Date(now - (200 - i) * 1000).toISOString(),
        )
        .run();
      await E.DB.prepare(
        "insert into inbox_later (user_id, item_id, until, used, created_at) values (?1, ?2, ?3, 1, ?4)",
      )
        .bind(muteUser.userId, `ask:${cid}`, laterUntilMs, now - 5000)
        .run();
    }

    // Seed 1 NEWER unsnoozed ask from activeAgentId
    const activeCid = `mute50_act_${tag}`;
    await E.DB.prepare(
      `insert into artifact_asks (artifact_id, thread_id, comment_id, addressee, open, answered, question, asker, asked_at)
       values (?1, ?2, ?3, ?4, 1, 0, ?5, ?6, ?7)`,
    )
      .bind(
        mutePage,
        `thr_${activeCid}`,
        activeCid,
        muteUser.userId,
        "Active unsnoozed ask",
        mkAskerJson(activeAgentId, "Active Bot"),
        new Date(now - 1000).toISOString(),
      )
      .run();

    // Artifact-wide mute_source (muteKind: "agent") MUST mute activeAgentId instead of being displaced by the 50 older snoozed asks
    const muteRes = await api(
      app,
      R.inboxBulk,
      muteUser.cookie,
      {
        method: "POST",
        body: {
          action: "mute_source",
          muteKind: "agent",
          artifactId: mutePage,
        },
      },
      E_ON,
    );
    expect(muteRes.status).toBe(200);
    const muteBody = InboxBulkResponseSchema.parse(await muteRes.json());
    expect(muteBody.ok).toBe(true);
    expect(muteBody.action).toBe("mute_source");
    expect(muteBody.updated).toBe(2);

    const mutesAfter1 = await listMutes(E_ON, muteUser.member);
    expect(
      mutesAfter1.items.some(
        (m) => m.kind === "agent" && m.id === activeAgentId,
      ),
    ).toBe(true);
    expect(
      mutesAfter1.items.some(
        (m) => m.kind === "agent" && m.id === snoozedAgentId,
      ),
    ).toBe(true);

    // Now seed an even older snoozed ask from thirdAgentId; the 51 already-muted asks MUST NOT displace it
    const thirdCid = `mute50_third_${tag}`;
    await E.DB.prepare(
      `insert into artifact_asks (artifact_id, thread_id, comment_id, addressee, open, answered, question, asker, asked_at)
       values (?1, ?2, ?3, ?4, 1, 0, ?5, ?6, ?7)`,
    )
      .bind(
        mutePage,
        `thr_${thirdCid}`,
        thirdCid,
        muteUser.userId,
        "Older unmuted agent ask",
        mkAskerJson(thirdAgentId, "Third Bot"),
        new Date(now - 500_000).toISOString(),
      )
      .run();
    await E.DB.prepare(
      "insert into inbox_later (user_id, item_id, until, used, created_at) values (?1, ?2, ?3, 1, ?4)",
    )
      .bind(muteUser.userId, `ask:${thirdCid}`, laterUntilMs, now - 5000)
      .run();

    const muteRes2 = await api(
      app,
      R.inboxBulk,
      muteUser.cookie,
      {
        method: "POST",
        body: {
          action: "mute_source",
          muteKind: "agent",
          artifactId: mutePage,
        },
      },
      E_ON,
    );
    expect(muteRes2.status).toBe(200);
    expect(InboxBulkResponseSchema.parse(await muteRes2.json())).toEqual({
      ok: true,
      action: "mute_source",
      updated: 1,
      skipped: 0,
    });

    const mutesAfter2 = await listMutes(E_ON, muteUser.member);
    expect(
      mutesAfter2.items.some(
        (m) => m.kind === "agent" && m.id === thirdAgentId,
      ),
    ).toBe(true);
  });

  it("artifact mute_source (muteKind: agent) treats expired-snooze asks as active so 50 newer still-snoozed asks cannot displace a returned-from-snooze ask's agent", async () => {
    const expUser = await mk("s2-mute-exp50");
    const expPage = await mkPage(
      expUser,
      "50 Newer Snoozed Asks + Expired-Snooze Ask",
    );
    const now = Date.now();
    const stillSnoozedUntilMs = now + 4 * 3_600_000;
    const expiredSnoozeUntilMs = now - 60_000;

    const stillSnoozedAgentId = `ag-stillsnz-${tag}`;
    const returnedAgentId = `ag-returned-${tag}`;

    const mkAskerJson = (identityId: string, name: string) =>
      JSON.stringify({
        kind: "user",
        ref: alice.userId,
        name: "Alice",
        agent: {
          name,
          version: null,
          identity: {
            identityId,
            namespace: "ns",
            kind: "claude-code",
            name,
          },
        },
      });

    // Seed 50 NEWER asks that are STILL snoozed (until > now)
    const stillSnoozedAskerJson = mkAskerJson(
      stillSnoozedAgentId,
      "Still Snoozed Bot",
    );
    for (let i = 0; i < INBOX_BULK_MAX_ITEMS; i++) {
      const cid = `muteexp_snz_${tag}_${String(i).padStart(2, "0")}`;
      await E.DB.prepare(
        `insert into artifact_asks (artifact_id, thread_id, comment_id, addressee, open, answered, question, asker, asked_at)
         values (?1, ?2, ?3, ?4, 1, 0, ?5, ?6, ?7)`,
      )
        .bind(
          expPage,
          `thr_${cid}`,
          cid,
          expUser.userId,
          `Newer still-snoozed ask #${i}`,
          stillSnoozedAskerJson,
          new Date(now - (INBOX_BULK_MAX_ITEMS - i) * 1000).toISOString(),
        )
        .run();
      await E.DB.prepare(
        "insert into inbox_later (user_id, item_id, until, used, created_at) values (?1, ?2, ?3, 1, ?4)",
      )
        .bind(expUser.userId, `ask:${cid}`, stillSnoozedUntilMs, now - 5000)
        .run();
    }

    // Seed 1 OLDER ask whose snooze has EXPIRED (until < now) — it has returned to active Needs-you
    const returnedCid = `muteexp_ret_${tag}`;
    await E.DB.prepare(
      `insert into artifact_asks (artifact_id, thread_id, comment_id, addressee, open, answered, question, asker, asked_at)
       values (?1, ?2, ?3, ?4, 1, 0, ?5, ?6, ?7)`,
    )
      .bind(
        expPage,
        `thr_${returnedCid}`,
        returnedCid,
        expUser.userId,
        "Older returned-from-snooze ask",
        mkAskerJson(returnedAgentId, "Returned Bot"),
        new Date(now - 500_000).toISOString(),
      )
      .run();
    await E.DB.prepare(
      "insert into inbox_later (user_id, item_id, until, used, created_at) values (?1, ?2, ?3, 1, ?4)",
    )
      .bind(
        expUser.userId,
        `ask:${returnedCid}`,
        expiredSnoozeUntilMs,
        now - 600_000,
      )
      .run();

    // Artifact-wide mute_source (muteKind: "agent") MUST rank the expired-snooze ask ahead of the 50 newer still-snoozed asks and mute returnedAgentId
    const muteRes = await api(
      app,
      R.inboxBulk,
      expUser.cookie,
      {
        method: "POST",
        body: {
          action: "mute_source",
          muteKind: "agent",
          artifactId: expPage,
        },
      },
      E_ON,
    );
    expect(muteRes.status).toBe(200);
    const muteBody = InboxBulkResponseSchema.parse(await muteRes.json());
    expect(muteBody.ok).toBe(true);
    expect(muteBody.action).toBe("mute_source");
    expect(muteBody.updated).toBe(2);

    const mutesAfter = await listMutes(E_ON, expUser.member);
    expect(
      mutesAfter.items.some(
        (m) => m.kind === "agent" && m.id === returnedAgentId,
      ),
    ).toBe(true);
    expect(
      mutesAfter.items.some(
        (m) => m.kind === "agent" && m.id === stillSnoozedAgentId,
      ),
    ).toBe(true);
  });

  it("formats multi-day snooze dates accurately without labeling next_week or +5d timestamps as 'tomorrow'", () => {
    // Wednesday 2026-12-09 15:00 UTC (10:00 America/New_York)
    const wed = Date.UTC(2026, 11, 9, 15, 0);

    // Same day
    expect(laterWhen(resolveSnoozeUntilMs("1h", wed, "UTC"), wed, "UTC")).toBe(
      "at 16:00 UTC",
    );
    expect(
      laterWhen(
        resolveSnoozeUntilMs("4h", wed, "America/New_York"),
        wed,
        "America/New_York",
      ),
    ).toBe("at 14:00");

    // Tomorrow (next calendar day)
    expect(
      laterWhen(
        resolveSnoozeUntilMs("tomorrow", wed, "America/New_York"),
        wed,
        "America/New_York",
      ),
    ).toBe("tomorrow at 8:00");

    // next_week from Wednesday Dec 9 -> Monday Dec 14 (NOT tomorrow!)
    const nextWeekUntil = resolveSnoozeUntilMs(
      "next_week",
      wed,
      "America/New_York",
    );
    const nextWeekLabel = laterWhen(nextWeekUntil, wed, "America/New_York");
    expect(nextWeekLabel).not.toContain("tomorrow");
    expect(nextWeekLabel).toBe("on Mon, Dec 14 at 8:00");

    // Explicit +5 days timestamp in UTC -> Monday Dec 14 at 15:30 UTC (NOT tomorrow!)
    const plus5Iso = "2026-12-14T15:30:00.000Z";
    const plus5Until = resolveSnoozeUntilMs(plus5Iso, wed, "UTC");
    const plus5Label = laterWhen(plus5Until, wed, "UTC");
    expect(plus5Label).not.toContain("tomorrow");
    expect(plus5Label).toBe("on Mon, Dec 14 at 15:30 UTC");

    // Cross-year multi-day timestamp -> includes year, does NOT say tomorrow
    const dec30 = Date.UTC(2026, 11, 30, 12, 0);
    const jan4Iso = "2027-01-04T08:00:00.000Z";
    const jan4Label = laterWhen(
      resolveSnoozeUntilMs(jan4Iso, dec30, "UTC"),
      dec30,
      "UTC",
    );
    expect(jan4Label).not.toContain("tomorrow");
    expect(jan4Label).toBe("on Mon, Jan 4, 2027 at 8:00 UTC");
  });
});
