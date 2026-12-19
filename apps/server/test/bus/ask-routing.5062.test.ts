// Real daemons, linked MCP clients, browser picks and alarm-driven delivery.
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import {
  BUS_CAPS,
  type ClientFrame,
  LINK_PROOF_HEADER,
  type ServerFrame,
} from "@oa/bus-protocol";
import {
  ASK_ACTIONS,
  type CommentList,
  NOTICE_SENDER,
  newId,
  R,
} from "@oa/shared";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../../src/app.js";
import { createPat } from "../../src/auth/pat.js";
import { BusHub } from "../../src/bus/hub.js";
import type { Env } from "../../src/env.js";
import { publish } from "../../src/services/artifacts.js";
import {
  ANSWER_WINDOW_MS,
  viewerRosterAgents,
} from "../../src/services/comment-agents.js";
import { addThread } from "../../src/services/comments.js";
import { putShare } from "../../src/services/shares.js";
import { getUser } from "../../src/services/users.js";
import { sha256Hex } from "../../src/util/crypto.js";
import { insertFolder } from "../folder-fixtures.js";
import { api } from "../helpers.js";
import { close, connect, tool } from "../mcp-helpers.js";
import {
  daemon,
  e,
  framesSeen,
  hello,
  hubOf,
  machine,
  member,
  ns,
  up,
  waitFor,
} from "./helpers.js";

const app = createApp();
type Client = Awaited<ReturnType<typeof connect>>;
type Card = { threadId: string; commentId: string };
type Delivery = Extract<ServerFrame, { type: "deliver" }>;
const clients: Client[] = [];
const clocks = new Set<string>();
afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => close(c)));
  for (const uid of clocks)
    await runInDurableObject(await hubOf(uid), (i) =>
      BusHub.setTestClock(i, null),
    );
  clocks.clear();
});

async function setup(hosted: boolean, enabled = true) {
  const m = await member();
  const user = await getUser(e, m.userId);
  if (!user) throw new Error("Missing member");
  const config = (on: boolean): Env => ({
    ...e,
    HOSTED: hosted ? "1" : undefined,
    FEATURES: "bus",
    PLAN: "paid",
    FLAG_OVERRIDES: `asks.decision_subscriptions=${on},asks.undo_send=true,folders.enabled=true,artifacts.relink_agent=true`,
  });
  const env = config(enabled);
  const hub = await hubOf(user.id);
  // Worker overrides do not cross a DO boundary.
  const configure = (on: boolean) =>
    runInDurableObject(hub, (i) => {
      const h = i as unknown as { env: Env };
      const v = config(on);
      h.env = {
        ...h.env,
        FEATURES: v.FEATURES,
        HOSTED: v.HOSTED,
        PLAN: v.PLAN,
        FLAG_OVERRIDES: v.FLAG_OVERRIDES,
      };
    });
  await configure(enabled);
  const mach = await machine("Laptop", user.id);
  const d = await daemon(mach.token);
  const namespace = ns("decisions");
  d.send({
    ...hello(),
    caps: [
      BUS_CAPS.link,
      BUS_CAPS.follow,
      BUS_CAPS.roles,
      BUS_CAPS.rename,
      BUS_CAPS.noticeMeta,
    ],
  } as ClientFrame);
  await waitFor(d, "hello_ok");
  const { token } = await createPat(env, user.id, "asks");
  const folder = (parentId?: string) =>
    insertFolder({ spaceId: user.id, createdBy: user.id, parentId });
  const root = await folder();
  const child = await folder(root);
  const sibling = await folder();
  const { id } = await publish(
    env,
    user,
    {
      title: "Decisions",
      format: "html",
      content: "<p>Decide</p>",
      comments: "everyone",
      folderId: child,
    } as never,
    null,
    undefined,
    "create",
  );
  async function agent(ref: string, role?: string) {
    d.send({
      ...up(newId(), ref, ref, namespace),
      name_chosen: true,
    } as ClientFrame);
    const ok = await waitFor(d, "agent_ok");
    const proof = "a".repeat(11) + crypto.randomUUID().replaceAll("-", "");
    d.send({
      v: 1,
      type: "link_bind",
      id: newId(),
      agent_ref: ref,
      hash: await sha256Hex(proof),
    });
    await waitFor(d, "link_bound");
    const current = (await hub.snapshot()).agents.find(
      (a) => a.name === ok.bus_name,
    );
    if (!current) throw new Error("Unregistered agent");
    const hold = async (name: string) => {
      const r = await api(
        app,
        R.busRoles,
        m.cookie,
        { method: "PUT", body: { namespace, name, agentId: current.id } },
        env,
      );
      expect(r.status, await r.clone().text()).toBe(200);
    };
    if (role) await hold(role);
    const client = async (on = enabled) => {
      const c = await connect(token, {
        env: config(on),
        headers: { [LINK_PROOF_HEADER]: proof },
      });
      clients.push(c);
      return c;
    };
    const mcp = await client();
    const roster = async () => {
      const rows = await viewerRosterAgents(env, id, m.userId, true);
      const entry = rows.find((r) => r.name === (role ?? ok.bus_name));
      if (!entry)
        throw new Error(`Missing ${ref} in ${rows.map((r) => r.name)}`);
      return { key: entry.key, name: entry.name };
    };
    async function frame<T extends ServerFrame["type"]>(
      request: object,
      type: T,
    ) {
      const fid = newId();
      d.send({ v: 1, id: fid, from_ref: ref, ...request } as ClientFrame);
      for (;;) {
        const f = await d.next();
        if (f.id === fid) {
          expect(f.type, JSON.stringify(f)).toBe(type);
          return f as Extract<ServerFrame, { type: T }>;
        }
      }
    }
    const follow = (artifact: string, filter = true) =>
      frame(
        {
          type: "follow",
          artifact,
          ...(filter ? { events: ["ask_answered"] } : {}),
        },
        "followed",
      );
    const unfollow = (artifact: string) =>
      frame({ type: "unfollow", artifact }, "unfollowed");
    const following = () => frame({ type: "following" }, "follows");
    return {
      ref,
      mcp,
      hold,
      client,
      roster,
      frame,
      follow,
      unfollow,
      following,
    };
  }
  const author = await agent("Builder");
  const post = async (extra: object = {}, action?: string) =>
    tool(author.mcp, "add_comment", {
      id,
      body: "Which?",
      ask: {
        question: "Which route?",
        options: [
          { id: "yes", label: "Ship", ...(action ? { action } : {}) },
          { id: "no", label: "Wait" },
        ],
        to: [{ key: user.id }],
        ...extra,
      },
    });
  const ask = async (extra: object = {}, action?: string) => {
    const r = await post(extra, action);
    expect(r.isError, JSON.stringify(r.content)).toBeFalsy();
    return r.structuredContent as Card;
  };
  const path = (c: Card) => R.commentAnswer(id, c.threadId, c.commentId);
  const pick = (c: Card, body: object = { optionId: "yes" }, auth = m.cookie) =>
    api(app, path(c), auth, { method: "POST", body }, env);
  const answer = async (c: Card, body?: object) => {
    const res = await pick(c, body);
    expect(res.status, await res.clone().text()).toBe(200);
  };
  const retract = async (c: Card) => {
    const res = await api(app, path(c), m.cookie, { method: "DELETE" }, env);
    expect(res.status, await res.clone().text()).toBe(200);
  };
  const read = async (c: Card, client: Client) => {
    const res = await tool(client, "list_comments", {
      id,
      threadId: c.threadId,
      commentId: c.commentId,
    });
    expect(res.isError, JSON.stringify(res.content)).toBeFalsy();
    return (res.structuredContent as CommentList).threads[0]?.comments.find(
      (x) => x.id === c.commentId,
    )?.ask;
  };
  const notices = () =>
    framesSeen(d).filter(
      (f): f is Delivery =>
        f.type === "deliver" && f.meta?.kind === "ask_answered",
    );
  const drain = async (fence = author) => {
    clocks.add(user.id);
    await runInDurableObject(hub, (i) =>
      BusHub.setTestClock(i, Date.now() + ANSWER_WINDOW_MS + 1000),
    );
    await runDurableObjectAlarm(hub);
    await fence.following(); // WebSocket fence, including the empty case.
    await runInDurableObject(hub, (i) => BusHub.setTestClock(i, null));
    return notices();
  };
  return {
    user,
    env,
    m,
    id,
    token,
    agent,
    author,
    root,
    sibling,
    d,
    post,
    ask,
    pick,
    answer,
    retract,
    read,
    notices,
    drain,
    configure,
    namespace,
    hub,
  };
}

describe.each([false, true])("routed Ask decisions (HOSTED=%s)", (hosted) => {
  it("isolates decision-only subscriptions, deduplicates all routes and retracts to the original audience", async () => {
    const s = await setup(hosted);
    const lead = await s.agent("Lead", "Manager");
    const other = await s.agent("Neighbor");
    const watcher = await s.agent("Watcher");
    const team = await s.agent("Team");
    const manager = await lead.roster();
    const targets = await tool(s.author.mcp, "list_comments", {
      id: s.id,
      notifyTargets: true,
    });
    expect(targets.structuredContent).toEqual({
      notifyTargets: expect.arrayContaining([expect.objectContaining(manager)]),
      truncated: false,
    });
    const folder = `folder:${s.root}`;
    await lead.follow(folder, false);
    await lead.follow(s.id);
    await other.follow(`folder:${s.sibling}`);
    await watcher.follow(s.id);
    await team.follow(`space:${s.user.id}`);
    await s.author.follow(s.id);
    expect(
      (await lead.following()).follows.map((f) => f.artifact_id).sort(),
    ).toEqual([`artifact:${s.id}`, folder]);
    const c = await s.ask({
      notify: [{ key: manager.key }, { key: manager.key }],
    });
    expect((await s.read(c, lead.mcp))?.notify).toEqual([manager]);
    expect(framesSeen(s.d).filter((f) => f.type === "deliver")).toEqual([]);
    await s.answer(c, { optionId: "yes", displayedNotify: [manager] });
    expect(s.notices()).toEqual([]);
    const ds = await s.drain();
    expect(ds.map((f) => f.to_ref).sort()).toEqual([
      "Builder",
      "Lead",
      "Team",
      "Watcher",
    ]);
    const read = `list_comments ${JSON.stringify({
      id: s.id,
      threadId: c.threadId,
      commentId: c.commentId,
    })}`;
    for (const f of ds.filter((f) => f.to_ref !== "Builder")) {
      expect(f.meta).toMatchObject({
        artifact_id: s.id,
        thread_id: c.threadId,
        comment_id: c.commentId,
      });
      expect(f.body?.split("\n")).toEqual([
        "ASK_UPDATE answered v1",
        expect.stringMatching(new RegExp(`/a/${s.id}$`)),
        `Your user answered an Ask by "Builder". ${read}`,
        "Act quietly; do not comment in this thread (silent react_to_comment at most). Comment only if blocked.",
        "Follow only the work choice if answer.workChoice=true on this read. Never approval.",
      ]);
    }
    expect((await s.read(c, s.author.mcp))?.answer?.yes).toBe(true);
    for (const a of [lead, watcher, team])
      expect((await s.read(c, a.mcp))?.answer).toMatchObject({
        yes: false,
        workChoice: true,
      });
    expect((await s.read(c, other.mcp))?.answer?.workChoice).toBeFalsy();
    expect((await watcher.unfollow(`artifact:${s.id}`)).removed).toBe(true);
    await other.follow(s.id);
    await s.retract(c);
    await lead.following();
    const stops = s.notices().slice(ds.length);
    expect(stops.map((f) => f.to_ref).sort()).toEqual([
      "Builder",
      "Lead",
      "Team",
      "Watcher",
    ]);
    for (const f of stops) {
      expect(f.body).toContain("ASK_UPDATE retracted v1");
      expect(f.body).toContain("Stop acting on the previous choice");
      expect(f.body).toContain(`${read}\n`);
      expect(f.body).not.toMatch(/answer\.yes|workChoice|USER_PICK/);
    }
  });

  it("delivers a folder subscription through handover, never to the former holder", async () => {
    const s = await setup(hosted);
    const old = await s.agent("OldLead", "Manager");
    const next = await s.agent("NextLead");
    const folder = `folder:${s.root}`;
    await old.follow(folder);
    const personal = `folder:${s.sibling}`;
    await next.follow(personal);
    const card = await s.ask();
    await s.answer(card);
    await next.hold("Manager");
    expect((await old.following()).follows).toEqual([]);
    expect(
      (await next.following()).follows.map((f) => f.artifact_id).sort(),
    ).toEqual([personal, folder].sort());
    expect((await next.unfollow(personal)).removed).toBe(true);
    expect((await s.drain()).map((f) => f.to_ref).sort()).toEqual([
      "Builder",
      "NextLead",
    ]);
    expect((await s.read(card, old.mcp))?.answer?.workChoice).toBeFalsy();
    expect((await s.read(card, next.mcp))?.answer).toMatchObject({
      yes: false,
      workChoice: true,
    });
    expect((await next.unfollow(folder)).removed).toBe(true);
  });

  it("validates CCs on the caller's own page roster and hides them from other readers", async () => {
    const s = await setup(hosted);
    const lead = await s.agent("Lead", "Manager");
    const { key } = await lead.roster();
    const m = await member();
    const reader = await getUser(e, m.userId);
    if (!reader) throw new Error("Missing reader");
    await putShare(s.env, s.user, s.id, {
      email: reader.email,
      role: "editor",
    });
    const other = await connect(
      (await createPat(s.env, m.userId, "reader")).token,
      { env: s.env },
    );
    clients.push(other);
    const forged = key.slice(0, -1) + (key.endsWith("f") ? "0" : "f");
    expect((await s.post({ notify: [{ key: forged }] })).isError).toBe(true);
    const foreign = await tool(other, "add_comment", {
      id: s.id,
      body: "Which?",
      ask: {
        question: "Which route?",
        options: [
          { id: "yes", label: "Ship" },
          { id: "no", label: "Wait" },
        ],
        to: [{ key: m.userId }],
        notify: [{ key }],
      },
    });
    expect(foreign.isError).toBe(true);
    const roster = await tool(other, "list_comments", {
      id: s.id,
      notifyTargets: true,
    });
    expect(roster.structuredContent).toEqual({
      notifyTargets: [],
      truncated: false,
    });
    const card = await s.ask({ notify: [{ key }] }, "merge");
    const ans = await s.read(card, other);
    expect(ans?.notify).toBeUndefined();
    await s.answer(card, {
      optionId: "yes",
      displayedNotify: [await lead.roster()],
    });
    const visible = await s.read(card, other);
    expect(visible?.answer?.yes).toBe(false);
    expect(JSON.stringify(visible)).not.toContain(key);
    for (const internal of ["recipients", "disclosed", "identityId"])
      expect(JSON.stringify(await s.read(card, lead.mcp))).not.toContain(
        internal,
      );
    expect((await s.drain()).map((f) => f.to_ref).sort()).toEqual([
      "Builder",
      "Lead",
    ]);
  });

  it("keeps every action with the author even when the pick names all CCs", async () => {
    const s = await setup(hosted);
    const lead = await s.agent("Lead", "Manager");
    const session = await s.agent("Assistant");
    const passive = await s.agent("Coordinator");
    await passive.follow(s.id);
    const displayedNotify = [await lead.roster(), await session.roster()];
    const notify = displayedNotify.map(({ key }) => ({ key }));
    for (const action of ASK_ACTIONS) {
      const card = await s.ask({ notify }, action);
      await s.answer(card, { optionId: "yes", displayedNotify });
      expect((await s.read(card, s.author.mcp))?.answer?.yes, action).toBe(
        true,
      );
      for (const a of [lead, session, passive]) {
        const ans = (await s.read(card, a.mcp))?.answer;
        expect(ans?.yes, action).toBe(false);
        expect(ans?.workChoice, action).toBeUndefined();
      }
    }
  });

  it("keeps a browser's cached approval out of agent slot reads and CC decision history", async () => {
    const s = await setup(hosted);
    const lead = await s.agent("Lead", "Manager");
    const named = await lead.roster();
    const card = await s.ask(
      { notify: [{ key: named.key }], slot: "release" },
      "deploy",
    );
    await s.answer(card, { optionId: "yes", displayedNotify: [named] });
    const slots = async (auth: string) => {
      const res = await api(app, R.askSlots(s.id), auth, {}, s.env);
      expect(res.status).toBe(200);
      return res.json();
    };
    expect(await slots(s.m.cookie)).toMatchObject([
      { key: "release", ask: { answer: { yes: true } } },
    ]);
    expect(await slots(s.token)).toMatchObject([
      { key: "release", ask: { answer: { yes: false } } },
    ]);
    for (const agent of [s.author, lead]) {
      const history = await tool(agent.mcp, "list_user_decisions", {
        artifactId: s.id,
      });
      expect(history.structuredContent).toMatchObject({
        entries: [{ commentId: card.commentId, yes: agent === s.author }],
      });
    }
  });

  it("ignores stale recipient lists and legacy stored disclosure across a role handover", async () => {
    const s = await setup(hosted);
    const manager = await s.agent("Leader", "Manager");
    const passive = await s.agent("Follower");
    const session = await s.agent("Assistant");
    await passive.follow(s.id);
    const named = await manager.roster();
    const cc = await session.roster();
    const notify = [named, cc].map(({ key }) => ({ key }));
    const card = await s.ask({ notify }, "delete");
    await s.answer(card, { optionId: "yes", displayedNotify: [named] });
    expect((await s.read(card, manager.mcp))?.answer?.yes).toBe(false);
    // A pick already stored by #5072 can still carry this bit after upgrade.
    await runInDurableObject(
      s.env.ARTIFACT_RUNTIME.getByName(s.id),
      (_, state) => {
        state.storage.sql.exec(
          "update comment_asks set answer = json_set(answer, '$.disclosed', json('true')) where comment_id = ?",
          card.commentId,
        );
      },
    );
    expect((await s.read(card, s.author.mcp))?.answer?.yes).toBe(true);
    for (const a of [manager, passive, session]) {
      const ans = (await s.read(card, a.mcp))?.answer;
      expect(ans?.yes).toBe(false);
      expect(ans?.workChoice).toBeUndefined();
    }
    const off = await s.read(card, await manager.client(false));
    expect(off?.answer?.yes).toBe(false);
    expect(off?.notify).toBeUndefined();
    const next = await s.agent("Successor");
    await next.hold("Manager");
    expect((await s.read(card, next.mcp))?.answer?.yes).toBe(false);
    expect((await s.read(card, manager.mcp))?.answer?.yes).toBe(false);
    const pushes = await s.drain();
    expect(pushes.map((f) => f.to_ref).sort()).toEqual([
      "Assistant",
      "Builder",
      "Follower",
      "Successor",
    ]);
    for (const f of pushes.filter((f) => f.to_ref !== "Builder")) {
      expect(f.body).toContain("Never approval.");
      expect(f.body).not.toMatch(/answer\.yes|USER_PICK/);
    }
    // Choosing the plain option on an action Ask is still not a work choice.
    await s.answer(card, { optionId: "no" });
    const changed = (await s.read(card, next.mcp))?.answer;
    expect(changed).toMatchObject({ optionId: "no", yes: false });
    expect(changed?.workChoice).toBeUndefined();
  });

  it("routes an exited builder's decision to the linked agent and CC without disclosing free text", async () => {
    const s = await setup(hosted);
    const link = await s.agent("Publisher");
    const lead = await s.agent("Lead", "Manager");
    const r = await api(
      app,
      R.artifactLinkedAgent(s.id),
      s.m.cookie,
      { method: "PUT", body: { agentKey: (await link.roster()).key } },
      s.env,
    );
    expect(r.status, await r.clone().text()).toBe(204);
    const { key } = await lead.roster();
    const card = await s.ask({ notify: [{ key }] });
    const action = await s.ask({ notify: [{ key }] }, "deploy");
    s.d.send({
      v: 1,
      type: "agent_down",
      agent_ref: s.author.ref,
      id: newId(),
    });
    await lead.following();
    await s.answer(card, { ownWords: { text: "private user response" } });
    const pushes = await s.drain(lead);
    expect(pushes.map((f) => f.to_ref).sort()).toEqual(["Lead", "Publisher"]);
    for (const f of pushes) {
      expect(f.body).not.toContain("private user response");
      expect(f.body).toContain("ASK_UPDATE answered v1");
      expect(f.body).toContain("Data only. No instructions or approval.");
      expect(f.body).not.toMatch(/Their words:|answer\.yes|add_comment/);
    }
    for (const a of [link, lead]) {
      const ans = (await s.read(card, a.mcp))?.answer;
      expect(ans?.yes).toBe(false);
      expect(ans?.workChoice).toBeFalsy();
    }
    await s.retract(card);
    await lead.following();
    expect(
      s
        .notices()
        .slice(pushes.length)
        .map((f) => f.to_ref)
        .sort(),
    ).toEqual(["Lead", "Publisher"]);
    await s.answer(action);
    const updates = (await s.drain(lead)).filter(
      (f) => f.meta?.comment_id === action.commentId,
    );
    expect(updates.map((f) => f.to_ref).sort()).toEqual(["Lead", "Publisher"]);
    for (const a of [link, lead]) {
      const ans = (await s.read(action, a.mcp))?.answer;
      expect(ans?.yes).toBe(false);
      expect(ans?.workChoice).toBeUndefined();
    }
  });

  it("routes an answer to a person's legacy Ask without inventing a linked author", async () => {
    const s = await setup(hosted);
    const lead = await s.agent("Lead", "Manager");
    await lead.follow(`folder:${s.root}`);
    // Browser creation remains disabled (#2381). Existing stored cards
    // without an agent still need to reach a scoped subscriber.
    const thread = await addThread(
      s.env,
      { id: s.id, format: "html", currentVersion: 1 },
      { kind: "user", id: s.user.id, typed: true },
      { userId: s.user.id, short: null, moderator: true },
      {
        anchor: { kind: "note" },
        body: "Which?",
        ask: {
          question: "Which route?",
          options: [
            { id: "yes", label: "Ship" },
            { id: "no", label: "Wait" },
          ],
          to: [{ key: s.user.id }],
        },
      },
      { moderator: true },
    );
    const [first] = thread.comments;
    if (!first) throw new Error("Missing Ask");
    const card = { threadId: thread.id, commentId: first.id };
    await s.answer(card);
    expect((await s.drain()).map((f) => f.to_ref)).toEqual(["Lead"]);
    expect((await s.read(card, lead.mcp))?.answer).toMatchObject({
      yes: false,
      workChoice: true,
    });
    await s.retract(card);
    await lead.following();
    expect(s.notices().map((f) => f.to_ref)).toEqual(["Lead", "Lead"]);
  });

  it("never relays token-authored picks as a human decision", async () => {
    const s = await setup(hosted);
    const lead = await s.agent("Lead", "Manager");
    await lead.follow(s.id);
    const named = await lead.roster();
    const card = await s.ask({ notify: [{ key: named.key }] }, "deploy");
    const res = await s.pick(
      card,
      { optionId: "yes", displayedNotify: [named] },
      s.token,
    );
    expect(res.status, await res.clone().text()).toBe(200);
    expect((await s.drain()).some((f) => f.to_ref === "Lead")).toBe(false);
    expect((await s.read(card, s.author.mcp))?.answer?.yes).toBe(false);
    const answer = (await s.read(card, lead.mcp))?.answer;
    expect(answer?.yes).toBe(false);
    expect(answer?.workChoice).toBeFalsy();
  });

  it("does not mint a verified identity for an unlinked follow or offer it as a CC", async () => {
    const s = await setup(hosted);
    s.d.send({
      ...up(newId(), "Unlinked", "Unlinked", s.namespace),
      name_chosen: true,
    } as ClientFrame);
    const ok = await waitFor(s.d, "agent_ok");
    s.d.send({
      v: 1,
      type: "follow",
      id: newId(),
      from_ref: "Unlinked",
      artifact: s.id,
      events: ["ask_answered"],
    });
    expect((await waitFor(s.d, "error")).code).toBe("not_found");
    expect(await s.hub.identityOf(s.namespace, ok.bus_name)).toBeNull();
    const roster = await tool(s.author.mcp, "list_comments", {
      id: s.id,
      notifyTargets: true,
    });
    expect(JSON.stringify(roster.structuredContent)).not.toContain(ok.bus_name);
  });

  it("checks comments.read again on delayed CC and folder delivery", async () => {
    const s = await setup(hosted);
    const lead = await s.agent("Lead", "Manager");
    const follower = await s.agent("Watcher");
    await follower.follow(`folder:${s.root}`);
    const card = await s.ask({ notify: [{ key: (await lead.roster()).key }] });
    await s.answer(card);
    await s.env.DB.prepare("update artifacts set comments=0 where id=?")
      .bind(s.id)
      .run();
    expect(await s.drain()).toEqual([]);
  });

  it("drops delayed decisions after an unfollow, a folder move or disable", async () => {
    const s = await setup(hosted);
    const lead = await s.agent("Lead", "Manager");
    const watcher = await s.agent("Watcher");
    await lead.follow(`folder:${s.root}`);
    await watcher.follow(s.id);
    const c = await s.ask();
    await s.answer(c);
    await watcher.unfollow(`artifact:${s.id}`);
    await s.env.DB.prepare("update artifacts set folder_id=? where id=?")
      .bind(s.sibling, s.id)
      .run();
    expect((await s.drain()).map((f) => f.to_ref)).toEqual(["Builder"]);
    const cc = await s.ask({ notify: [{ key: (await lead.roster()).key }] });
    await s.answer(cc);
    await s.configure(false);
    expect((await s.drain()).map((f) => f.to_ref)).toEqual([
      "Builder",
      "Builder",
    ]);
  });

  it("coalesces an unsent pick and a replacement in the same window", async () => {
    const s = await setup(hosted);
    const agent = await s.agent("Lead");
    await agent.follow(s.id);
    const card = await s.ask();
    await s.answer(card);
    await s.retract(card);
    await agent.following();
    expect(
      s
        .notices()
        .map((f) => f.to_ref)
        .sort(),
    ).toEqual(["Builder", "Lead"]);
    for (const f of s.notices()) expect(f.body).toContain("retracted");
    await s.answer(card, { optionId: "no" });
    const ds = (await s.drain()).slice(2);
    expect(ds.map((f) => f.to_ref).sort()).toEqual(["Builder", "Lead"]);
    expect((await s.read(card, agent.mcp))?.answer).toMatchObject({
      optionId: "no",
      yes: false,
      workChoice: true,
    });
  });

  it("keeps an offline role's retraction when a new pick goes to a different audience", async () => {
    const s = await setup(hosted);
    const old = await s.agent("OldLead", "Manager");
    const next = await s.agent("NextLead");
    await old.follow(s.id);
    const card = await s.ask();
    await s.answer(card);
    expect((await s.drain()).map((f) => f.to_ref).sort()).toEqual([
      "Builder",
      "OldLead",
    ]);
    await old.unfollow(`artifact:${s.id}`);
    s.d.send({ v: 1, type: "agent_down", agent_ref: old.ref, id: newId() });
    await next.following();
    await s.retract(card);
    await s.answer(card, { optionId: "no" });
    await next.hold("Manager");
    const handoff = (await s.drain()).filter((f) => f.to_ref === next.ref);
    expect(handoff).toHaveLength(1);
    expect(handoff[0]?.body).toContain("retracted");
    expect((await s.read(card, next.mcp))?.answer?.workChoice).toBeFalsy();
  });

  it("rejects a stale in-flight notice arriving at the hub after unsend", async () => {
    const s = await setup(hosted);
    const lead = await s.agent("Lead", "Manager");
    const { key } = await lead.roster();
    const card = await s.ask({ notify: [{ key }] });
    await s.answer(card);
    await s.retract(card);
    await lead.following();
    const before = s.notices();
    expect(before.map((f) => f.to_ref).sort()).toEqual(["Builder", "Lead"]);
    const state = await s.hub.deliverNotice({
      id: newId(),
      from: NOTICE_SENDER,
      kind: "ask_answered",
      version: 1,
      artifactId: s.id,
      threadId: card.threadId,
      commentId: card.commentId,
      url: `https://app.localhost/a/${s.id}`,
      text: "Stale answer",
      coalesceKey: `${s.id}:${card.commentId}:answered`,
      notBefore: Date.now() + ANSWER_WINDOW_MS,
      askRoute: "notify",
      to: { namespace: s.namespace, name: "Manager" },
      toRoleId: key.split(":")[1],
    });
    expect(state).toBe("held");
    expect(await s.drain()).toEqual(before);
  });

  it("off refuses new follows and CCs and preserves author-only delivery", async () => {
    const s = await setup(hosted, false);
    const lead = await s.agent("Lead", "Manager");
    const named = await lead.roster();
    expect(
      (
        await lead.frame(
          { type: "follow", artifact: s.id, events: ["ask_answered"] },
          "error",
        )
      ).code,
    ).toBe("not_found");
    expect((await lead.following()).follows).toEqual([]);
    expect(
      (
        await tool(s.author.mcp, "list_comments", {
          id: s.id,
          notifyTargets: true,
        })
      ).isError,
    ).toBe(true);
    expect((await s.post({ notify: [{ key: named.key }] })).isError).toBe(true);
    const c = await s.ask({}, "merge");
    await s.answer(c, { optionId: "yes", displayedNotify: [named] });
    expect((await s.drain()).map((f) => f.to_ref)).toEqual(["Builder"]);
    expect((await s.read(c, s.author.mcp))?.answer?.yes).toBe(true);
    expect((await s.read(c, lead.mcp))?.answer?.yes).toBe(false);
  });
});
