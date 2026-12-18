// AI agents on the viewer-presence roster (#539 Task 6): MCP and REST calls
// that reach an artifact put the caller on an open viewer's roster. A token
// connection's label goes only to the token's owner.
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env as baseEnv } from "cloudflare:workers";
import {
  AGENT_PRESENT_MS,
  AgentProfileSchema,
  type ArtifactEvent,
  ArtifactEventSchema,
  type Member,
  newId,
  type PresenceEntry,
  R,
} from "@oa/shared";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { callerOf } from "../src/auth/authz.js";
import { createPat } from "../src/auth/pat.js";
import {
  authorizePage,
  touchViewerAgentLater,
} from "../src/page-reads/index.js";
import { ArtifactRuntime, runtimeStub } from "../src/runtime/do.js";
import { revokeUserLive } from "../src/runtime/revoke.js";
import { AGENTS_PER_OWNER } from "../src/runtime/roster.js";
import { viewerAgent } from "../src/runtime/viewer-presence-agent.js";
import { faceOf } from "../src/services/agent-display.js";
import { getSummary, publish } from "../src/services/artifacts.js";
import * as bus from "../src/services/bus.js";
import { scanFirstComments } from "../src/services/first-comment-scan.js";
import { getUser } from "../src/services/users.js";
import {
  drainPendingWaitUntil,
  login,
  api as request,
  requestCallerFor,
} from "./helpers.js";
import {
  callWorker,
  connect as connectClient,
  MCP_URL,
  oauthToken,
  tool,
} from "./mcp-helpers.js";

const env = { ...baseEnv, FLAG_OVERRIDES: "artifacts.viewer_presence=1" };
const connect = (
  token: string,
  opts: Parameters<typeof connectClient>[1] = {},
) => connectClient(token, { env, ...opts });
const api = (...args: Parameters<typeof request>) =>
  request(args[0], args[1], args[2], args[3], args[4] ?? env);
const app = createApp();
const tag = newId().slice(0, 6).toLowerCase();
type U = { cookie: string; userId: string; member: Member; email: string };
let owner: U;
let viewer: U;
let guest: U;
let plain: U;

async function mk(
  prefix: string,
  role: Member["role"],
  displayName?: string,
): Promise<U> {
  const email = `${prefix}-${tag}@x.com`;
  const l = await login(email, role);
  if (displayName)
    await env.DB.prepare("update users set display_name = ? where id = ?")
      .bind(displayName, l.userId)
      .run();
  const m = await getUser(env, l.userId);
  if (!m) throw new Error("no user");
  return { ...l, member: m, email };
}

beforeAll(async () => {
  owner = await mk("vp-owner", "member", "Evie Owner");
  viewer = await mk("vp-viewer", "member", "Vera Viewer");
  guest = await mk("vp-guest", "guest", "Gus Guest");
  plain = await mk("vp-plain", "member");
});

const pub = async (u: U = owner, extra: Record<string, unknown> = {}) =>
  (
    await publish(
      env,
      u.member,
      {
        title: "vp",
        format: "html",
        content: "<p>1</p>",
        visibility: "public",
        capabilities: { db: true },
        ...extra,
      } as never,
      null,
      undefined,
      "create",
    )
  ).id;

// ---------------------------------------------------------------- sockets

type Roster = { viewers: PresenceEntry[]; total: number };
type Sock = {
  ws: WebSocket;
  raw: string[];
  roster: Roster[];
  /** Resolves with the first roster frame (past or future) that satisfies `pred`. */
  until: (pred: (r: Roster) => boolean) => Promise<Roster>;
  settle: () => Promise<void>;
};
let ipSeq = 0;
const ip = () => `198.51.100.${(++ipSeq % 250) + 1}`;

function wrap(ws: WebSocket): Sock {
  const raw: string[] = [];
  const roster: Roster[] = [];
  const watchers: { pred: (r: Roster) => boolean; res: (r: Roster) => void }[] =
    [];
  const pongs: (() => void)[] = [];
  ws.addEventListener("message", (e) => {
    const s = String(e.data);
    raw.push(s);
    if (s === "pong") {
      pongs.shift()?.();
      return;
    }
    const f: ArtifactEvent = ArtifactEventSchema.parse(JSON.parse(s));
    if (f.type !== "presence") return;
    roster.push(f);
    for (let i = watchers.length - 1; i >= 0; i--) {
      const w = watchers[i];
      if (w?.pred(f)) {
        watchers.splice(i, 1);
        w.res(f);
      }
    }
  });
  ws.accept();
  return {
    ws,
    raw,
    roster,
    until: (pred) => {
      const hit = roster.find(pred);
      if (hit) return Promise.resolve(hit);
      return new Promise((res) => watchers.push({ pred, res }));
    },
    settle: () =>
      new Promise<void>((res) => {
        pongs.push(res);
        ws.send("ping");
      }),
  };
}

const clocks = new Map<string, number>();
/** Steps the artifact's clock past the coalesce window, so a change is sent at once. */
async function tick(id: string, ms = 1100) {
  const t = (clocks.get(id) ?? Date.now() + 3_600_000) + ms;
  clocks.set(id, t);
  await runInDurableObject(
    runtimeStub(env, id) as unknown as DurableObjectStub<ArtifactRuntime>,
    (i) => {
      i.now = () => t;
    },
  );
  return t;
}

async function open(
  id: string,
  u: U | null,
  headers: Record<string, string> = {},
): Promise<Sock> {
  await tick(id);
  const r = await api(app, R.events(id), u?.cookie ?? null, {
    headers: { upgrade: "websocket", "cf-connecting-ip": ip(), ...headers },
  });
  if (!r.webSocket) throw new Error(`no websocket (${r.status})`);
  const s = wrap(r.webSocket);
  if (!headers["x-oa-embed"]) await s.until(() => true);
  return s;
}

const agents = (r: Roster) => r.viewers.filter((v) => v.kind === "agent");
const hasAgent = (r: Roster) => agents(r).length > 0;
const agentNames = (r: Roster) => agents(r).map((v) => v.name);

// ------------------------------------------------------------------- agents

async function pat(u: U, label: string) {
  return (await createPat(env, u.userId, label)).token;
}
/** An OAuth grant for `u`, named like the client ("Claude Code"). */
async function grant(u: U, clientName = "Claude Code") {
  return (await oauthToken(u.email, clientName, u)).accessToken;
}

const rawCall = async (
  token: string,
  name: string,
  args: Record<string, unknown>,
  headers: Record<string, string> = {},
) => {
  const res = await callWorker(
    new Request(MCP_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${token}`,
        ...headers,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    }),
    env,
  );
  await res.text();
  await drainPendingWaitUntil();
  return res.status;
};

const countAgents = (id: string) =>
  runInDurableObject(
    runtimeStub(env, id) as unknown as DurableObjectStub<ArtifactRuntime>,
    (_i, s) =>
      s.storage.sql
        .exec("select count(*) as n from viewer_presence_agent")
        .one().n,
  );

describe("viewer presence: verified profiles", () => {
  const identity = {
    identityId: newId(),
    kind: "codex",
    name: "Mountain Guide",
    namespace: "plans-private",
    machine: "Studio",
  };
  const actor = () => ({
    kind: "user" as const,
    ref: owner.userId,
    agent: { name: "Codex", via: "g:private", identity },
  });
  const profile = async (path: string, u: U) => {
    const response = await api(app, path, u.cookie);
    expect(response.status).toBe(200);
    const data = await response.json();
    expect(JSON.stringify(data)).not.toContain(identity.identityId);
    AgentProfileSchema.parse(data);
    return data;
  };

  // Standalone profiles use no page as an authority.
  it("limits standalone session and role reads to the authenticated owner's hub and flag", async () => {
    const enabled = { ...env, FLAG_OVERRIDES: "agents.consolidated_view=1" };
    const path = R.busAgentProfile + "?session=agent1";
    const machine = vi
      .spyOn(bus, "hasConnectedMachine")
      .mockResolvedValue(true);
    const lookup = vi.fn(async (id: string, role: boolean) =>
      id === (role ? "role1" : "agent1")
        ? {
            identityId: identity.identityId,
            session: {
              id: "agent1",
              name: "Design",
              kind: "codex",
              namespace: "plans-private",
              machineLabel: "Studio",
              machineId: "machine1",
              state: "live" as const,
              global: false,
              running: true,
              since: null,
              updatedAt: new Date().toISOString(),
              statusLabel: "Drafting",
            },
          }
        : null,
    );
    const hub = vi
      .spyOn(bus, "busHub")
      .mockImplementation((_, user) =>
        user === owner.userId
          ? ({ ownedProfile: lookup } as unknown as bus.BusHubRpc)
          : null,
      );
    try {
      expect(
        (
          await api(app, path, owner.cookie, undefined, {
            ...env,
            FLAG_OVERRIDES: "agents.consolidated_view=0",
          })
        ).status,
      ).toBe(404);
      for (const u of [viewer, guest])
        expect(
          (await api(app, path, u.cookie, undefined, enabled)).status,
        ).toBe(404);
      expect(lookup).not.toHaveBeenCalled();
      for (const url of [path, R.busAgentProfile + "?role=role1"]) {
        const response = await api(app, url, owner.cookie, undefined, enabled);
        expect(response.status).toBe(200);
        const data = await response.json();
        expect(JSON.stringify(data)).not.toContain(identity.identityId);
        expect(AgentProfileSchema.parse(data)).toMatchObject({
          name: "Design",
          mine: { machine: "Studio", status: "Drafting" },
          animal: faceOf(identity.identityId),
        });
      }
      expect(
        (await api(app, path + "&role=role1", owner.cookie, undefined, enabled))
          .status,
      ).toBe(404);
    } finally {
      machine.mockRestore();
      hub.mockRestore();
    }
  });
  it("only follows a live, page-scoped, proved face and shapes each audience on the wire", async () => {
    const id = await pub();
    const [mine, team, restricted, signedOut] = [
      await open(id, owner),
      await open(id, viewer),
      await open(id, guest),
      await open(id, null),
    ];
    await tick(id);
    const key = newId();
    await runtimeStub(env, id).touchViewerAgent({
      ownerActor: `u:${owner.userId}`,
      owner: "Evie Owner",
      authzAt: Date.now(),
      key,
      verified: { ...identity, version: "1.2.3" },
      product: "Codex",
      label: null,
      write: true,
      activity: "My draft",
    });
    const animal = faceOf(identity.identityId);
    for (const socket of [mine, team, restricted, signedOut]) {
      const [entry] = agents(await socket.until(hasAgent));
      expect(socket.raw.join(" ")).not.toContain(identity.identityId);
      if (socket === mine || socket === team) {
        expect(entry).toMatchObject({
          name: identity.name,
          color: animal.color,
          agent: {
            animal,
            linked: true,
            owner: "Evie Owner",
            state: "editing",
          },
        });
      } else {
        expect(entry).toEqual({
          kind: "agent",
          named: false,
          color: 0,
          name: "Agent",
          key,
        });
      }
      if (socket === mine)
        expect(entry?.agent).toMatchObject({
          mine: true,
          activity: "My draft",
        });
      else
        expect(JSON.stringify(entry)).not.toMatch(
          /My draft|mine|Codex|Studio|plans-private/,
        );
    }
    const path = `${R.agentProfile(id)}?viewer=${key}`;
    const session = vi.spyOn(bus, "agentSessionOf").mockResolvedValue({
      ...identity,
      id: "agent1",
      machineId: "machine1",
      global: false,
      machineLabel: "Studio.local",
      state: "live",
      running: true,
      statusLabel: "Drafting",
      updatedAt: new Date().toISOString(),
      since: null,
    });
    try {
      expect(await profile(path, owner)).toMatchObject({
        name: identity.name,
        animal,
        state: "live",
        mine: {
          machine: "Studio",
          app: "Codex",
          version: "1.2.3",
          namespace: "plans-private",
          status: "Drafting",
        },
      });
      expect(await profile(path, viewer)).toEqual({
        name: identity.name,
        animal,
        owner: "Evie Owner",
        state: "live",
      });
      session.mockResolvedValue(null);
      expect(await profile(path, viewer)).toMatchObject({ state: "away" });
      session.mockResolvedValue(undefined);
      expect(await profile(path, viewer)).not.toHaveProperty("state");
      for (const auth of [guest.cookie, null, await pat(owner, "agent")])
        expect((await api(app, path, auth)).status).toBe(404);
      expect(
        (await api(app, path, owner.cookie, { headers: { "x-oa-embed": "1" } }))
          .status,
      ).toBe(404);
      expect(
        (
          await api(
            app,
            path,
            owner.cookie,
            {},
            { ...env, FLAG_OVERRIDES: "artifacts.viewer_presence=0" },
          )
        ).status,
      ).toBe(404);
      expect(
        (
          await api(
            app,
            `${R.agentProfile(await pub())}?viewer=${key}`,
            owner.cookie,
          )
        ).status,
      ).toBe(404);
      expect(
        (
          await api(
            app,
            `${path}&identityId=${identity.identityId}`,
            owner.cookie,
          )
        ).status,
      ).toBe(400);
      await tick(id, AGENT_PRESENT_MS + 1);
      expect((await api(app, path, owner.cookie)).status).toBe(404);
    } finally {
      session.mockRestore();
    }
  });

  it("replays old comments once, skipping copies and removing deleted references", async () => {
    const id = await pub();
    const store = runtimeStub(env, id);
    const thread = newId(),
      comment = newId();
    const add = {
      actor: actor(),
      threadId: thread,
      commentId: comment,
      rate: "u:one",
      anchor: { kind: "note" as const },
      version: 1,
      body: "Already on the page",
    };
    await store.commentsAdd(add);
    await store.commentsAdd({
      ...add,
      threadId: newId(),
      commentId: newId(),
      actor: { ...actor(), origin: "copy" },
    });
    const rows = async () =>
      (
        await env.DB.prepare(
          "select comment_id from agent_comment_activity where artifact_id=?",
        )
          .bind(id)
          .all<{ comment_id: string }>()
      ).results;
    expect(await rows()).toEqual([{ comment_id: comment }]);
    await env.DB.prepare(
      "delete from agent_comment_activity where artifact_id=?",
    )
      .bind(id)
      .run();
    await env.DB.prepare(
      "insert or replace into settings(key,value) values ('agent_comment_backfill','')",
    ).run();
    for (let i = 0; i < 50; i++) {
      await scanFirstComments(env);
      if (
        !(await env.DB.prepare(
          "select 1 from settings where key in ('agent_comment_backfill','user_words_backfill')",
        ).first())
      )
        break;
    }
    expect(await rows()).toEqual([{ comment_id: comment }]);
    await store.commentsDelete({
      threadId: thread,
      commentId: comment,
      by: actor(),
      moderator: true,
    });
    expect(await rows()).toEqual([]);
  });

  it("resolves authors and targets from stored comments and rechecks every work item's grants", async () => {
    const id = await pub();
    const hidden = await pub(owner, {
      visibility: "private",
      title: "Private itinerary",
    });
    const key = `agent:${"a".repeat(32)}`;
    const thread = newId(),
      comment = newId();
    for (const page of [id, hidden]) {
      await env.DB.prepare(
        "update versions set agent_identity=? where artifact_id=?",
      )
        .bind(JSON.stringify(identity), page)
        .run();
      await runtimeStub(env, page).commentsAdd({
        actor: actor(),
        threadId: thread,
        commentId: comment,
        rate: "u:one",
        anchor: { kind: "note" },
        version: 1,
        body: "Check the route",
        extras: {
          mentions: [
            {
              kind: "agent",
              key,
              name: identity.name,
              owner: owner.userId,
              identity,
            },
          ],
        },
      });
      await env.DB.prepare(`insert into artifact_asks(artifact_id,thread_id,comment_id,addressee,open,answered,question,asker)
        values (?,?,?,?,1,0,?,?)`)
        .bind(
          page,
          thread,
          comment,
          viewer.userId,
          "Approve?",
          JSON.stringify(actor()),
        )
        .run();
    }
    const path =
      R.agentProfile(id) +
      "?thread=" +
      thread +
      "&comment=" +
      comment +
      "&detail=1";
    const own = AgentProfileSchema.parse(await profile(path, owner));
    expect(own.asks).toEqual([]);
    expect(own.work).toHaveLength(4);
    for (const ref of [path, `${path}&mention=${key}`]) {
      const other = AgentProfileSchema.parse(await profile(ref, viewer));
      expect(other.mine).toBeUndefined();
      expect(other.work).toHaveLength(2);
      expect(other.work?.every((item) => item.artifactId === id)).toBe(true);
      expect(other.asks).toEqual([
        { artifactId: id, thread, comment, question: "Approve?" },
      ]);
    }
    expect(
      (await api(app, `${path}&mention=forged`, owner.cookie)).status,
    ).toBe(404);
    await env.DB.prepare(
      "update artifact_asks set answered=1 where artifact_id=?",
    )
      .bind(id)
      .run();
    expect(await profile(path, viewer)).toMatchObject({ asks: [] });
    await env.DB.prepare("update artifacts set comments=0 where id=?")
      .bind(id)
      .run();
    expect((await api(app, path, viewer.cookie)).status).toBe(404);
  });
});

describe("viewer presence: AI agents", () => {
  it("binds read touches to the approved page and the request's own actor", async () => {
    const id = await pub(owner, { visibility: "private" });
    const proof = await authorizePage(
      env,
      requestCallerFor(callerOf(owner.member)),
      id,
      "view",
    );
    const other = viewerAgent(
      viewer.member,
      { name: "test", version: null, via: { kind: "token", id: "other" } },
      Date.now(),
      null,
    );
    const ctx = { waitUntil: vi.fn() };
    const copy = { ...proof };
    await expect(getSummary(env, copy)).rejects.toThrow('no proof of "view"');
    expect(() => touchViewerAgentLater(env, ctx, copy, other)).toThrow(
      'no proof of "view"',
    );
    touchViewerAgentLater(env, ctx, proof, other);
    expect(ctx.waitUntil).not.toHaveBeenCalled();
    expect(await countAgents(id)).toBe(0);
  });

  it("denied REST and MCP reads never invoke the presence RPC, including data reads", async () => {
    const id = await pub(owner, { visibility: "private" });
    const outsider = await pat(viewer, "denied");
    const allowed = await pat(owner, "allowed");
    // Workerd only exposes methods on a DO's prototype over RPC.
    const calls = vi.spyOn(ArtifactRuntime.prototype, "touchViewerAgent");
    try {
      for (const token of [outsider, allowed]) {
        const authorized = token === allowed;
        const c = await connect(token);
        try {
          for (const path of [R.artifact(id), R.dataCollection(id, "votes")]) {
            expect((await api(app, path, token)).status).toBe(
              authorized ? 200 : 404,
            );
          }
          const get = await tool(c, "get_artifact", { id });
          const list = await tool(c, "artifact_data_list", {
            id,
            collection: "votes",
          });
          for (const result of [get, list])
            expect(!!result.isError).toBe(!authorized);
          await drainPendingWaitUntil();
          expect(calls).toHaveBeenCalledTimes(authorized ? 4 : 0);
          if (!authorized) expect(await countAgents(id)).toBe(0);
        } finally {
          await c.close();
        }
      }
      for (const [touch] of calls.mock.calls) {
        expect(touch.ownerActor).toBe(`u:${owner.userId}`);
        expect(touch.authzAt).toBeGreaterThan(0);
      }
    } finally {
      calls.mockRestore();
    }
  });

  it("a fresh MCP initialize on every read cannot displace people or grow past the owner's cap", async () => {
    const id = await pub();
    const v = await open(id, viewer);
    const token = await pat(owner, "new-session-per-call");
    for (let i = 0; i < AGENTS_PER_OWNER + 3; i++) {
      const client = await connect(token);
      await tick(id);
      expect((await tool(client, "get_artifact", { id })).isError).not.toBe(
        true,
      );
      await client.close();
    }
    await v.settle();
    expect(await countAgents(id)).toBe(AGENTS_PER_OWNER);
    const last = v.roster.at(-1);
    expect(last?.total).toBe(AGENTS_PER_OWNER + 1);
    expect(last?.viewers.at(-1)).toMatchObject({
      kind: "person",
      name: "Vera Viewer",
    });
  });

  it('an MCP get_artifact puts the agent on an open viewer\'s roster as "<product>", owner name, Viewing', async () => {
    const id = await pub();
    const v = await open(id, viewer);
    const c = await connect(await grant(owner));
    await tick(id);
    await tool(c, "get_artifact", { id, activity: "reading the plan" });
    const r = await v.until(hasAgent);
    expect(agents(r)).toHaveLength(1);
    expect(agents(r)[0]).toMatchObject({
      kind: "agent",
      name: "Claude Code",
      named: true,
      agent: {
        owner: "Evie Owner",
        product: "Claude Code",
        state: "viewing",
      },
    });
    expect(v.raw.join("\n")).not.toContain("reading the plan");
    await c.close();
  });

  it("a publish through MCP makes it Editing with the change note as activity for its owner", async () => {
    const id = await pub();
    const v = await open(id, owner);
    const c = await connect(await grant(owner));
    await tick(id);
    await tool(c, "publish_artifact", {
      id,
      title: "vp",
      format: "html",
      content: "<p>2</p>",
      message: "tightened the intro",
    });
    const r = await v.until((x) => agents(x)[0]?.agent?.state === "editing");
    expect(agents(r)[0]?.agent).toMatchObject({
      activity: "tightened the intro",
    });
    await c.close();
  });

  it("a restore_version through MCP makes it Editing", async () => {
    const id = await pub();
    const v = await open(id, viewer);
    const c = await connect(await grant(owner));
    await tick(id);
    await tool(c, "publish_artifact", {
      id,
      title: "vp",
      format: "html",
      content: "<p>2</p>",
    });
    await v.until((x) => agents(x)[0]?.agent?.state === "editing");
    // Back to viewing, then a restore edits again.
    await tick(id, AGENT_PRESENT_MS + 5000);
    await runDurableObjectAlarm(
      runtimeStub(env, id) as unknown as DurableObjectStub<ArtifactRuntime>,
    );
    await v.settle();
    expect(v.roster.at(-1)?.viewers.map((e) => e.kind)).toEqual(["person"]);
    await tick(id);
    expect(
      (await tool(c, "restore_version", { id, version: 1 })).isError,
    ).not.toBe(true);
    await v.settle();
    expect(v.roster.at(-1)?.viewers[0]?.agent?.state).toBe("editing");
    await c.close();
  });

  it("a settings-only publish_artifact makes no touch", async () => {
    const id = await pub();
    const c = await connect(await pat(owner, "settings-agent"));
    await tool(c, "publish_artifact", { id, title: "renamed" });
    expect(await countAgents(id)).toBe(0);
    await c.close();
  });

  it("a data write through artifact_data_set makes it Editing", async () => {
    const id = await pub();
    const v = await open(id, viewer);
    const c = await connect(await grant(owner));
    await tick(id);
    await tool(c, "artifact_data_set", {
      id,
      collection: "votes",
      docId: "a",
      data: { n: 1 },
    });
    const r = await v.until((x) => agents(x)[0]?.agent?.state === "editing");
    expect(agentNames(r)).toEqual(["Claude Code"]);
    await c.close();
  });

  it('two legacy MCP sessions of one client show as "Claude Code" and "Claude Code-2"; one session\'s calls show once', async () => {
    const id = await pub();
    const v = await open(id, viewer);
    const token = await grant(owner);
    const a = await connect(token);
    const b = await connect(token);
    await tick(id);
    await tool(a, "get_artifact", { id });
    await tick(id);
    await tool(b, "get_artifact", { id });
    await tick(id);
    await tool(a, "get_artifact", { id });
    const r = await v.until((x) => agents(x).length === 2);
    expect(agentNames(r).sort()).toEqual(["Claude Code", "Claude Code-2"]);
    expect(await countAgents(id)).toBe(2);
    await a.close();
    await b.close();
  });

  it("a client without the session header gets one face per connection", async () => {
    const id = await pub();
    const v = await open(id, viewer);
    const token = await grant(owner);
    await tick(id);
    expect(await rawCall(token, "get_artifact", { id })).toBe(200);
    await tick(id);
    expect(await rawCall(token, "get_artifact", { id })).toBe(200);
    await v.until(hasAgent);
    expect(await countAgents(id)).toBe(1);
  });

  it("a modern-era client (connect(token, { modern: true })) shows one face per connection across its calls", async () => {
    const id = await pub();
    const v = await open(id, viewer);
    const token = await grant(owner);
    const a = await connect(token, { modern: true });
    await tick(id);
    await tool(a, "get_artifact", { id });
    await tick(id);
    const b = await connect(token, { modern: true });
    await tool(b, "get_artifact", { id });
    await v.until(hasAgent);
    expect(await countAgents(id)).toBe(1);
    await a.close();
    await b.close();
  });

  it("an agent drops off AGENT_PRESENT_MS after its last request", async () => {
    const id = await pub();
    const v = await open(id, viewer);
    const c = await connect(await grant(owner));
    await tick(id);
    await tool(c, "get_artifact", { id });
    await v.until(hasAgent);
    await tick(id, AGENT_PRESENT_MS + 2);
    await runDurableObjectAlarm(
      runtimeStub(env, id) as unknown as DurableObjectStub<ArtifactRuntime>,
    );
    await v.settle();
    expect(v.roster.at(-1)).toMatchObject({
      total: 1,
      viewers: [{ kind: "person" }],
    });
    expect(await countAgents(id)).toBe(0);
    await c.close();
  });

  it('a PAT agent shows as "Agent" with no product', async () => {
    const id = await pub();
    const v = await open(id, viewer);
    const c = await connect(await pat(owner, "my-laptop-pat"));
    await tick(id);
    await tool(c, "get_artifact", { id });
    const r = await v.until(hasAgent);
    expect(agents(r)[0]).toMatchObject({
      name: "Agent",
      named: false,
      agent: { owner: "Evie Owner" },
    });
    expect(agents(r)[0]?.agent?.product).toBeUndefined();
    expect(JSON.stringify(r)).not.toContain("my-laptop-pat");
    await c.close();
  });

  it("a PAT-connected agent's token label never reaches another viewer", async () => {
    const id = await pub();
    const label = "label-7f3c secret";
    const token = await pat(owner, label);
    const named = await open(id, viewer);
    const anon = await open(id, null);
    const gst = await open(id, guest);
    const embed = await open(id, null, { "x-oa-embed": "1" });
    const own = await open(id, owner);
    const c = await connect(token);
    await tick(id);
    await tool(c, "get_artifact", { id, activity: "checking" });
    await tick(id);
    // REST with the same token, a publish and a data read.
    expect((await api(app, R.artifact(id), token)).status).toBe(200);
    await tick(id);
    await tool(c, "publish_artifact", {
      id,
      title: "vp",
      format: "html",
      content: "<p>3</p>",
      message: "edit",
    });
    await tick(id);
    await tool(c, "artifact_data_list", { id, collection: "votes" });
    // The owner's own socket carries the label, as agent.label only.
    const mine = await own.until((r) => agents(r)[0]?.agent?.label === label);
    expect(agents(mine)[0]?.name).toBe("Agent");
    expect(agents(mine)[0]?.agent?.product).toBeUndefined();
    await named.until(hasAgent);
    for (const s of [named, anon, gst, embed]) await s.settle();
    for (const s of [named, anon, gst, embed])
      expect(s.raw.join("\n")).not.toContain("label-7f3c");
    expect(embed.roster).toHaveLength(0);
    expect(named.roster.some(hasAgent)).toBe(true);
    expect(anon.roster.some(hasAgent)).toBe(true);
    expect(gst.roster.some(hasAgent)).toBe(true);
    await c.close();
  });

  it("an OAuth grant's product is its client name; a token's is never its label", async () => {
    const id = await pub();
    const v = await open(id, viewer);
    const g = await connect(await grant(owner, "Codex"));
    await tick(id);
    await tool(g, "get_artifact", { id });
    const r = await v.until(hasAgent);
    expect(agents(r)[0]?.agent?.product).toBe("Codex");
    expect(agents(r)[0]?.agent?.label).toBeUndefined();
    await g.close();
  });

  it('an owner with no name gives agent.owner "Member", never the email', async () => {
    const id = await pub(plain);
    const v = await open(id, viewer);
    const c = await connect(await pat(plain, "unnamed-owner-agent"));
    await tick(id);
    await tool(c, "get_artifact", { id });
    const r = await v.until(hasAgent);
    expect(agents(r)[0]?.agent?.owner).toBe("Member");
    expect(JSON.stringify(r)).not.toContain(plain.email);
    expect(JSON.stringify(r)).not.toContain("@");
    await c.close();
  });

  it("revokeUserLive reaches agents even with no owner socket", async () => {
    const member = await mk("vp-remove", "member", "Revoked");
    const id = await pub(member);
    const v = await open(id, viewer);
    const c = await connect(await grant(member));
    await tick(id);
    await tool(c, "get_artifact", { id });
    await v.until(hasAgent);
    await tick(id);
    expect(await countAgents(id)).toBe(1);
    await revokeUserLive(env, member.userId, "removed from space");
    await v.settle();
    expect(v.roster.at(-1)?.viewers.map((e) => e.kind)).toEqual(["person"]);
    expect(await countAgents(id)).toBe(0);
    await c.close();
  });

  it("activity over 80 chars is refused by the tool input; activity never appears for a non-agent", async () => {
    const id = await pub();
    const v = await open(id, viewer);
    const c = await connect(await grant(owner));
    const refused = await tool(c, "get_artifact", {
      id,
      activity: "x".repeat(81),
    }).catch(() => ({ isError: true }));
    expect(refused.isError).toBe(true);
    expect(await countAgents(id)).toBe(0);
    await v.settle();
    for (const r of v.roster)
      for (const e of r.viewers)
        if (e.kind !== "agent") expect(e.agent).toBeUndefined();
    await c.close();
  });

  it("REST GET R.artifact with a PAT adds the agent; with a session cookie it does not", async () => {
    const id = await pub();
    const v = await open(id, viewer);
    await tick(id);
    expect((await api(app, R.artifact(id), owner.cookie)).status).toBe(200);
    expect(await countAgents(id)).toBe(0);
    await tick(id);
    expect(
      (await api(app, R.artifact(id), await pat(owner, "rest-agent"))).status,
    ).toBe(200);
    const r = await v.until(hasAgent);
    expect(agents(r)[0]?.name).toBe("Agent");
  });
});

describe("viewer presence: event and agent gates", () => {
  it.each([false, true])(
    "gates the socket, REST and MCP together (hosted=%s)",
    async (hosted) => {
      const token = await pat(owner, "presence-flag");
      for (const enabled of [false, true]) {
        const cfg = {
          ...baseEnv,
          ...(hosted
            ? { HOSTED: "1", PLAN: "paid", INSTALL_ID: "presence" }
            : { HOSTED: undefined }),
          FLAG_OVERRIDES: `artifacts.viewer_presence=${enabled ? "1" : "0"}`,
        };
        const id = await pub();
        const r = await request(
          app,
          R.events(id),
          viewer.cookie,
          {
            headers: {
              upgrade: "websocket",
              "cf-connecting-ip": ip(),
              "X-OA-Viewer-Presence": JSON.stringify({
                key: "a".repeat(16),
                kind: "anon",
                guest: false,
                name: null,
              }),
            },
          },
          cfg,
        );
        if (!r.webSocket) throw new Error(`no websocket (${r.status})`);
        const ws = r.webSocket;
        const hello = new Promise<Record<string, unknown>>((resolve) => {
          ws.addEventListener(
            "message",
            (e) => resolve(JSON.parse(String(e.data))),
            { once: true },
          );
        });
        ws.accept();
        const frame = await hello;
        expect(frame.type).toBe("hello");
        if (enabled) {
          expect(frame.you).toMatch(/^[\w-]{16}$/);
          expect(frame.you).not.toBe("a".repeat(16));
        } else expect(frame).not.toHaveProperty("you");
        const c = await connect(token, { env: cfg });
        expect(
          (await request(app, R.artifact(id), token, {}, cfg)).status,
        ).toBe(200);
        expect(await countAgents(id)).toBe(enabled ? 1 : 0);
        expect((await tool(c, "get_artifact", { id })).isError).not.toBe(true);
        expect(await countAgents(id)).toBe(enabled ? 2 : 0);
        await c.close();
        ws.close(1000);
      }
    },
  );

  it("assigns an anonymous session on upgrade so a second tab reuses the same seat", async () => {
    const id = await pub();
    await tick(id);
    const res = await api(app, R.events(id), null, {
      headers: { upgrade: "websocket", "cf-connecting-ip": ip() },
    });
    if (!res.webSocket) throw new Error("expected websocket");
    const me = wrap(res.webSocket);
    const first = await me.until(() => true);
    const cookie = res.headers.get("set-cookie");
    expect(cookie).toMatch(
      /^oa_pid=[A-Za-z0-9_-]{16}; Path=\/api\/v1\/artifacts\/; HttpOnly; SameSite=Strict/,
    );
    expect(cookie).not.toMatch(/expires|max-age|domain/i);
    const [pair] = cookie?.split(";") ?? [];
    if (!pair) throw new Error("Missing session cookie");
    const tab = await open(id, null, { cookie: pair });
    expect(tab.roster[0]).toEqual(first);
    expect(tab.roster[0]?.total).toBe(1);
  });

  it("uses a valid anonymous session per artifact and isolates missing or malformed cookies per socket", async () => {
    const id = await pub();
    const another = await pub();
    const pid = newId();
    const cookie = `oa_pid=${pid}`;
    const a = await open(id, null, { cookie });
    const b = await open(id, null, { cookie });
    const other = await open(another, null, { cookie });
    expect(b.roster[0]).toEqual(a.roster[0]);
    expect(a.roster[0]?.total).toBe(1);
    expect(other.roster[0]?.viewers[0]?.key).not.toBe(
      a.roster[0]?.viewers[0]?.key,
    );
    expect(a.raw.join("\n")).not.toContain(pid);
    let total = 1;
    for (const bad of ["", "short", "x".repeat(65), "!".repeat(16)]) {
      for (let i = 0; i < 2; i++) {
        const s = await open(id, null, bad ? { cookie: `oa_pid=${bad}` } : {});
        expect(s.roster[0]?.total).toBe(++total);
      }
    }
  });

  it("passes Unicode names through the internal header without cutting a surrogate pair", async () => {
    const unicode = await mk("vp-unicode", "member", `名${"🐈".repeat(45)}`);
    const s = await open(await pub(), unicode);
    expect(s.roster[0]?.viewers[0]?.name).toBe(`名${"🐈".repeat(39)}`);
  });
});
