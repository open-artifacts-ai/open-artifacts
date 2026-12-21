// #4270 P08: GET /api/v1/desktop/feed. The desktop app reads the caller's open
// Ask cards and unread agent replies and mentions with its own token (the full
// PAT /auth/desktop/token mints), and a `since` cursor returns only newer
// items. Gated behind Quonfig `desktop.app`: 404 when off.
import { env } from "cloudflare:workers";
import type { Client } from "@modelcontextprotocol/client";
import {
  type CommentList,
  DESKTOP_APP_FLAG,
  type DesktopFeed,
  DesktopFeedSchema,
  type Member,
  newId,
  R,
} from "@oa/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { noteMissedTurn } from "../src/ai/continuation-notice.js";
import { ensureScopeAndAllowance } from "../src/ai/credits.js";
import { createApp } from "../src/app.js";
import { callerOf } from "../src/auth/authz.js";
import { createPat } from "../src/auth/pat.js";
import type { Env } from "../src/env.js";
import {
  desktopProofKey,
  recordDesktopProof,
} from "../src/mcp/desktop-connection.js";
import { publish } from "../src/services/artifacts.js";
import {
  DESKTOP_FEED_OVERLAP_MS,
  desktopFeedOf,
} from "../src/services/desktop-feed.js";
import { writeInboxItems } from "../src/services/inbox-items.js";
import { DEFAULT_PREFS, putPrefs } from "../src/services/notification-prefs.js";
import { putShare } from "../src/services/shares.js";
import { getUser } from "../src/services/users.js";
import { api, login, requestCallerFor } from "./helpers.js";
import {
  APP,
  callWorker,
  close,
  connect,
  settle,
  textOf,
  tool,
} from "./mcp-helpers.js";

const app = createApp();
const E = env as unknown as Env;
const E_ON = { ...E, FLAG_OVERRIDES: `${DESKTOP_APP_FLAG}=true` } as Env;
const E_OFF = { ...E, FLAG_OVERRIDES: `${DESKTOP_APP_FLAG}=false` } as Env;
const tag = newId().slice(0, 6).toLowerCase();

type U = {
  cookie: string;
  userId: string;
  member: Member;
  email: string;
  handle: string;
  /** What the desktop app holds: a full personal token. */
  token: string;
  /** The person's agent, connected over MCP. */
  agent: Client;
};

const clients: Client[] = [];
afterAll(async () => {
  await Promise.all(clients.map((c) => close(c)));
});

async function mk(prefix: string, agentName: string): Promise<U> {
  const email = `${prefix}-${tag}@acme.test`;
  const l = await login(email, "member");
  const handle = `${prefix}-${tag}`.toLowerCase();
  await E.DB.prepare(
    "update users set name = ?, display_name = ?, handle = ? where id = ?",
  )
    .bind(`Name ${prefix}`, `Name ${prefix}`, handle, l.userId)
    .run();
  const member = (await getUser(E, l.userId)) as Member;
  const { token } = await createPat(E, l.userId, "Open Artifacts Desktop");
  const agent = await connect((await createPat(E, l.userId, "agent")).token, {
    clientInfo: { name: agentName, version: "1.0.0" },
  });
  clients.push(agent);
  return { ...l, member, email, handle, token, agent };
}

let me: U;
let mate: U;
beforeAll(async () => {
  me = await mk("feed-me", "scout");
  mate = await mk("feed-mate", "helper");
});

/** A page `owner` owns, with `readers` as commenters. */
async function mkPage(owner: U, readers: U[] = []): Promise<string> {
  const { id } = await publish(
    E,
    owner.member,
    {
      title: "Launch plan",
      format: "html",
      content: "<p>plan</p>",
      visibility: "private",
      comments: "everyone",
    } as never,
    null,
    undefined,
    "create",
  );
  for (const r of readers)
    await putShare(E, owner.member, id, { email: r.email, role: "commenter" });
  // The shares wrote their own items; each test starts with none.
  await E.DB.prepare("delete from inbox_items where artifact_id = ?")
    .bind(id)
    .run();
  return id;
}

const sc = <T>(r: Awaited<ReturnType<typeof tool>>) => {
  expect(r.isError, textOf(r)).toBeFalsy();
  return r.structuredContent as T;
};

const OPTIONS = [
  { id: "ship", label: "Ship it" },
  { id: "hold", label: "Hold" },
];

/** The person's own agent puts an Ask card to them, as an agent does: over MCP. */
async function agentAsks(u: U, id: string, question: string) {
  const r = sc<{ threadId: string; commentId: string }>(
    await tool(u.agent, "add_comment", {
      id,
      body: "A decision for you",
      ask: { question, options: OPTIONS, to: [{ key: "me" }] },
    }),
  );
  await settle(u.agent);
  return r;
}

/** An agent replies in a thread, over MCP. */
async function agentReplies(u: U, id: string, threadId: string, body: string) {
  const r = sc<{ threadId: string; commentId: string }>(
    await tool(u.agent, "add_comment", { id, threadId, body }),
  );
  await settle(u.agent);
  return r;
}

/** A person types a new thread in the web app. */
async function typesThread(u: U, id: string, body: string): Promise<string> {
  const r = await api(app, R.comments(id), u.cookie, {
    method: "POST",
    body: { anchor: { kind: "note" }, body },
  });
  expect(r.status).toBe(201);
  return ((await r.json()) as { id: string }).id;
}

async function feed(u: U, since?: string): Promise<DesktopFeed> {
  const q = since === undefined ? "" : `?since=${encodeURIComponent(since)}`;
  const r = await api(app, `${R.desktopFeed}${q}`, u.token, {}, E_ON);
  expect(r.status).toBe(200);
  // The answer is the published contract, nothing looser.
  return DesktopFeedSchema.parse(await r.json());
}
const on = (f: DesktopFeed, id: string) =>
  f.items.filter((i) => i.artifact.id === id);

/** An agent's name as the comments API shows it to `u`. */
async function shownName(u: U, id: string, commentId: string) {
  const list = (await (
    await api(app, R.comments(id), u.cookie)
  ).json()) as CommentList;
  const c = list.threads
    .flatMap((t) => t.comments)
    .find((x) => x.id === commentId);
  expect(c?.author.kind).toBe("agent");
  return c?.author.name as string;
}

describe("GET /api/v1/desktop/feed: the flag (#4270)", () => {
  it("is 404 with desktop.app off: a token, a browser session and no credential alike", async () => {
    const id = await mkPage(me);
    await agentAsks(me, id, "Does the flag hide this?");
    for (const auth of [me.token, me.cookie, null]) {
      const r = await api(app, R.desktopFeed, auth, {}, E_OFF);
      expect(r.status).toBe(404);
      expect(await r.text()).not.toContain("Does the flag hide this?");
    }
    // Off is the default: no override at all is 404 too.
    const unset = await api(app, R.desktopFeed, me.token, {}, {
      ...E,
      FLAG_OVERRIDES: "",
    } as Env);
    expect(unset.status).toBe(404);
  });

  it("with desktop.app on: 200 for the desktop token and a browser session, 401 signed out, 403 for a read-only token", async () => {
    expect((await api(app, R.desktopFeed, me.token, {}, E_ON)).status).toBe(
      200,
    );
    expect((await api(app, R.desktopFeed, me.cookie, {}, E_ON)).status).toBe(
      200,
    );
    expect((await api(app, R.desktopFeed, null, {}, E_ON)).status).toBe(401);
    const readOnly = (await createPat(E, me.userId, "read only", "read")).token;
    expect((await api(app, R.desktopFeed, readOnly, {}, E_ON)).status).toBe(
      403,
    );
  });
});

describe("GET /api/v1/desktop/feed: what it holds (#4270)", () => {
  it("applies the member's interruption level and pause without losing tray items", async () => {
    const owner = await mk("feed-prefs", "scout");
    const id = await mkPage(owner);
    await agentAsks(owner, id, "Ready?");
    const thread = await typesThread(owner, id, "Status?");
    await agentReplies(owner, id, thread, "Drafting");
    await agentReplies(owner, id, thread, `@${owner.handle} ready`);
    const first = await feed(owner);
    expect(first.notifications).toEqual({
      interrupt: "mentions",
      lockScreenDetail: false,
    });
    expect(
      on(first, id)
        .map((i) => i.kind)
        .sort(),
    ).toEqual(["ask", "mention", "reply"]);
    await putPrefs(E, owner.userId, {
      ...DEFAULT_PREFS,
      interrupt: "everything",
      lockScreenDetail: true,
    });
    expect((await feed(owner, first.cursor)).notifications).toEqual({
      interrupt: "everything",
      lockScreenDetail: true,
    });
    for (const change of [
      { interrupt: "none" },
      { pausedUntil: new Date(Date.now() + 3600000).toISOString() },
    ]) {
      await putPrefs(E, owner.userId, { ...DEFAULT_PREFS, ...change });
      const muted = await feed(owner);
      expect(muted.notifications?.interrupt).toBe("none");
      expect(muted.counts.asks).toBe(1);
    }
  });

  it("an agent's Ask card shows with the agent's name, the question and the artifact id", async () => {
    const id = await mkPage(me);
    const asked = await agentAsks(me, id, "Ship the launch plan today?");
    const f = await feed(me);
    const items = on(f, id);
    expect(items).toHaveLength(1);
    const item = items[0];
    expect(item).toMatchObject({
      id: `ask:${asked.commentId}`,
      kind: "ask",
      text: "Ship the launch plan today?",
      artifact: { id, title: "Launch plan" },
      href: `/a/${id}?thread=${encodeURIComponent(asked.threadId)}`,
    });
    expect(item?.actor.kind).toBe("agent");
    expect(item?.actor.name).toBe(await shownName(me, id, asked.commentId));
    expect(item?.actor.name.length).toBeGreaterThan(0);
    expect(Number.isNaN(Date.parse(item?.createdAt ?? ""))).toBe(false);
    expect(f.counts.asks).toBeGreaterThanOrEqual(1);
    expect(f.cursor.length).toBeGreaterThan(0);
  });

  it("keeps a missed continuation in one private Inbox across a new grant, never the desktop feed", async () => {
    const id = await mkPage(me, [mate]);
    const threadId = await typesThread(me, id, "Continue here");
    const now = Date.now();
    const event = {
      userId: me.userId,
      artifactId: id,
      threadId,
      source: "answer",
      model: "test",
      delivery: [newId()],
      reason: "reserved",
      now,
    } as const;
    const record = () =>
      noteMissedTurn(E, { ...event, delivery: [...event.delivery] });
    await record();
    const rows = async () =>
      (
        await E.DB.prepare(
          "SELECT user_id,key,excerpt,created_at FROM inbox_items WHERE artifact_id=?",
        )
          .bind(id)
          .all()
      ).results;
    const saved = await rows();
    expect(saved).toEqual([
      {
        user_id: me.userId,
        key: expect.stringMatching(/^assistant-limit:answer:reserved:/),
        excerpt: "Assistant couldn’t complete this request.",
        created_at: now,
      },
    ]);
    await ensureScopeAndAllowance(
      { ...E, HOSTED: "1" },
      { now: now + 32 * 86400000, tierOverride: "team", seatCountOverride: 2 },
    );
    await record();
    expect(await rows()).toEqual(saved);
    expect(on(await feed(me), id)).toEqual([]);
    expect(on(await feed(mate), id)).toEqual([]);
    await agentReplies(mate, id, threadId, "A real reply.");
    expect(on(await feed(me), id)).toMatchObject([
      { kind: "reply", text: "A real reply." },
    ]);
  });

  it("an agent's reply in a thread the caller typed in shows; a person's reply does not", async () => {
    const id = await mkPage(me, [mate]);
    const threadId = await typesThread(me, id, "Is the copy final?");
    const replied = await agentReplies(
      mate,
      id,
      threadId,
      "Yes, the copy is final.",
    );
    const person = await api(app, R.commentReplies(id, threadId), mate.cookie, {
      method: "POST",
      body: { body: "A person agrees." },
    });
    expect(person.status).toBe(201);
    const items = on(await feed(me), id);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      kind: "reply",
      text: "Yes, the copy is final.",
      artifact: { id, title: "Launch plan" },
      href: `/a/${id}?thread=${encodeURIComponent(threadId)}`,
    });
    expect(items[0]?.actor.kind).toBe("agent");
    expect(items[0]?.actor.name).toBe(
      await shownName(me, id, replied.commentId),
    );
    // The replier's own feed holds nothing of it.
    expect(on(await feed(mate), id)).toEqual([]);
  });

  it("shows the caller's own agent reply once and gives a personal mention precedence", async () => {
    const id = await mkPage(me);
    const threadId = await typesThread(me, id, "Draft the summary");
    const plain = await agentReplies(me, id, threadId, "Working on it.");
    const before = await feed(me);
    expect(on(before, id)).toMatchObject([
      {
        kind: "reply",
        text: "Working on it.",
        href: `/a/${id}?thread=${threadId}`,
        actor: {
          kind: "agent",
          name: await shownName(me, id, plain.commentId),
        },
      },
    ]);
    const named = await agentReplies(
      me,
      id,
      threadId,
      `@${me.handle} the summary is ready.`,
    );
    const after = await feed(me, before.cursor);
    expect(after.counts).toEqual(before.counts);
    const profile = (await (await api(app, R.me, me.cookie)).json()) as {
      inbox: { needsYou: number };
    };
    expect(after.counts.needsYou).toBe(profile.inbox.needsYou);
    const items = on(after, id);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: "mention" });
    expect(items[0]?.text).toContain("the summary is ready.");
    expect(items[0]?.actor.kind).toBe("agent");
    expect(items[0]?.actor.name).toBe(await shownName(me, id, named.commentId));
  });

  it("shows a follow-up from the caller's agent after the caller only picked an Ask option", async () => {
    const id = await mkPage(me);
    const ask = await agentAsks(me, id, "Ship today?");
    const answer = await api(
      app,
      R.commentAnswer(id, ask.threadId, ask.commentId),
      me.cookie,
      { method: "POST", body: { optionId: "ship" } },
    );
    expect(answer.status).toBe(200);
    await agentReplies(me, id, ask.threadId, "Shipped.");
    expect(on(await feed(me), id)).toMatchObject([
      { kind: "reply", text: "Shipped." },
    ]);
  });

  it("another member's token reads none of the caller's items", async () => {
    const id = await mkPage(me, [mate]);
    await agentAsks(me, id, "Only for me?");
    expect(on(await feed(me), id)).toHaveLength(1);
    expect(on(await feed(mate), id)).toEqual([]);
  });

  it("an answered ask, an ask put off and a read reply leave the feed", async () => {
    const id = await mkPage(me, [mate]);
    const answered = await agentAsks(me, id, "Answer me?");
    const later = await agentAsks(me, id, "Put me off?");
    const threadId = await typesThread(me, id, "Any news?");
    await agentReplies(mate, id, threadId, "News is in.");
    const before = await feed(me);
    expect(
      on(before, id)
        .map((i) => i.kind)
        .sort(),
    ).toEqual(["ask", "ask", "reply"]);

    const pick = await api(
      app,
      R.commentAnswer(id, answered.threadId, answered.commentId),
      me.cookie,
      { method: "POST", body: { optionId: "ship" } },
    );
    expect(pick.status).toBe(200);
    const off = await api(
      app,
      R.meInboxLater(`ask:${later.commentId}`),
      me.cookie,
      { method: "POST", body: { until: "hour" } },
    );
    expect(off.status).toBe(200);
    const reply = on(before, id).find((i) => i.kind === "reply");
    const read = await api(app, R.meInboxRead, me.cookie, {
      method: "POST",
      body: { ids: [reply?.id] },
    });
    expect(read.status).toBe(200);

    const after = await feed(me);
    expect(on(after, id)).toEqual([]);
    expect(after.counts.asks).toBe(before.counts.asks - 2);
  });
});

describe("GET /api/v1/desktop/feed: the cursor (#4270)", () => {
  it("a cursor returns only newer items, oldest first", async () => {
    const id = await mkPage(me, [mate]);
    const first = await agentAsks(me, id, "First question?");
    const one = await feed(me);
    expect(on(one, id).map((i) => i.id)).toEqual([`ask:${first.commentId}`]);

    // Nothing new: nothing sent, though the ask still waits.
    const idle = await feed(me, one.cursor);
    expect(idle.items).toEqual([]);
    expect(idle.counts.asks).toBe(one.counts.asks);

    const threadId = await typesThread(me, id, "And the budget?");
    await agentReplies(mate, id, threadId, "The budget is approved.");
    const second = await agentAsks(me, id, "Second question?");

    const two = await feed(me, idle.cursor);
    expect(two.items.map((i) => [i.kind, i.text])).toEqual([
      ["reply", "The budget is approved."],
      ["ask", "Second question?"],
    ]);
    expect(two.items[1]?.id).toBe(`ask:${second.commentId}`);
    expect(two.counts.asks).toBe(one.counts.asks + 1);
    // The same cursor again answers the same; the new one answers nothing.
    expect((await feed(me, idle.cursor)).items.map((i) => i.id)).toEqual(
      two.items.map((i) => i.id),
    );
    expect((await feed(me, two.cursor)).items).toEqual([]);
    // No cursor: everything that waits now, the first ask included.
    expect(
      on(await feed(me), id)
        .map((i) => i.text)
        .sort(),
    ).toEqual([
      "First question?",
      "Second question?",
      "The budget is approved.",
    ]);
  });

  it("a row that lands late is sent once; one older than the window is not", async () => {
    const u = await mk("feed-late", "scout");
    const id = await mkPage(u, [mate]);
    const caller = requestCallerFor(callerOf(u.member)) as Parameters<
      typeof desktopFeedOf
    >[1];
    let n = 0;
    const row = (at: number, excerpt: string) =>
      writeInboxItems(E, [
        {
          userId: u.userId,
          kind: "reply",
          key: `reply:late-${tag}-${n++}`,
          artifactId: id,
          threadId: "thread-late",
          commentId: `c-late-${n}`,
          actor: {
            kind: "user",
            ref: mate.userId,
            agent: { name: "helper", via: null },
          },
          excerpt,
          at,
        },
      ]);
    const T = Date.now() + 60 * 60_000;
    await row(T - 10_000, "on time");
    const one = await desktopFeedOf(E, caller, undefined, {}, T);
    expect(one.items.map((i) => i.text)).toEqual(["on time"]);

    // Written after the first read, but dated before it: inside the window.
    await row(T - 5_000, "late");
    // Dated before the window: a cursor never reaches back that far.
    await row(T - DESKTOP_FEED_OVERLAP_MS - 60_000, "too old");
    const two = await desktopFeedOf(E, caller, one.cursor, {}, T + 1_000);
    expect(two.items.map((i) => i.text)).toEqual(["late"]);
    const three = await desktopFeedOf(E, caller, two.cursor, {}, T + 2_000);
    expect(three.items).toEqual([]);
    // Long after, with the last cursor: still nothing twice.
    const four = await desktopFeedOf(
      E,
      caller,
      three.cursor,
      {},
      T + 10 * DESKTOP_FEED_OVERLAP_MS,
    );
    expect(four.items).toEqual([]);
    // A new one after a long gap is still found from an old cursor.
    await row(T + 5 * DESKTOP_FEED_OVERLAP_MS, "after the gap");
    const five = await desktopFeedOf(
      E,
      caller,
      three.cursor,
      {},
      T + 10 * DESKTOP_FEED_OVERLAP_MS,
    );
    expect(five.items.map((i) => i.text)).toEqual(["after the gap"]);
  });

  it("does not replay a burst larger than the cursor at one timestamp", async () => {
    const u = await mk("feed-burst", "scout");
    const id = await mkPage(u, [mate]);
    const at = Date.now();
    const rows = Array.from({ length: 101 }, (_, n) => ({
      userId: u.userId,
      kind: "reply" as const,
      key: `reply:burst-${tag}-${n}`,
      artifactId: id,
      threadId: "burst",
      commentId: `burst-${n}`,
      actor: {
        kind: "user" as const,
        ref: mate.userId,
        agent: { name: "helper", via: null },
      },
      excerpt: `burst-${n}`,
      at,
    }));
    for (let i = 0; i < rows.length; i += 10)
      await writeInboxItems(E, rows.slice(i, i + 10));
    const first = await feed(u);
    expect(first.items).toHaveLength(101);
    expect((await feed(u, first.cursor)).items).toEqual([]);
  });

  it("a cursor that is not one of ours is 400", async () => {
    for (const bad of [
      "nope",
      "e30",
      btoa(JSON.stringify({ f: "x", i: [] })),
    ]) {
      const r = await api(
        app,
        `${R.desktopFeed}?since=${encodeURIComponent(bad)}`,
        me.token,
        {},
        E_ON,
      );
      expect(r.status, bad).toBe(400);
    }
  });
});

describe("Desktop MCP receipts (#4746)", () => {
  const attempt = crypto.randomUUID();
  const query = (token: string, start?: string, e = E_ON, prove = false) =>
    callWorker(
      new Request(APP + R.desktopConnections, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(
          start
            ? {
                [prove ? "prove" : "start"]: {
                  client: "cursor",
                  attempt: start,
                },
              }
            : {},
        ),
      }),
      e,
    );
  const initialize = (token: string, name: string) =>
    callWorker(
      new Request(`${APP}/mcp?oa_setup=${attempt}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 12,
          method: "initialize",
          params: {
            clientInfo: { name, version: "1" },
            protocolVersion: "2025-03-26",
            capabilities: {},
          },
        }),
      }),
      E_ON,
    );
  it("requires the flag, a full token, the right app, owner, setup and successful initialize", async () => {
    expect((await query(me.token, attempt, E_OFF)).status).toBe(404);
    const res = await query(me.token, attempt);
    expect(await res.json()).toMatchObject({
      origin: APP,
      connections: [{ client: "cursor", attempt, state: "added" }],
    });
    const state = async () =>
      (
        (await (await query(me.token)).json()) as {
          connections: { state: string }[];
        }
      ).connections[0]?.state;
    expect(await (await query(mate.token)).json()).toMatchObject({
      connections: [],
    });
    expect((await initialize(me.token, "codex")).status).toBe(200);
    expect(await state()).toBe("added");
    expect((await initialize(mate.token, "Cursor")).status).toBe(200);
    expect(await state()).toBe("wrong");
    expect((await initialize(me.token, "Cursor")).status).toBe(200);
    expect(await state()).toBe("verified");
    expect((await initialize("invalid", "Cursor")).status).toBe(401);
    expect(await state()).toBe("auth");
    await query(me.token, crypto.randomUUID());
    await initialize(me.token, "Cursor");
    expect(await state()).toBe("added");
  });
  it("only credits the first page of an armed test and the same machine and agent reading it", async () => {
    const url = `${APP}/mcp?oa_setup=${attempt}`;
    const key = (machine: string, agent?: string) =>
      desktopProofKey(
        new Request(url, {
          method: "POST",
          headers: { "X-OA-Desktop-Session": "d".repeat(32) },
        }),
        machine,
        agent,
      );
    expect(
      desktopProofKey(new Request(url, { method: "POST" }), "laptop"),
    ).toBeUndefined();
    const proof = async () => {
      const { connections } = (await (await query(me.token)).json()) as {
        connections: { proof?: unknown }[];
      };
      return connections[0]?.proof;
    };
    const publish = async (id: string) => {
      const k = key("laptop", "publisher");
      if (!k) throw Error("No proof key");
      await recordDesktopProof(E_ON, me.userId, k, "published", id);
    };
    await query(me.token, attempt);
    await initialize(me.token, "Cursor");
    const id = newId();
    await publish(id);
    expect(await proof()).toBeUndefined();
    await query(mate.token, attempt, E_ON, true);
    expect(await proof()).toBeUndefined();
    await query(me.token, attempt, E_ON, true);
    await publish(id);
    const other = newId();
    await publish(other);
    const receipt = key("laptop", "publisher");
    if (!receipt) throw Error("No proof key");
    for (const [k, user, page] of [
      [key("desktop", "publisher"), me.userId, id],
      [key("laptop", "other"), me.userId, id],
      [key("laptop"), me.userId, id],
      [receipt, mate.userId, id],
      [receipt, me.userId, other],
      [{ ...receipt, at: receipt.at + 31 * 60_000 }, me.userId, id],
    ] as const) {
      if (!k) throw Error("No proof key");
      await recordDesktopProof(E_ON, user, k, "delivered", page);
      expect(await proof()).toEqual({ artifactId: id, delivered: false });
    }
    await recordDesktopProof(E_ON, me.userId, receipt, "delivered", id);
    expect(await proof()).toEqual({ artifactId: id, delivered: true });
    await query(me.token, crypto.randomUUID());
    expect(await proof()).toBeUndefined();
  });
});
