import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import {
  DESKTOP_APP_FLAG,
  DesktopFeedSchema,
  type Inbox,
  InboxSearchResponseSchema,
  type Me,
  type Member,
  newId,
  R,
} from "@oa/shared";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { callerOf } from "../src/auth/authz.js";
import { createPat } from "../src/auth/pat.js";
import type { Env } from "../src/env.js";
import { publish } from "../src/services/artifacts.js";
import { indexAsk } from "../src/services/asks.js";
import {
  addThread,
  answerAsk,
  type CommentWho,
  setStatus,
} from "../src/services/comments.js";
import { needsYou } from "../src/services/inbox.js";
import { writeInboxItems } from "../src/services/inbox-items.js";
import {
  laterUntil,
  laterWhen,
  sweepInboxLater,
} from "../src/services/inbox-later.js";
import { deleteShare } from "../src/services/shares.js";
import { getUser } from "../src/services/users.js";
import { hubOf } from "./bus/helpers.js";
import { api, login, requestCallerFor, viewerProof } from "./helpers.js";

// #2512 S1: GET R.meInbox, the Needs-you list from the asks index.

const app = createApp();
const E = env as unknown as Env;
const tag = newId().slice(0, 6).toLowerCase();

type U = { cookie: string; userId: string; member: Member; email: string };
async function mk(prefix: string): Promise<U> {
  const email = `${prefix}-${tag}@x.com`;
  const l = await login(email, "member");
  const m = await getUser(E, l.userId);
  if (!m) throw new Error("no user");
  return { ...l, member: m, email };
}

let owner: U;
let me: U;
let other: U;
beforeAll(async () => {
  owner = await mk("i-owner");
  me = await mk("i-me");
  other = await mk("i-other");
});

const OPTS = [
  { id: "a", label: "Option A" },
  { id: "b", label: "Option B" },
];
const who = (u: U): CommentWho => ({ kind: "user", id: u.userId });
const view = (u: U) => ({ userId: u.userId, short: null, moderator: true });

async function mkArtifact(readers: U[] = [me, other]) {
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
  return a.id;
}

function ask(
  id: string,
  to: U[],
  question = "Which one do we ship?",
  by: CommentWho = who(owner),
  asker: U = owner,
) {
  return addThread(
    E,
    { id, format: "html", currentVersion: 1 } as never,
    by,
    view(asker),
    {
      anchor: { kind: "note" },
      body: "Which one?",
      ask: {
        question,
        options: OPTS,
        to: to.map((u) => ({ key: u.userId })),
      },
    },
    { moderator: true },
  );
}

/** The member's hub holds a live agent with this identity that says it waits on them. */
async function waitingAgent(u: U, identityId: string, at: number) {
  await E.DB.prepare(
    "insert or ignore into bus_machines (id, user_id, label, token_hash, created_at, last_used_at) values (?, ?, 'm', ?, 0, 1)",
  )
    .bind(`m-${u.userId}`, u.userId, `h-${u.userId}`)
    .run();
  await runInDurableObject(await hubOf(u.userId), (_i, st) => {
    st.storage.sql.exec(
      `insert into agents (id, org_id, namespace, name, kind, machine_id, native_ref, live, updated_at, status, status_at, identity_id)
       values (?, 'owner', 'ns', 'Scout', 'claude-code', ?, ?, 1, ?, 'waiting_on_owner', ?, ?)`,
      `ag-${identityId}`,
      `m-${u.userId}`,
      `ref-${identityId}`,
      at,
      at,
      identityId,
    );
  });
}

const inbox = async (u: U) => {
  const r = await api(app, R.meInbox, u.cookie);
  expect(r.status).toBe(200);
  return (await r.json()) as Inbox;
};
const mine = async (u: U, id: string) =>
  (await inbox(u)).needsYou.filter((i) => i.artifact?.id === id);

describe("GET R.meInbox: Needs you", () => {
  it("an ask to me shows with fixed text and the page link, never the options", async () => {
    const id = await mkArtifact();
    const t = await ask(id, [me]);
    const items = await mine(me, id);
    expect(items).toHaveLength(1);
    const it0 = items[0];
    expect(it0).toMatchObject({
      level: "needs_you",
      kind: "ask",
      urgency: "plain",
      text: `${it0?.actor?.name} asks: Which one do we ship?`,
      href: `/a/${id}?thread=${t.id}`,
      artifact: { id, title: "doc" },
      readAt: null,
    });
    expect(it0?.actor).toMatchObject({ kind: "user", id: owner.userId });
    expect(JSON.stringify(it0)).not.toContain("Option A");
    const all = await inbox(me);
    expect(all.later).toEqual([]);
    // S2: the share that gave me the page is an update; asks never are.
    expect(all.updates.every((u) => u.kind === "share")).toBe(true);
    expect(all.cursor).toBeNull();
  });

  it("trims the question to 200 characters", async () => {
    const id = await mkArtifact();
    await ask(id, [me], "q".repeat(300));
    const [item] = await mine(me, id);
    expect(item?.text.endsWith(`asks: ${"q".repeat(200)}`)).toBe(true);
  });

  it("an ask to someone else is absent", async () => {
    const id = await mkArtifact();
    await ask(id, [other]);
    expect(await mine(me, id)).toEqual([]);
    expect(await mine(other, id)).toHaveLength(1);
  });

  it("answered, resolved, deleted, comments off and no-longer-visible asks are absent", async () => {
    const answered = await mkArtifact();
    const t = await ask(answered, [me]);
    await answerAsk(
      E,
      answered,
      t.id,
      t.comments[0]?.id as string,
      who(me),
      view(me),
      "a",
      undefined,
      { interactive: true },
      { canDecide: true, guest: false },
    );
    expect(await mine(me, answered)).toEqual([]);

    const resolved = await mkArtifact();
    const r = await ask(resolved, [me]);
    await setStatus(
      E,
      await viewerProof(E, view(owner), resolved, "comments.write"),
      r.id,
      who(owner),
      view(owner),
      "resolved",
    );
    expect(await mine(me, resolved)).toEqual([]);

    const deleted = await mkArtifact();
    await ask(deleted, [me]);
    expect(await mine(me, deleted)).toHaveLength(1);
    await api(app, R.artifact(deleted), owner.cookie, { method: "DELETE" });
    expect(await mine(me, deleted)).toEqual([]);

    const off = await mkArtifact();
    await ask(off, [me]);
    await api(app, R.artifact(off), owner.cookie, {
      method: "PATCH",
      body: { comments: false },
    });
    expect(await mine(me, off)).toEqual([]);

    const gone = await mkArtifact();
    await ask(gone, [me]);
    expect(await mine(me, gone)).toHaveLength(1);
    await deleteShare(E, owner.member, gone, me.email);
    expect(await mine(me, gone)).toEqual([]);
  });

  async function crowded(u: U, count: number, snoozed: boolean) {
    const id = await mkArtifact([u]);
    const now = Date.now();
    const rows = Array.from({ length: count }, (_, n) =>
      new Date(now - (count - n) * 1000).toISOString(),
    );
    await E.DB.prepare(
      `insert into artifact_asks (artifact_id, thread_id, comment_id, addressee, open, question, asker, asked_at, confirm)
       select ?1, 'thread-' || key, 'ask-' || key, ?2, 1, 'Question', ?3, value, 0 from json_each(?4)`,
    )
      .bind(
        id,
        u.userId,
        JSON.stringify({ kind: "user", ref: owner.userId }),
        JSON.stringify(rows),
      )
      .run();
    if (snoozed)
      await E.DB.prepare(
        `insert into inbox_later (user_id, item_id, until, used, created_at)
         select ?1, 'ask:ask-' || key, ?2 + (500 - key) * 60000, 1, ?2 from json_each(?3)`,
      )
        .bind(u.userId, now, JSON.stringify(rows))
        .run();
    return id;
  }

  it("keeps an active and then newly due ask visible behind 401 snoozes across inbox surfaces", async () => {
    const u = await mk("i-many-snoozes");
    const id = await crowded(u, 401, true);
    const t = await ask(id, [u]);
    const key = `ask:${t.comments[0]?.id}`;
    const badge = (await (await api(app, R.me, u.cookie)).json()) as Me;
    expect(badge.inbox?.needsYou).toBe(1);
    const box = await inbox(u);
    expect(box.needsYou.map((i) => i.id)).toEqual([key]);
    expect(box.counts.needsYou).toBe(1);
    expect(box.later).toHaveLength(200);
    expect(box.later[0]?.id).toBe("ask:ask-400");
    const search = await api(app, `${R.inboxSearch}?scope=needs_you`, u.cookie);
    expect(
      InboxSearchResponseSchema.parse(await search.json()).items.map(
        (i) => i.id,
      ),
    ).toEqual([key]);
    const feed = await api(
      app,
      R.desktopFeed,
      u.cookie,
      {},
      { ...E, FLAG_OVERRIDES: `${DESKTOP_APP_FLAG}=true` },
    );
    const desktop = DesktopFeedSchema.parse(await feed.json());
    expect(desktop.counts.asks).toBe(1);
    expect(desktop.items.map((i) => i.id)).toEqual([key]);
    await E.DB.prepare(
      "insert into inbox_later (user_id,item_id,until,used,created_at) values (?,?,?,1,?)",
    )
      .bind(u.userId, key, Date.now() - 1, Date.now())
      .run();
    expect((await inbox(u)).needsYou).toMatchObject([
      { id: key, backFromLater: true },
    ]);
  });

  it("selects recent approvals and returned asks ahead of 410 older ordinary asks", async () => {
    const u = await mk("i-many-plain");
    const id = await crowded(u, 410, false);
    const approval = await ask(id, [u]);
    const due = await ask(id, [u]);
    const approvalId = approval.comments[0]?.id;
    const dueKey = `ask:${due.comments[0]?.id}`;
    await E.DB.prepare(
      "update artifact_asks set confirm=1 where artifact_id=? and comment_id=?",
    )
      .bind(id, approvalId)
      .run();
    await E.DB.prepare(
      "insert into inbox_later (user_id,item_id,until,used,created_at) values (?,?,?,1,?)",
    )
      .bind(u.userId, dueKey, Date.now() - 1, Date.now())
      .run();
    const box = await inbox(u);
    expect(box.needsYou).toHaveLength(200);
    expect(box.needsYou.slice(0, 2)).toMatchObject([
      { id: dueKey, backFromLater: true },
      { id: `ask:${approvalId}`, urgency: "approval" },
    ]);
  });

  it("orders waiting, then approval, then plain, oldest first in each", async () => {
    const u = await mk("i-order");
    const sess = (m: U) => view(m);
    // The asker is the one asked (an ask that names an action goes to the asker only): they own the page.
    const own = await publish(
      E,
      u.member,
      { title: "mine", format: "html", content: "<p>x</p>" } as never,
      null,
      undefined,
      "create",
    );
    const at = (q: string, opts: object[], by?: CommentWho) =>
      addThread(
        E,
        { id: own.id, format: "html", currentVersion: 1 } as never,
        by ?? who(u),
        sess(u),
        {
          anchor: { kind: "note" },
          body: q,
          ask: { question: q, options: opts as never, to: [{ key: u.userId }] },
        },
        { moderator: true },
      );
    await at("plain old", OPTS);
    await at("merge it?", [
      { id: "y", label: "Merge", action: "merge" },
      { id: "n", label: "No" },
    ]);
    await at("plain newer", OPTS);
    // Waiting for six days, on an ask posted just now (#2761).
    await waitingAgent(u, "idn-wait", Date.now() - 6 * 86_400_000);
    await at("go?", OPTS, {
      kind: "user",
      id: u.userId,
      agent: {
        name: "Claude",
        identity: {
          identityId: "idn-wait",
          name: "Scout",
          kind: "claude-code",
        },
      },
    } as never);
    const items = (await inbox(u)).needsYou.filter(
      (i) => i.artifact?.id === own.id,
    );
    expect(items.map((i) => i.urgency)).toEqual([
      "waiting",
      "approval",
      "plain",
      "plain",
    ]);
    expect(items.map((i) => i.text.split("asks: ")[1])).toEqual([
      "go?",
      "merge it?",
      "plain old",
      "plain newer",
    ]);
    // The wait can't predate the ask: waitingSince is when it was asked.
    expect(items[0]).toMatchObject({ agentKey: "idn-wait" });
    expect(items[0]?.waitingSince).toBe(items[0]?.createdAt);
    expect(
      Date.now() - Date.parse(items[0]?.waitingSince as string),
    ).toBeLessThan(60_000);
    expect(items[0]?.actor?.kind).toBe("agent");
  });

  it("a wait that began after the ask keeps its own time", async () => {
    const u = await mk("i-later");
    const own = await publish(
      E,
      u.member,
      { title: "later", format: "html", content: "<p>x</p>" } as never,
      null,
      undefined,
      "create",
    );
    await addThread(
      E,
      { id: own.id, format: "html", currentVersion: 1 } as never,
      {
        kind: "user",
        id: u.userId,
        agent: {
          name: "Claude",
          identity: {
            identityId: "idn-later",
            name: "Scout",
            kind: "claude-code",
          },
        },
      } as never,
      view(u),
      {
        anchor: { kind: "note" },
        body: "go?",
        ask: { question: "go?", options: OPTS, to: [{ key: u.userId }] },
      },
      { moderator: true },
    );
    const began = Date.now() + 5 * 60_000;
    await waitingAgent(u, "idn-later", began);
    const [item] = (await inbox(u)).needsYou.filter(
      (i) => i.artifact?.id === own.id,
    );
    expect(item?.urgency).toBe("waiting");
    expect(item?.waitingSince).toBe(new Date(began).toISOString());
  });

  it("a bad askedAt keeps the hub's wait start and does not take the inbox down", async () => {
    const u = await mk("i-badat");
    const own = await publish(
      E,
      u.member,
      { title: "badat", format: "html", content: "<p>x</p>" } as never,
      null,
      undefined,
      "create",
    );
    const t = await addThread(
      E,
      { id: own.id, format: "html", currentVersion: 1 } as never,
      {
        kind: "user",
        id: u.userId,
        agent: {
          name: "Claude",
          identity: {
            identityId: "idn-badat",
            name: "Scout",
            kind: "claude-code",
          },
        },
      } as never,
      view(u),
      {
        anchor: { kind: "note" },
        body: "go?",
        ask: { question: "go?", options: OPTS, to: [{ key: u.userId }] },
      },
      { moderator: true },
    );
    const began = Date.now() - 2 * 86_400_000;
    await waitingAgent(u, "idn-badat", began);
    await E.DB.prepare(
      "update artifact_asks set asked_at = 'not a date' where comment_id = ?",
    )
      .bind(t.comments[0]?.id)
      .run();
    const [item] = (await inbox(u)).needsYou.filter(
      (i) => i.artifact?.id === own.id,
    );
    expect(item?.urgency).toBe("waiting");
    expect(item?.waitingSince).toBe(new Date(began).toISOString());
  });

  it("an agent of someone else waiting on its owner is not waiting on me", async () => {
    await waitingAgent(owner, "idn-theirs", Date.parse("2026-11-14T07:00:00Z"));
    const id = await mkArtifact();
    await ask(id, [me], "from their agent", {
      kind: "user",
      id: owner.userId,
      agent: {
        name: "Claude",
        identity: {
          identityId: "idn-theirs",
          name: "Scout",
          kind: "claude-code",
        },
      },
    } as never);
    const [item] = await mine(me, id);
    expect(item?.urgency).toBe("plain");
    expect(item?.waitingSince).toBeUndefined();
    // Not mine: no roster handle for Mute agent either.
    expect(item?.actor?.kind).toBe("agent");
    expect(item?.agentKey).toBeUndefined();
  });

  it("R.me counts the same asks", async () => {
    const u = await mk("i-count");
    const id = await mkArtifact([u]);
    await ask(id, [u]);
    await ask(id, [u]);
    const r = await api(app, R.me, u.cookie);
    const j = (await r.json()) as Me;
    // S2: the share that gave u the page is the one unread update.
    expect(j.inbox).toEqual({
      needsYou: 2,
      unreadUpdates: 1,
      openDecisions: 2,
    });
    expect((await inbox(u)).counts.needsYou).toBe(2);
  });

  it("the red dot counts only what the list can show (#3024 step 5)", async () => {
    const u = await mk("i-counted");
    const id = await mkArtifact([u]);
    const t = await ask(id, [u]);
    // A row written before #2512: no question, asker or time (the list leaves
    // it out and the read repairs it).
    await E.DB.prepare(
      `insert into artifact_asks (artifact_id, thread_id, comment_id, addressee, open, answered, question, asker, asked_at, confirm)
       values (?, 'th-old', ?, ?, 1, 0, null, null, null, 0)`,
    )
      .bind(id, `c-old-${newId().slice(0, 6)}`, u.userId)
      .run();
    const inb = await inbox(u);
    const j = (await (await api(app, R.me, u.cookie)).json()) as Me;
    expect(inb.needsYou.map((i) => i.id)).toEqual([`ask:${t.comments[0]?.id}`]);
    expect(j.inbox?.needsYou).toBe(1);
    expect(inb.counts.needsYou).toBe(1);
  });

  it("another person's token or session reads only their own list", async () => {
    const id = await mkArtifact();
    await ask(id, [me]);
    expect(await mine(other, id)).toEqual([]);
    const anon = await api(app, R.meInbox, "");
    expect(anon.status).toBe(401);
  });

  it("a personal access token reads its own owner's inbox only", async () => {
    const id = await mkArtifact();
    await ask(id, [me]);
    const read = async (u: U) => {
      const { token } = await createPat(E, u.userId, "inbox");
      const r = await api(app, R.meInbox, token);
      expect(r.status).toBe(200);
      return ((await r.json()) as Inbox).needsYou.filter(
        (i) => i.artifact?.id === id,
      );
    };
    expect(await read(me)).toHaveLength(1);
    expect(await read(other)).toEqual([]);
  });

  it("a risky ask holds a row for its decider only, shown as approval", async () => {
    const id = await mkArtifact();
    const t = await ask(id, [me], "plain, to seed a thread");
    const cid = `risky-${tag}`;
    await indexAsk(
      E,
      id,
      t.id,
      cid,
      [
        { kind: "user", key: me.userId },
        { kind: "user", key: other.userId },
      ] as never,
      owner.userId,
      {
        question: "risky?",
        asker: JSON.stringify({ kind: "user", ref: owner.userId }),
        askedAt: new Date().toISOString(),
        confirm: 1,
      },
    );
    const rows = (
      await E.DB.prepare(
        "select addressee from artifact_asks where comment_id = ?",
      )
        .bind(cid)
        .all<{ addressee: string }>()
    ).results.map((r) => r.addressee);
    expect(rows).toEqual([owner.userId]);
    const mineRisky = (await mine(owner, id)).find(
      (i) => i.id === `ask:${cid}`,
    );
    expect(mineRisky?.urgency).toBe("approval");
    expect((await mine(me, id)).some((i) => i.id === `ask:${cid}`)).toBe(false);
    expect((await mine(other, id)).some((i) => i.id === `ask:${cid}`)).toBe(
      false,
    );
  });

  it("repairs rows from before the migration, and closes one the DO does not have", async () => {
    const u = await mk("i-repair");
    const id = await mkArtifact([u]);
    const t = await ask(id, [u], "old question");
    const real = t.comments[0]?.id as string;
    // Written before the migration: nothing filled in. Plus a row for a comment that is gone.
    await E.DB.prepare(
      "update artifact_asks set question = null, asker = null, asked_at = null, confirm = null where artifact_id = ?",
    )
      .bind(id)
      .run();
    await E.DB.prepare(
      "insert into artifact_asks (artifact_id, thread_id, comment_id, addressee, open, answered) values (?, ?, 'ghost', ?, 1, 0)",
    )
      .bind(id, t.id, u.userId)
      .run();
    // Unfilled rows are not counted: the badge agrees with what the list can show.
    const before = (await (await api(app, R.me, u.cookie)).json()) as Me;
    expect(before.inbox?.needsYou).toBe(0);
    const items = (await inbox(u)).needsYou.filter(
      (i) => i.artifact?.id === id,
    );
    expect(items.map((i) => i.id)).toEqual([`ask:${real}`]);
    expect(items[0]?.text.endsWith("asks: old question")).toBe(true);
    const ghost = await E.DB.prepare(
      "select count(*) as n from artifact_asks where comment_id = 'ghost' and open = 1",
    ).first<{ n: number }>();
    expect(ghost?.n).toBe(0);
    const after = (await (await api(app, R.me, u.cookie)).json()) as Me;
    expect(after.inbox?.needsYou).toBe(1);
  });

  it("a failing repair read closes nothing: the row stays open and unfilled, retried later", async () => {
    const u = await mk("i-failrepair");
    const id = await mkArtifact([u]);
    await ask(id, [u], "kept");
    await E.DB.prepare(
      "update artifact_asks set question = null, asker = null, asked_at = null, confirm = null where artifact_id = ?",
    )
      .bind(id)
      .run();
    // D1 fails on the repair's read of the index rows only.
    const broken = new Proxy(E, {
      get(t, k) {
        if (k !== "DB") return Reflect.get(t, k);
        return new Proxy(t.DB, {
          get(d, m) {
            const f = Reflect.get(d, m) as (...a: unknown[]) => unknown;
            if (m !== "prepare") return f.bind(d);
            return (q: string) => {
              if (q.includes("asked_at, confirm from artifact_asks"))
                throw new Error("d1 down");
              return d.prepare(q);
            };
          },
        });
      },
    }) as Env;
    const caller = requestCallerFor(callerOf(u.member));
    if (caller.kind !== "user") throw new Error("no caller");
    expect(await needsYou(broken, caller)).toEqual([]);
    const row = await E.DB.prepare(
      "select open, question from artifact_asks where artifact_id = ? and addressee = ?",
    )
      .bind(id, u.userId)
      .first<{ open: number; question: string | null }>();
    expect(row).toEqual({ open: 1, question: null });
    // A later, healthy read repairs it.
    expect(
      (await inbox(u)).needsYou.filter((i) => i.artifact?.id === id),
    ).toHaveLength(1);
  });
});

describe("Later (#2762)", () => {
  const later = (u: U, id: string, body: unknown = { until: "hour" }) =>
    api(app, R.meInboxLater(id), u.cookie, { method: "POST", body });
  const setUntil = (u: U, id: string, at: number) =>
    E.DB.prepare(
      "update inbox_later set until = ? where user_id = ? and item_id = ?",
    )
      .bind(at, u.userId, id)
      .run();
  const meBadge = async (u: U) =>
    (
      (await (await api(app, R.me, u.cookie)).json()) as {
        inbox: { needsYou: number };
      }
    ).inbox.needsYou;

  it("laterUntil: an hour on; the next 08:00 on the person's clock, today if still ahead", () => {
    const noon = Date.UTC(2026, 10, 18, 12, 0);
    expect(laterUntil("hour", noon)).toBe(noon + 3_600_000);
    expect(laterUntil("morning", noon)).toBe(Date.UTC(2026, 10, 19, 8));
    const five = Date.UTC(2026, 10, 18, 5, 0);
    expect(laterUntil("morning", five)).toBe(Date.UTC(2026, 10, 18, 8));
    // Paris in November is UTC+1: 08:00 there is 07:00 UTC; at 12:00 UTC it is tomorrow's.
    expect(laterUntil("morning", five, "Europe/Paris")).toBe(
      Date.UTC(2026, 10, 18, 7),
    );
    expect(laterUntil("morning", noon, "Europe/Paris")).toBe(
      Date.UTC(2026, 10, 19, 7),
    );
    // New York in November is UTC-5, and summer time (UTC-4) is honoured.
    // At 12:00 UTC it is 07:00 there, so today's 08:00 is still ahead.
    expect(laterUntil("morning", noon, "America/New_York")).toBe(
      Date.UTC(2026, 10, 18, 13),
    );
    expect(
      laterUntil("morning", Date.UTC(2026, 10, 18, 20), "America/New_York"),
    ).toBe(Date.UTC(2026, 10, 19, 13));
    expect(
      laterUntil("morning", Date.UTC(2026, 5, 18, 20), "America/New_York"),
    ).toBe(Date.UTC(2026, 5, 19, 12));
    // A zone whose clock is already past 08:00 while UTC's is not.
    expect(laterUntil("morning", five, "Asia/Tokyo")).toBe(
      Date.UTC(2026, 10, 18, 23),
    );
  });

  it("laterWhen: 'tomorrow at 8:00' or 'at 14:30', on their clock", () => {
    const noon = Date.UTC(2026, 10, 18, 12, 0);
    expect(
      laterWhen(
        laterUntil("morning", noon, "Europe/Paris"),
        noon,
        "Europe/Paris",
      ),
    ).toBe("tomorrow at 8:00");
    expect(laterWhen(noon + 2.5 * 3_600_000, noon, "Europe/Paris")).toBe(
      "at 15:30",
    );
    expect(laterWhen(noon + 3_600_000, noon)).toBe("at 13:00 UTC");
  });

  it("the body's timeZone is used, and an unknown zone is a 400", async () => {
    const u = await mk("l-tz");
    const id = await mkArtifact([u]);
    const t = await ask(id, [u]);
    const itemId = `ask:${t.comments[0]?.id}`;
    expect(
      (await later(u, itemId, { until: "hour", timeZone: "Mars/Base" })).status,
    ).toBe(400);
    const r = await later(u, itemId, {
      until: "morning",
      timeZone: "Asia/Tokyo",
    });
    expect(r.status).toBe(200);
    const at = Date.parse(
      ((await r.json()) as { later: { until: string } }).later.until,
    );
    // 08:00 in Tokyo is 23:00 UTC, within a day of now.
    expect(new Date(at).getUTCHours()).toBe(23);
    expect(new Date(at).getUTCMinutes()).toBe(0);
  });

  it.each(["hour", "morning"] as const)(
    "%s: the item leaves Needs you for Later, with its time, and the bell count drops",
    async (until) => {
      const u = await mk(`l-${until}`);
      const id = await mkArtifact([u]);
      const t = await ask(id, [u]);
      const itemId = `ask:${t.comments[0]?.id}`;
      expect(await meBadge(u)).toBe(1);
      const before = Date.now();
      const r = await later(u, itemId, { until });
      expect(r.status).toBe(200);
      const item = (await r.json()) as {
        id: string;
        later?: { until: string; used: boolean };
      };
      expect(item.id).toBe(itemId);
      expect(item.later?.used).toBe(true);
      expect(Date.parse(item.later?.until as string)).toBeGreaterThan(before);
      if (until === "hour")
        expect(Date.parse(item.later?.until as string)).toBeLessThanOrEqual(
          Date.now() + 3_600_000,
        );
      const inb = await inbox(u);
      expect(inb.needsYou.filter((i) => i.id === itemId)).toEqual([]);
      expect(inb.later.map((i) => i.id)).toEqual([itemId]);
      expect(inb.later[0]?.later?.used).toBe(true);
      expect(inb.counts.needsYou).toBe(0);
      expect(await meBadge(u)).toBe(0);
      // The ask itself is untouched: still open in the asks index.
      const open = await E.DB.prepare(
        "select open from artifact_asks where comment_id = ? and addressee = ?",
      )
        .bind(t.comments[0]?.id, u.userId)
        .first<{ open: number }>();
      expect(open?.open).toBe(1);
    },
  );

  it("skips held-item, unread and workspace snooze queries for empty badges (#4975)", async () => {
    const u = await mk("empty-badge");
    const prepare = vi.spyOn(E.DB, "prepare");
    try {
      expect(await meBadge(u)).toBe(0);
      const queries = prepare.mock.calls.map(([q]) => q).join("\n");
      expect(queries).toContain("artifact_asks");
      expect(queries).not.toContain("held_request_items");
      expect(queries).not.toContain('select count(*) from "inbox_items"');
      expect(queries).not.toContain("select item_id, until from inbox_later");
    } finally {
      prepare.mockRestore();
    }
  });

  // #3024 step 5: the audit saw a held request twice in For you. One held
  // request is one entry and one count, however many items it holds.
  it("one held request is one entry and one count, not two (#3024 step 5)", async () => {
    const u = await mk("held-dupe");
    const id = await mkArtifact([u]);
    const sender = await mk("held-sender");
    expect(await meBadge(u)).toBe(0);
    const rid = `hr-${newId().slice(0, 8)}`;
    const now = Date.now();
    await E.DB.prepare(
      "insert into held_requests (id, receiver_id, sender_id, artifact_id, created_at, last_at) values (?, ?, ?, ?, ?, ?)",
    )
      .bind(rid, u.userId, sender.userId, id, now, now)
      .run();
    // Two items in the same request: still one line for the person.
    for (const n of ["one", "two"])
      await E.DB.prepare(
        `insert into held_request_items (id, request_id, thread_id, comment_id, agent_key, way, state, created_at, expires_at)
         values (?, ?, 'th', ?, 'k', 'mention', 'held', ?, ?)`,
      )
        .bind(newId(), rid, `c-${n}`, now, now + 86_400_000)
        .run();
    // A personal mention on this page is independent of the held request.
    await writeInboxItems(E, [
      {
        userId: u.userId,
        kind: "mention",
        key: `person:${newId()}`,
        artifactId: id,
        threadId: "other",
        actor: { kind: "user", ref: sender.userId, name: "Sender" },
        excerpt: "For your information",
        at: now,
      },
    ]);
    const inb = await inbox(u);
    expect(inb.needsYou.map((i) => i.kind)).toEqual(["request"]);
    expect(inb.updates.some((i) => i.kind === "mention" && !i.readAt)).toBe(
      true,
    );
    const lines = inb.needsYou.filter((i) => i.kind === "request");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      id: `request:${rid}`,
      level: "needs_you",
      urgency: "approval",
      artifact: { id },
    });
    // The count is the list: one, and it matches the bell.
    expect(inb.counts.needsYou).toBe(inb.needsYou.length);
    expect(inb.counts.needsYou).toBe(1);
    expect(await meBadge(u)).toBe(1);
    // A receiver index hit never substitutes for checking comment access.
    await deleteShare(E, owner.member, id, u.email);
    expect(await meBadge(u)).toBe(0);
  });

  it("can replace an active wake time without duplicating the item", async () => {
    const u = await mk("l-twice");
    const id = await mkArtifact([u]);
    const t = await ask(id, [u]);
    const itemId = `ask:${t.comments[0]?.id}`;
    expect((await later(u, itemId)).status).toBe(200);
    const again = await later(u, itemId, { until: "morning" });
    expect(again.status).toBe(200);
    const changed = (await again.json()) as { later: { until: string } };
    expect((await inbox(u)).later).toMatchObject([
      { id: itemId, later: changed.later },
    ]);
  });

  it("after its time the item returns on top, marked backFromLater, and can be put off again", async () => {
    const u = await mk("l-back");
    const id = await mkArtifact([u]);
    const first = await ask(id, [u], "first question");
    const second = await ask(id, [u], "second question");
    const firstId = `ask:${first.comments[0]?.id}`;
    expect((await later(u, firstId)).status).toBe(200);
    await setUntil(u, firstId, Date.now() - 1_000);
    const inb = await inbox(u);
    expect(inb.later).toEqual([]);
    expect(inb.needsYou.map((i) => i.id)).toEqual([
      firstId,
      `ask:${second.comments[0]?.id}`,
    ]);
    expect(inb.needsYou[0]).toMatchObject({
      backFromLater: true,
      later: { used: true },
    });
    expect(inb.counts.needsYou).toBe(2);
    expect(await meBadge(u)).toBe(2);
    expect((await later(u, firstId)).status).toBe(200);
    const moved = await inbox(u);
    expect(moved.later.map((i) => i.id)).toEqual([firstId]);
    expect(moved.later[0]?.backFromLater).toBeUndefined();
    expect(moved.needsYou.map((i) => i.id)).not.toContain(firstId);
    expect(await meBadge(u)).toBe(1);
  });

  it("only a Needs-you item of mine: an update, someone else's and an unknown id are 404", async () => {
    const u = await mk("l-404");
    const id = await mkArtifact([u, other]);
    const t = await ask(id, [other]);
    expect((await later(u, `ask:${t.comments[0]?.id}`)).status).toBe(404);
    expect((await later(u, "ask:nothing")).status).toBe(404);
    expect((await later(u, "reply:nothing")).status).toBe(404);
    const bad = await later(u, "ask:x", { until: "tomorrow" });
    expect(bad.status).toBe(400);
  });

  it("a personal token is refused, like the read routes", async () => {
    const u = await mk("l-pat");
    const id = await mkArtifact([u]);
    const t = await ask(id, [u]);
    const pat = (await createPat(E, u.userId, "later")).token;
    const r = await api(app, R.meInboxLater(`ask:${t.comments[0]?.id}`), pat, {
      method: "POST",
      body: { until: "hour" },
    });
    expect(r.status).toBe(404);
    expect((await mine(u, id)).length).toBe(1);
  });

  it("the sweep drops rows for items that are gone, and keeps the open ones", async () => {
    const u = await mk("l-sweep");
    const id = await mkArtifact([u]);
    const open = await ask(id, [u], "still open");
    const closed = await ask(id, [u], "will close");
    for (const t of [open, closed])
      expect((await later(u, `ask:${t.comments[0]?.id}`)).status).toBe(200);
    await E.DB.prepare(
      "update artifact_asks set open = 0 where comment_id = ? and addressee = ?",
    )
      .bind(closed.comments[0]?.id, u.userId)
      .run();
    await sweepInboxLater(E, Date.now());
    const left = (
      await E.DB.prepare("select item_id from inbox_later where user_id = ?")
        .bind(u.userId)
        .all<{ item_id: string }>()
    ).results.map((r) => r.item_id);
    expect(left).toEqual([`ask:${open.comments[0]?.id}`]);
  });
});
