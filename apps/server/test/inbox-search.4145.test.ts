// #4145 Slice 1: GET /api/v1/inbox/search and GET /api/v1/inbox/facets behind
// Quonfig `inbox.search_v2` (fail-closed 404 when off, full GitHub-style
// qualifiers, group=date|page, pagination, splitLiveAway, facets autocomplete,
// and strict per-user/folder/guest/token ACL isolation).
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import {
  type InboxFacetsResponse,
  InboxFacetsResponseSchema,
  InboxSchema,
  type InboxSearchResponse,
  InboxSearchResponseSchema,
  type Member,
  newId,
  R,
} from "@oa/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createPat } from "../src/auth/pat.js";
import type { Env } from "../src/env.js";
import { mintRequestCaller } from "../src/page-reads/caller.js";
import {
  createSealedFolder,
  createSealedPage,
  makeFolder,
} from "../src/page-reads/index.js";
import { publish } from "../src/services/artifacts.js";
import { LINK_LOOKUP_MS, lookupBounds } from "../src/services/bus.js";
import { agentRoster } from "../src/services/comment-agents.js";
import type { CommentWho } from "../src/services/comments.js";
import { markRead, writeInboxItems } from "../src/services/inbox-items.js";
import {
  RequestThreadLoader,
  searchInbox,
} from "../src/services/inbox-search.js";
import { deleteShare, putShare } from "../src/services/shares.js";
import { getUser } from "../src/services/users.js";
import { hubOf, machine, ready } from "./bus/helpers.js";
import { api, login } from "./helpers.js";
import { addThread } from "./legacy-signoff.js";

const app = createApp();
const E = env as unknown as Env;
const E_ON = {
  ...E,
  FLAG_OVERRIDES: "inbox.search_v2=true,folders.enabled=true",
} as Env;
// Kill-switch: inbox.search_v2 is GA (default on), so off must be explicit.
const E_OFF = { ...E, FLAG_OVERRIDES: "inbox.search_v2=false" } as Env;
const tag = newId().slice(0, 6).toLowerCase();

type U = { cookie: string; userId: string; member: Member; email: string };
async function mk(
  prefix: string,
  role: "member" | "guest" = "member",
): Promise<U> {
  const email = `${prefix}-${tag}@x.com`;
  const l = await login(email, role);
  const m = await getUser(E, l.userId);
  if (!m) throw new Error("no user");
  return { ...l, member: m, email };
}

const OPTS = [
  { id: "yes", label: "Yes, ship it" },
  { id: "no", label: "Hold back" },
];

async function mkPage(
  owner: U,
  title: string,
  folderId?: string | null,
): Promise<string> {
  const a = await publish(
    E_ON,
    owner.member,
    {
      title,
      format: "html",
      content: "<p>hello</p>",
      comments: true,
      visibility: "private",
      ...(folderId ? { folderId } : {}),
    } as never,
    null,
    undefined,
    "create",
  );
  return a.id;
}

async function seedBusAgent(
  owner: U,
  identityId: string,
  name: string,
  kind: string,
  opts: { live: boolean; waiting?: boolean; at: number },
) {
  // A live row alone does not mean the machine is connected (#4904).
  const box = await machine(name, owner.userId);
  await ready(box.token);
  await runInDurableObject(await hubOf(owner.userId), (_i, st) => {
    st.storage.sql.exec(
      `insert or replace into agents (id, org_id, namespace, name, kind, machine_id, native_ref, live, updated_at, status, status_at, identity_id, away_since)
       values (?, 'owner', 'ns', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      `ag-${identityId}`,
      name,
      kind,
      box.id,
      `ref-${identityId}`,
      opts.live ? 1 : 0,
      opts.at,
      opts.waiting ? "waiting_on_owner" : null,
      opts.waiting ? opts.at : null,
      identityId,
      opts.live ? null : opts.at,
    );
  });
}

async function searchApi(
  cookieOrToken: string | null,
  params: Record<string, string> = {},
  envOverride: Env = E_ON,
) {
  const qs = new URLSearchParams(params).toString();
  const path = qs ? `${R.inboxSearch}?${qs}` : R.inboxSearch;
  return api(app, path, cookieOrToken, {}, envOverride);
}

async function facetsApi(
  cookieOrToken: string | null,
  params: Record<string, string> = {},
  envOverride: Env = E_ON,
) {
  const qs = new URLSearchParams(params).toString();
  const path = qs ? `${R.inboxFacets}?${qs}` : R.inboxFacets;
  return api(app, path, cookieOrToken, {}, envOverride);
}

describe("Inbox search & facets API behind inbox.search_v2 (#4145 Slice 1)", () => {
  let alice: U;
  let bob: U;
  let guest: U;

  let productFolderId: string;
  let secretFolderId: string;

  let roadmapPageId: string;
  let billingPageId: string;
  let secretSharedPageId: string;
  let aliceOnlyPageId: string;

  let liveAgentAskCommentId: string;
  let awayAgentAskCommentId: string;
  let snoozedAskCommentId: string;
  let approvalAskCommentId: string;
  let staleHumanAskCommentId: string;
  let decidedChangedCommentId: string;
  let readUpdateId: string;

  const liveIdentity = `id-live-${tag}`;
  const awayIdentity = `id-away-${tag}`;

  afterAll(() => {
    lookupBounds.link = LINK_LOOKUP_MS;
  });

  beforeAll(async () => {
    // These are real hub lookups. The deadline is tested separately in #4904.
    lookupBounds.link = null;
    alice = await mk("alice");
    bob = await mk("bob");
    guest = await mk("guest", "guest");

    // Create two personal folders for Alice.
    const pf = await makeFolder(E_ON, alice.member, {
      spaceId: alice.userId,
      name: "Product Specs",
    });
    productFolderId = pf.id;

    const sf = await makeFolder(E_ON, alice.member, {
      spaceId: alice.userId,
      name: "Secret Merger Folder",
    });
    secretFolderId = sf.id;

    // Pages:
    roadmapPageId = await mkPage(alice, "Q4 Roadmap", productFolderId);
    billingPageId = await mkPage(alice, "Billing Migration"); // unfiled (folder:none)
    secretSharedPageId = await mkPage(
      alice,
      "Shared Press Release",
      secretFolderId,
    );
    aliceOnlyPageId = await mkPage(
      alice,
      "Alice Private Vault",
      secretFolderId,
    );

    // Share secretSharedPageId directly with Bob (NOT the folder!) and guest.
    await putShare(E_ON, alice.member, secretSharedPageId, {
      email: bob.email,
      role: "viewer",
    });
    await putShare(E_ON, alice.member, secretSharedPageId, {
      email: guest.email,
      role: "viewer",
    });

    const now = Date.now();
    // Seed one live waiting Claude Code agent and one away Codex agent on Alice's bus.
    await seedBusAgent(alice, liveIdentity, "Scout Live", "claude-code", {
      live: true,
      waiting: true,
      at: now - 60_000,
    });
    await seedBusAgent(alice, awayIdentity, "Runner Away", "codex", {
      live: false,
      waiting: false,
      at: now - 3600_000,
    });

    const liveAgentWho: CommentWho = {
      kind: "user",
      id: alice.userId,
      agent: {
        name: "Scout Live",
        version: null,
        identity: {
          identityId: liveIdentity,
          namespace: "ns",
          kind: "claude-code",
          name: "Scout Live",
        },
      },
    };
    const awayAgentWho: CommentWho = {
      kind: "user",
      id: alice.userId,
      agent: {
        name: "Runner Away",
        version: null,
        identity: {
          identityId: awayIdentity,
          namespace: "ns",
          kind: "codex",
          name: "Runner Away",
        },
      },
    };

    // 1. Live waiting agent ask on roadmapPageId (in Product Specs folder).
    const t1 = await addThread(
      E_ON,
      { id: roadmapPageId, format: "html", currentVersion: 1 } as never,
      liveAgentWho,
      { userId: alice.userId, short: null, owner: true, moderator: true },
      {
        anchor: { kind: "note" },
        body: "Launch gate ready?",
        ask: {
          question: "Deploy launch gate now?",
          options: OPTS,
          to: [{ key: alice.userId }],
        },
      },
      { moderator: true },
    );
    liveAgentAskCommentId = t1.comments[0]?.id ?? "";

    // 2. Away agent ask on billingPageId (folder:none).
    const t2 = await addThread(
      E_ON,
      { id: billingPageId, format: "html", currentVersion: 1 } as never,
      awayAgentWho,
      { userId: alice.userId, short: null, owner: true, moderator: true },
      {
        anchor: { kind: "note" },
        body: "Backfill job?",
        ask: {
          question: "Run Stripe backfill?",
          options: OPTS,
          to: [{ key: alice.userId }],
        },
      },
      { moderator: true },
    );
    awayAgentAskCommentId = t2.comments[0]?.id ?? "";

    // 3. Snoozed human ask on roadmapPageId.
    const t3 = await addThread(
      E_ON,
      { id: roadmapPageId, format: "html", currentVersion: 1 } as never,
      { kind: "user", id: alice.userId, typed: true },
      { userId: alice.userId, short: null, owner: true, moderator: true },
      {
        anchor: { kind: "note" },
        body: "Defer check",
        ask: {
          question: "Postpone quarterly review?",
          options: OPTS,
          to: [{ key: alice.userId }],
        },
      },
      { moderator: true },
    );
    snoozedAskCommentId = t3.comments[0]?.id ?? "";
    const laterRes = await api(
      app,
      R.meInboxLater(`ask:${snoozedAskCommentId}`),
      alice.cookie,
      { method: "POST", body: { until: "hour" } },
      E_ON,
    );
    expect(laterRes.status).toBe(200);

    // 4. Approval ask (confirm=1) on billingPageId.
    const t4 = await addThread(
      E_ON,
      { id: billingPageId, format: "html", currentVersion: 1 } as never,
      { kind: "user", id: alice.userId, typed: true },
      { userId: alice.userId, short: null, owner: true, moderator: true },
      {
        anchor: { kind: "note" },
        body: "Production delete?",
        ask: {
          question: "Delete old cluster?",
          options: [
            { id: "del", label: "Delete cluster", action: "command" },
            { id: "keep", label: "Keep cluster" },
          ],
          to: [{ key: alice.userId }],
        },
      },
      { moderator: true },
    );
    approvalAskCommentId = t4.comments[0]?.id ?? "";

    // 5. Stale (>7d) human ask on aliceOnlyPageId (backdate asked_at to 10 days ago).
    const t5 = await addThread(
      E_ON,
      { id: aliceOnlyPageId, format: "html", currentVersion: 1 } as never,
      { kind: "user", id: alice.userId, typed: true },
      { userId: alice.userId, short: null, owner: true, moderator: true },
      {
        anchor: { kind: "note" },
        body: "Old vault ask",
        ask: {
          question: "Archive legacy vault keys?",
          options: OPTS,
          to: [{ key: alice.userId }],
        },
      },
      { moderator: true },
    );
    staleHumanAskCommentId = t5.comments[0]?.id ?? "";
    const tenDaysAgo = new Date(now - 10 * 24 * 60 * 60 * 1000).toISOString();
    await E.DB.prepare(
      "update artifact_asks set asked_at = ?1 where comment_id = ?2",
    )
      .bind(tenDaysAgo, staleHumanAskCommentId)
      .run();

    // 6. Decided & changed ask on roadmapPageId (Alice answers yes, then changes to no).
    const t6 = await addThread(
      E_ON,
      { id: roadmapPageId, format: "html", currentVersion: 1 } as never,
      { kind: "user", id: alice.userId, typed: true },
      { userId: alice.userId, short: null, owner: true, moderator: true },
      {
        anchor: { kind: "note" },
        body: "Rollout cadence?",
        ask: {
          question: "Pick rollout cadence",
          options: OPTS,
          to: [{ key: alice.userId }],
        },
      },
      { moderator: true },
    );
    decidedChangedCommentId = t6.comments[0]?.id ?? "";
    const ans1 = await api(
      app,
      R.commentAnswer(roadmapPageId, t6.id, decidedChangedCommentId),
      alice.cookie,
      { method: "POST", body: { optionId: "yes" } },
      E_ON,
    );
    expect(ans1.status).toBe(200);
    const ans2 = await api(
      app,
      R.commentAnswer(roadmapPageId, t6.id, decidedChangedCommentId),
      alice.cookie,
      { method: "POST", body: { optionId: "no" } },
      E_ON,
    );
    expect(ans2.status).toBe(200);

    // 7. Updates for Alice: one unread reply from Bob, one read share, one unread comment.
    await writeInboxItems(E_ON, [
      {
        userId: alice.userId,
        kind: "reply",
        key: `reply:r1-${tag}`,
        artifactId: roadmapPageId,
        threadId: t1.id,
        commentId: `r1-${tag}`,
        actor: { kind: "user", ref: bob.userId, name: "Bob Builder" },
        excerpt: "Looks solid, let us ship the rate limiter fix",
        at: now - 30_000,
      },
      {
        userId: alice.userId,
        kind: "share",
        key: `share:s1-${tag}`,
        artifactId: billingPageId,
        actor: { kind: "user", ref: bob.userId, name: "Bob Builder" },
        excerpt: "Billing Migration",
        at: now - 120_000,
      },
      {
        userId: alice.userId,
        kind: "comment",
        key: `comment:c1-${tag}`,
        artifactId: aliceOnlyPageId,
        actor: { kind: "user", ref: bob.userId, name: "Bob Builder" },
        excerpt: "Confidential merger clause",
        at: Date.parse("2026-11-15T10:00:00.000Z"),
      },
    ]);

    // Mark the share update read.
    const shareRow = await E.DB.prepare(
      "select id from inbox_items where user_id = ?1 and key = ?2",
    )
      .bind(alice.userId, `share:s1-${tag}`)
      .first<{ id: string }>();
    readUpdateId = shareRow?.id ?? "";
    expect(readUpdateId).toBeTruthy();
    await markRead(E_ON, alice.userId, [readUpdateId]);

    // 8. Also write an update item for Bob & guest on secretSharedPageId (directly shared, NOT folder-shared).
    await writeInboxItems(E_ON, [
      {
        userId: bob.userId,
        kind: "comment",
        key: `comment:bob-shared-${tag}`,
        artifactId: secretSharedPageId,
        actor: { kind: "user", ref: alice.userId, name: "Alice Owner" },
        excerpt: "Press release draft ready for review",
        at: now - 10_000,
      },
      {
        userId: guest.userId,
        kind: "comment",
        key: `comment:guest-shared-${tag}`,
        artifactId: secretSharedPageId,
        actor: { kind: "user", ref: alice.userId, name: "Alice Owner" },
        excerpt: "Press release draft ready for review",
        at: now - 10_000,
      },
    ]);
  });

  it("fails closed with 404 on /search and /facets when inbox.search_v2 is OFF, leaving /me/inbox unchanged", async () => {
    expect(
      (await searchApi(alice.cookie, { q: "is:unread" }, E_OFF)).status,
    ).toBe(404);
    expect((await searchApi(null, {}, E_OFF)).status).toBe(404);
    expect(
      (await facetsApi(alice.cookie, { kind: "page" }, E_OFF)).status,
    ).toBe(404);
    expect((await facetsApi(null, { kind: "page" }, E_OFF)).status).toBe(404);
    // Existing /me/inbox stays untouched
    expect((await api(app, R.meInbox, alice.cookie, {}, E_OFF)).status).toBe(
      200,
    );
  });

  it("requires authentication when inbox.search_v2 is ON and rejects invalid params cleanly", async () => {
    expect((await searchApi(null, {}, E_ON)).status).toBe(401);
    expect((await facetsApi(null, { kind: "page" }, E_ON)).status).toBe(401);
    expect((await facetsApi(alice.cookie, {}, E_ON)).status).toBe(400);
    expect(
      (await facetsApi(alice.cookie, { kind: "invalid" }, E_ON)).status,
    ).toBe(400);
    expect((await searchApi(alice.cookie, { limit: "999" }, E_ON)).status).toBe(
      400,
    );
  });

  it("returns the current pick, previous pick and thread for both all-Inbox history filters (#4666)", async () => {
    for (const q of ["is:decided", "is:changed"]) {
      const response = await searchApi(alice.cookie, { scope: "all", q });
      const { items } = InboxSearchResponseSchema.parse(await response.json());
      expect(items.map((item) => item.id)).toEqual([
        `dec:${roadmapPageId}:${decidedChangedCommentId}`,
      ]);
      const row = items[0];
      expect(row?.decision).toMatchObject({
        status: "decided",
        answer: "Hold back",
        changed: true,
        was: { label: "Yes, ship it" },
      });
      expect(row?.href).toBe(
        `/a/${roadmapPageId}?thread=${row?.decision?.threadId}`,
      );
    }
  });

  it("supports is:, type:/reason:, from:/author:, agent:, page:/artifact:, folder:, date ranges, negation, and free text", async () => {
    // is:waiting + agent:live + agent:claude-code
    const rWaiting = await searchApi(alice.cookie, {
      q: "is:waiting agent:live agent:claude-code",
      scope: "needs_you",
    });
    expect(rWaiting.status).toBe(200);
    const waitingBody = InboxSearchResponseSchema.parse(await rWaiting.json());
    expect(waitingBody.items.map((i) => i.id)).toEqual([
      `ask:${liveAgentAskCommentId}`,
    ]);
    expect(waitingBody.items[0]?.agentState).toBe("live");
    expect(waitingBody.items[0]?.agentHarness).toBe("claude-code");

    // agent:away + agent:codex
    const rAway = await searchApi(alice.cookie, {
      q: "agent:away agent:codex",
      scope: "needs_you",
    });
    const awayBody = InboxSearchResponseSchema.parse(await rAway.json());
    expect(awayBody.items.map((i) => i.id)).toEqual([
      `ask:${awayAgentAskCommentId}`,
    ]);

    // is:snoozed vs -is:snoozed
    const rSnoozed = await searchApi(alice.cookie, {
      q: "is:snoozed",
      scope: "needs_you",
    });
    const snoozedBody = InboxSearchResponseSchema.parse(await rSnoozed.json());
    expect(snoozedBody.items.map((i) => i.id)).toEqual([
      `ask:${snoozedAskCommentId}`,
    ]);

    const rNotSnoozed = await searchApi(alice.cookie, {
      q: "-is:snoozed",
      scope: "needs_you",
    });
    const notSnoozedBody = InboxSearchResponseSchema.parse(
      await rNotSnoozed.json(),
    );
    expect(
      notSnoozedBody.items.some((i) => i.id === `ask:${snoozedAskCommentId}`),
    ).toBe(false);

    // is:approval
    const rApproval = await searchApi(alice.cookie, {
      q: "is:approval",
      scope: "needs_you",
    });
    const approvalBody = InboxSearchResponseSchema.parse(
      await rApproval.json(),
    );
    expect(approvalBody.items.map((i) => i.id)).toEqual([
      `ask:${approvalAskCommentId}`,
    ]);

    // is:decided is:changed in scope=decisions
    const rChanged = await searchApi(alice.cookie, {
      q: "is:decided is:changed",
      scope: "decisions",
    });
    const changedBody = InboxSearchResponseSchema.parse(await rChanged.json());
    expect(changedBody.items.map((i) => i.id)).toEqual([
      `dec:${roadmapPageId}:${decidedChangedCommentId}`,
    ]);
    expect(changedBody.items[0]?.decision?.changed).toBe(true);
    expect(changedBody.items[0]?.decision?.was?.optionId).toBe("yes");

    // is:read / is:done vs is:unread in scope=updates
    const rRead = await searchApi(alice.cookie, {
      q: "is:read -is:done",
      scope: "updates",
    });
    const readBody = InboxSearchResponseSchema.parse(await rRead.json());
    expect(readBody.items.map((i) => i.id)).toEqual([readUpdateId]);

    // reason: alias & negation -type:share
    const rReply = await searchApi(alice.cookie, {
      q: 'reason:reply -type:share "rate limiter"',
      scope: "updates",
    });
    const replyBody = InboxSearchResponseSchema.parse(await rReply.json());
    expect(replyBody.items).toHaveLength(1);
    expect(replyBody.items[0]?.kind).toBe("reply");

    // from:agent vs from:human vs author:me
    const rFromAgent = await searchApi(alice.cookie, {
      q: "from:agent -agent:away",
      scope: "needs_you",
    });
    const fromAgentBody = InboxSearchResponseSchema.parse(
      await rFromAgent.json(),
    );
    expect(fromAgentBody.items.map((i) => i.id)).toEqual([
      `ask:${liveAgentAskCommentId}`,
    ]);

    const rFromMe = await searchApi(alice.cookie, {
      q: "author:me is:decided",
      scope: "decisions",
    });
    const fromMeBody = InboxSearchResponseSchema.parse(await rFromMe.json());
    expect(fromMeBody.items.map((i) => i.id)).toEqual([
      `dec:${roadmapPageId}:${decidedChangedCommentId}`,
    ]);

    // page: by title & artifact: by ID
    const rPageId = await searchApi(alice.cookie, {
      q: `artifact:${billingPageId} type:ask`,
      scope: "needs_you",
    });
    const pageIdBody = InboxSearchResponseSchema.parse(await rPageId.json());
    expect(pageIdBody.items.map((i) => i.id).sort()).toEqual(
      [`ask:${awayAgentAskCommentId}`, `ask:${approvalAskCommentId}`].sort(),
    );

    // folder:"Product Specs" vs folder:none
    const rFolder = await searchApi(alice.cookie, {
      q: 'folder:"Product Specs"',
      scope: "needs_you",
    });
    const folderBody = InboxSearchResponseSchema.parse(await rFolder.json());
    expect(
      folderBody.items.every((i) => i.folder?.id === productFolderId),
    ).toBe(true);
    expect(folderBody.items.length).toBeGreaterThanOrEqual(1);

    const rNoFolder = await searchApi(alice.cookie, {
      q: "folder:none",
      scope: "needs_you",
    });
    const noFolderBody = InboxSearchResponseSchema.parse(
      await rNoFolder.json(),
    );
    expect(noFolderBody.items.every((i) => i.folder === null)).toBe(true);
    expect(
      noFolderBody.items.some((i) => i.id === `ask:${awayAgentAskCommentId}`),
    ).toBe(true);

    // Date qualifiers: updated:2026-11-01..2026-11-30 & before:7d & after:24h
    const rDateRange = await searchApi(alice.cookie, {
      q: "updated:2026-11-01..2026-11-30",
      scope: "updates",
    });
    const dateRangeBody = InboxSearchResponseSchema.parse(
      await rDateRange.json(),
    );
    expect(dateRangeBody.items).toHaveLength(1);
    expect(dateRangeBody.items[0]?.excerpt).toContain("Confidential merger");

    const rStale = await searchApi(alice.cookie, {
      q: "before:7d",
      scope: "needs_you",
    });
    const staleBody = InboxSearchResponseSchema.parse(await rStale.json());
    expect(staleBody.items.map((i) => i.id)).toEqual([
      `ask:${staleHumanAskCommentId}`,
    ]);

    // Negated free text
    const rNegText = await searchApi(alice.cookie, {
      q: `artifact:${billingPageId} -Stripe`,
      scope: "needs_you",
    });
    const negTextBody = InboxSearchResponseSchema.parse(await rNegText.json());
    expect(negTextBody.items.map((i) => i.id)).toEqual([
      `ask:${approvalAskCommentId}`,
    ]);
  });

  it("removes live asks and approvals from preset counts and the live split until unsnoozed", async () => {
    const itemIds = [
      `ask:${liveAgentAskCommentId}`,
      `ask:${approvalAskCommentId}`,
    ];
    const read = async (q: string) =>
      InboxSearchResponseSchema.parse(
        await (
          await searchApi(alice.cookie, { scope: "needs_you", q, limit: "1" })
        ).json(),
      );
    const presets = [
      "agent:live",
      "type:ask agent:live",
      "is:approval is:unread",
    ];
    const before = await read("");
    for (const q of presets) expect((await read(q)).total, q).toBe(1);
    const snooze = await api(
      app,
      R.inboxBulk,
      alice.cookie,
      {
        method: "POST",
        body: { action: "snooze", itemIds, until: "1h" },
      },
      E_ON,
    );
    try {
      expect(await snooze.json()).toMatchObject({ updated: 2 });
      for (const q of presets) expect((await read(q)).total, q).toBe(0);
      const after = await read("");
      expect(after.total).toBe(before.total - 2);
      expect(after.splitLiveAway?.liveCount).toBe(
        (before.splitLiveAway?.liveCount ?? 0) - 2,
      );
      expect(after.splitLiveAway?.awayCount).toBe(
        before.splitLiveAway?.awayCount,
      );
      expect((await read("is:snoozed agent:live")).total).toBe(1);
    } finally {
      await api(
        app,
        R.inboxBulk,
        alice.cookie,
        {
          method: "POST",
          body: { action: "unsnooze", itemIds },
        },
        E_ON,
      );
    }
    expect((await read("")).total).toBe(before.total);
  });

  it("supports splitLiveAway on scope=needs_you (live/recent above away/stale >7d)", async () => {
    const res = await searchApi(alice.cookie, {
      scope: "needs_you",
    });
    expect(res.status).toBe(200);
    const body = InboxSearchResponseSchema.parse(await res.json());
    expect(body.splitLiveAway).toBeDefined();
    expect(body.splitLiveAway?.enabled).toBe(true);
    expect(body.splitLiveAway?.staleDays).toBe(7);
    // The away agent's fresh Ask stays above the drawer. Only the stale human Ask folds.
    expect(body.splitLiveAway?.liveCount).toBe(3);
    expect(body.splitLiveAway?.awayCount).toBe(1);
    expect(
      body.items.find((i) => i.id === `ask:${awayAgentAskCommentId}`),
    ).toMatchObject({
      agentState: "away",
      liveBucket: "live",
    });
    expect(body.items.at(-1)?.id).toBe(`ask:${staleHumanAskCommentId}`);

    const firstAwayIdx = body.items.findIndex((i) => i.liveBucket === "away");
    expect(firstAwayIdx).toBeGreaterThan(0);
    for (let i = 0; i < firstAwayIdx; i++) {
      expect(body.items[i]?.liveBucket).toBe("live");
    }
    for (let i = firstAwayIdx; i < body.items.length; i++) {
      expect(body.items[i]?.liveBucket).toBe("away");
    }
  });

  it("supports group=page vs group=date and deterministic pagination (page/limit/hasMore)", async () => {
    const rGrouped = await searchApi(alice.cookie, {
      scope: "all",
      group: "page",
      page: "1",
      limit: "25",
    });
    expect(rGrouped.status).toBe(200);
    const grouped = InboxSearchResponseSchema.parse(await rGrouped.json());
    expect(grouped.groups).toBeDefined();
    expect(grouped.groups?.length).toBeGreaterThanOrEqual(3);
    const totalFromGroups = (grouped.groups ?? []).reduce(
      (s, g) => s + g.count,
      0,
    );
    expect(totalFromGroups).toBe(grouped.items.length);

    const rDate = await searchApi(alice.cookie, {
      scope: "all",
      group: "date",
      page: "1",
      limit: "2",
    });
    const p1 = InboxSearchResponseSchema.parse(await rDate.json());
    expect(p1.groups).toBeUndefined();
    expect(p1.items).toHaveLength(2);
    expect(p1.page).toBe(1);
    expect(p1.pageSize).toBe(2);
    expect(p1.total).toBeGreaterThan(4);
    expect(p1.hasMore).toBe(true);

    const rDate2 = await searchApi(alice.cookie, {
      scope: "all",
      group: "date",
      page: "2",
      limit: "2",
    });
    const p2 = InboxSearchResponseSchema.parse(await rDate2.json());
    expect(p2.items).toHaveLength(2);
    expect(p2.page).toBe(2);
    // Disjoint pages
    const ids1 = new Set(p1.items.map((i) => i.id));
    for (const item of p2.items) expect(ids1.has(item.id)).toBe(false);
  });

  it("returns top-10 ACL-filtered facets with live counts for page, folder, and from", async () => {
    const rPages = await facetsApi(alice.cookie, { kind: "page" });
    expect(rPages.status).toBe(200);
    const pages = InboxFacetsResponseSchema.parse(await rPages.json());
    expect(
      pages.facets.some((f) => f.id === roadmapPageId && f.count >= 3),
    ).toBe(true);
    expect(pages.facets.length).toBeLessThanOrEqual(10);

    const rPageFiltered = await facetsApi(alice.cookie, {
      kind: "page",
      q: "billing",
    });
    const filteredPages = InboxFacetsResponseSchema.parse(
      await rPageFiltered.json(),
    );
    expect(filteredPages.facets.map((f) => f.id)).toEqual([billingPageId]);

    const rFolders = await facetsApi(alice.cookie, { kind: "folder" });
    const folders = InboxFacetsResponseSchema.parse(await rFolders.json());
    expect(
      folders.facets.some((f) => f.id === productFolderId && f.count >= 1),
    ).toBe(true);
    expect(folders.facets.some((f) => f.value === "none" && f.count >= 1)).toBe(
      true,
    );

    const rFrom = await facetsApi(alice.cookie, { kind: "from" });
    const fromFacets = InboxFacetsResponseSchema.parse(await rFrom.json());
    expect(fromFacets.facets.length).toBeGreaterThan(0);
    // Never leak email addresses in from facets
    for (const f of fromFacets.facets) {
      expect(f.label).not.toContain("@");
      expect(f.value).not.toContain("@");
    }
  });

  it("adds folder, latestAt and the indexed page count to page facets for the Inbox Decisions autocomplete (#4358)", async () => {
    const all = InboxFacetsResponseSchema.parse(
      await (await facetsApi(alice.cookie, { kind: "page" })).json(),
    );
    expect(all.indexed).toBeGreaterThanOrEqual(all.facets.length);
    const roadmap = all.facets.find((f) => f.id === roadmapPageId);
    expect(roadmap?.folder).toBe("Product Specs");
    expect(Number.isNaN(Date.parse(roadmap?.latestAt ?? ""))).toBe(false);

    // The needle narrows facets but not the indexed count; unfiled pages say null.
    const billing = InboxFacetsResponseSchema.parse(
      await (
        await facetsApi(alice.cookie, { kind: "page", q: "billing" })
      ).json(),
    );
    expect(billing.facets.map((f) => f.id)).toEqual([billingPageId]);
    expect(billing.facets[0]?.folder).toBeNull();
    expect(billing.indexed).toBe(all.indexed);

    // scope=decisions counts decisions per page and carries the same fields.
    const decided = InboxFacetsResponseSchema.parse(
      await (
        await facetsApi(alice.cookie, { kind: "page", scope: "decisions" })
      ).json(),
    );
    expect(decided.indexed).toBeGreaterThanOrEqual(decided.facets.length);
    for (const f of decided.facets) {
      expect(f.latestAt).toBeTypeOf("string");
      expect(f.folder === null || typeof f.folder === "string").toBe(true);
    }

    // Folder and from facets stay unchanged: no page-only fields.
    const folders = InboxFacetsResponseSchema.parse(
      await (await facetsApi(alice.cookie, { kind: "folder" })).json(),
    );
    expect(folders.indexed).toBeUndefined();
    expect(folders.facets.every((f) => f.latestAt === undefined)).toBe(true);
  });

  it("strictly enforces ACL isolation: Bob & guest never see Alice's private pages, private folders, or revoked shares", async () => {
    // 1. Bob searches all — sees ONLY items on secretSharedPageId (its share + comment),
    //    NEVER aliceOnlyPageId / roadmapPageId / billingPageId,
    //    and NEVER sees Alice's "Secret Merger Folder" name because Bob only has a direct page share!
    const bobAllRes = await searchApi(bob.cookie, { scope: "all" });
    expect(bobAllRes.status).toBe(200);
    const bobAll = InboxSearchResponseSchema.parse(await bobAllRes.json());
    expect(bobAll.items.length).toBeGreaterThanOrEqual(1);
    expect(
      bobAll.items.every(
        (i) => i.artifact?.id === secretSharedPageId && i.folder === null,
      ),
    ).toBe(true);
    expect(JSON.stringify(bobAll)).not.toContain("Secret Merger Folder");
    expect(JSON.stringify(bobAll)).not.toContain("Alice Private Vault");
    expect(JSON.stringify(bobAll)).not.toContain("Q4 Roadmap");

    // 2. Bob probes Alice's private folder name via search -> 0 results!
    const bobProbe = await searchApi(bob.cookie, {
      q: 'folder:"Secret Merger Folder"',
      scope: "all",
    });
    const bobProbeBody = InboxSearchResponseSchema.parse(await bobProbe.json());
    expect(bobProbeBody.items).toEqual([]);

    // 3. Bob's facets never leak Alice's private pages, private folders, or private actors.
    for (const kind of ["page", "folder", "from"] as const) {
      const fRes = await facetsApi(bob.cookie, { kind });
      expect(fRes.status).toBe(200);
      const fBody: InboxFacetsResponse = InboxFacetsResponseSchema.parse(
        await fRes.json(),
      );
      const serialized = JSON.stringify(fBody);
      expect(serialized).not.toContain("Secret Merger Folder");
      expect(serialized).not.toContain("Product Specs");
      expect(serialized).not.toContain("Alice Private Vault");
      expect(serialized).not.toContain("Q4 Roadmap");
      expect(serialized).not.toContain("Scout Live");
    }

    // 4. Guest user (read-capped: writeInboxItems writes no update rows for guests) gets 200 with zero private leaks.
    const guestRes = await searchApi(guest.cookie, { scope: "all" });
    expect(guestRes.status).toBe(200);
    const guestBody = InboxSearchResponseSchema.parse(await guestRes.json());
    expect(guestBody.items).toEqual([]);
    expect(JSON.stringify(guestBody)).not.toContain("Secret Merger Folder");
    expect(JSON.stringify(guestBody)).not.toContain("Alice Private Vault");
    const guestFacets = InboxFacetsResponseSchema.parse(
      await (await facetsApi(guest.cookie, { kind: "folder" })).json(),
    );
    expect(guestFacets.facets).toEqual([]);

    // 5. Revoke Bob's share on secretSharedPageId -> disappears immediately from search AND facets!
    await deleteShare(E_ON, alice.member, secretSharedPageId, bob.email);
    const bobAfter = InboxSearchResponseSchema.parse(
      await (await searchApi(bob.cookie, { scope: "all" })).json(),
    );
    expect(bobAfter.items).toEqual([]);
    const bobFacetsAfter = InboxFacetsResponseSchema.parse(
      await (await facetsApi(bob.cookie, { kind: "page" })).json(),
    );
    expect(bobFacetsAfter.facets).toEqual([]);
  });

  it("enforces token scope and sealed memory exclusion: read-only PAT gets 403, full PAT excludes sealed memory pages", async () => {
    const roPat = (await createPat(E_ON, alice.userId, "ro-inbox-test", "read"))
      .token;
    const fullPat = (
      await createPat(E_ON, alice.userId, "full-inbox-test", "full")
    ).token;

    // Read-only PAT is refused by READONLY_TOKEN_ROUTES.
    expect((await searchApi(roPat, {}, E_ON)).status).toBe(403);
    expect((await facetsApi(roPat, { kind: "page" }, E_ON)).status).toBe(403);

    // Create a sealed Memory page with an update item for Alice.
    const sealedFolder = await createSealedFolder(
      E_ON,
      alice.userId,
      null,
      "Memory",
    );
    const memPage = await createSealedPage(
      E_ON,
      alice.member,
      sealedFolder.id,
      {
        title: "Secret Memory Diary",
        format: "markdown",
        content: "# Memory",
        comments: true,
      } as never,
    );
    const memPageId = memPage.id;
    await writeInboxItems(E_ON, [
      {
        userId: alice.userId,
        kind: "comment",
        key: `comment:mem-${tag}`,
        artifactId: memPageId,
        actor: { kind: "user", ref: bob.userId, name: "Bob Builder" },
        excerpt: "Personal memory note",
        at: Date.now(),
      },
    ]);

    // Interactive browser session sees it; non-interactive PAT NEVER sees sealed memory items or facets.
    const browserRes = InboxSearchResponseSchema.parse(
      await (
        await searchApi(alice.cookie, { q: "Memory Diary", scope: "updates" })
      ).json(),
    );
    expect(browserRes.items.some((i) => i.artifact?.id === memPageId)).toBe(
      true,
    );

    const patRes = InboxSearchResponseSchema.parse(
      await (
        await searchApi(fullPat, { q: "Memory Diary", scope: "updates" })
      ).json(),
    );
    expect(patRes.items).toEqual([]);

    const patFacets = InboxFacetsResponseSchema.parse(
      await (
        await facetsApi(fullPat, { kind: "page", q: "Memory Diary" })
      ).json(),
    );
    expect(patFacets.facets).toEqual([]);
  });

  it("handles malformed, oversized, and SQL-injection-shaped queries gracefully without errors", async () => {
    const sqli = await searchApi(alice.cookie, {
      q: `'; DROP TABLE artifacts; --`,
      scope: "all",
    });
    expect(sqli.status).toBe(200);
    const sqliBody: InboxSearchResponse = InboxSearchResponseSchema.parse(
      await sqli.json(),
    );
    expect(
      sqliBody.parsed.warnings.some((w) => w.code === "unterminated_quote"),
    ).toBe(true);

    const badQuals = await searchApi(alice.cookie, {
      q: `is:bogus unknown:foo updated:9999-99-99`,
      scope: "all",
    });
    expect(badQuals.status).toBe(200);
    const badQualsBody = InboxSearchResponseSchema.parse(await badQuals.json());
    expect(badQualsBody.parsed.warnings).toHaveLength(3);

    const huge = await searchApi(alice.cookie, {
      q: "x ".repeat(400),
      scope: "all",
    });
    expect(huge.status).toBe(200);
    const hugeBody = InboxSearchResponseSchema.parse(await huge.json());
    expect(hugeBody.parsed.truncated).toBe(true);
    expect(
      hugeBody.parsed.warnings.some((w) => w.code === "query_too_long"),
    ).toBe(true);
  });

  it("masks multi-word @agent mentions in updates and personal mentions for downgraded guests and fails closed when projection fails (#4145 finding 1 & v2 finding 1)", async () => {
    const carol = await mk("carol-downgrade");
    const sharedPageId = await mkPage(alice, "Agent Masking Doc");
    await putShare(E_ON, alice.member, sharedPageId, {
      email: carol.email,
      role: "commenter",
    });

    // Carol (currently a full member) starts a thread on the shared page.
    const thread = await addThread(
      E_ON,
      { id: sharedPageId, format: "html", currentVersion: 1 } as never,
      { kind: "user", id: carol.userId, typed: true },
      { userId: carol.userId, short: null },
      { anchor: { kind: "note" }, body: "Can we review the launch plan?" },
    );

    // Alice replies mentioning her own live multi-word bus agent ("Scout Live") via the real HTTP route
    // so both the DO comment (with mentions metadata) and Carol's inbox_items row are written.
    const scoutBusEnv = {
      ...E_ON,
      BUS_HUB: {
        idFromName: (n: string) => n,
        get: () => ({
          snapshot: async () => ({
            connected: [],
            agents: [
              {
                id: `ag-${liveIdentity}`,
                namespace: "ns",
                name: "Scout Live",
                kind: "claude-code",
                machineId: `m-${alice.userId}`,
                machineLabel: "devbox",
                global: false,
                state: "live",
                running: true,
                since: null,
                updatedAt: new Date().toISOString(),
              },
            ],
          }),
          identityOf: async () => ({
            identityId: liveIdentity,
            namespace: "ns",
            kind: "claude-code",
            name: "Scout Live",
          }),
          deliver: async () => ({ ok: true }),
          statuses: async () => ({}),
        }),
      },
    } as unknown as Env;

    const roster = await agentRoster(
      scoutBusEnv,
      sharedPageId,
      alice.userId,
      true,
      true,
    );
    const scoutKey = roster.find((a) => a.name === "Scout Live")?.key;
    expect(scoutKey).toBeTruthy();

    const replyRes = await api(
      app,
      R.commentReplies(sharedPageId, thread.id),
      alice.cookie,
      {
        method: "POST",
        body: {
          body: "Looping in @Scout Live to double-check the launch checklist",
          mentions: [{ key: scoutKey }],
        },
      },
      scoutBusEnv,
    );
    expect(replyRes.status).toBe(201);
    const reply = (await replyRes.json()) as { id: string };

    // Also post a real personal mention of Carol that mentions @Scout Live.
    const mentionRes = await api(
      app,
      R.comments(sharedPageId),
      alice.cookie,
      {
        method: "POST",
        body: {
          anchor: { kind: "note" },
          body: "Hey Carol, @Scout Live prepared the canary notes",
          people: [carol.userId],
          mentions: [{ key: scoutKey }],
        },
      },
      scoutBusEnv,
    );
    expect(mentionRes.status).toBe(201);
    const mentionThread = (await mentionRes.json()) as {
      id: string;
      comments: { id: string }[];
    };
    const mentionCommentId = mentionThread.comments[0]?.id ?? "";
    expect(mentionCommentId).toBeTruthy();

    // Both dashboard entry points must keep the actual stored comment_id,
    // not the Inbox row id or the reply's parent.
    const linksOn = { ...E_ON, FLAG_OVERRIDES: "comments.permalinks" };
    const linked = InboxSearchResponseSchema.parse(
      await (
        await searchApi(carol.cookie, { scope: "updates" }, linksOn)
      ).json(),
    );
    const bell = InboxSchema.parse(
      await (
        await api(app, `${R.meInbox}?unread=1`, carol.cookie, {}, linksOn)
      ).json(),
    );
    for (const items of [linked.items, bell.updates]) {
      expect(items.map((item) => item.href)).toEqual(
        expect.arrayContaining([
          `/a/${sharedPageId}?thread=${thread.id}&comment=${reply.id}`,
          `/a/${sharedPageId}?thread=${mentionThread.id}&comment=${mentionCommentId}`,
        ]),
      );
    }

    // Also seed a synthetic reply row (no DO comment) with a multi-word @Scout Live
    // to verify fail-closed omission (zero raw body words leaked, including "Live").
    await writeInboxItems(E_ON, [
      {
        userId: carol.userId,
        kind: "reply",
        key: `reply:synthetic-mask-${tag}`,
        artifactId: sharedPageId,
        actor: { kind: "user", ref: alice.userId, name: "Alice Owner" },
        excerpt:
          "Also ask @Scout Live and @HiddenFalcon about the billing migration",
        at: Date.now() - 5_000,
      },
    ]);

    // Sanity check: while Carol is a member, both the reply and personal mention rows hold raw "@Scout Live".
    const storedReply = await E.DB.prepare(
      "select excerpt from inbox_items where user_id = ?1 and comment_id = ?2",
    )
      .bind(carol.userId, reply.id)
      .first<{ excerpt: string }>();
    expect(storedReply?.excerpt).toContain("@Scout Live");

    const storedMention = await E.DB.prepare(
      "select level, excerpt from inbox_items where user_id = ?1 and comment_id = ?2",
    )
      .bind(carol.userId, mentionCommentId)
      .first<{ level: string; excerpt: string }>();
    expect(storedMention?.level).toBe("update");
    // Legacy storage follows the same routing and masking path.
    await E.DB.prepare(
      "update inbox_items set level='needs_you' where user_id=? and comment_id=?",
    )
      .bind(carol.userId, mentionCommentId)
      .run();
    expect(storedMention?.excerpt).toContain("@Scout Live");

    // Downgrade Carol to guest while keeping her direct share on sharedPageId.
    await E.DB.prepare("update users set role = 'guest' where id = ?1")
      .bind(carol.userId)
      .run();

    // 1. Guest Carol on scope=all sees projected masked excerpts with ZERO exposure of
    //    "Scout", "Live", "HiddenFalcon", or unprojected raw words ("billing migration").
    const allRes = await searchApi(carol.cookie, { scope: "all" });
    expect(allRes.status).toBe(200);
    const allBody = InboxSearchResponseSchema.parse(await allRes.json());
    expect(allBody.items.length).toBeGreaterThanOrEqual(3);
    const serialized = JSON.stringify(allBody);
    expect(serialized).not.toContain("Scout");
    expect(serialized).not.toContain("Live");
    expect(serialized).not.toContain("HiddenFalcon");
    expect(serialized).not.toContain("billing migration");
    expect(serialized).toContain("launch checklist");
    expect(serialized).toContain("canary notes");

    const gold = InboxSearchResponseSchema.parse(
      await (
        await searchApi(carol.cookie, { scope: "needs_you", q: "type:mention" })
      ).json(),
    );
    expect(gold.total).toBe(0);
    const nyRes = await searchApi(carol.cookie, {
      scope: "updates",
      q: "type:mention",
    });
    expect(nyRes.status).toBe(200);
    const nyBody = InboxSearchResponseSchema.parse(await nyRes.json());
    expect(nyBody.items).toMatchObject([
      {
        kind: "mention",
        level: "update",
        scope: "updates",
        href: `/a/${sharedPageId}?thread=${mentionThread.id}`,
      },
    ]);
    const nyItemsSerialized = JSON.stringify(nyBody.items);
    expect(nyItemsSerialized).not.toContain("Scout");
    expect(nyItemsSerialized).not.toContain("Live");
    expect(nyItemsSerialized).toContain("canary notes");

    // 3. Oracle-searching for ANY word of the hidden multi-word agent name returns ZERO matches
    //    across both scope=all and scope=needs_you.
    for (const scope of ["all", "needs_you", "updates"] as const) {
      for (const probe of ["Scout", "Live", "HiddenFalcon", "billing"]) {
        const probeRes = InboxSearchResponseSchema.parse(
          await (await searchApi(carol.cookie, { q: probe, scope })).json(),
        );
        expect(probeRes.items).toEqual([]);
      }
    }

    // 4. Non-masked text in the DO-backed reply and personal mention remains searchable.
    const okReply = InboxSearchResponseSchema.parse(
      await (
        await searchApi(carol.cookie, { q: "checklist", scope: "updates" })
      ).json(),
    );
    expect(okReply.items).toHaveLength(1);
    expect(JSON.stringify(okReply.items[0])).not.toContain("Scout");
    expect(JSON.stringify(okReply.items[0])).not.toContain("Live");

    const okMention = InboxSearchResponseSchema.parse(
      await (
        await searchApi(carol.cookie, { q: "canary notes", scope: "updates" })
      ).json(),
    );
    expect(okMention.items).toHaveLength(1);
    expect(okMention.items[0]?.kind).toBe("mention");
    expect(JSON.stringify(okMention.items[0])).not.toContain("Scout");
    expect(JSON.stringify(okMention.items[0])).not.toContain("Live");

    // 5. Failed DO projection (DO throws) fails CLOSED for both updates and personal mentions:
    //    returns 200 with zero raw body words and blocks free-text search on raw words.
    const failingDoEnv = {
      ...E_ON,
      ARTIFACT_RUNTIME: {
        idFromName: (name: string) => name,
        get: () => ({
          commentsGet: async () => {
            throw new Error("DO unavailable");
          },
          commentsList: async () => {
            throw new Error("DO unavailable");
          },
        }),
      },
    } as unknown as Env;

    const failAll = InboxSearchResponseSchema.parse(
      await (
        await searchApi(carol.cookie, { scope: "all" }, failingDoEnv)
      ).json(),
    );
    expect(failAll.items.length).toBeGreaterThanOrEqual(3);
    const failSerialized = JSON.stringify(failAll);
    expect(failSerialized).not.toContain("Scout");
    expect(failSerialized).not.toContain("Live");
    expect(failSerialized).not.toContain("launch checklist");
    expect(failSerialized).not.toContain("canary notes");
    expect(failSerialized).not.toContain("billing migration");

    const failProbe = InboxSearchResponseSchema.parse(
      await (
        await searchApi(carol.cookie, { q: "Live", scope: "all" }, failingDoEnv)
      ).json(),
    );
    expect(failProbe.items).toEqual([]);
  });

  it("masks multi-word @agent names inside open ask questions on scope=decisions and blocks search for guests (#4145 v2 finding 2)", async () => {
    const gina = await mk("gina-decisions");
    const pageId = await mkPage(alice, "Decisions Masking Doc");
    await putShare(E_ON, alice.member, pageId, {
      email: gina.email,
      role: "commenter",
    });

    const scoutBusEnv = {
      ...E_ON,
      BUS_HUB: {
        idFromName: (n: string) => n,
        get: () => ({
          snapshot: async () => ({
            connected: [],
            agents: [
              {
                id: `ag-${liveIdentity}`,
                namespace: "ns",
                name: "Scout Live",
                kind: "claude-code",
                machineId: `m-${alice.userId}`,
                machineLabel: "devbox",
                global: false,
                state: "live",
                running: true,
                since: null,
                updatedAt: new Date().toISOString(),
              },
            ],
          }),
          identityOf: async () => ({
            identityId: liveIdentity,
            namespace: "ns",
            kind: "claude-code",
            name: "Scout Live",
          }),
          deliver: async () => ({ ok: true }),
          statuses: async () => ({}),
        }),
      },
    } as unknown as Env;

    const roster = await agentRoster(
      scoutBusEnv,
      pageId,
      alice.userId,
      true,
      true,
    );
    const scoutKey = roster.find((a) => a.name === "Scout Live")?.key;
    expect(scoutKey).toBeTruthy();

    // Alice's agent opens an ask addressed to Gina with multi-word "@Scout Live" inside the question.
    const scoutAgentWho: CommentWho = {
      kind: "user",
      id: alice.userId,
      agent: {
        name: "Scout Live",
        version: null,
        identity: {
          identityId: liveIdentity,
          namespace: "ns",
          kind: "claude-code",
          name: "Scout Live",
        },
      },
    };
    const askThread = await addThread(
      scoutBusEnv,
      { id: pageId, format: "html", currentVersion: 1 } as never,
      scoutAgentWho,
      { userId: alice.userId, short: null, owner: true, moderator: true },
      {
        anchor: { kind: "note" },
        body: "Need a call on the canary rollout",
        mentions: [{ key: scoutKey as string }],
        ask: {
          question: "Should @Scout Live trigger the canary rollout?",
          options: OPTS,
          to: [{ key: gina.userId }],
        },
      },
      { moderator: true },
    );
    expect(askThread.comments[0]?.id).toBeTruthy();

    // Downgrade Gina to guest while keeping her share on pageId.
    await E.DB.prepare("update users set role = 'guest' where id = ?1")
      .bind(gina.userId)
      .run();

    // scope=decisions returns the open ask with BOTH item.text AND item.decision.question masked.
    const decRes = await searchApi(gina.cookie, { scope: "decisions" });
    expect(decRes.status).toBe(200);
    const decBody = InboxSearchResponseSchema.parse(await decRes.json());
    expect(decBody.items).toHaveLength(1);
    const decItem = decBody.items[0];
    expect(decItem?.decision?.status).toBe("open");
    expect(decItem?.decision?.question).toContain("canary rollout");
    expect(decItem?.decision?.question).not.toContain("Scout");
    expect(decItem?.decision?.question).not.toContain("Live");
    const decSerialized = JSON.stringify(decBody);
    expect(decSerialized).not.toContain("Scout");
    expect(decSerialized).not.toContain("Live");

    // Oracle searches on scope=decisions for "Scout" or "Live" MUST return ZERO results.
    for (const probe of ["Scout", "Live"]) {
      const probeRes = InboxSearchResponseSchema.parse(
        await (
          await searchApi(gina.cookie, { q: probe, scope: "decisions" })
        ).json(),
      );
      expect(probeRes.items).toEqual([]);
    }

    // Non-masked text in the ask question remains searchable on scope=decisions.
    const okRes = InboxSearchResponseSchema.parse(
      await (
        await searchApi(gina.cookie, {
          q: "canary rollout",
          scope: "decisions",
        })
      ).json(),
    );
    expect(okRes.items).toHaveLength(1);
    expect(JSON.stringify(okRes.items[0])).not.toContain("Scout");
    expect(JSON.stringify(okRes.items[0])).not.toContain("Live");

    // When DO projection fails on scope=decisions, fail closed: omit raw question from output & index.
    const failingDoEnv = {
      ...E_ON,
      ARTIFACT_RUNTIME: {
        idFromName: (name: string) => name,
        get: () => ({
          commentsGet: async () => {
            throw new Error("DO unavailable");
          },
          commentsList: async () => {
            throw new Error("DO unavailable");
          },
        }),
      },
    } as unknown as Env;

    const failDec = InboxSearchResponseSchema.parse(
      await (
        await searchApi(gina.cookie, { scope: "decisions" }, failingDoEnv)
      ).json(),
    );
    expect(failDec.items).toHaveLength(1);
    expect(failDec.items[0]?.decision?.question).toBe("");
    const failDecSerialized = JSON.stringify(failDec);
    expect(failDecSerialized).not.toContain("Scout");
    expect(failDecSerialized).not.toContain("Live");
    expect(failDecSerialized).not.toContain("canary rollout");

    const failDecProbe = InboxSearchResponseSchema.parse(
      await (
        await searchApi(
          gina.cookie,
          { q: "Live", scope: "decisions" },
          failingDoEnv,
        )
      ).json(),
    );
    expect(failDecProbe.items).toEqual([]);
  });

  it("avoids DO reads on guest /facets and filtered /search, and fetches only requested threads via listThread without listComments (#4145 v2 finding 3 & v3 findings 1-2)", async () => {
    const frank = await mk("frank-budget");
    const page1 = await mkPage(alice, "Budget Page One");
    const page2 = await mkPage(alice, "Budget Page Two");
    await putShare(E_ON, alice.member, page1, {
      email: frank.email,
      role: "editor",
    });
    await putShare(E_ON, alice.member, page2, {
      email: frank.email,
      role: "editor",
    });

    // Create 6 distinct threads on page1 and 2 distinct threads on page2,
    // with replies that create 8 update rows for Frank.
    const page1Threads: { threadId: string; replyId: string }[] = [];
    for (let i = 0; i < 6; i++) {
      const t = await addThread(
        E_ON,
        { id: page1, format: "html", currentVersion: 1 } as never,
        { kind: "user", id: frank.userId, typed: true },
        { userId: frank.userId, short: null },
        { anchor: { kind: "note" }, body: `Page1 thread ${i}` },
      );
      const r = await api(
        app,
        R.commentReplies(page1, t.id),
        alice.cookie,
        { method: "POST", body: { body: `Alpha launch reply ${i}` } },
        E_ON,
      );
      expect(r.status).toBe(201);
      const body = (await r.json()) as { id: string };
      page1Threads.push({ threadId: t.id, replyId: body.id });
    }

    const page2Threads: { threadId: string; replyId: string }[] = [];
    for (let i = 0; i < 2; i++) {
      const t = await addThread(
        E_ON,
        { id: page2, format: "html", currentVersion: 1 } as never,
        { kind: "user", id: frank.userId, typed: true },
        { userId: frank.userId, short: null },
        { anchor: { kind: "note" }, body: `Page2 thread ${i}` },
      );
      const r = await api(
        app,
        R.commentReplies(page2, t.id),
        alice.cookie,
        { method: "POST", body: { body: `Beta launch reply ${i}` } },
        E_ON,
      );
      expect(r.status).toBe(201);
      const body = (await r.json()) as { id: string };
      page2Threads.push({ threadId: t.id, replyId: body.id });
    }
    expect(page1Threads).toHaveLength(6);
    expect(page2Threads).toHaveLength(2);

    // Also give Frank an open ask AND a decided decision on page1 so
    // listMyDecisions has both open and decided items before he is downgraded.
    const openAskThread = await addThread(
      E_ON,
      { id: page1, format: "html", currentVersion: 1 } as never,
      { kind: "user", id: alice.userId, typed: true },
      { userId: alice.userId, short: null, owner: true, moderator: true },
      {
        anchor: { kind: "note" },
        body: "Open budget ask",
        ask: {
          question: "Approve Q1 budget envelope?",
          options: OPTS,
          to: [{ key: frank.userId }],
        },
      },
      { moderator: true },
    );
    expect(openAskThread.comments[0]?.id).toBeTruthy();

    const decidedAskThread = await addThread(
      E_ON,
      { id: page1, format: "html", currentVersion: 1 } as never,
      { kind: "user", id: alice.userId, typed: true },
      { userId: alice.userId, short: null, owner: true, moderator: true },
      {
        anchor: { kind: "note" },
        body: "Decided budget ask",
        ask: {
          question: "Freeze Q4 spending?",
          options: OPTS,
          to: [{ key: frank.userId }],
          decider: { key: frank.userId },
        },
      },
      { moderator: true },
    );
    const decidedAskCommentId = decidedAskThread.comments[0]?.id ?? "";
    expect(decidedAskCommentId).toBeTruthy();
    const frankDecideRes = await api(
      app,
      R.commentAnswer(page1, decidedAskThread.id, decidedAskCommentId),
      frank.cookie,
      { method: "POST", body: { optionId: "yes" } },
      E_ON,
    );
    expect(frankDecideRes.status).toBe(200);

    // Downgrade Frank to guest.
    await E.DB.prepare("update users set role = 'guest' where id = ?1")
      .bind(frank.userId)
      .run();

    let commentsGetCalls = 0;
    let commentsListCalls = 0;
    const touchedArtifacts = new Set<string>();
    const idToName = new WeakMap<object, string>();
    const rawRuntime = E_ON.ARTIFACT_RUNTIME;
    const countingEnv = {
      ...E_ON,
      ARTIFACT_RUNTIME: {
        idFromName(name: string) {
          const id = rawRuntime.idFromName(name);
          idToName.set(id as unknown as object, name);
          return id;
        },
        get(id: DurableObjectId) {
          const artifactName = idToName.get(id as unknown as object) ?? "";
          const stub = rawRuntime.get(id);
          return new Proxy(stub, {
            get(target, prop, receiver) {
              if (prop === "commentsGet") {
                return (...args: unknown[]) => {
                  commentsGetCalls += 1;
                  if (artifactName) touchedArtifacts.add(artifactName);
                  return (target.commentsGet as (...a: unknown[]) => unknown)(
                    ...args,
                  );
                };
              }
              if (prop === "commentsList") {
                return (...args: unknown[]) => {
                  commentsListCalls += 1;
                  if (artifactName) touchedArtifacts.add(artifactName);
                  return (target.commentsList as (...a: unknown[]) => unknown)(
                    ...args,
                  );
                };
              }
              const val = Reflect.get(target, prop, receiver);
              return typeof val === "function" ? val.bind(target) : val;
            },
          });
        },
      },
    } as unknown as Env;

    const resetCounts = () => {
      commentsGetCalls = 0;
      commentsListCalls = 0;
      touchedArtifacts.clear();
    };

    // 1a. Guest /facets with scope=updates or scope=needs_you (and empty-match
    //     page or from facets on scope=all / scope=decisions) MUST make ZERO DO reads.
    const zeroReadFacets: Record<string, string>[] = [
      { kind: "page", scope: "updates" },
      { kind: "page", scope: "needs_you" },
      { kind: "page", scope: "all", q: "nonexistent-page-title" },
      { kind: "page", scope: "decisions", q: "nonexistent-page-title" },
      { kind: "from", scope: "all", q: "nonexistent-actor-xyz" },
      { kind: "from", scope: "decisions", q: "nonexistent-actor-xyz" },
      { kind: "from", scope: "decisions", q: "bob" },
    ];
    for (const params of zeroReadFacets) {
      resetCounts();
      const facetsRes = await facetsApi(frank.cookie, params, countingEnv);
      expect(facetsRes.status).toBe(200);
      if (params.q) {
        const body = InboxFacetsResponseSchema.parse(await facetsRes.json());
        expect(body.facets).toEqual([]);
      }
      expect(commentsGetCalls).toBe(0);
      expect(commentsListCalls).toBe(0);
    }

    // 1b. Guest /facets with scope=all AND scope=decisions hydrates ONLY the 1
    //     decided decision thread via exact commentsGet (never touching updates,
    //     open asks, or page2, and never calling listComments).
    for (const scope of ["all", "decisions"] as const) {
      resetCounts();
      const facetsRes = await facetsApi(
        frank.cookie,
        { kind: "page", scope },
        countingEnv,
      );
      expect(facetsRes.status).toBe(200);
      const facetsBody = InboxFacetsResponseSchema.parse(
        await facetsRes.json(),
      );
      expect(facetsBody.facets.some((f) => f.id === page1)).toBe(true);
      if (scope === "all") {
        expect(facetsBody.facets.some((f) => f.id === page2)).toBe(true);
      }
      expect(commentsGetCalls).toBe(1);
      expect(commentsListCalls).toBe(0);
      expect(touchedArtifacts.has(page1)).toBe(true);
      expect(touchedArtifacts.has(page2)).toBe(false);
    }

    // 2. Guest /search with scope=decisions or scope=all and a structural filter that
    //    matches zero items MUST make ZERO thread DO reads (v3 finding 1: enrich=false).
    for (const scope of ["all", "decisions"] as const) {
      resetCounts();
      const emptyRes = await searchApi(
        frank.cookie,
        { scope, q: "artifact:nonexistent-page-id" },
        countingEnv,
      );
      expect(emptyRes.status).toBe(200);
      const emptyBody = InboxSearchResponseSchema.parse(await emptyRes.json());
      expect(emptyBody.items).toEqual([]);
      expect(commentsGetCalls).toBe(0);
      expect(commentsListCalls).toBe(0);
    }

    // 3. Guest /search?limit=1 (no free-text q) MUST hydrate ONLY the 1 paginated item
    //    (1 single commentsGet call, ZERO commentsList calls).
    resetCounts();
    const limit1Res = await searchApi(
      frank.cookie,
      { scope: "updates", limit: "1" },
      countingEnv,
    );
    expect(limit1Res.status).toBe(200);
    const limit1Body = InboxSearchResponseSchema.parse(await limit1Res.json());
    expect(limit1Body.items).toHaveLength(1);
    expect(limit1Body.total).toBeGreaterThanOrEqual(10);
    expect(limit1Body.hasMore).toBe(true);
    expect(commentsGetCalls).toBe(1);
    expect(commentsListCalls).toBe(0);

    // 4. Guest /search?limit=2 on ONE artifact with 6+ threads MUST fetch ONLY the 2
    //    selected threads via commentsGet and NEVER call listComments (v3 finding 2).
    resetCounts();
    const limit2Res = await searchApi(
      frank.cookie,
      { scope: "updates", q: `artifact:${page1} type:reply`, limit: "2" },
      countingEnv,
    );
    expect(limit2Res.status).toBe(200);
    const limit2Body = InboxSearchResponseSchema.parse(await limit2Res.json());
    expect(limit2Body.items).toHaveLength(2);
    expect(limit2Body.total).toBe(6);
    expect(touchedArtifacts.has(page1)).toBe(true);
    expect(touchedArtifacts.has(page2)).toBe(false);
    expect(commentsGetCalls).toBe(2);
    expect(commentsListCalls).toBe(0);

    // 5. Structural filter (artifact:<page2>) runs BEFORE DO reads:
    //    never touches page1's DO, fetches ONLY page2's 2 requested threads via commentsGet.
    resetCounts();
    const filteredRes = await searchApi(
      frank.cookie,
      { scope: "updates", q: `artifact:${page2} Beta` },
      countingEnv,
    );
    expect(filteredRes.status).toBe(200);
    const filteredBody = InboxSearchResponseSchema.parse(
      await filteredRes.json(),
    );
    expect(filteredBody.items).toHaveLength(2);
    expect(touchedArtifacts.has(page1)).toBe(false);
    expect(touchedArtifacts.has(page2)).toBe(true);
    expect(commentsGetCalls).toBe(2);
    expect(commentsListCalls).toBe(0);

    // 6. Free-text search across all 8 reply updates on 2 artifacts fetches ONLY the 8
    //    requested threads via bounded-parallel commentsGet (ZERO commentsList calls).
    resetCounts();
    const textAllRes = await searchApi(
      frank.cookie,
      { scope: "updates", q: "launch" },
      countingEnv,
    );
    expect(textAllRes.status).toBe(200);
    const textAllBody = InboxSearchResponseSchema.parse(
      await textAllRes.json(),
    );
    expect(textAllBody.items).toHaveLength(8);
    expect(commentsGetCalls).toBe(8);
    expect(commentsListCalls).toBe(0);
  });

  it("preserves a guest's pending sign-off vote (Ready and Not yet with masked reason) in decision output and free-text search (#4145 v3 finding 3)", async () => {
    const heidi = await mk("heidi-signoff");
    const pageId = await mkPage(alice, "Signoff Review Doc");
    await putShare(E_ON, alice.member, pageId, {
      email: heidi.email,
      role: "editor",
    });

    const scoutBusEnv = {
      ...E_ON,
      BUS_HUB: {
        idFromName: (n: string) => n,
        get: () => ({
          snapshot: async () => ({
            connected: [],
            agents: [
              {
                id: `ag-${liveIdentity}`,
                namespace: "ns",
                name: "Scout Live",
                kind: "claude-code",
                machineId: `m-${alice.userId}`,
                machineLabel: "devbox",
                global: false,
                state: "live",
                running: true,
                since: null,
                updatedAt: new Date().toISOString(),
              },
            ],
          }),
          identityOf: async () => ({
            identityId: liveIdentity,
            namespace: "ns",
            kind: "claude-code",
            name: "Scout Live",
          }),
          deliver: async () => ({ ok: true }),
          statuses: async () => ({}),
        }),
      },
    } as unknown as Env;

    const roster = await agentRoster(
      scoutBusEnv,
      pageId,
      alice.userId,
      true,
      true,
    );
    const scoutKey = roster.find((a) => a.name === "Scout Live")?.key;
    expect(scoutKey).toBeTruthy();

    const signoffOptions = [
      { id: "ready", label: "Ready" },
      { id: "not_yet", label: "Not yet" },
    ];

    // Sign-off #1: Alice + Heidi are both signers; Heidi votes "ready" while Alice hasn't voted (pending).
    const readyThread = await addThread(
      scoutBusEnv,
      { id: pageId, format: "html", currentVersion: 1 } as never,
      { kind: "user", id: alice.userId, typed: true },
      { userId: alice.userId, short: null, owner: true, moderator: true },
      {
        anchor: { kind: "note" },
        body: "Release sign-off",
        ask: {
          shape: "signoff",
          question: "Sign off on v2 release?",
          options: signoffOptions,
          to: [{ key: alice.userId }, { key: heidi.userId }],
        },
      },
      { moderator: true },
    );
    const readyCommentId = readyThread.comments[0]?.id ?? "";
    expect(readyCommentId).toBeTruthy();
    const readyVote = await api(
      app,
      R.commentAnswer(pageId, readyThread.id, readyCommentId),
      heidi.cookie,
      { method: "POST", body: { optionId: "ready" } },
      scoutBusEnv,
    );
    expect(readyVote.status).toBe(200);

    // Sign-off #2: Heidi votes "not_yet" with a reason mentioning @Scout Live (pending / split).
    const holdThread = await addThread(
      scoutBusEnv,
      { id: pageId, format: "html", currentVersion: 1 } as never,
      { kind: "user", id: alice.userId, typed: true },
      { userId: alice.userId, short: null, owner: true, moderator: true },
      {
        anchor: { kind: "note" },
        body: "Migration sign-off",
        mentions: [{ key: scoutKey as string }],
        ask: {
          shape: "signoff",
          question: "Sign off on schema migration?",
          options: signoffOptions,
          to: [{ key: alice.userId }, { key: heidi.userId }],
        },
      },
      { moderator: true },
    );
    const holdCommentId = holdThread.comments[0]?.id ?? "";
    expect(holdCommentId).toBeTruthy();
    const holdVote = await api(
      app,
      R.commentAnswer(pageId, holdThread.id, holdCommentId),
      heidi.cookie,
      {
        method: "POST",
        body: {
          optionId: "not_yet",
          reason: "Waiting on @Scout Live benchmarks",
        },
      },
      scoutBusEnv,
    );
    expect(holdVote.status).toBe(200);

    // Downgrade Heidi to guest while both sign-offs remain pending (ask.answer is unset).
    await E.DB.prepare("update users set role = 'guest' where id = ?1")
      .bind(heidi.userId)
      .run();

    // 1. Listing scope=decisions preserves BOTH pending sign-off votes from ask.picks.
    const decRes = await searchApi(heidi.cookie, { scope: "decisions" });
    expect(decRes.status).toBe(200);
    const decBody = InboxSearchResponseSchema.parse(await decRes.json());
    const readyItem = decBody.items.find(
      (i) => i.decision?.commentId === readyCommentId,
    );
    const holdItem = decBody.items.find(
      (i) => i.decision?.commentId === holdCommentId,
    );
    expect(readyItem?.decision?.answer).toBe("Ready");
    expect(readyItem?.text).toContain("Ready");
    expect(holdItem?.decision?.answer).toContain("Not yet");
    expect(holdItem?.decision?.answer).toContain("benchmarks");
    expect(holdItem?.decision?.answer).not.toContain("Scout");
    expect(holdItem?.decision?.answer).not.toContain("Live");
    expect(holdItem?.text).toContain("Not yet");
    expect(holdItem?.text).toContain("benchmarks");

    // 2. Free-text search on scope=decisions finds BOTH pending sign-off votes
    //    and never matches masked @agent names.
    const searchReady = InboxSearchResponseSchema.parse(
      await (
        await searchApi(heidi.cookie, { q: "Ready", scope: "decisions" })
      ).json(),
    );
    expect(searchReady.items.map((i) => i.decision?.commentId)).toContain(
      readyCommentId,
    );

    const searchBenchmarks = InboxSearchResponseSchema.parse(
      await (
        await searchApi(heidi.cookie, { q: "benchmarks", scope: "decisions" })
      ).json(),
    );
    expect(searchBenchmarks.items.map((i) => i.decision?.commentId)).toEqual([
      holdCommentId,
    ]);

    for (const probe of ["Scout", "Live"]) {
      const probeRes = InboxSearchResponseSchema.parse(
        await (
          await searchApi(heidi.cookie, { q: probe, scope: "decisions" })
        ).json(),
      );
      expect(probeRes.items).toEqual([]);
    }
  });

  it("skips folder enrichment and hides all folder names/IDs when folders.enabled is false (#4145 finding 2)", async () => {
    const E_NO_FOLDERS = {
      ...E,
      FLAG_OVERRIDES: "inbox.search_v2=true,folders.enabled=false",
    } as Env;

    const res = await searchApi(
      alice.cookie,
      { scope: "all", group: "page" },
      E_NO_FOLDERS,
    );
    expect(res.status).toBe(200);
    const body = InboxSearchResponseSchema.parse(await res.json());
    expect(body.items.length).toBeGreaterThan(0);
    expect(body.items.every((i) => i.folder === null)).toBe(true);
    expect((body.groups ?? []).every((g) => g.folder === null)).toBe(true);
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain("Product Specs");
    expect(serialized).not.toContain(productFolderId);
    expect(serialized).not.toContain("Secret Merger Folder");
    expect(serialized).not.toContain(secretFolderId);

    // Named folder filter returns empty; folder:none still matches.
    const namedFolder = InboxSearchResponseSchema.parse(
      await (
        await searchApi(
          alice.cookie,
          { q: 'folder:"Product Specs"', scope: "all" },
          E_NO_FOLDERS,
        )
      ).json(),
    );
    expect(namedFolder.items).toEqual([]);

    const noneFolder = InboxSearchResponseSchema.parse(
      await (
        await searchApi(
          alice.cookie,
          { q: "folder:none", scope: "needs_you" },
          E_NO_FOLDERS,
        )
      ).json(),
    );
    expect(noneFolder.items.length).toBeGreaterThan(0);

    // /facets?kind=folder returns empty [] when folders.enabled is false.
    const facetsRes = await facetsApi(
      alice.cookie,
      { kind: "folder" },
      E_NO_FOLDERS,
    );
    expect(facetsRes.status).toBe(200);
    const facetsBody = InboxFacetsResponseSchema.parse(await facetsRes.json());
    expect(facetsBody.facets).toEqual([]);
  });

  it("loads inboxOf / inbox_later at most once on scope=all and batches folder enrichment without N+1 queries (#4145 findings 3 & 4)", async () => {
    const dave = await mk("dave-batch");
    const parentFolder = await makeFolder(E_ON, dave.member, {
      spaceId: dave.userId,
      name: "Engineering Root",
    });
    const folderIds: string[] = [parentFolder.id];
    for (let idx = 0; idx < 4; idx++) {
      const f = await makeFolder(E_ON, dave.member, {
        spaceId: dave.userId,
        name: `Team Folder ${idx}`,
        parentId: idx === 0 ? parentFolder.id : undefined,
      });
      folderIds.push(f.id);
    }

    const now = Date.now();
    const newItems = [];
    for (let idx = 0; idx < folderIds.length; idx++) {
      const pid = await mkPage(dave, `Dave Doc ${idx}`, folderIds[idx]);
      newItems.push({
        userId: dave.userId,
        kind: "comment" as const,
        key: `comment:dave-${idx}-${tag}`,
        artifactId: pid,
        actor: { kind: "user" as const, ref: alice.userId, name: "Alice" },
        excerpt: `Update on doc ${idx}`,
        at: now - idx * 1000,
      });
    }
    await writeInboxItems(E_ON, newItems);

    let inboxLaterQueries = 0;
    let folderEnrichQueries = 0;
    const rawDb = E_ON.DB;
    const countingDb = new Proxy(rawDb, {
      get(target, prop, receiver) {
        if (prop === "prepare") {
          return (sqlText: string) => {
            const lower = sqlText.toLowerCase();
            if (lower.includes("from inbox_later")) inboxLaterQueries += 1;
            if (lower.includes('from "folders" left join "spaces"')) {
              folderEnrichQueries += 1;
            }
            return target.prepare(sqlText);
          };
        }
        const val = Reflect.get(target, prop, receiver);
        return typeof val === "function" ? val.bind(target) : val;
      },
    });

    const countingEnv = { ...E_ON, DB: countingDb } as Env;
    const resultRes = await searchApi(
      dave.cookie,
      { scope: "all", group: "date", page: "1", limit: "25" },
      countingEnv,
    );
    expect(resultRes.status).toBe(200);
    const result = InboxSearchResponseSchema.parse(await resultRes.json());

    expect(result.items).toHaveLength(5);
    expect(result.items.every((i) => i.folder !== null)).toBe(true);
    // Finding 3: scope=all reads inbox_later AT MOST once (not twice via listMyDecisions).
    expect(inboxLaterQueries).toBe(1);
    // Finding 4: 5 distinct folders enriched in ONE batched D1 query (never N+1).
    expect(folderEnrichQueries).toBe(1);

    // Ancestor trail from batched folder enrichment still matches parent folder name.
    const ancestorRes = await searchApi(dave.cookie, {
      q: 'folder:"Engineering Root"',
      scope: "updates",
      group: "date",
      page: "1",
      limit: "25",
    });
    expect(ancestorRes.status).toBe(200);
    const ancestorMatch = InboxSearchResponseSchema.parse(
      await ancestorRes.json(),
    );
    // Matches both the page directly in Engineering Root and the page in its child Team Folder 0.
    expect(ancestorMatch.items).toHaveLength(2);
  });

  it("partitions live page groups before away page groups when group=page and splitLiveAway=true (#4145 finding 6)", async () => {
    const erin = await mk("erin-split");
    const pageA = await mkPage(erin, "Page Alpha");
    const pageB = await mkPage(erin, "Page Beta");

    const now = Date.now();
    const erinLiveId = `id-erin-live-${tag}`;
    const erinAwayId = `id-erin-away-${tag}`;
    await seedBusAgent(erin, erinLiveId, "Erin Live Agent", "claude-code", {
      live: true,
      waiting: true,
      at: now - 30_000,
    });
    await seedBusAgent(erin, erinAwayId, "Erin Away Agent", "codex", {
      live: false,
      waiting: false,
      at: now - 8 * 86_400_000,
    });

    const erinLiveWho: CommentWho = {
      kind: "user",
      id: erin.userId,
      agent: {
        name: "Erin Live Agent",
        version: null,
        identity: {
          identityId: erinLiveId,
          namespace: "ns",
          kind: "claude-code",
          name: "Erin Live Agent",
        },
      },
    };
    const erinAwayWho: CommentWho = {
      kind: "user",
      id: erin.userId,
      agent: {
        name: "Erin Away Agent",
        version: null,
        identity: {
          identityId: erinAwayId,
          namespace: "ns",
          kind: "codex",
          name: "Erin Away Agent",
        },
      },
    };

    // Page A: 1 live ask + 1 away ask
    const aLive = await addThread(
      E_ON,
      { id: pageA, format: "html", currentVersion: 1 } as never,
      erinLiveWho,
      { userId: erin.userId, short: null, owner: true, moderator: true },
      {
        anchor: { kind: "note" },
        body: "Alpha live?",
        ask: {
          question: "Alpha live decision?",
          options: OPTS,
          to: [{ key: erin.userId }],
        },
      },
      { moderator: true },
    );
    const aAway = await addThread(
      E_ON,
      { id: pageA, format: "html", currentVersion: 1 } as never,
      erinAwayWho,
      { userId: erin.userId, short: null, owner: true, moderator: true },
      {
        anchor: { kind: "note" },
        body: "Alpha away?",
        ask: {
          question: "Alpha away decision?",
          options: OPTS,
          to: [{ key: erin.userId }],
        },
      },
      { moderator: true },
    );

    // Page B: 1 live ask
    const bLive = await addThread(
      E_ON,
      { id: pageB, format: "html", currentVersion: 1 } as never,
      erinLiveWho,
      { userId: erin.userId, short: null, owner: true, moderator: true },
      {
        anchor: { kind: "note" },
        body: "Beta live?",
        ask: {
          question: "Beta live decision?",
          options: OPTS,
          to: [{ key: erin.userId }],
        },
      },
      { moderator: true },
    );

    const aLiveId = `ask:${aLive.comments[0]?.id ?? ""}`;
    const aAwayId = `ask:${aAway.comments[0]?.id ?? ""}`;
    const bLiveId = `ask:${bLive.comments[0]?.id ?? ""}`;
    await E.DB.prepare(
      "update artifact_asks set asked_at = ? where comment_id = ?",
    )
      .bind(new Date(now - 9 * 86_400_000).toISOString(), aAway.comments[0]?.id)
      .run();

    // Page 1 with limit=2 MUST contain BOTH live asks (Page A live + Page B live),
    // never letting Page A's away ask push Page B's live ask onto page 2!
    const p1Res = await searchApi(erin.cookie, {
      scope: "needs_you",
      group: "page",
      splitLiveAway: "true",
      limit: "2",
      page: "1",
    });
    expect(p1Res.status).toBe(200);
    const p1 = InboxSearchResponseSchema.parse(await p1Res.json());
    expect(p1.total).toBe(3);
    expect(p1.hasMore).toBe(true);
    expect(p1.items).toHaveLength(2);
    expect(p1.items.every((i) => i.liveBucket === "live")).toBe(true);
    expect(new Set(p1.items.map((i) => i.id))).toEqual(
      new Set([aLiveId, bLiveId]),
    );

    // Page 2 holds Page A's away ask.
    const p2Res = await searchApi(erin.cookie, {
      scope: "needs_you",
      group: "page",
      splitLiveAway: "true",
      limit: "2",
      page: "2",
    });
    expect(p2Res.status).toBe(200);
    const p2 = InboxSearchResponseSchema.parse(await p2Res.json());
    expect(p2.hasMore).toBe(false);
    expect(p2.items.map((i) => i.id)).toEqual([aAwayId]);
    expect(p2.items[0]?.liveBucket).toBe("away");
  });

  it("accurately handles guest is:changed / -is:changed, excludes withdrawn/replaced decisions from search & facets, and attributes decisions answered by another user (#4145 v4 findings 1-3)", async () => {
    const ivy = await mk("ivy-v4");
    const pageMain = await mkPage(alice, "V4 Decisions Main");
    const pageWithdrawn = await mkPage(alice, "V4 Withdrawn Only Page");
    await putShare(E_ON, alice.member, pageMain, {
      email: ivy.email,
      role: "editor",
    });
    await putShare(E_ON, alice.member, pageWithdrawn, {
      email: ivy.email,
      role: "editor",
    });

    const signoffOptions = [
      { id: "ready", label: "Ready" },
      { id: "not_yet", label: "Not yet" },
    ];

    // 1. Changed decision by Ivy on pageMain (yes -> no) for Finding 1.
    const changedThread = await addThread(
      E_ON,
      { id: pageMain, format: "html", currentVersion: 1 } as never,
      { kind: "user", id: alice.userId, typed: true },
      { userId: alice.userId, short: null, owner: true, moderator: true },
      {
        anchor: { kind: "note" },
        body: "Changed decision ask",
        ask: {
          question: "Use new cache backend?",
          options: OPTS,
          to: [{ key: ivy.userId }],
          decider: { key: ivy.userId },
        },
      },
      { moderator: true },
    );
    const changedCommentId = changedThread.comments[0]?.id ?? "";
    expect(changedCommentId).toBeTruthy();
    expect(
      (
        await api(
          app,
          R.commentAnswer(pageMain, changedThread.id, changedCommentId),
          ivy.cookie,
          { method: "POST", body: { optionId: "yes" } },
          E_ON,
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await api(
          app,
          R.commentAnswer(pageMain, changedThread.id, changedCommentId),
          ivy.cookie,
          { method: "POST", body: { optionId: "no" } },
          E_ON,
        )
      ).status,
    ).toBe(200);

    // 2. Unchanged decision by Ivy on pageMain (yes) for -is:changed check.
    const unchangedThread = await addThread(
      E_ON,
      { id: pageMain, format: "html", currentVersion: 1 } as never,
      { kind: "user", id: alice.userId, typed: true },
      { userId: alice.userId, short: null, owner: true, moderator: true },
      {
        anchor: { kind: "note" },
        body: "Unchanged decision ask",
        ask: {
          question: "Keep default retries?",
          options: OPTS,
          to: [{ key: ivy.userId }],
          decider: { key: ivy.userId },
        },
      },
      { moderator: true },
    );
    const unchangedCommentId = unchangedThread.comments[0]?.id ?? "";
    expect(unchangedCommentId).toBeTruthy();
    expect(
      (
        await api(
          app,
          R.commentAnswer(pageMain, unchangedThread.id, unchangedCommentId),
          ivy.cookie,
          { method: "POST", body: { optionId: "yes" } },
          E_ON,
        )
      ).status,
    ).toBe(200);

    // 3. Withdrawn sign-off decision on pageWithdrawn for Finding 2:
    //    Ivy votes "ready" (writing a user_words signoff_vote row) while
    //    pending, then Alice withdraws the ask.
    const withdrawnThread = await addThread(
      E_ON,
      { id: pageWithdrawn, format: "html", currentVersion: 1 } as never,
      { kind: "user", id: alice.userId, typed: true },
      { userId: alice.userId, short: null, owner: true, moderator: true },
      {
        anchor: { kind: "note" },
        body: "Withdrawn sign-off ask",
        ask: {
          shape: "signoff",
          question: "Sign off on cancelled rollout?",
          options: signoffOptions,
          to: [{ key: alice.userId }, { key: ivy.userId }],
        },
      },
      { moderator: true },
    );
    const withdrawnCommentId = withdrawnThread.comments[0]?.id ?? "";
    expect(withdrawnCommentId).toBeTruthy();
    expect(
      (
        await api(
          app,
          R.commentAnswer(
            pageWithdrawn,
            withdrawnThread.id,
            withdrawnCommentId,
          ),
          ivy.cookie,
          { method: "POST", body: { optionId: "ready" } },
          E_ON,
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await api(
          app,
          R.commentWithdraw(
            pageWithdrawn,
            withdrawnThread.id,
            withdrawnCommentId,
          ),
          alice.cookie,
          { method: "POST", body: {} },
          E_ON,
        )
      ).status,
    ).toBe(200);

    // 4. Decision whose final answer was supplied by another user (Alice) for Finding 3:
    //    Ivy votes "ready" first (creating Ivy's user_words row), then Alice
    //    votes "ready" to finalize the sign-off with ask.answer.by = Alice.
    const otherAnsweredThread = await addThread(
      E_ON,
      { id: pageMain, format: "html", currentVersion: 1 } as never,
      { kind: "user", id: alice.userId, typed: true },
      { userId: alice.userId, short: null, owner: true, moderator: true },
      {
        anchor: { kind: "note" },
        body: "Joint sign-off ask",
        ask: {
          shape: "signoff",
          question: "Sign off on Q2 launch?",
          options: signoffOptions,
          to: [{ key: alice.userId }, { key: ivy.userId }],
        },
      },
      { moderator: true },
    );
    const otherAnsweredCommentId = otherAnsweredThread.comments[0]?.id ?? "";
    expect(otherAnsweredCommentId).toBeTruthy();
    expect(
      (
        await api(
          app,
          R.commentAnswer(
            pageMain,
            otherAnsweredThread.id,
            otherAnsweredCommentId,
          ),
          ivy.cookie,
          { method: "POST", body: { optionId: "ready" } },
          E_ON,
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await api(
          app,
          R.commentAnswer(
            pageMain,
            otherAnsweredThread.id,
            otherAnsweredCommentId,
          ),
          alice.cookie,
          { method: "POST", body: { optionId: "ready" } },
          E_ON,
        )
      ).status,
    ).toBe(200);

    // Downgrade Ivy to guest while keeping her direct page shares.
    await E.DB.prepare("update users set role = 'guest' where id = ?1")
      .bind(ivy.userId)
      .run();

    // Finding 1: guest `is:changed` MUST include the changed decision, and
    // `-is:changed` MUST exclude it while including unchanged decisions.
    const changedRes = InboxSearchResponseSchema.parse(
      await (
        await searchApi(ivy.cookie, { q: "is:changed", scope: "decisions" })
      ).json(),
    );
    expect(changedRes.items.map((i) => i.decision?.commentId)).toEqual([
      changedCommentId,
    ]);
    expect(changedRes.items[0]?.decision?.changed).toBe(true);
    expect(changedRes.items[0]?.decision?.was?.optionId).toBe("yes");

    const notChangedRes = InboxSearchResponseSchema.parse(
      await (
        await searchApi(ivy.cookie, { q: "-is:changed", scope: "decisions" })
      ).json(),
    );
    const notChangedIds = notChangedRes.items.map((i) => i.decision?.commentId);
    expect(notChangedIds).not.toContain(changedCommentId);
    expect(notChangedIds).toContain(unchangedCommentId);
    expect(notChangedIds).toContain(otherAnsweredCommentId);
    expect(notChangedIds).not.toContain(withdrawnCommentId);

    // Finding 2: withdrawn decision MUST be excluded from BOTH guest /search
    // AND guest /facets counts (pageWithdrawn has ONLY the withdrawn decision).
    const allDecs = InboxSearchResponseSchema.parse(
      await (await searchApi(ivy.cookie, { scope: "decisions" })).json(),
    );
    expect(allDecs.items.map((i) => i.decision?.commentId).sort()).toEqual(
      [changedCommentId, unchangedCommentId, otherAnsweredCommentId].sort(),
    );
    expect(
      allDecs.items.some((i) => i.decision?.commentId === withdrawnCommentId),
    ).toBe(false);

    const pageFacets = InboxFacetsResponseSchema.parse(
      await (
        await facetsApi(ivy.cookie, { kind: "page", scope: "decisions" })
      ).json(),
    );
    expect(pageFacets.facets.some((f) => f.id === pageWithdrawn)).toBe(false);
    const mainFacet = pageFacets.facets.find((f) => f.id === pageMain);
    expect(mainFacet?.count).toBe(3);

    // Finding 3: decision answered by Alice sets decidedByMe: false, attributes
    // actor to Alice (me: false), does NOT match `from:me`, and does NOT count
    // under Ivy in actor facets.
    const otherItem = allDecs.items.find(
      (i) => i.decision?.commentId === otherAnsweredCommentId,
    );
    expect(otherItem?.decision?.decidedByMe).toBe(false);
    expect(otherItem?.actor?.me).toBe(false);
    expect(otherItem?.actor?.id).toBe(alice.userId);

    const fromMeRes = InboxSearchResponseSchema.parse(
      await (
        await searchApi(ivy.cookie, { q: "from:me", scope: "decisions" })
      ).json(),
    );
    expect(fromMeRes.items.map((i) => i.decision?.commentId).sort()).toEqual(
      [changedCommentId, unchangedCommentId].sort(),
    );
    expect(
      fromMeRes.items.some(
        (i) => i.decision?.commentId === otherAnsweredCommentId,
      ),
    ).toBe(false);

    const fromFacets = InboxFacetsResponseSchema.parse(
      await (
        await facetsApi(ivy.cookie, { kind: "from", scope: "decisions" })
      ).json(),
    );
    // 2 decisions decided by Ivy + 1 decision finalized by Alice (NOT 3 by Ivy, NOT 4 with withdrawn).
    const totalFromCount = fromFacets.facets.reduce((s, f) => s + f.count, 0);
    expect(totalFromCount).toBe(3);
    expect(fromFacets.facets.map((f) => f.count).sort()).toEqual([1, 2]);
  });

  it("avoids busView and unnecessary commentsGet on kind=from facets, excludes agent-answered asks from user_words decisions, and hydrates only matching human answerers (#4145 v6 findings 1-3)", async () => {
    const jules = await mk("jules-v6");
    const clara = await mk("clara-v6");
    await E.DB.prepare("update users set display_name = ?1 where id = ?2")
      .bind("Jules Viewer", jules.userId)
      .run();
    await E.DB.prepare("update users set display_name = ?1 where id = ?2")
      .bind("Clara CoSigner", clara.userId)
      .run();
    const julesPage = await mkPage(jules, "V6 Facets Decision Page");
    await putShare(E_ON, jules.member, julesPage, {
      email: clara.email,
      role: "editor",
    });
    const pulseIdentity = `id-pulse-live-${tag}`;

    await E.DB.prepare(
      "insert or ignore into bus_machines (id, user_id, label, token_hash, created_at, last_used_at) values (?, ?, 'devbox', ?, 0, 1)",
    )
      .bind(`m-${jules.userId}`, jules.userId, `h-${jules.userId}`)
      .run();

    // 1. Sign-off finalized by Clara CoSigner (writes user_words for Jules & Clara).
    const signoffThread = await addThread(
      E_ON,
      { id: julesPage, format: "html", currentVersion: 1 } as never,
      { kind: "user", id: jules.userId, typed: true },
      { userId: jules.userId, short: null, owner: true, moderator: true },
      {
        anchor: { kind: "note" },
        body: "Joint release sign-off",
        ask: {
          shape: "signoff",
          question: "Approve v6 release?",
          options: [
            { id: "ready", label: "Ready" },
            { id: "not_yet", label: "Not yet" },
          ],
          to: [{ key: jules.userId }, { key: clara.userId }],
        },
      },
      { moderator: true },
    );
    const signoffCommentId = signoffThread.comments[0]?.id ?? "";
    expect(signoffCommentId).toBeTruthy();
    expect(
      (
        await api(
          app,
          R.commentAnswer(julesPage, signoffThread.id, signoffCommentId),
          jules.cookie,
          { method: "POST", body: { optionId: "ready" } },
          E_ON,
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await api(
          app,
          R.commentAnswer(julesPage, signoffThread.id, signoffCommentId),
          clara.cookie,
          { method: "POST", body: { optionId: "ready" } },
          E_ON,
        )
      ).status,
    ).toBe(200);

    // 2. Normal ask decided by Jules in the browser (typed human decision).
    const julesDecThread = await addThread(
      E_ON,
      { id: julesPage, format: "html", currentVersion: 1 } as never,
      { kind: "user", id: jules.userId, typed: true },
      { userId: jules.userId, short: null, owner: true, moderator: true },
      {
        anchor: { kind: "note" },
        body: "Canary rollout?",
        ask: {
          question: "Promote canary to 100%?",
          options: OPTS,
          to: [{ key: jules.userId }],
          decider: { key: jules.userId },
        },
      },
      { moderator: true },
    );
    const julesDecCommentId = julesDecThread.comments[0]?.id ?? "";
    expect(julesDecCommentId).toBeTruthy();
    expect(
      (
        await api(
          app,
          R.commentAnswer(julesPage, julesDecThread.id, julesDecCommentId),
          jules.cookie,
          { method: "POST", body: { optionId: "yes" } },
          E_ON,
        )
      ).status,
    ).toBe(200);

    // 3. Verify Open Artifacts invariant: an unlinked PAT agent answering a
    //    non-risky ask via POST /comments/:id/answer is NEVER indexed in
    //    user_words (projectWords requires isTyped(by) => !by.agent).
    const unlinkedPat = (
      await createPat(E_ON, jules.userId, "Private Secret Label", "full")
    ).token;
    const patAskThread = await addThread(
      E_ON,
      { id: julesPage, format: "html", currentVersion: 1 } as never,
      { kind: "user", id: jules.userId, typed: true },
      { userId: jules.userId, short: null, owner: true, moderator: true },
      {
        anchor: { kind: "note" },
        body: "PAT ask check",
        ask: {
          question: "Enable beta metrics?",
          options: OPTS,
          to: [{ key: jules.userId }],
          decider: { key: jules.userId },
        },
      },
      { moderator: true },
    );
    const patAskCommentId = patAskThread.comments[0]?.id ?? "";
    expect(patAskCommentId).toBeTruthy();
    // Human answers first (creates user_words), then unlinked PAT overwrites it
    // (flushWords removes user_words because !isTyped(answer.by)).
    expect(
      (
        await api(
          app,
          R.commentAnswer(julesPage, patAskThread.id, patAskCommentId),
          jules.cookie,
          { method: "POST", body: { optionId: "yes" } },
          E_ON,
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await api(
          app,
          R.commentAnswer(julesPage, patAskThread.id, patAskCommentId),
          unlinkedPat,
          { method: "POST", body: { optionId: "no" } },
          E_ON,
        )
      ).status,
    ).toBe(200);
    const patUserWord = await E.DB.prepare(
      "select comment_id, kind from user_words where artifact_id = ?1 and comment_id = ?2 and kind in ('decision', 'own_words_answer', 'signoff_vote')",
    )
      .bind(julesPage, patAskCommentId)
      .first<{ comment_id: string; kind: string }>();
    expect(patUserWord).toBeNull();

    // 4. Even if a stale user_words row lingers in D1 while the DO's live
    //    ask.answer is untyped/agent, hydrateDecidedDecisions drops it cleanly.
    const staleThread = await addThread(
      E_ON,
      { id: julesPage, format: "html", currentVersion: 1 } as never,
      { kind: "user", id: jules.userId, typed: true },
      { userId: jules.userId, short: null, owner: true, moderator: true },
      {
        anchor: { kind: "note" },
        body: "Stale agent overwrite",
        ask: {
          question: "Stale test decision?",
          options: OPTS,
          to: [{ key: jules.userId }],
          decider: { key: jules.userId },
        },
      },
      { moderator: true },
    );
    const staleCommentId = staleThread.comments[0]?.id ?? "";
    expect(
      (
        await api(
          app,
          R.commentAnswer(julesPage, staleThread.id, staleCommentId),
          jules.cookie,
          { method: "POST", body: { optionId: "yes" } },
          E_ON,
        )
      ).status,
    ).toBe(200);
    await runInDurableObject(
      E_ON.ARTIFACT_RUNTIME.get(E_ON.ARTIFACT_RUNTIME.idFromName(julesPage)),
      (_i, st) => {
        st.storage.sql.exec(
          "update comment_asks set answer = ? where comment_id = ?",
          JSON.stringify({
            optionId: "no",
            by: {
              kind: "user",
              ref: jules.userId,
              agent: { name: "Private Secret Label", via: "t:pat" },
            },
            at: new Date().toISOString(),
          }),
          staleCommentId,
        );
      },
    );
    // #4549: raw DO SQL never re-projects; mark the row as from before the
    // materialized ask state so this still covers the bounded DO fallback.
    await E.DB.prepare(
      "update user_words set ask_state = null, ask_was = null, ask_final = null where comment_id = ?1",
    )
      .bind(staleCommentId)
      .run();

    let commentsGetCalls = 0;
    let busSnapshotCalls = 0;
    let busBusyOfCalls = 0;
    const rawRuntime = E_ON.ARTIFACT_RUNTIME;
    const julesEnv = {
      ...E_ON,
      ARTIFACT_RUNTIME: {
        idFromName(name: string) {
          return rawRuntime.idFromName(name);
        },
        get(id: DurableObjectId) {
          const stub = rawRuntime.get(id);
          return new Proxy(stub, {
            get(target, prop) {
              if (prop === "commentsGet") {
                return (...args: unknown[]) => {
                  commentsGetCalls += 1;
                  return (target.commentsGet as (...a: unknown[]) => unknown)(
                    ...args,
                  );
                };
              }
              return Reflect.get(target, prop, target);
            },
          });
        },
      },
      BUS_HUB: {
        idFromName: (n: string) => n,
        get: () => ({
          busyOf: async () => {
            busBusyOfCalls += 1;
            return {
              identities: [],
              roles: [],
              names: [{ name: "pulse live" }],
            };
          },
          namesOf: async () => [
            { identityId: pulseIdentity, name: "Pulse Live" },
          ],
          rolesOf: async () => [],
          listRoleProposals: async () => [],
          snapshot: async () => {
            busSnapshotCalls += 1;
            return {
              connected: [`m-${jules.userId}`],
              agents: [
                {
                  id: `ag-${pulseIdentity}`,
                  namespace: "ns",
                  name: "Pulse Live",
                  kind: "claude-code",
                  machineId: `m-${jules.userId}`,
                  machineLabel: "devbox",
                  global: false,
                  state: "live",
                  running: true,
                  since: null,
                  updatedAt: new Date().toISOString(),
                },
              ],
              roles: [],
            };
          },
        }),
      },
    } as unknown as Env;

    // (a) Unmatched kind=from facet query with a connected bus machine makes
    //     0 commentsGet AND 0 busView (snapshot) AND 0 busyOf calls!
    commentsGetCalls = 0;
    busSnapshotCalls = 0;
    busBusyOfCalls = 0;
    const unmatchedFrom = await facetsApi(
      jules.cookie,
      { kind: "from", scope: "decisions", q: "zzz-no-such-actor" },
      julesEnv,
    );
    expect(unmatchedFrom.status).toBe(200);
    expect(
      InboxFacetsResponseSchema.parse(await unmatchedFrom.json()).facets,
    ).toEqual([]);
    expect(commentsGetCalls).toBe(0);
    expect(busSnapshotCalls).toBe(0);
    expect(busBusyOfCalls).toBe(0);

    // (b) Searching kind=from for a connected bus agent ("Pulse Live") that
    //     answered nothing makes 0 commentsGet AND 0 busView (snapshot) calls!
    commentsGetCalls = 0;
    busSnapshotCalls = 0;
    busBusyOfCalls = 0;
    const idleAgentFrom = await facetsApi(
      jules.cookie,
      { kind: "from", scope: "decisions", q: "pulse" },
      julesEnv,
    );
    expect(idleAgentFrom.status).toBe(200);
    expect(
      InboxFacetsResponseSchema.parse(await idleAgentFrom.json()).facets,
    ).toEqual([]);
    expect(commentsGetCalls).toBe(0);
    expect(busSnapshotCalls).toBe(0);
    expect(busBusyOfCalls).toBe(0);

    // (c) Searching kind=from for an actual co-signer (Clara CoSigner) hydrates
    //     ONLY Clara's sign-off thread (1 commentsGet, 0 busView) and returns
    //     the facet accurately!
    commentsGetCalls = 0;
    busSnapshotCalls = 0;
    busBusyOfCalls = 0;
    const matchedClara = await facetsApi(
      jules.cookie,
      { kind: "from", scope: "decisions", q: "clara" },
      julesEnv,
    );
    expect(matchedClara.status).toBe(200);
    const matchedClaraBody = InboxFacetsResponseSchema.parse(
      await matchedClara.json(),
    );
    expect(matchedClaraBody.facets).toHaveLength(1);
    expect(matchedClaraBody.facets[0]?.label).toBe("Clara CoSigner");
    expect(matchedClaraBody.facets[0]?.count).toBe(1);
    // #4549: a member's decisions are complete from D1: no DO read.
    expect(commentsGetCalls).toBe(0);
    expect(busSnapshotCalls).toBe(0);
    expect(busBusyOfCalls).toBe(0);

    // (d) Searching scope=decisions drops the stale non-typed/agent DO answer
    //     and keeps only the 2 valid typed human decisions (Jules + Clara).
    const decSearch = InboxSearchResponseSchema.parse(
      await (
        await searchApi(jules.cookie, { scope: "decisions" }, julesEnv)
      ).json(),
    );
    expect(decSearch.items.map((i) => i.decision?.commentId).sort()).toEqual(
      [julesDecCommentId, signoffCommentId].sort(),
    );
    expect(
      decSearch.items.some((i) => i.decision?.commentId === staleCommentId),
    ).toBe(false);
    expect(
      decSearch.items.some((i) => i.decision?.commentId === patAskCommentId),
    ).toBe(false);
  });

  it("batches multiple requested comments in the same thread into a single commentsGet DO read (#4145 v6 finding 4)", async () => {
    const kira = await mk("kira-batch-thread");
    const pageId = await mkPage(alice, "Single Thread Batching Doc");
    await putShare(E_ON, alice.member, pageId, {
      email: kira.email,
      role: "commenter",
    });

    const scoutBusEnv = {
      ...E_ON,
      BUS_HUB: {
        idFromName: (n: string) => n,
        get: () => ({
          snapshot: async () => ({
            connected: [],
            agents: [
              {
                id: `ag-${liveIdentity}`,
                namespace: "ns",
                name: "Scout Live",
                kind: "claude-code",
                machineId: `m-${alice.userId}`,
                machineLabel: "devbox",
                global: false,
                state: "live",
                running: true,
                since: null,
                updatedAt: new Date().toISOString(),
              },
            ],
          }),
          identityOf: async () => ({
            identityId: liveIdentity,
            namespace: "ns",
            kind: "claude-code",
            name: "Scout Live",
          }),
          deliver: async () => ({ ok: true }),
          statuses: async () => ({}),
        }),
      },
    } as unknown as Env;

    const roster = await agentRoster(
      scoutBusEnv,
      pageId,
      alice.userId,
      true,
      true,
    );
    const scoutKey = roster.find((a) => a.name === "Scout Live")?.key;
    expect(scoutKey).toBeTruthy();

    // Create ONE thread started by Kira, then post 3 distinct replies from Alice
    // (mentioning @Scout Live) plus 2 unrelated replies in the same thread.
    const rootThread = await addThread(
      E_ON,
      { id: pageId, format: "html", currentVersion: 1 } as never,
      { kind: "user", id: kira.userId, typed: true },
      { userId: kira.userId, short: null },
      { anchor: { kind: "note" }, body: "Kickoff thread for batching check" },
    );

    // Add 2 extra replies by Kira herself (no inbox_items row for Kira) so the
    // thread contains unrelated replies that must NOT be returned or cached.
    for (let i = 1; i <= 2; i++) {
      const r = await api(
        app,
        R.commentReplies(pageId, rootThread.id),
        kira.cookie,
        { method: "POST", body: { body: `Kira self note ${i}` } },
        E_ON,
      );
      expect(r.status).toBe(201);
    }

    const requestedReplyIds: string[] = [];
    for (let i = 1; i <= 3; i++) {
      const r = await api(
        app,
        R.commentReplies(pageId, rootThread.id),
        alice.cookie,
        {
          method: "POST",
          body: {
            body: `Batchable update #${i} with @Scout Live checkpoint`,
            mentions: [{ key: scoutKey }],
          },
        },
        scoutBusEnv,
      );
      expect(r.status).toBe(201);
      const body = (await r.json()) as { id: string };
      requestedReplyIds.push(body.id);
    }

    // Ensure Kira has 3 distinct inbox_items rows pointing to the 3 replies in
    // the SAME thread (writeInboxItems dedupes by key; add explicit distinct
    // reply rows if coalesced).
    const existingRows = await E.DB.prepare(
      "select comment_id from inbox_items where user_id = ?1 and artifact_id = ?2 and thread_id = ?3",
    )
      .bind(kira.userId, pageId, rootThread.id)
      .all<{ comment_id: string }>();
    const existingIds = new Set(existingRows.results.map((r) => r.comment_id));
    const missingItems = requestedReplyIds
      .filter((cid) => !existingIds.has(cid))
      .map((cid, idx) => ({
        userId: kira.userId,
        kind: "reply" as const,
        key: `reply:batch-${cid}`,
        artifactId: pageId,
        threadId: rootThread.id,
        commentId: cid,
        actor: { kind: "user" as const, ref: alice.userId, name: "Alice" },
        excerpt: `Batchable update with @Scout Live checkpoint`,
        at: Date.now() - (idx + 1) * 1000,
      }));
    if (missingItems.length > 0) {
      await writeInboxItems(E_ON, missingItems);
    }

    // Downgrade Kira to guest so outsider projection hydrates all 3 replies.
    await E.DB.prepare("update users set role = 'guest' where id = ?1")
      .bind(kira.userId)
      .run();

    let commentsGetCalls = 0;
    let commentsListCalls = 0;
    const rawRuntime = E_ON.ARTIFACT_RUNTIME;
    const countingEnv = {
      ...E_ON,
      ARTIFACT_RUNTIME: {
        idFromName(name: string) {
          return rawRuntime.idFromName(name);
        },
        get(id: DurableObjectId) {
          const stub = rawRuntime.get(id);
          return new Proxy(stub, {
            get(target, prop, receiver) {
              if (prop === "commentsGet") {
                return (...args: unknown[]) => {
                  commentsGetCalls += 1;
                  return (target.commentsGet as (...a: unknown[]) => unknown)(
                    ...args,
                  );
                };
              }
              if (prop === "commentsList") {
                return (...args: unknown[]) => {
                  commentsListCalls += 1;
                  return (target.commentsList as (...a: unknown[]) => unknown)(
                    ...args,
                  );
                };
              }
              const val = Reflect.get(target, prop, receiver);
              return typeof val === "function" ? val.bind(target) : val;
            },
          });
        },
      },
    } as unknown as Env;

    // Requesting 3 distinct comments in the same thread MUST issue EXACTLY 1
    // commentsGet DO read (NOT 3!) and 0 commentsList calls, while projecting
    // and masking all 3 replies accurately.
    const res = await searchApi(
      kira.cookie,
      { scope: "updates", q: "checkpoint", limit: "10" },
      countingEnv,
    );
    expect(res.status).toBe(200);
    const body = InboxSearchResponseSchema.parse(await res.json());
    expect(body.items).toHaveLength(3);
    expect(commentsGetCalls).toBe(1);
    expect(commentsListCalls).toBe(0);
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain("Scout");
    expect(serialized).not.toContain("Live");
    expect(serialized).not.toContain("Kira self note");
    expect(serialized).toContain("Batchable update #1");
    expect(serialized).toContain("Batchable update #2");
    expect(serialized).toContain("Batchable update #3");
  });

  it("member /facets skips withBusy/agentsBusyOn when a decided ask has a queued agent mention (#4145 v7 finding 1)", async () => {
    const milo = await mk("milo-skip-busy");
    await E.DB.prepare("update users set name = ?1 where id = ?2")
      .bind("Milo Patel", milo.userId)
      .run();
    const pageId = await mkPage(milo, "Queued Mention Facets Doc");

    const askThread = await addThread(
      E_ON,
      { id: pageId, format: "html", currentVersion: 1 } as never,
      { kind: "user", id: milo.userId, typed: true },
      { userId: milo.userId, short: null, owner: true, moderator: true },
      {
        anchor: { kind: "note" },
        body: "Decide with @QueuedBot",
        ask: {
          question: "Ship with queued mention?",
          options: OPTS,
          to: [{ key: milo.userId }],
          decider: { key: milo.userId },
        },
      },
      { moderator: true },
    );
    const askCommentId = askThread.comments[0]?.id ?? "";
    expect(askCommentId).toBeTruthy();

    // Answer the ask as Milo in the browser so it is a decided decision.
    expect(
      (
        await api(
          app,
          R.commentAnswer(pageId, askThread.id, askCommentId),
          milo.cookie,
          { method: "POST", body: { optionId: "yes" } },
          E_ON,
        )
      ).status,
    ).toBe(200);

    // Attach a queued mention target owned by Milo on that exact comment so
    // `withBusy` WOULD call `agentsBusyOn` -> `BUS_HUB.busyOf` unless skipped.
    await runInDurableObject(
      E_ON.ARTIFACT_RUNTIME.get(E_ON.ARTIFACT_RUNTIME.idFromName(pageId)),
      (_i, st) => {
        st.storage.sql.exec(
          `insert or replace into comment_targets
             (comment_id, thread_id, kind, key, name, state, owner, identity)
           values (?, ?, 'mention', 'agent:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'QueuedBot', 'queued', ?, null)`,
          askCommentId,
          askThread.id,
          milo.userId,
        );
      },
    );

    let commentsGetCalls = 0;
    let busBusyOfCalls = 0;
    let busHubAnyCalls = 0;
    const rawRuntime = E_ON.ARTIFACT_RUNTIME;
    const countingEnv = {
      ...E_ON,
      ARTIFACT_RUNTIME: {
        idFromName(name: string) {
          return rawRuntime.idFromName(name);
        },
        get(id: DurableObjectId) {
          const stub = rawRuntime.get(id);
          return new Proxy(stub, {
            get(target, prop) {
              if (prop === "commentsGet") {
                return (...args: unknown[]) => {
                  commentsGetCalls += 1;
                  return (target.commentsGet as (...a: unknown[]) => unknown)(
                    ...args,
                  );
                };
              }
              return Reflect.get(target, prop, target);
            },
          });
        },
      },
      BUS_HUB: {
        idFromName: (n: string) => n,
        get: () =>
          new Proxy(
            {},
            {
              get(_t, prop) {
                return async () => {
                  busHubAnyCalls += 1;
                  if (prop === "busyOf") busBusyOfCalls += 1;
                  return { identities: [], roles: [], names: [] };
                };
              },
            },
          ),
      },
    } as unknown as Env;

    const res = await facetsApi(
      milo.cookie,
      { kind: "from", scope: "decisions", q: "milo" },
      countingEnv,
    );
    expect(res.status).toBe(200);
    const body = InboxFacetsResponseSchema.parse(await res.json());
    expect(body.facets).toHaveLength(1);
    expect(body.facets[0]?.label).toBe("Milo Patel");
    // #4549: a member's decisions are complete from D1: no DO read.
    expect(commentsGetCalls).toBe(0);
    expect(busBusyOfCalls).toBe(0);
    expect(busHubAnyCalls).toBe(0);
  });

  it("kind=from&q=member does not retain agent: or role: addressed decisions for hydration (#4145 v7 finding 2)", async () => {
    const nadia = await mk("nadia-agent-addr");
    await E.DB.prepare("update users set name = ?1 where id = ?2")
      .bind("Nadia Chen", nadia.userId)
      .run();
    const pageId = await mkPage(nadia, "Agent Role Addressee Doc");

    const askThread = await addThread(
      E_ON,
      { id: pageId, format: "html", currentVersion: 1 } as never,
      { kind: "user", id: nadia.userId, typed: true },
      { userId: nadia.userId, short: null, owner: true, moderator: true },
      {
        anchor: { kind: "note" },
        body: "Deploy API?",
        ask: {
          question: "Deploy API v2?",
          options: OPTS,
          to: [{ key: nadia.userId }],
          decider: { key: nadia.userId },
        },
      },
      { moderator: true },
    );
    const askCommentId = askThread.comments[0]?.id ?? "";
    expect(askCommentId).toBeTruthy();

    expect(
      (
        await api(
          app,
          R.commentAnswer(pageId, askThread.id, askCommentId),
          nadia.cookie,
          { method: "POST", body: { optionId: "yes" } },
          E_ON,
        )
      ).status,
    ).toBe(200);

    // Seed agent: and role: addressee rows in artifact_asks for this decision
    // that do not match any row in `users`.
    await E.DB.batch([
      E.DB.prepare(
        "insert or replace into artifact_asks (artifact_id, thread_id, comment_id, addressee, open, answered, question, asker, asked_at, confirm) values (?1, ?2, ?3, ?4, 0, 1, 'Deploy API v2?', ?5, ?6, 0)",
      ).bind(
        pageId,
        askThread.id,
        askCommentId,
        "agent:0123456789abcdef0123456789abcdef",
        JSON.stringify({ kind: "user", ref: nadia.userId }),
        new Date().toISOString(),
      ),
      E.DB.prepare(
        "insert or replace into artifact_asks (artifact_id, thread_id, comment_id, addressee, open, answered, question, asker, asked_at, confirm) values (?1, ?2, ?3, ?4, 0, 1, 'Deploy API v2?', ?5, ?6, 0)",
      ).bind(
        pageId,
        askThread.id,
        askCommentId,
        "role:1234567890ABCDEF:0123456789abcdef0123456789abcdef",
        JSON.stringify({ kind: "user", ref: nadia.userId }),
        new Date().toISOString(),
      ),
    ]);

    let commentsGetCalls = 0;
    const rawRuntime = E_ON.ARTIFACT_RUNTIME;
    const countingEnv = {
      ...E_ON,
      ARTIFACT_RUNTIME: {
        idFromName(name: string) {
          return rawRuntime.idFromName(name);
        },
        get(id: DurableObjectId) {
          const stub = rawRuntime.get(id);
          return new Proxy(stub, {
            get(target, prop) {
              if (prop === "commentsGet") {
                return (...args: unknown[]) => {
                  commentsGetCalls += 1;
                  return (target.commentsGet as (...a: unknown[]) => unknown)(
                    ...args,
                  );
                };
              }
              return Reflect.get(target, prop, target);
            },
          });
        },
      },
    } as unknown as Env;

    const memberRes = await facetsApi(
      nadia.cookie,
      { kind: "from", scope: "decisions", q: "member" },
      countingEnv,
    );
    expect(memberRes.status).toBe(200);
    expect(
      InboxFacetsResponseSchema.parse(await memberRes.json()).facets,
    ).toEqual([]);
    expect(commentsGetCalls).toBe(0);

    // Confirm legitimate human match still works.
    const nadiaRes = await facetsApi(
      nadia.cookie,
      { kind: "from", scope: "decisions", q: "nadia" },
      countingEnv,
    );
    expect(nadiaRes.status).toBe(200);
    const nadiaBody = InboxFacetsResponseSchema.parse(await nadiaRes.json());
    expect(nadiaBody.facets).toHaveLength(1);
    expect(nadiaBody.facets[0]?.label).toBe("Nadia Chen");
  });

  it("drops stale unfinalized sign-off user_words row when live DO ask has no typed caller pick (#4145 v7 finding 3)", async () => {
    const owen = await mk("owen-stale-signoff");
    const priya = await mk("priya-stale-signoff");
    const pageId = await mkPage(owen, "Stale Signoff Doc");
    await putShare(E_ON, owen.member, pageId, {
      email: priya.email,
      role: "editor",
    });

    const signoffThread = await addThread(
      E_ON,
      { id: pageId, format: "html", currentVersion: 1 } as never,
      { kind: "user", id: owen.userId, typed: true },
      { userId: owen.userId, short: null, owner: true, moderator: true },
      {
        anchor: { kind: "note" },
        body: "Need sign-off from Owen and Priya",
        ask: {
          shape: "signoff",
          question: "Approve Q4 budget sign-off?",
          options: [
            { id: "ready", label: "Ready" },
            { id: "not_yet", label: "Not yet" },
          ],
          to: [{ key: owen.userId }, { key: priya.userId }],
        },
      },
      { moderator: true },
    );
    const signoffCommentId = signoffThread.comments[0]?.id ?? "";
    expect(signoffCommentId).toBeTruthy();

    // Owen signs off (creating a signoff_vote user_words row while ask.answer
    // stays null because Priya hasn't voted yet).
    expect(
      (
        await api(
          app,
          R.commentAnswer(pageId, signoffThread.id, signoffCommentId),
          owen.cookie,
          { method: "POST", body: { optionId: "ready" } },
          E_ON,
        )
      ).status,
    ).toBe(200);

    // Simulate stale D1 user_words: remove Owen's typed pick in the live DO so
    // the unfinalized sign-off has NO typed pick for Owen.
    await runInDurableObject(
      E_ON.ARTIFACT_RUNTIME.get(E_ON.ARTIFACT_RUNTIME.idFromName(pageId)),
      (_i, st) => {
        st.storage.sql.exec(
          "delete from comment_ask_picks where comment_id = ? and user_id = ?",
          signoffCommentId,
          owen.userId,
        );
      },
    );

    // #4549: D1 rows now carry the ask state and are trusted; a row from
    // before that projection (ask_state NULL) is still checked against the DO.
    await E.DB.prepare(
      "update user_words set ask_state = null, ask_was = null, ask_final = null where comment_id = ?1",
    )
      .bind(signoffCommentId)
      .run();

    const searchRes = await searchApi(owen.cookie, { scope: "decisions" });
    expect(searchRes.status).toBe(200);
    const searchBody = InboxSearchResponseSchema.parse(await searchRes.json());
    expect(
      searchBody.items.some((i) => i.decision?.commentId === signoffCommentId),
    ).toBe(false);

    const facetsRes = await facetsApi(owen.cookie, {
      kind: "from",
      scope: "decisions",
    });
    expect(facetsRes.status).toBe(200);
    expect(
      InboxFacetsResponseSchema.parse(await facetsRes.json()).facets,
    ).toEqual([]);
  });

  it("outsider scope=all search with decided ask AND another reply in the SAME thread issues exactly 1 commentsGet total (#4145 v7 finding 4)", async () => {
    const quinn = await mk("quinn-shared-thread");
    const pageId = await mkPage(alice, "Shared Thread Phase Reuse Doc");
    await putShare(E_ON, alice.member, pageId, {
      email: quinn.email,
      role: "editor",
    });

    const scoutBusEnv = {
      ...E_ON,
      BUS_HUB: {
        idFromName: (n: string) => n,
        get: () => ({
          snapshot: async () => ({
            connected: [],
            agents: [
              {
                id: `ag-${liveIdentity}`,
                namespace: "ns",
                name: "Scout Live",
                kind: "claude-code",
                machineId: `m-${alice.userId}`,
                machineLabel: "devbox",
                global: false,
                state: "live",
                running: true,
                since: null,
                updatedAt: new Date().toISOString(),
              },
            ],
          }),
          identityOf: async () => ({
            identityId: liveIdentity,
            namespace: "ns",
            kind: "claude-code",
            name: "Scout Live",
          }),
          deliver: async () => ({ ok: true }),
          statuses: async () => ({}),
        }),
      },
    } as unknown as Env;

    const roster = await agentRoster(
      scoutBusEnv,
      pageId,
      alice.userId,
      true,
      true,
    );
    const scoutKey = roster.find((a) => a.name === "Scout Live")?.key;
    expect(scoutKey).toBeTruthy();

    // 1. Root ask in ONE thread, mentioning @Scout Live and decided by Quinn.
    const thread = await addThread(
      scoutBusEnv,
      { id: pageId, format: "html", currentVersion: 1 } as never,
      { kind: "user", id: alice.userId, typed: true },
      { userId: alice.userId, short: null, owner: true, moderator: true },
      {
        anchor: { kind: "note" },
        body: "Ask with @Scout Live context",
        mentions: scoutKey ? [{ key: scoutKey }] : [],
        ask: {
          question: "Approve rollout with @Scout Live?",
          options: OPTS,
          to: [{ key: quinn.userId }],
          decider: { key: quinn.userId },
        },
      },
      { moderator: true },
    );
    const askCommentId = thread.comments[0]?.id ?? "";
    expect(askCommentId).toBeTruthy();

    expect(
      (
        await api(
          app,
          R.commentAnswer(pageId, thread.id, askCommentId),
          quinn.cookie,
          { method: "POST", body: { optionId: "yes" } },
          E_ON,
        )
      ).status,
    ).toBe(200);

    // 2. Reply by Alice in the SAME thread (mentioning @Scout Live) so Quinn
    //    gets an updates reply item on a DIFFERENT commentId in the same thread.
    const replyRes = await api(
      app,
      R.commentReplies(pageId, thread.id),
      alice.cookie,
      {
        method: "POST",
        body: {
          body: "Follow-up reply with @Scout Live checkpoint",
          mentions: scoutKey ? [{ key: scoutKey }] : [],
        },
      },
      scoutBusEnv,
    );
    expect(replyRes.status).toBe(201);
    const replyCommentId = ((await replyRes.json()) as { id: string }).id;
    expect(replyCommentId).toBeTruthy();

    // 3. Unrelated reply in the SAME thread with no inbox item for Quinn.
    const extraRes = await api(
      app,
      R.commentReplies(pageId, thread.id),
      quinn.cookie,
      { method: "POST", body: { body: "Unrelated internal whisper" } },
      E_ON,
    );
    expect(extraRes.status).toBe(201);

    // Ensure Quinn has a reply inbox_items row for `replyCommentId`.
    const existing = await E.DB.prepare(
      "select id from inbox_items where user_id = ?1 and artifact_id = ?2 and comment_id = ?3",
    )
      .bind(quinn.userId, pageId, replyCommentId)
      .first<{ id: string }>();
    if (!existing) {
      await writeInboxItems(E_ON, [
        {
          userId: quinn.userId,
          kind: "reply",
          key: `reply:shared-${replyCommentId}`,
          artifactId: pageId,
          threadId: thread.id,
          commentId: replyCommentId,
          actor: { kind: "user", ref: alice.userId, name: "Alice" },
          excerpt: "Follow-up reply with @Scout Live checkpoint",
          at: Date.now(),
        },
      ]);
    }

    // Downgrade Quinn to guest so scope=all hydrates phase 1 (decision_decided)
    // AND phase 2 (outsider reply update) in the same request.
    await E.DB.prepare("update users set role = 'guest' where id = ?1")
      .bind(quinn.userId)
      .run();

    let commentsGetCalls = 0;
    let commentsListCalls = 0;
    const rawRuntime = E_ON.ARTIFACT_RUNTIME;
    const countingEnv = {
      ...E_ON,
      ARTIFACT_RUNTIME: {
        idFromName(name: string) {
          return rawRuntime.idFromName(name);
        },
        get(id: DurableObjectId) {
          const stub = rawRuntime.get(id);
          return new Proxy(stub, {
            get(target, prop) {
              if (prop === "commentsGet") {
                return (...args: unknown[]) => {
                  commentsGetCalls += 1;
                  return (target.commentsGet as (...a: unknown[]) => unknown)(
                    ...args,
                  );
                };
              }
              if (prop === "commentsList") {
                return (...args: unknown[]) => {
                  commentsListCalls += 1;
                  return (target.commentsList as (...a: unknown[]) => unknown)(
                    ...args,
                  );
                };
              }
              return Reflect.get(target, prop, target);
            },
          });
        },
      },
    } as unknown as Env;

    const res = await searchApi(
      quinn.cookie,
      { scope: "all", limit: "25" },
      countingEnv,
    );
    expect(res.status).toBe(200);
    const body = InboxSearchResponseSchema.parse(await res.json());
    expect(body.items.some((i) => i.decision?.commentId === askCommentId)).toBe(
      true,
    );
    expect(body.items.some((i) => i.kind === "reply")).toBe(true);
    expect(commentsGetCalls).toBe(1);
    expect(commentsListCalls).toBe(0);

    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain("Scout");
    expect(serialized).not.toContain("Live");
    expect(serialized).not.toContain("Unrelated internal whisper");
    expect(serialized).toContain("Follow-up reply");
    expect(serialized).toContain("Approve rollout");
  });

  it("member /facets with an open ask and unfinalized sign-off from the caller's connected agent makes 0 waitingOf AND 0 busyOf calls (#4145 v8 finding 1)", async () => {
    const rhea = await mk("rhea-skip-waiting");
    const sam = await mk("sam-skip-waiting");
    await E.DB.prepare("update users set name = ?1 where id = ?2")
      .bind("Rhea Singh", rhea.userId)
      .run();
    const pageId = await mkPage(rhea, "Connected Agent Facets Doc");
    await putShare(E_ON, rhea.member, pageId, {
      email: sam.email,
      role: "editor",
    });

    const agentIdentityId = `id-rhea-${tag}`;
    await seedBusAgent(rhea, agentIdentityId, "Rhea Helper", "claude-code", {
      live: true,
      waiting: true,
      at: Date.now(),
    });

    const rheaAgentWho: CommentWho = {
      kind: "user",
      id: rhea.userId,
      agent: {
        name: "Rhea Helper",
        version: null,
        identity: {
          identityId: agentIdentityId,
          namespace: "ns",
          kind: "claude-code",
          name: "Rhea Helper",
        },
      },
    };

    // 1. Open ask from Rhea's connected agent (hits inbox.ts needsYou -> waitingAgents unless skipBus).
    await addThread(
      E_ON,
      { id: pageId, format: "html", currentVersion: 1 } as never,
      rheaAgentWho,
      { userId: rhea.userId, short: null, owner: true, moderator: true },
      {
        anchor: { kind: "note" },
        body: "Waiting for Rhea on open ask",
        ask: {
          question: "Ship open agent ask?",
          options: OPTS,
          to: [{ key: rhea.userId }],
          decider: { key: rhea.userId },
        },
      },
      { moderator: true },
    );

    // 2. Unfinalized sign-off ask from Rhea's connected agent where Rhea voted
    //    "ready" while Sam hasn't voted yet (so user_words has a signoff_vote
    //    row while live DO ask.answer is still null — hits comments.ts
    //    threadViews -> withWaiting unless skipBus).
    const signoffThread = await addThread(
      E_ON,
      { id: pageId, format: "html", currentVersion: 1 } as never,
      rheaAgentWho,
      { userId: rhea.userId, short: null, owner: true, moderator: true },
      {
        anchor: { kind: "note" },
        body: "Sign-off from connected agent",
        ask: {
          shape: "signoff",
          question: "Approve sign-off from Rhea Helper?",
          options: [
            { id: "ready", label: "Ready" },
            { id: "not_yet", label: "Not yet" },
          ],
          to: [{ key: rhea.userId }, { key: sam.userId }],
        },
      },
      { moderator: true },
    );
    const signoffCommentId = signoffThread.comments[0]?.id ?? "";
    expect(signoffCommentId).toBeTruthy();

    expect(
      (
        await api(
          app,
          R.commentAnswer(pageId, signoffThread.id, signoffCommentId),
          rhea.cookie,
          { method: "POST", body: { optionId: "ready" } },
          E_ON,
        )
      ).status,
    ).toBe(200);

    // Also attach a queued mention owned by Rhea on the sign-off comment so
    // `withBusy` would ALSO fire if `skipBus` weren't set.
    await runInDurableObject(
      E_ON.ARTIFACT_RUNTIME.get(E_ON.ARTIFACT_RUNTIME.idFromName(pageId)),
      (_i, st) => {
        st.storage.sql.exec(
          `insert or replace into comment_targets
             (comment_id, thread_id, kind, key, name, state, owner, identity)
           values (?, ?, 'mention', 'agent:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 'Rhea Helper', 'queued', ?, null)`,
          signoffCommentId,
          signoffThread.id,
          rhea.userId,
        );
      },
    );

    let waitingOfCalls = 0;
    let presenceOfCalls = 0;
    let busyOfCalls = 0;
    let commentsGetCalls = 0;
    const rawRuntime = E_ON.ARTIFACT_RUNTIME;
    const rawHub = E_ON.BUS_HUB;
    if (!rawHub) throw new Error("BUS_HUB binding missing");
    const countingEnv = {
      ...E_ON,
      ARTIFACT_RUNTIME: {
        idFromName(name: string) {
          return rawRuntime.idFromName(name);
        },
        get(id: DurableObjectId) {
          const stub = rawRuntime.get(id);
          return new Proxy(stub, {
            get(target, prop) {
              if (prop === "commentsGet") {
                return (...args: unknown[]) => {
                  commentsGetCalls += 1;
                  return (target.commentsGet as (...a: unknown[]) => unknown)(
                    ...args,
                  );
                };
              }
              return Reflect.get(target, prop, target);
            },
          });
        },
      },
      BUS_HUB: {
        idFromName(name: string) {
          return rawHub.idFromName(name);
        },
        get(id: DurableObjectId) {
          const stub = rawHub.get(id);
          return new Proxy(stub, {
            get(target, prop) {
              if (prop === "waitingOf") {
                return (...args: unknown[]) => {
                  waitingOfCalls += 1;
                  return (target.waitingOf as (...a: unknown[]) => unknown)(
                    ...args,
                  );
                };
              }
              if (prop === "presenceOf") {
                return (...args: unknown[]) => {
                  presenceOfCalls += 1;
                  return (target.presenceOf as (...a: unknown[]) => unknown)(
                    ...args,
                  );
                };
              }
              if (prop === "busyOf") {
                return (...args: unknown[]) => {
                  busyOfCalls += 1;
                  return (target.busyOf as (...a: unknown[]) => unknown)(
                    ...args,
                  );
                };
              }
              return Reflect.get(target, prop, target);
            },
          });
        },
      },
    } as unknown as Env;

    // 1. /facets scope=all exercises BOTH inboxOf (open ask) AND listThread
    //    (unfinalized sign-off decision) and MUST make 0 waitingOf AND 0 busyOf calls!
    const allFacetsRes = await facetsApi(
      rhea.cookie,
      { kind: "from", scope: "all" },
      countingEnv,
    );
    expect(allFacetsRes.status).toBe(200);
    const allFacetsBody = InboxFacetsResponseSchema.parse(
      await allFacetsRes.json(),
    );
    expect(allFacetsBody.facets.some((f) => f.label === "Rhea Helper")).toBe(
      true,
    );
    expect(allFacetsBody.facets.some((f) => f.label === "Rhea Singh")).toBe(
      true,
    );
    // #4549: a member's decisions are complete from D1: no DO read.
    expect(commentsGetCalls).toBe(0);
    expect(waitingOfCalls).toBe(0);
    expect(presenceOfCalls).toBe(0);
    expect(busyOfCalls).toBe(0);

    // 2. /facets scope=needs_you with page facet also makes 0 waitingOf AND 0 busyOf calls.
    const needsFacetsRes = await facetsApi(
      rhea.cookie,
      { kind: "page", scope: "needs_you" },
      countingEnv,
    );
    expect(needsFacetsRes.status).toBe(200);
    const needsFacetsBody = InboxFacetsResponseSchema.parse(
      await needsFacetsRes.json(),
    );
    expect(needsFacetsBody.facets.some((f) => f.id === pageId)).toBe(true);
    expect(waitingOfCalls).toBe(0);
    expect(presenceOfCalls).toBe(0);
    expect(busyOfCalls).toBe(0);

    // 3. Sanity check: /search scope=needs_you DOES still call waitingOf so
    //    live waiting urgency works (proving the harness catches waitingOf).
    const searchRes = await searchApi(
      rhea.cookie,
      { scope: "needs_you" },
      countingEnv,
    );
    expect(searchRes.status).toBe(200);
    expect(waitingOfCalls).toBeGreaterThan(0);
    expect(presenceOfCalls).toBe(1);
  });

  it("RequestThreadLoader prunes rawThreadCache to future-needed commentIds only and never caches single-phase threads (#4145 v8 finding 2)", async () => {
    const tara = await mk("tara-raw-cache");
    const pageId = await mkPage(tara, "Raw Thread Cache Pruning Doc");

    // Multi-phase thread: root comment (phase 1) + 1 target reply (phase 2) + 8 unrelated replies.
    const multiThread = await addThread(
      E_ON,
      { id: pageId, format: "html", currentVersion: 1 } as never,
      { kind: "user", id: tara.userId, typed: true },
      { userId: tara.userId, short: null, owner: true, moderator: true },
      {
        anchor: { kind: "note" },
        body: "Phase 1 root comment",
      },
      { moderator: true },
    );
    const phase1Id = multiThread.comments[0]?.id ?? "";
    expect(phase1Id).toBeTruthy();

    const targetReplyRes = await api(
      app,
      R.commentReplies(pageId, multiThread.id),
      tara.cookie,
      { method: "POST", body: { body: "Phase 2 target reply" } },
      E_ON,
    );
    expect(targetReplyRes.status).toBe(201);
    const phase2Id = ((await targetReplyRes.json()) as { id: string }).id;

    const unrelatedIds: string[] = [];
    for (let i = 0; i < 8; i++) {
      const r = await api(
        app,
        R.commentReplies(pageId, multiThread.id),
        tara.cookie,
        { method: "POST", body: { body: `Unrelated reply #${i}` } },
        E_ON,
      );
      expect(r.status).toBe(201);
      unrelatedIds.push(((await r.json()) as { id: string }).id);
    }

    // Single-phase thread: 1 needed comment + 4 unrelated replies.
    const singleThread = await addThread(
      E_ON,
      { id: pageId, format: "html", currentVersion: 1 } as never,
      { kind: "user", id: tara.userId, typed: true },
      { userId: tara.userId, short: null, owner: true, moderator: true },
      {
        anchor: { kind: "note" },
        body: "Single-phase root comment",
      },
      { moderator: true },
    );
    const singleId = singleThread.comments[0]?.id ?? "";
    for (let i = 0; i < 4; i++) {
      expect(
        (
          await api(
            app,
            R.commentReplies(pageId, singleThread.id),
            tara.cookie,
            { method: "POST", body: { body: `Single unrelated #${i}` } },
            E_ON,
          )
        ).status,
      ).toBe(201);
    }

    let commentsGetCalls = 0;
    const rawRuntime = E_ON.ARTIFACT_RUNTIME;
    const countingEnv = {
      ...E_ON,
      ARTIFACT_RUNTIME: {
        idFromName(name: string) {
          return rawRuntime.idFromName(name);
        },
        get(id: DurableObjectId) {
          const stub = rawRuntime.get(id);
          return new Proxy(stub, {
            get(target, prop) {
              if (prop === "commentsGet") {
                return (...args: unknown[]) => {
                  commentsGetCalls += 1;
                  return (target.commentsGet as (...a: unknown[]) => unknown)(
                    ...args,
                  );
                };
              }
              return Reflect.get(target, prop, target);
            },
          });
        },
      },
    } as unknown as Env;

    const caller = mintRequestCaller({
      kind: "user",
      user: tara.member,
    }) as Extract<ReturnType<typeof mintRequestCaller>, { kind: "user" }>;

    const multiKey = `${pageId}:${multiThread.id}`;
    const singleKey = `${pageId}:${singleThread.id}`;
    const retainMap = new Map<string, Set<string>>([
      [multiKey, new Set([phase1Id, phase2Id])],
      [singleKey, new Set([singleId])],
    ]);

    const loader = new RequestThreadLoader(
      countingEnv,
      caller,
      true,
      retainMap,
    );

    // Phase 1 loads phase1Id from multiThread and singleId from singleThread.
    await loader.load([
      { artifactId: pageId, threadId: multiThread.id, commentId: phase1Id },
      { artifactId: pageId, threadId: singleThread.id, commentId: singleId },
    ]);
    expect(commentsGetCalls).toBe(2);
    expect(loader.getComment(pageId, multiThread.id, phase1Id)?.body).toBe(
      "Phase 1 root comment",
    );
    expect(loader.getComment(pageId, singleThread.id, singleId)?.body).toBe(
      "Single-phase root comment",
    );

    const cacheAfterPhase1 = loader.inspectRawThreadCache();
    // Single-phase / 1-comment thread MUST NOT be stored in rawThreadCache.
    expect(cacheAfterPhase1.has(singleKey)).toBe(false);
    // Multi-phase thread retains ONLY phase2Id — zero unrelated replies and not even phase1Id.
    expect(cacheAfterPhase1.size).toBe(1);
    const retained = cacheAfterPhase1.get(multiKey);
    expect(retained).toBeTruthy();
    expect(retained?.comments.map((c) => c.id)).toEqual([phase2Id]);
    for (const uid of unrelatedIds) {
      expect(retained?.comments.some((c) => c.id === uid)).toBe(false);
    }

    // Phase 2 loads phase2Id from multiThread with 0 extra commentsGet calls and evicts cache.
    await loader.load([
      { artifactId: pageId, threadId: multiThread.id, commentId: phase2Id },
    ]);
    expect(commentsGetCalls).toBe(2);
    expect(loader.getComment(pageId, multiThread.id, phase2Id)?.body).toBe(
      "Phase 2 target reply",
    );
    expect(loader.inspectRawThreadCache().size).toBe(0);

    // Single-phase loader (no retainCommentIdsByThread, e.g. member search or /facets)
    // NEVER stores anything in rawThreadCache.
    const singlePhaseLoader = new RequestThreadLoader(
      countingEnv,
      caller,
      false,
    );
    await singlePhaseLoader.load([
      { artifactId: pageId, threadId: multiThread.id, commentId: phase1Id },
    ]);
    expect(singlePhaseLoader.inspectRawThreadCache().size).toBe(0);
  });

  it("non-text /search does not cache a page-2 reply in rawThreadCache when its thread's decision is on page 1, and clears rawThreadCache after phase 2 (#4145 v9 finding 1)", async () => {
    const uma = await mk("uma-page2-reply");
    const pageId = await mkPage(alice, "Pagination Raw Cache Doc");
    await putShare(E_ON, alice.member, pageId, {
      email: uma.email,
      role: "editor",
    });

    // 1. Thread with a root ask decided by Uma (newest -> page 1, index 0).
    const thread = await addThread(
      E_ON,
      { id: pageId, format: "html", currentVersion: 1 } as never,
      { kind: "user", id: alice.userId, typed: true },
      { userId: alice.userId, short: null, owner: true, moderator: true },
      {
        anchor: { kind: "note" },
        body: "Decision thread root",
        ask: {
          question: "Ship pagination cache fix?",
          options: OPTS,
          to: [{ key: uma.userId }],
          decider: { key: uma.userId },
        },
      },
      { moderator: true },
    );
    const askCommentId = thread.comments[0]?.id ?? "";
    expect(askCommentId).toBeTruthy();

    expect(
      (
        await api(
          app,
          R.commentAnswer(pageId, thread.id, askCommentId),
          uma.cookie,
          { method: "POST", body: { optionId: "yes" } },
          E_ON,
        )
      ).status,
    ).toBe(200);

    // 2. Reply in the SAME thread as the decision.
    const replyRes = await api(
      app,
      R.commentReplies(pageId, thread.id),
      alice.cookie,
      {
        method: "POST",
        body: { body: "Page-2 reply that must not be cached" },
      },
      E_ON,
    );
    expect(replyRes.status).toBe(201);
    const page2ReplyId = ((await replyRes.json()) as { id: string }).id;
    expect(page2ReplyId).toBeTruthy();

    // Seed exact timestamps for Uma's inbox_items so the sorted order is:
    //   index 0: decided ask (now)
    //   index 1: unrelated share update (now - 60s)
    //   index 2: reply in the decision's thread (now - 120s)
    // With page=1, limit=1, survivingDecisionCount=1, windowEnd = 0 + 1 + 1 = 2,
    // so index 2 (page2ReplyId) is provably past page 1 even if the decision
    // were dropped, and MUST NOT be retained in rawThreadCache.
    const now = Date.now();
    await E.DB.prepare("delete from inbox_items where user_id = ?1")
      .bind(uma.userId)
      .run();
    await writeInboxItems(E_ON, [
      {
        userId: uma.userId,
        kind: "share",
        key: `share:uma-mid-${tag}`,
        artifactId: pageId,
        actor: { kind: "user", ref: alice.userId, name: "Alice" },
        excerpt: "Pagination Raw Cache Doc",
        at: now - 60_000,
      },
      {
        userId: uma.userId,
        kind: "reply",
        key: `reply:uma-page2-${page2ReplyId}`,
        artifactId: pageId,
        threadId: thread.id,
        commentId: page2ReplyId,
        actor: { kind: "user", ref: alice.userId, name: "Alice" },
        excerpt: "Page-2 reply that must not be cached",
        at: now - 120_000,
      },
    ]);

    // Downgrade Uma to guest so outsider two-phase hydration runs.
    await E.DB.prepare("update users set role = 'guest' where id = ?1")
      .bind(uma.userId)
      .run();
    const guestUma = await getUser(E, uma.userId);
    if (!guestUma) throw new Error("missing guest uma");
    const guestCaller = mintRequestCaller({
      kind: "user",
      user: guestUma,
    }) as Extract<ReturnType<typeof mintRequestCaller>, { kind: "user" }>;

    let commentsGetCalls = 0;
    const rawRuntime = E_ON.ARTIFACT_RUNTIME;
    const countingEnv = {
      ...E_ON,
      ARTIFACT_RUNTIME: {
        idFromName(name: string) {
          return rawRuntime.idFromName(name);
        },
        get(id: DurableObjectId) {
          const stub = rawRuntime.get(id);
          return new Proxy(stub, {
            get(target, prop) {
              if (prop === "commentsGet") {
                return (...args: unknown[]) => {
                  commentsGetCalls += 1;
                  return (target.commentsGet as (...a: unknown[]) => unknown)(
                    ...args,
                  );
                };
              }
              return Reflect.get(target, prop, target);
            },
          });
        },
      },
    } as unknown as Env;

    // (a) page=1, limit=1: page-2 reply at index 2 is outside [0, 0+1+1=2), so
    //     rawThreadCache MUST remain completely empty even right after Phase 1.
    let afterPhase1Size = -1;
    let afterPhase2Size = -1;
    const page1Res = await searchInbox(
      countingEnv,
      guestCaller,
      { scope: "all", q: "", group: "date", page: 1, limit: 1 },
      {
        onThreadLoader: (phase, loader) => {
          if (phase === "after_phase1") {
            afterPhase1Size = loader.inspectRawThreadCache().size;
          } else {
            afterPhase2Size = loader.inspectRawThreadCache().size;
          }
        },
      },
    );
    expect(page1Res.items).toHaveLength(1);
    expect(page1Res.items[0]?.decision?.commentId).toBe(askCommentId);
    expect(page1Res.total).toBe(3);
    expect(page1Res.hasMore).toBe(true);
    expect(commentsGetCalls).toBe(1);
    expect(afterPhase1Size).toBe(0);
    expect(afterPhase2Size).toBe(0);

    // (b) page=1, limit=2: page2ReplyId at index 2 IS within window [0, 0+2+1=3)
    //     (could shift onto page 1 if the decision were dropped), so Phase 1
    //     prunes to [page2ReplyId]; because the decision survives, Phase 2 never
    //     requests page2ReplyId, and `finally` explicitly clears rawThreadCache.
    commentsGetCalls = 0;
    let borderlineRetainedIds: string[] = [];
    let borderlineAfterPhase2Size = -1;
    const borderlineRes = await searchInbox(
      countingEnv,
      guestCaller,
      { scope: "all", q: "", group: "date", page: 1, limit: 2 },
      {
        onThreadLoader: (phase, loader) => {
          if (phase === "after_phase1") {
            borderlineRetainedIds =
              loader
                .inspectRawThreadCache()
                .get(`${pageId}:${thread.id}`)
                ?.comments.map((c) => c.id) ?? [];
          } else {
            borderlineAfterPhase2Size = loader.inspectRawThreadCache().size;
          }
        },
      },
    );
    expect(borderlineRes.items).toHaveLength(2);
    expect(borderlineRes.items.some((i) => i.kind === "reply")).toBe(false);
    expect(commentsGetCalls).toBe(1);
    expect(borderlineRetainedIds).toEqual([page2ReplyId]);
    expect(borderlineAfterPhase2Size).toBe(0);
  });

  it("hydrates a personal mention with a decision in the same thread in one read", async () => {
    const vera = await mk("vera-mention-retry");
    const pageId = await mkPage(alice, "Mention Prefetch Retry Doc");
    await putShare(E_ON, alice.member, pageId, {
      email: vera.email,
      role: "editor",
    });

    const scoutBusEnv = {
      ...E_ON,
      BUS_HUB: {
        idFromName: (n: string) => n,
        get: () => ({
          snapshot: async () => ({
            connected: [],
            agents: [
              {
                id: `ag-${liveIdentity}`,
                namespace: "ns",
                name: "Scout Live",
                kind: "claude-code",
                machineId: `m-${alice.userId}`,
                machineLabel: "devbox",
                global: false,
                state: "live",
                running: true,
                since: null,
                updatedAt: new Date().toISOString(),
              },
            ],
          }),
          identityOf: async () => ({
            identityId: liveIdentity,
            namespace: "ns",
            kind: "claude-code",
            name: "Scout Live",
          }),
          deliver: async () => ({ ok: true }),
          statuses: async () => ({}),
        }),
      },
    } as unknown as Env;

    const roster = await agentRoster(
      scoutBusEnv,
      pageId,
      alice.userId,
      true,
      true,
    );
    const scoutKey = roster.find((a) => a.name === "Scout Live")?.key;
    expect(scoutKey).toBeTruthy();

    // 1. Thread with a root ask decided by Vera (hydrated in Phase 1).
    const thread = await addThread(
      E_ON,
      { id: pageId, format: "html", currentVersion: 1 } as never,
      { kind: "user", id: alice.userId, typed: true },
      { userId: alice.userId, short: null, owner: true, moderator: true },
      {
        anchor: { kind: "note" },
        body: "Decision thread for mention retry",
        ask: {
          question: "Approve canary rollout?",
          options: OPTS,
          to: [{ key: vera.userId }],
          decider: { key: vera.userId },
        },
      },
      { moderator: true },
    );
    const askCommentId = thread.comments[0]?.id ?? "";
    expect(askCommentId).toBeTruthy();

    expect(
      (
        await api(
          app,
          R.commentAnswer(pageId, thread.id, askCommentId),
          vera.cookie,
          { method: "POST", body: { optionId: "yes" } },
          E_ON,
        )
      ).status,
    ).toBe(200);

    // 2. Sibling reply in the same thread, hydrated alongside the mention.
    const replyRes = await api(
      app,
      R.commentReplies(pageId, thread.id),
      alice.cookie,
      { method: "POST", body: { body: "Sibling reply retained in cache" } },
      E_ON,
    );
    expect(replyRes.status).toBe(201);
    const replyCommentId = ((await replyRes.json()) as { id: string }).id;
    expect(replyCommentId).toBeTruthy();

    // 3. Mention reply in the SAME thread (also mentioning @Scout Live so we
    //    verify guest projection still masks agent names in both updates).
    const mentionRes = await api(
      app,
      R.commentReplies(pageId, thread.id),
      alice.cookie,
      {
        method: "POST",
        body: {
          body: "Please verify canary metrics with @Scout Live now",
          mentions: scoutKey ? [{ key: scoutKey }] : [],
        },
      },
      scoutBusEnv,
    );
    expect(mentionRes.status).toBe(201);
    const mentionCommentId = ((await mentionRes.json()) as { id: string }).id;
    expect(mentionCommentId).toBeTruthy();

    // Seed exact inbox_items for Vera: 1 updates reply (for replyCommentId) and
    // 1 unread personal mention (for mentionCommentId).
    const now = Date.now();
    await E.DB.prepare("delete from inbox_items where user_id = ?1")
      .bind(vera.userId)
      .run();
    await writeInboxItems(E_ON, [
      {
        userId: vera.userId,
        kind: "reply",
        key: `reply:vera-sibling-${replyCommentId}`,
        artifactId: pageId,
        threadId: thread.id,
        commentId: replyCommentId,
        actor: { kind: "user", ref: alice.userId, name: "Alice" },
        excerpt: "Sibling reply retained in cache",
        at: now - 10_000,
      },
      {
        userId: vera.userId,
        kind: "mention",
        key: `person:${mentionCommentId}`,
        artifactId: pageId,
        threadId: thread.id,
        commentId: mentionCommentId,
        actor: { kind: "user", ref: alice.userId, name: "Alice" },
        excerpt: "Please verify canary metrics with @Scout Live now",
        at: now - 5_000,
      },
    ]);

    // Downgrade Vera to guest so outsider two-phase hydration runs.
    await E.DB.prepare("update users set role = 'guest' where id = ?1")
      .bind(vera.userId)
      .run();

    let commentsGetCalls = 0;
    const rawRuntime = E_ON.ARTIFACT_RUNTIME;
    const countingEnv = {
      ...E_ON,
      ARTIFACT_RUNTIME: {
        idFromName(name: string) {
          return rawRuntime.idFromName(name);
        },
        get(id: DurableObjectId) {
          const stub = rawRuntime.get(id);
          return new Proxy(stub, {
            get(target, prop) {
              if (prop === "commentsGet") {
                return (...args: unknown[]) => {
                  commentsGetCalls += 1;
                  return (target.commentsGet as (...a: unknown[]) => unknown)(
                    ...args,
                  );
                };
              }
              return Reflect.get(target, prop, target);
            },
          });
        },
      },
    } as unknown as Env;

    const res = await searchApi(
      vera.cookie,
      { scope: "all", limit: "25" },
      countingEnv,
    );
    expect(res.status).toBe(200);
    const body = InboxSearchResponseSchema.parse(await res.json());

    expect(commentsGetCalls).toBe(1);

    const mentionItem = body.items.find(
      (i) => i.scope === "updates" && i.kind === "mention",
    );
    expect(mentionItem).toBeTruthy();
    expect(mentionItem?.excerpt).toContain("Please verify canary metrics");
    expect(mentionItem?.excerpt).not.toContain("Scout");
    expect(mentionItem?.excerpt).not.toContain("Live");

    const replyItem = body.items.find((i) => i.kind === "reply");
    expect(replyItem?.excerpt).toContain("Sibling reply retained in cache");

    expect(body.items.some((i) => i.decision?.commentId === askCommentId)).toBe(
      true,
    );
  });

  it("group=page retains Phase-2 reply for a group promoted onto page 1 when a larger group's newest decision drops in Phase 1, without caching unreachable page-2 groups (#4145 v10 finding 1)", async () => {
    const wade = await mk("wade-group-page-v10");
    const pageA = await mkPage(alice, "V10 Large Group A");
    const pageB = await mkPage(alice, "V10 Promoted Group B");
    const pageC = await mkPage(alice, "V10 Unreachable Group C");
    for (const pid of [pageA, pageB, pageC]) {
      await putShare(E_ON, alice.member, pid, {
        email: wade.email,
        role: "editor",
      });
    }

    const signoffOptions = [
      { id: "ready", label: "Ready" },
      { id: "not_yet", label: "Not yet" },
    ];

    // 1. Group A: newest decision is a sign-off voted by Wade then withdrawn by
    //    Alice (retaining a D1 user_words row that Phase 1 DO hydration drops).
    const threadA = await addThread(
      E_ON,
      { id: pageA, format: "html", currentVersion: 1 } as never,
      { kind: "user", id: alice.userId, typed: true },
      { userId: alice.userId, short: null, owner: true, moderator: true },
      {
        anchor: { kind: "note" },
        body: "Group A withdrawn sign-off",
        ask: {
          shape: "signoff",
          question: "Sign off on Group A?",
          options: signoffOptions,
          to: [{ key: alice.userId }, { key: wade.userId }],
        },
      },
      { moderator: true },
    );
    const decACommentId = threadA.comments[0]?.id ?? "";
    expect(decACommentId).toBeTruthy();
    expect(
      (
        await api(
          app,
          R.commentAnswer(pageA, threadA.id, decACommentId),
          wade.cookie,
          { method: "POST", body: { optionId: "ready" } },
          E_ON,
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await api(
          app,
          R.commentWithdraw(pageA, threadA.id, decACommentId),
          alice.cookie,
          { method: "POST", body: {} },
          E_ON,
        )
      ).status,
    ).toBe(200);

    // 2. Group B: 1 live decision + 1 reply in the SAME thread.
    const threadB = await addThread(
      E_ON,
      { id: pageB, format: "html", currentVersion: 1 } as never,
      { kind: "user", id: alice.userId, typed: true },
      { userId: alice.userId, short: null, owner: true, moderator: true },
      {
        anchor: { kind: "note" },
        body: "Group B live decision",
        ask: {
          question: "Approve Group B promotion?",
          options: OPTS,
          to: [{ key: wade.userId }],
          decider: { key: wade.userId },
        },
      },
      { moderator: true },
    );
    const decBCommentId = threadB.comments[0]?.id ?? "";
    expect(decBCommentId).toBeTruthy();
    expect(
      (
        await api(
          app,
          R.commentAnswer(pageB, threadB.id, decBCommentId),
          wade.cookie,
          { method: "POST", body: { optionId: "yes" } },
          E_ON,
        )
      ).status,
    ).toBe(200);
    const replyBRes = await api(
      app,
      R.commentReplies(pageB, threadB.id),
      alice.cookie,
      { method: "POST", body: { body: "Group B promoted reply body" } },
      E_ON,
    );
    expect(replyBRes.status).toBe(201);
    const replyBId = ((await replyBRes.json()) as { id: string }).id;
    expect(replyBId).toBeTruthy();

    // 3. Group C: 1 live decision + 1 reply in the SAME thread, strictly older
    //    than Group A's 5 guaranteed surviving items so Group C can NEVER reach
    //    page 1 (limit=2) even if every Phase-1 decision drops.
    const threadC = await addThread(
      E_ON,
      { id: pageC, format: "html", currentVersion: 1 } as never,
      { kind: "user", id: alice.userId, typed: true },
      { userId: alice.userId, short: null, owner: true, moderator: true },
      {
        anchor: { kind: "note" },
        body: "Group C unreachable decision",
        ask: {
          question: "Approve Group C later?",
          options: OPTS,
          to: [{ key: wade.userId }],
          decider: { key: wade.userId },
        },
      },
      { moderator: true },
    );
    const decCCommentId = threadC.comments[0]?.id ?? "";
    expect(decCCommentId).toBeTruthy();
    expect(
      (
        await api(
          app,
          R.commentAnswer(pageC, threadC.id, decCCommentId),
          wade.cookie,
          { method: "POST", body: { optionId: "yes" } },
          E_ON,
        )
      ).status,
    ).toBe(200);
    const replyCRes = await api(
      app,
      R.commentReplies(pageC, threadC.id),
      alice.cookie,
      { method: "POST", body: { body: "Group C page-2 reply must not cache" } },
      E_ON,
    );
    expect(replyCRes.status).toBe(201);
    const replyCId = ((await replyCRes.json()) as { id: string }).id;
    expect(replyCId).toBeTruthy();

    // Pin exact timestamps (no sleeps) so pre-hydration compareDesc order is:
    //   rank 0: Group A withdrawn decision (now)
    //   rank 1: Group B live decision      (now - 10s)
    //   ranks 2..6: Group A 5 older items  (now - 20s .. now - 60s)
    //   rank 7: Group B reply              (now - 70s)
    //   rank 8: Group C live decision      (now - 80s)
    //   rank 9: Group C reply              (now - 90s)
    const now = Date.now();
    await E.DB.prepare(
      "update user_words set at = ?1 where user_id = ?2 and comment_id = ?3",
    )
      .bind(new Date(now).toISOString(), wade.userId, decACommentId)
      .run();
    await E.DB.prepare(
      "update user_words set at = ?1 where user_id = ?2 and comment_id = ?3",
    )
      .bind(new Date(now - 10_000).toISOString(), wade.userId, decBCommentId)
      .run();
    await E.DB.prepare(
      "update user_words set at = ?1 where user_id = ?2 and comment_id = ?3",
    )
      .bind(new Date(now - 80_000).toISOString(), wade.userId, decCCommentId)
      .run();

    // Verify Group A's withdrawn sign-off user_words row is present pre-hydration.
    const staleWord = await E.DB.prepare(
      "select comment_id from user_words where user_id = ?1 and comment_id = ?2",
    )
      .bind(wade.userId, decACommentId)
      .first<{ comment_id: string }>();
    expect(staleWord?.comment_id).toBe(decACommentId);

    await E.DB.prepare("delete from inbox_items where user_id = ?1")
      .bind(wade.userId)
      .run();
    await writeInboxItems(E_ON, [
      ...[0, 1, 2, 3, 4].map((idx) => ({
        userId: wade.userId,
        kind: "share" as const,
        key: `share:wade-a-${idx}-${tag}`,
        artifactId: pageA,
        actor: { kind: "user" as const, ref: alice.userId, name: "Alice" },
        excerpt: `V10 Large Group A item ${idx}`,
        at: now - (20_000 + idx * 10_000),
      })),
      {
        userId: wade.userId,
        kind: "reply",
        key: `reply:wade-b-${replyBId}`,
        artifactId: pageB,
        threadId: threadB.id,
        commentId: replyBId,
        actor: { kind: "user", ref: alice.userId, name: "Alice" },
        excerpt: "Group B promoted reply body",
        at: now - 70_000,
      },
      {
        userId: wade.userId,
        kind: "reply",
        key: `reply:wade-c-${replyCId}`,
        artifactId: pageC,
        threadId: threadC.id,
        commentId: replyCId,
        actor: { kind: "user", ref: alice.userId, name: "Alice" },
        excerpt: "Group C page-2 reply must not cache",
        at: now - 90_000,
      },
    ]);

    // Downgrade Wade to guest so outsider two-phase hydration runs.
    await E.DB.prepare("update users set role = 'guest' where id = ?1")
      .bind(wade.userId)
      .run();
    const guestWade = await getUser(E, wade.userId);
    if (!guestWade) throw new Error("missing guest wade");
    const guestCaller = mintRequestCaller({
      kind: "user",
      user: guestWade,
    }) as Extract<ReturnType<typeof mintRequestCaller>, { kind: "user" }>;

    const commentsGetByPage = new Map<string, number>();
    const rawRuntime = E_ON.ARTIFACT_RUNTIME;
    const idToPage = new Map<string, string>();
    const countingEnv = {
      ...E_ON,
      ARTIFACT_RUNTIME: {
        idFromName(name: string) {
          const id = rawRuntime.idFromName(name);
          idToPage.set(id.toString(), name);
          return id;
        },
        get(id: DurableObjectId) {
          const stub = rawRuntime.get(id);
          const pageName = idToPage.get(id.toString()) ?? id.toString();
          return new Proxy(stub, {
            get(target, prop) {
              if (prop === "commentsGet") {
                return (...args: unknown[]) => {
                  commentsGetByPage.set(
                    pageName,
                    (commentsGetByPage.get(pageName) ?? 0) + 1,
                  );
                  return (target.commentsGet as (...a: unknown[]) => unknown)(
                    ...args,
                  );
                };
              }
              return Reflect.get(target, prop, target);
            },
          });
        },
      },
    } as unknown as Env;

    let retainedKeysAfterPhase1: string[] = [];
    let retainedBCommentIds: string[] = [];
    let afterPhase2Size = -1;

    const res = await searchInbox(
      countingEnv,
      guestCaller,
      { scope: "all", q: "", group: "page", page: 1, limit: 2 },
      {
        onThreadLoader: (phase, loader) => {
          if (phase === "after_phase1") {
            const snap = loader.inspectRawThreadCache();
            retainedKeysAfterPhase1 = [...snap.keys()];
            retainedBCommentIds =
              snap.get(`${pageB}:${threadB.id}`)?.comments.map((c) => c.id) ??
              [];
          } else {
            afterPhase2Size = loader.inspectRawThreadCache().size;
          }
        },
      },
    );

    // Phase 1 dropped Group A's withdrawn decision, demoting Group A (base head
    // now - 20s) behind Group B (live decision now - 10s), so page 1 (limit=2)
    // contains Group B's live decision and Group B's reply.
    expect(res.items).toHaveLength(2);
    expect(res.items[0]?.decision?.commentId).toBe(decBCommentId);
    expect(res.items[1]?.kind).toBe("reply");
    expect(res.items[1]?.artifact?.id).toBe(pageB);
    expect(res.items[1]?.excerpt).toContain("Group B promoted reply body");

    // Invariant (b): Group B's thread was fetched EXACTLY ONCE total (Phase 1
    // retained replyBId; Phase 2 hit cache with 0 extra commentsGet calls).
    expect(commentsGetByPage.get(pageB)).toBe(1);
    // #4549: Group A's withdrawn sign-off is dropped from its D1 row, unread.
    expect(commentsGetByPage.get(pageA)).toBeUndefined();
    expect(commentsGetByPage.get(pageC)).toBe(1);

    // Invariant (a): Group C's unreachable page-2 reply was NOT cached in
    // rawThreadCache, while Group B's reachable reply WAS pruned-retained.
    expect(retainedKeysAfterPhase1).toEqual([`${pageB}:${threadB.id}`]);
    expect(retainedBCommentIds).toEqual([replyBId]);
    expect(afterPhase2Size).toBe(0);
  });

  it("group=page excludes reply whose exact reachable indices skip the requested offset/limit gap (#4145 v11 finding 1)", async () => {
    const xena = await mk("xena-group-page-v11");
    const pageA = await mkPage(alice, "V11 Gap Group A");
    const pageB = await mkPage(alice, "V11 Gap Group B");
    for (const pid of [pageA, pageB]) {
      await putShare(E_ON, alice.member, pid, {
        email: xena.email,
        role: "editor",
      });
    }

    // Group A: 1 live decision + 4 shares.
    const threadA = await addThread(
      E_ON,
      { id: pageA, format: "html", currentVersion: 1 } as never,
      { kind: "user", id: alice.userId, typed: true },
      { userId: alice.userId, short: null, owner: true, moderator: true },
      {
        anchor: { kind: "note" },
        body: "Group A leading decision",
        ask: {
          question: "Approve Group A leading decision?",
          options: OPTS,
          to: [{ key: xena.userId }],
          decider: { key: xena.userId },
        },
      },
      { moderator: true },
    );
    const decACommentId = threadA.comments[0]?.id ?? "";
    expect(decACommentId).toBeTruthy();
    expect(
      (
        await api(
          app,
          R.commentAnswer(pageA, threadA.id, decACommentId),
          xena.cookie,
          { method: "POST", body: { optionId: "yes" } },
          E_ON,
        )
      ).status,
    ).toBe(200);

    // Group B: 1 live decision + 1 reply in the SAME thread.
    const threadB = await addThread(
      E_ON,
      { id: pageB, format: "html", currentVersion: 1 } as never,
      { kind: "user", id: alice.userId, typed: true },
      { userId: alice.userId, short: null, owner: true, moderator: true },
      {
        anchor: { kind: "note" },
        body: "Group B trailing decision",
        ask: {
          question: "Approve Group B trailing decision?",
          options: OPTS,
          to: [{ key: xena.userId }],
          decider: { key: xena.userId },
        },
      },
      { moderator: true },
    );
    const decBCommentId = threadB.comments[0]?.id ?? "";
    expect(decBCommentId).toBeTruthy();
    expect(
      (
        await api(
          app,
          R.commentAnswer(pageB, threadB.id, decBCommentId),
          xena.cookie,
          { method: "POST", body: { optionId: "yes" } },
          E_ON,
        )
      ).status,
    ).toBe(200);
    const replyBRes = await api(
      app,
      R.commentReplies(pageB, threadB.id),
      alice.cookie,
      { method: "POST", body: { body: "Group B reply only at index 0 or 5" } },
      E_ON,
    );
    expect(replyBRes.status).toBe(201);
    const replyBId = ((await replyBRes.json()) as { id: string }).id;
    expect(replyBId).toBeTruthy();

    // Pin exact timestamps (no sleeps) to reproduce Codex's exact counterexample:
    //   rank 0: Group A decision  (now)
    //   rank 1: Group B reply     (now - 10s)
    //   ranks 2..5: four A shares (now - 20s .. now - 50s)
    //   rank 6: Group B decision  (now - 60s)
    // Under group=page, B reply can land ONLY at index 0 (A decision drops) or
    // index 5 (A decision survives) — NEVER in offset=2, limit=2 ([2, 4)).
    const now = Date.now();
    await E.DB.prepare(
      "update user_words set at = ?1 where user_id = ?2 and comment_id = ?3",
    )
      .bind(new Date(now).toISOString(), xena.userId, decACommentId)
      .run();
    await E.DB.prepare(
      "update user_words set at = ?1 where user_id = ?2 and comment_id = ?3",
    )
      .bind(new Date(now - 60_000).toISOString(), xena.userId, decBCommentId)
      .run();

    await E.DB.prepare("delete from inbox_items where user_id = ?1")
      .bind(xena.userId)
      .run();
    await writeInboxItems(E_ON, [
      {
        userId: xena.userId,
        kind: "reply",
        key: `reply:xena-b-${replyBId}`,
        artifactId: pageB,
        threadId: threadB.id,
        commentId: replyBId,
        actor: { kind: "user", ref: alice.userId, name: "Alice" },
        excerpt: "Group B reply only at index 0 or 5",
        at: now - 10_000,
      },
      ...[0, 1, 2, 3].map((idx) => ({
        userId: xena.userId,
        kind: "share" as const,
        key: `share:xena-a-${idx}-${tag}`,
        artifactId: pageA,
        actor: { kind: "user" as const, ref: alice.userId, name: "Alice" },
        excerpt: `V11 Group A share ${idx}`,
        at: now - (20_000 + idx * 10_000),
      })),
    ]);

    // Downgrade Xena to guest so outsider two-phase hydration runs.
    await E.DB.prepare("update users set role = 'guest' where id = ?1")
      .bind(xena.userId)
      .run();
    const guestXena = await getUser(E, xena.userId);
    if (!guestXena) throw new Error("missing guest xena");
    const guestCaller = mintRequestCaller({
      kind: "user",
      user: guestXena,
    }) as Extract<ReturnType<typeof mintRequestCaller>, { kind: "user" }>;

    let retainedAfterPhase1Offset2: string[] = ["sentinel"];
    let afterPhase2Offset2Size = -1;

    // offset=2, limit=2 (page=2, limit=2 -> indices [2, 4)):
    // B reply can land ONLY at 0 or 5, so rawThreadCache MUST NOT retain B.
    const page2Res = await searchInbox(
      E_ON,
      guestCaller,
      { scope: "all", q: "", group: "page", page: 2, limit: 2 },
      {
        onThreadLoader: (phase, loader) => {
          if (phase === "after_phase1") {
            retainedAfterPhase1Offset2 = [
              ...loader.inspectRawThreadCache().keys(),
            ];
          } else {
            afterPhase2Offset2Size = loader.inspectRawThreadCache().size;
          }
        },
      },
    );
    expect(page2Res.items).toHaveLength(2);
    expect(page2Res.items.every((i) => i.artifact?.id === pageA)).toBe(true);
    expect(retainedAfterPhase1Offset2).toEqual([]);
    expect(afterPhase2Offset2Size).toBe(0);

    // Sanity check: offset=4, limit=2 (page=3, limit=2 -> indices [4, 6))
    // DOES include index 5, so B reply IS retained and fetched only once.
    const commentsGetByPage = new Map<string, number>();
    const rawRuntime = E_ON.ARTIFACT_RUNTIME;
    const idToPage = new Map<string, string>();
    const countingEnv = {
      ...E_ON,
      ARTIFACT_RUNTIME: {
        idFromName(name: string) {
          const id = rawRuntime.idFromName(name);
          idToPage.set(id.toString(), name);
          return id;
        },
        get(id: DurableObjectId) {
          const stub = rawRuntime.get(id);
          const pageName = idToPage.get(id.toString()) ?? id.toString();
          return new Proxy(stub, {
            get(target, prop) {
              if (prop === "commentsGet") {
                return (...args: unknown[]) => {
                  commentsGetByPage.set(
                    pageName,
                    (commentsGetByPage.get(pageName) ?? 0) + 1,
                  );
                  return (target.commentsGet as (...a: unknown[]) => unknown)(
                    ...args,
                  );
                };
              }
              return Reflect.get(target, prop, target);
            },
          });
        },
      },
    } as unknown as Env;

    let retainedAfterPhase1Offset4: string[] = [];
    let retainedBIdsOffset4: string[] = [];
    const page3Res = await searchInbox(
      countingEnv,
      guestCaller,
      { scope: "all", q: "", group: "page", page: 3, limit: 2 },
      {
        onThreadLoader: (phase, loader) => {
          if (phase === "after_phase1") {
            const snap = loader.inspectRawThreadCache();
            retainedAfterPhase1Offset4 = [...snap.keys()];
            retainedBIdsOffset4 =
              snap.get(`${pageB}:${threadB.id}`)?.comments.map((c) => c.id) ??
              [];
          }
        },
      },
    );
    expect(page3Res.items).toHaveLength(2);
    expect(page3Res.items[1]?.kind).toBe("reply");
    expect(page3Res.items[1]?.artifact?.id).toBe(pageB);
    expect(retainedAfterPhase1Offset4).toEqual([`${pageB}:${threadB.id}`]);
    expect(retainedBIdsOffset4).toEqual([replyBId]);
    expect(commentsGetByPage.get(pageB)).toBe(1);
  });
});
