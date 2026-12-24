// The only dispatch boundary is the trusted host's authenticated Send.
// Exercise the same publish -> linked bus -> live receipt path in both modes.
import { runInDurableObject } from "cloudflare:test";
import { BUS_CAPS, LINK_PROOF_HEADER } from "@oa/bus-protocol";
import {
  AGENT_ACTIONS_FLAG,
  AgentActionsSchema,
  AgentRunSchema,
  type ArtifactAgent,
  type ArtifactEvent,
  ArtifactEventSchema,
  type BusNotice,
  type Member,
  NOTICE_SENDER,
  newId,
  R,
} from "@oa/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../../src/app.js";
import { createPat } from "../../src/auth/pat.js";
import type { Env } from "../../src/env.js";
import { pagePublisher } from "../../src/page-reads/page-publisher.js";
import { runtimeStub } from "../../src/runtime/do.js";
import { setAgentRequests } from "../../src/services/agent-requests.js";
import { publish } from "../../src/services/artifacts.js";
import * as busModule from "../../src/services/bus.js";
import { installDelivery } from "../../src/services/bus-delivery.js";
import { putShare } from "../../src/services/shares.js";
import { getUser } from "../../src/services/users.js";
import { sha256Hex } from "../../src/util/crypto.js";
import { api, errOf } from "../helpers.js";
import { close, connect, tool } from "../mcp-helpers.js";
import {
  type Daemon,
  daemon,
  e,
  eventually,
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
const resources: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of resources.splice(0).reverse()) await cleanup();
});

const configured = (hosted: boolean, enabled = true): Env => ({
  ...e,
  HOSTED: hosted ? "1" : undefined,
  FEATURES: "bus",
  PLAN: "paid",
  FLAG_OVERRIDES: `${AGENT_ACTIONS_FLAG}=${enabled},artifacts.relink_agent=true`,
});
const request = {
  label: "  Recalculate\u200b forecast ",
  action: "forecast",
  prompt: "Compute\u202e Q4\n\n   \n\nnow",
  data: { team: 8 },
  expect: "version",
  clientKey: "first",
};
const post = (
  ev: Env,
  id: string,
  cookie: string | null,
  body: unknown = request,
  headers?: Record<string, string>,
) =>
  api(app, R.agentActions(id), cookie, { method: "POST", body, headers }, ev);
const cancel = (ev: Env, id: string, runId: string, cookie: string) =>
  api(app, R.agentActionCancel(id, runId), cookie, { method: "POST" }, ev);
async function read(r: Response, status = 200) {
  const b = await r.json();
  expect(r.status, JSON.stringify(b)).toBe(status);
  return b;
}
async function owner() {
  const session = await member();
  const user = await getUser(e, session.userId);
  if (!user) throw new Error("Missing test user");
  return { ...session, user };
}
async function create(ev: Env, user: Member, agent?: boolean) {
  return (
    await publish(
      ev,
      user,
      {
        title: "Calculator",
        format: "html",
        content: "<button>Compute</button>",
        ...(agent === undefined ? {} : { capabilities: { agent } }),
      } as never,
      null,
      undefined,
      "create",
    )
  ).id;
}
async function share(
  ev: Env,
  user: Member,
  id: string,
  access: "viewer" | "editor" = "editor",
) {
  const other = await owner();
  await putShare(ev, user, id, { email: other.user.email, role: access });
  return other;
}
async function openDaemon(token: string, namespace: string, name: string) {
  const bus = await daemon(token);
  resources.push(() => bus.close());
  bus.send({
    ...hello(),
    caps: [
      BUS_CAPS.link,
      BUS_CAPS.follow,
      BUS_CAPS.mailbox,
      BUS_CAPS.roles,
      BUS_CAPS.noticeMeta,
    ],
  } as never);
  await waitFor(bus, "hello_ok");
  bus.send({
    ...up("up", "calculator", name, namespace),
    name_chosen: true,
  } as never);
  await waitFor(bus, "agent_ok");
  return bus;
}
async function linked(
  ev: Env,
  visibility: "private" | "public" = "private",
  role = false,
  db = false,
) {
  const u = await owner();
  const mach = await machine("Not a public laptop name", u.userId);
  const namespace = ns("calculator");
  const name = `Private${newId()}`;
  const bus = await openDaemon(mach.token, namespace, name);
  const secret = "p".repeat(11) + crypto.randomUUID().replaceAll("-", "");
  bus.send({
    v: 1,
    type: "link_bind",
    id: "bind",
    agent_ref: "calculator",
    hash: await sha256Hex(secret),
  } as never);
  await waitFor(bus, "link_bound");
  const hub = await hubOf(u.userId);
  let roleId: string | undefined;
  if (role) {
    const agent = (await hub.snapshot()).agents.find((a) => a.name === name);
    if (!agent) throw new Error("Missing session");
    const roleName = "Forecaster";
    const assignment = await api(
      app,
      R.busRoles,
      u.cookie,
      { method: "PUT", body: { namespace, name: roleName, agentId: agent.id } },
      ev,
    );
    expect(assignment.status).toBe(200);
    roleId = (await hub.listRoles()).find((r) => r.name === roleName)?.id;
    expect(roleId).toBeTruthy();
  }
  const { token } = await createPat(e, u.userId, "link");
  const client = await connect(token, {
    env: ev,
    headers: { [LINK_PROOF_HEADER]: secret },
  });
  resources.push(() => close(client));
  async function version(id?: string) {
    const r = await tool(client, "publish_artifact", {
      ...(id
        ? { id }
        : {
            title: "Calculator",
            visibility,
            capabilities: { agent: true, db },
          }),
      format: "html",
      content: id ? "<p>Result</p>" : "<button>Compute</button>",
    });
    expect(r.isError, JSON.stringify(r.content)).toBeFalsy();
    return (r.structuredContent as { id: string }).id;
  }
  const id = await version();
  async function disconnect(d: Daemon) {
    d.close();
    await d.closed;
    await eventually(async () =>
      expect((await hub.snapshot()).connected).toEqual([]),
    );
  }
  const reconnect = () => openDaemon(mach.token, namespace, name);
  return {
    ...u,
    client,
    token,
    namespace,
    name,
    id,
    version,
    bus,
    hub,
    disconnect,
    reconnect,
    roleId,
  };
}
function observeNotices() {
  const sent: BusNotice[] = [];
  const old = installDelivery({
    deliver(env, userId, n, scope) {
      if (n.kind === "artifact_action") sent.push(n);
      return busModule.hubNoticeDelivery.deliver(env, userId, n, scope);
    },
  });
  resources.push(() => installDelivery(old));
  return sent;
}
/** Another verified session of the same person, on the same hub. */
async function otherAgent(ev: Env, userId: string) {
  const mach = await machine("Another laptop", userId);
  const bus = await openDaemon(mach.token, ns("unrelated"), "Unrelated");
  const secret = "q".repeat(11) + crypto.randomUUID().replaceAll("-", "");
  bus.send({
    v: 1,
    type: "link_bind",
    id: "other-bind",
    agent_ref: "calculator",
    hash: await sha256Hex(secret),
  } as never);
  await waitFor(bus, "link_bound");
  const { token } = await createPat(e, userId, "other");
  const client = await connect(token, {
    env: ev,
    headers: { [LINK_PROOF_HEADER]: secret },
  });
  resources.push(() => close(client));
  return client;
}
async function call(
  client: Awaited<ReturnType<typeof connect>>,
  name: string,
  args: Record<string, unknown>,
) {
  const r = await tool(client, name, args);
  expect(r.isError, JSON.stringify(r.content)).toBeFalsy();
  return r.structuredContent as { id: string; threadId?: string };
}
const receipts = async (ev: Env, id: string, cookie: string) =>
  AgentActionsSchema.parse(
    await read(await api(app, R.agentActions(id), cookie, {}, ev)),
  ).runs;
let ip = 1;
async function socket(
  ev: Env,
  id: string,
  cookie: string | null,
  embed = false,
) {
  const r = await api(
    app,
    R.events(id) + (embed ? "?embed=1" : ""),
    cookie,
    {
      headers: {
        upgrade: "websocket",
        "cf-connecting-ip": `198.51.100.${ip++}`,
      },
    },
    ev,
  );
  const ws = r.webSocket;
  if (!ws) throw new Error(`No socket: ${r.status} ${await r.text()}`);
  const frames: ArtifactEvent[] = [];
  ws.addEventListener("message", (m) => {
    frames.push(ArtifactEventSchema.parse(JSON.parse(String(m.data))));
  });
  ws.accept();
  resources.push(() => ws.close());
  await eventually(() => expect(frames[0]?.type).toBe("hello"));
  return frames;
}

describe.each([false, true])("agent actions (#5034) hosted=%s", (hosted) => {
  const ev = configured(hosted);
  const off = configured(hosted, false);

  it("fails closed on every route before authentication or validation, and refuses REST and MCP opt-in while disabled", async () => {
    const u = await owner();
    const id = await create(ev, u.user, true);
    const runId = newId();
    for (const cookie of [u.cookie, null]) {
      for (const [method, path] of [
        ["POST", R.agentActions(id)],
        ["GET", R.agentActions(id)],
        ["GET", R.agentAction(id, runId)],
        ["POST", R.agentActionCancel(id, runId)],
      ] as const) {
        const res = await api(app, path, cookie, { method }, off);
        expect(res.status, `${method} ${path}`).toBe(404);
        expect((await errOf(res)).code).toBe("not_found");
      }
    }
    const plain = await create(ev, u.user);
    const patch = await api(
      app,
      R.artifact(plain),
      u.cookie,
      { method: "PATCH", body: { capabilities: { agent: true } } },
      off,
    );
    expect(patch.status).toBe(404);
    const { token } = await createPat(e, u.userId, "disabled");
    const client = await connect(token, { env: off });
    resources.push(() => close(client));
    const r = await tool(client, "publish_artifact", {
      title: "Disabled",
      format: "html",
      content: "<p>No</p>",
      capabilities: { agent: true },
    });
    expect(r.isError).toBe(true);
    expect(JSON.stringify(r.content)).toContain(AGENT_ACTIONS_FLAG);
    const res = await post(ev, plain, u.cookie);
    expect(res.status).toBe(403);
    expect((await errOf(res)).code).toBe("capability_denied");
  });

  it("sends one non-typed pinned notice, redacts the receipt, and completes only on a verified target publish", async () => {
    const sent = observeNotices();
    const { id, user, cookie, bus, version, name, namespace } = await linked(
      ev,
      "public",
    );
    const editor = await share(ev, user, id);
    const guest = await member("guest");
    const [actor, ...others] = await Promise.all([
      socket(ev, id, cookie),
      socket(ev, id, editor.cookie),
      socket(ev, id, null),
      socket(ev, id, guest.cookie),
      socket(ev, id, cookie, true),
      socket(off, id, cookie),
    ]);
    const initial = AgentActionsSchema.parse(
      await read(await api(app, R.agentActions(id), cookie, {}, ev)),
    );
    expect(initial.status).toMatchObject({ available: true, state: "ready" });
    expect(JSON.stringify(initial)).not.toContain(name);
    expect(JSON.stringify(initial)).not.toContain(namespace);
    expect(initial.runs).toEqual([]);
    const run = AgentRunSchema.parse(
      await read(await post(ev, id, cookie), 201),
    );
    expect(run).toMatchObject({ version: 1, state: "delivered" });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      from: NOTICE_SENDER,
      kind: "artifact_action",
      tier: "artifact_confirmed",
      id: run.runId,
      artifactId: id,
      to: { name, namespace },
      toIdentity: expect.any(String),
    });
    expect(sent[0]).not.toHaveProperty("typed");
    expect(sent[0]).not.toHaveProperty("answer");
    expect(sent[0]).not.toHaveProperty("toRoleId");
    const frame = await waitFor(bus, "deliver");
    expect(frame).toMatchObject({
      to_ref: "calculator",
      meta: { kind: "artifact_action", artifact_id: id },
    });
    expect(frame.body).toContain("artifact_confirmed");
    expect(frame.body).toContain("Recalculate forecast");
    expect(frame.body).toContain("Compute Q4\\n\\nnow");
    expect(frame.body).toContain('"team":8');
    expect(frame.body).not.toMatch(/[\u200b\u202e]/);
    expect(frame.body).toContain("Ask card");
    await eventually(() =>
      expect(actor).toContainEqual({ type: "agent_run", run }),
    );
    expect(await read(await post(ev, id, cookie), 201)).toEqual(run);
    expect(
      (await post(ev, id, cookie, { ...request, label: "Different" })).status,
    ).toBe(409);
    expect((await post(ev, id, cookie, { label: "Second" })).status).toBe(429);
    expect(sent).toHaveLength(1);
    expect(
      (await api(app, R.agentAction(id, run.runId), editor.cookie, {}, ev))
        .status,
    ).toBe(404);
    expect((await cancel(ev, id, run.runId, editor.cookie)).status).toBe(404);
    expect(
      await read(await api(app, R.agentActions(id), editor.cookie, {}, ev)),
    ).toMatchObject({ runs: [] });
    await version(id);
    const result = AgentRunSchema.parse(
      await read(await api(app, R.agentAction(id, run.runId), cookie, {}, ev)),
    );
    expect(result).toMatchObject({
      runId: run.runId,
      state: "completed",
      newVersion: 2,
    });
    await eventually(() =>
      expect(actor).toContainEqual({ type: "agent_run", run: result }),
    );
    for (const frames of others) {
      await eventually(() =>
        expect(frames).toContainEqual(
          expect.objectContaining({ type: "version", version: 2 }),
        ),
      );
      expect(frames.some((f) => f.type === "agent_run")).toBe(false);
      expect(JSON.stringify(frames)).not.toContain(run.runId);
    }
    expect(await read(await cancel(ev, id, run.runId, cookie))).toEqual(result);
    expect(
      await read(await api(app, R.agentActions(id), cookie, {}, ev)),
    ).toMatchObject({ runs: [result] });
  });

  it("blocks anonymous, embedded, guest, viewer, outside, token and non-CSRF senders without disclosing the target", async () => {
    const sent = observeNotices();
    const { user, id, cookie, token, name } = await linked(ev, "public");
    const viewer = await share(ev, user, id, "viewer");
    const editor = await share(ev, user, id);
    const guest = await member("guest");
    for (const [who, scope, headers] of [
      [null, ev, {}],
      [cookie, ev, { "x-oa-embed": "1" }],
      [guest.cookie, ev, {}],
      [viewer.cookie, ev, {}],
      [token, ev, {}],
      [editor.cookie, { ...ev, AUTH_DOMAINS: "other.example" }, {}],
    ] as const) {
      const simple = await api(
        app,
        R.agentActions(id),
        who,
        { headers },
        scope,
      );
      const send = await post(scope, id, who, request, headers);
      for (const r of [simple, send]) {
        const text = await r.text();
        expect([401, 403, 404], text).toContain(r.status);
        expect(text).not.toContain(name);
      }
    }
    const csrf = await post(ev, id, cookie, request, { "x-oa-request": "" });
    expect(csrf.status).toBe(403);
    expect(sent).toEqual([]);
    expect(await runtimeStub(ev, id).agentRunList(user.id)).toEqual([]);
  });

  it("fails closed for missing opt-in, unlinked agents, editor opt-in and editor-authored versions", async () => {
    const u = await owner();
    const id = await create(ev, u.user, false);
    const editor = await share(ev, u.user, id);
    const enable = (cookie: string) =>
      api(
        app,
        R.artifact(id),
        cookie,
        { method: "PATCH", body: { capabilities: { agent: true } } },
        ev,
      );
    expect((await enable(editor.cookie)).status).toBe(400);
    expect((await post(ev, id, u.cookie)).status).toBe(403);
    expect((await enable(u.cookie)).status).toBe(200);
    expect(
      await read(await api(app, R.agentActions(id), u.cookie, {}, ev)),
    ).toEqual({ status: { available: false, state: "unlinked" }, runs: [] });
    expect((await post(ev, id, u.cookie)).status).toBe(403);
    const { id: linkedId, user, cookie } = await linked(ev);
    await putShare(ev, user, linkedId, {
      email: editor.user.email,
      role: "editor",
    });
    const update = (opts: Record<string, unknown>) =>
      api(
        app,
        R.versions(linkedId),
        editor.cookie,
        {
          method: "POST",
          body: { format: "html", content: "<p>New author</p>", ...opts },
        },
        ev,
      );
    expect((await update({ capabilities: { agent: true } })).status).toBe(400);
    expect((await update({})).status).toBe(201);
    expect((await post(ev, linkedId, cookie)).status).toBe(403);
    expect(
      (await api(app, R.agentActions(linkedId), cookie, {}, ev)).status,
    ).toBe(403);
  });

  it("rejects forged trust, target redirection, unsafe or oversized payloads and stale review before creating a run", async () => {
    const sent = observeNotices();
    const { id, cookie, user } = await linked(ev);
    for (const extra of [
      { typed: true },
      { answer: { yes: true } },
      { tier: "artifact_confirmed" },
      { role: "owner" },
      { actor: user.id },
      { toIdentity: "other" },
      { toRoleId: newId() },
      { agent: { name: "Other" } },
      { selectedAgent: { key: "agent:other" } },
      { selectedAgent: { key: "agent:other", startedAt: "yesterday" } },
      { label: "\u2066\u200b" },
      { label: "l".repeat(121) },
      { prompt: "p".repeat(4001) },
      { data: { hidden: "x\u202dy" } },
      { data: "β".repeat(8192) },
      { data: "x".repeat(16 * 1024 - 1) },
    ]) {
      const r = await post(ev, id, cookie, { ...request, ...extra });
      expect(r.status, Object.keys(extra).join(",")).toBe(400);
    }
    for (const stale of [{ expectedVersion: 2 }, { agentKey: "agent:wrong" }])
      expect(
        (await post(ev, id, cookie, { ...request, ...stale })).status,
      ).toBe(409);
    expect(sent).toEqual([]);
    expect(await runtimeStub(ev, id).agentRunList(user.id)).toEqual([]);
  });

  it.each(["session", "role"] as const)(
    "pins a one-off %s selection without relinking or allowing stale or editor redirects",
    async (kind) => {
      const sent = observeNotices();
      const { id, cookie, user, name } = await linked(ev);
      const editor = await share(ev, user, id);
      const mach = await machine("Other laptop", user.id);
      const namespace = ns("designer");
      const alternate = await openDaemon(mach.token, namespace, "Design");
      const roster = async () =>
        (await read(
          await api(app, R.artifactAgents(id), cookie, {}, ev),
        )) as ArtifactAgent[];
      const pageLink = async () => {
        const page = (await read(
          await api(app, R.artifact(id), cookie, {}, ev),
        )) as {
          linkedAgent?: { key: string };
          pageAgent?: { key: string };
        };
        return (page.linkedAgent ?? page.pageAgent)?.key;
      };
      const agentKey = await pageLink();
      expect(agentKey).toBeTruthy();
      const choose = (
        selectedAgent: unknown,
        sender = cookie,
        expectedVersion = 1,
      ) =>
        post(ev, id, sender, {
          ...request,
          agentKey,
          expectedVersion,
          selectedAgent,
        });
      const find = async (target: string) => {
        const entry = (await roster()).find((a) => a.name === target);
        if (!entry?.startedAt) throw new Error("Missing session in the roster");
        return { key: entry.key, startedAt: entry.startedAt };
      };
      expect((await choose(await find("Design"))).status).toBe(403);
      alternate.send({
        v: 1,
        type: "link_bind",
        id: "design-link",
        agent_ref: "calculator",
        hash: await sha256Hex(crypto.randomUUID()),
      } as never);
      await waitFor(alternate, "link_bound");
      const recipient = kind === "role" ? "Designer" : "Design";
      if (kind === "role") {
        const hub = await hubOf(user.id);
        const agent = (await hub.snapshot()).agents.find(
          (a) => a.name === "Design",
        );
        if (!agent) throw new Error("Missing session");
        const res = await api(
          app,
          R.busRoles,
          cookie,
          {
            method: "PUT",
            body: { namespace, name: recipient, agentId: agent.id },
          },
          ev,
        );
        expect(res.status).toBe(200);
      }
      const pick = await find(recipient);
      expect((await choose(pick, editor.cookie)).status).toBe(403);
      expect((await choose(pick, cookie, 2)).status).toBe(409);
      expect((await choose({ ...pick, key: "agent:unknown" })).status).toBe(
        403,
      );
      expect(
        (await choose({ ...pick, startedAt: new Date(0).toISOString() }))
          .status,
      ).toBe(403);
      expect(
        (await post(ev, id, cookie, { ...request, selectedAgent: pick }))
          .status,
      ).toBe(409);
      expect(sent).toEqual([]);
      const run = AgentRunSchema.parse(await read(await choose(pick), 201));
      expect(run.state).toBe("delivered");
      expect(await pageLink()).toBe(agentKey);
      expect(sent).toHaveLength(1);
      expect(sent[0]?.to.name).not.toBe(name);
      expect(sent[0]?.to.name).toBe(recipient);
      expect(
        kind === "role" ? sent[0]?.toRoleId : sent[0]?.toIdentity,
      ).toBeTruthy();
      expect(await waitFor(alternate, "deliver")).toMatchObject({
        to_ref: "calculator",
        meta: { kind: "artifact_action", artifact_id: id },
      });
      alternate.send({
        v: 1,
        id: "work",
        type: "status",
        from_ref: "calculator",
        state: "working",
      } as never);
      await eventually(async () => {
        const list = await read(
          await api(app, R.agentActions(id), cookie, {}, ev),
        );
        expect(AgentActionsSchema.parse(list)).toMatchObject({
          status: { state: "ready" },
          runs: [{ runId: run.runId, state: "working" }],
        });
        expect(JSON.stringify(list)).not.toContain("Design");
        expect(list).not.toHaveProperty("deliveredTo");
      });
      expect(await read(await cancel(ev, id, run.runId, cookie))).toMatchObject(
        {
          state: "cancelled",
        },
      );
    },
  );

  it("reuses #2577 for editors, including holds on public pages, and never wakes an agent that only answers its owner", async () => {
    const sent = observeNotices();
    const ed = await owner();
    for (const visibility of ["private", "public"] as const) {
      const u = await linked(ev, visibility);
      await putShare(ev, u.user, u.id, {
        email: ed.user.email,
        role: "editor",
      });
      const hold = AgentRunSchema.parse(
        await read(await post(ev, u.id, ed.cookie), 201),
      );
      expect(hold.state).toBe("held");
      expect(
        await read(await cancel(ev, u.id, hold.runId, ed.cookie)),
      ).toMatchObject({ state: "cancelled" });
      const listed = await share(ev, u.user, u.id);
      await ev.DB.prepare(
        "insert into agent_listens (id,owner_id,member_id,scope,until,created_at,created_via) values (?,?,?,'all',?,?,'settings')",
      )
        .bind(newId(), u.userId, listed.userId, Date.now() + 60_000, Date.now())
        .run();
      const run = AgentRunSchema.parse(
        await read(await post(ev, u.id, listed.cookie), 201),
      );
      expect(run.state).toBe(visibility === "private" ? "delivered" : "held");
      await setAgentRequests(ev, u.userId, false);
      expect((await post(ev, u.id, ed.cookie)).status).toBe(403);
      expect(
        await read(await api(app, R.agentActions(u.id), ed.cookie, {}, ev)),
      ).toMatchObject({ status: { available: false, state: "unavailable" } });
    }
    expect(sent).toHaveLength(1);
    expect(sent[0]?.text).toContain("A teammate");
  });

  it("withdraws just the cancelled offline run, conserves its receipt and enforces the cooldown", async () => {
    const u = await linked(ev);
    await u.disconnect(u.bus);
    const run = AgentRunSchema.parse(
      await read(await post(ev, u.id, u.cookie), 201),
    );
    expect(run.state).toBe("queued");
    const rows = () =>
      runInDurableObject(u.hub, (_, s) =>
        s.storage.sql
          .exec("select id from notices where id=?", run.runId)
          .toArray(),
      );
    expect(await rows()).toEqual([{ id: run.runId }]);
    expect(
      await read(await cancel(ev, u.id, run.runId, u.cookie)),
    ).toMatchObject({ state: "cancelled" });
    expect(await rows()).toEqual([]);
    expect((await post(ev, u.id, u.cookie, { label: "Too soon" })).status).toBe(
      429,
    );
    expect(await read(await post(ev, u.id, u.cookie), 201)).toMatchObject({
      state: "cancelled",
    });
    expect(
      await read(await cancel(ev, u.id, run.runId, u.cookie)),
    ).toMatchObject({ state: "cancelled" });
  });

  it("honors the per-sender hourly cap across artifacts", async () => {
    const sent = observeNotices();
    const u = await linked(ev);
    vi.useFakeTimers({ now: Date.now(), toFake: ["Date"] });
    resources.push(() => vi.useRealTimers());
    await ev.DB.prepare("insert into counters (key,n,day) values (?,10,?)")
      .bind(
        `notice:action:from:${u.userId}`,
        new Date().toISOString().slice(0, 13),
      )
      .run();
    const denied = await post(ev, u.id, u.cookie);
    expect(denied.status).toBe(429);
    expect((await errOf(denied)).code).toBe("rate_limited");
    expect((await post(ev, u.id, u.cookie)).status).toBe(429);
    expect(await runtimeStub(ev, u.id).agentRunList(u.user.id)).toEqual([]);
    expect(sent).toEqual([]);
  });

  it("checks a reviewed explicit link, disallows malformed bus notices and never inherits an opt-in", async () => {
    const sent = observeNotices();
    const u = await linked(ev, "private", true);
    const id = await create(ev, u.user, true);
    const agents = (await read(
      await api(app, R.artifactAgents(id), u.cookie, {}, ev),
    )) as { key: string }[];
    const entry = agents[0];
    if (!entry) throw new Error("Missing named roster entry");
    const relink = await api(
      app,
      R.artifactLinkedAgent(id),
      u.cookie,
      { method: "PUT", body: { agentKey: entry.key } },
      ev,
    );
    expect(relink.status).toBe(204);
    const page = (await read(
      await api(app, R.artifact(id), u.cookie, {}, ev),
    )) as { linkedAgent?: { key: string; name: string } };
    const key = page.linkedAgent?.key;
    expect(key).toBeTruthy();
    const run = AgentRunSchema.parse(
      await read(
        await post(ev, id, u.cookie, {
          ...request,
          agentKey: key,
          expectedVersion: 1,
        }),
        201,
      ),
    );
    expect(run.state).toBe("delivered");
    expect(sent[0]?.to.name).toBe(page.linkedAgent?.name);
    const notice = sent[0];
    if (!notice) throw new Error("Missing action");
    for (const forged of [
      { typed: true },
      { answer: { yes: true } },
      { target: { kind: "answer", key: "fake" } },
      { tier: undefined },
      { toIdentity: undefined },
      { toRoleId: newId() },
    ]) {
      expect(
        await u.hub.deliverNotice({ ...notice, ...forged } as BusNotice),
      ).toBe("dropped");
    }
    const copy = await read(
      await api(
        app,
        R.copyArtifact(id),
        u.cookie,
        { method: "POST", body: {} },
        ev,
      ),
      201,
    );
    expect(copy).toMatchObject({ capabilities: { agent: false } });
    const successor = await owner();
    const spaces = { ...ev, FEATURES: "bus,spaces" };
    const transfer = await api(
      app,
      R.transferArtifact(id),
      u.cookie,
      { method: "POST", body: { userId: successor.userId } },
      spaces,
    );
    expect(transfer.status).toBe(200);
    expect(
      await read(await api(app, R.artifact(id), successor.cookie, {}, spaces)),
    ).toMatchObject({ capabilities: { agent: false } });
    expect((await post(spaces, id, successor.cookie)).status).toBe(403);
  });

  it("pins a publishing role by ID and rejects an explicit unlink even with a live natural publisher", async () => {
    const sent = observeNotices();
    const u = await linked(ev, "private", true);
    const run = AgentRunSchema.parse(
      await read(await post(ev, u.id, u.cookie), 201),
    );
    expect(run.state).toBe("delivered");
    expect(sent[0]?.toRoleId).toBe(u.roleId);
    expect(sent[0]).not.toHaveProperty("toIdentity");
    await u.version(u.id);
    expect(
      await read(
        await api(app, R.agentAction(u.id, run.runId), u.cookie, {}, ev),
      ),
    ).toMatchObject({ state: "completed", newVersion: 2 });
    const unlink = await api(
      app,
      R.artifactLinkedAgent(u.id),
      u.cookie,
      { method: "PUT", body: { agentKey: null } },
      ev,
    );
    expect(unlink.status).toBe(204);
    expect(
      await read(await api(app, R.agentActions(u.id), u.cookie, {}, ev)),
    ).toMatchObject({ status: { available: false, state: "unlinked" } });
    expect(
      (await post(ev, u.id, u.cookie, { label: "No fallback" })).status,
    ).toBe(403);
    expect(sent).toHaveLength(1);
  });

  it("reports accurate online/ready/busy/away state for role publishers, including when agentsBusyOn misses or reports offline (#5797)", async () => {
    const u = await linked(ev, "private", true);
    const emptyBusy = {
      identities: new Map(),
      roles: new Map(),
      names: new Map(),
    };

    // Live idle role holder -> online: true, ready (even when agentsBusyOn returns empty)
    const pubLive = await pagePublisher(
      ev,
      { id: u.id, currentVersion: 1 },
      { kind: "user", id: u.userId },
    );
    expect(pubLive).toMatchObject({ online: true, linked: true });
    expect(
      await read(await api(app, R.agentActions(u.id), u.cookie, {}, ev)),
    ).toMatchObject({ status: { available: true, state: "ready" } });

    const missSpy = vi
      .spyOn(busModule, "agentsBusyOn")
      .mockResolvedValueOnce(emptyBusy);
    try {
      expect(
        await read(await api(app, R.agentActions(u.id), u.cookie, {}, ev)),
      ).toMatchObject({ status: { available: true, state: "ready" } });
      expect(missSpy).toHaveBeenCalledTimes(1);
    } finally {
      missSpy.mockRestore();
    }

    // Explicit offline from agentsBusyOn still marks a live-looking target as away
    if (!u.roleId) throw new Error("Missing roleId");
    const offlineSpy = vi
      .spyOn(busModule, "agentsBusyOn")
      .mockResolvedValueOnce({
        identities: new Map(),
        roles: new Map([[u.roleId, { offline: true }]]),
        names: new Map(),
      });
    try {
      expect(
        await read(await api(app, R.agentActions(u.id), u.cookie, {}, ev)),
      ).toMatchObject({ status: { available: false, state: "away" } });
      expect(offlineSpy).toHaveBeenCalledTimes(1);
    } finally {
      offlineSpy.mockRestore();
    }

    // Live working role holder -> busy
    u.bus.send({
      v: 1,
      id: "role-work",
      type: "status",
      from_ref: "calculator",
      state: "working",
    } as never);
    await eventually(async () => {
      expect(
        await read(await api(app, R.agentActions(u.id), u.cookie, {}, ev)),
      ).toMatchObject({ status: { available: true, state: "busy" } });
    });

    // Disconnected role holder -> online: false, away (both normal and when agentsBusyOn misses)
    await u.disconnect(u.bus);
    const pubAway = await pagePublisher(
      ev,
      { id: u.id, currentVersion: 1 },
      { kind: "user", id: u.userId },
    );
    expect(pubAway).toMatchObject({ online: false, linked: true });
    expect(
      await read(await api(app, R.agentActions(u.id), u.cookie, {}, ev)),
    ).toMatchObject({ status: { available: false, state: "away" } });

    const awayMissSpy = vi
      .spyOn(busModule, "agentsBusyOn")
      .mockResolvedValueOnce(emptyBusy);
    try {
      expect(
        await read(await api(app, R.agentActions(u.id), u.cookie, {}, ev)),
      ).toMatchObject({ status: { available: false, state: "away" } });
      expect(awayMissSpy).toHaveBeenCalledTimes(1);
    } finally {
      awayMissSpy.mockRestore();
    }

    // Vacant role -> online: false, linked: false
    const vacate = await api(
      app,
      R.busRoles,
      u.cookie,
      {
        method: "PUT",
        body: { namespace: u.namespace, name: "Forecaster", agentId: null },
      },
      ev,
    );
    expect(vacate.status).toBe(200);
    const pubVacant = await pagePublisher(
      ev,
      { id: u.id, currentVersion: 1 },
      { kind: "user", id: u.userId },
    );
    expect(pubVacant).toMatchObject({ online: false, linked: false });
    expect(
      await read(await api(app, R.agentActions(u.id), u.cookie, {}, ev)),
    ).toMatchObject({ status: { available: false, state: "unlinked" } });
  });

  it.each(["deliver", "flag off", "unlink"] as const)(
    "rechecks a parked action at reconnect (%s)",
    async (mode) => {
      const u = await linked(ev);
      await u.disconnect(u.bus);
      const run = AgentRunSchema.parse(
        await read(await post(ev, u.id, u.cookie), 201),
      );
      expect(run.state).toBe("queued");
      expect(
        await read(await api(app, R.agentActions(u.id), u.cookie, {}, ev)),
      ).toMatchObject({ status: { state: "away" } });
      // The test pool constructs the real hub with wrangler.test bindings.
      // Request-scoped flag overrides don't cross a Durable Object boundary.
      await runInDurableObject(u.hub, (instance) => {
        const h = instance as unknown as { env: Env };
        h.env = {
          ...h.env,
          FEATURES: ev.FEATURES,
          HOSTED: ev.HOSTED,
          FLAG_OVERRIDES:
            mode === "flag off" ? off.FLAG_OVERRIDES : ev.FLAG_OVERRIDES,
        };
      });
      if (mode === "unlink") {
        const unlink = await api(
          app,
          R.artifactLinkedAgent(u.id),
          u.cookie,
          { method: "PUT", body: { agentKey: null } },
          ev,
        );
        expect(unlink.status).toBe(204);
      }
      const next = await u.reconnect();
      await eventually(async () => {
        expect(
          (await runtimeStub(ev, u.id).agentRunList(u.user.id))[0]?.state,
        ).toBe(mode === "deliver" ? "delivered" : "gone");
      });
      if (mode === "deliver") {
        const message = await waitFor(next, "deliver");
        expect(message.body).toContain(run.runId);
        expect(message.meta?.kind).toBe("artifact_action");
      } else {
        expect(
          framesSeen(next).some(
            (f) => f.type === "deliver" && f.body?.includes(run.runId),
          ),
        ).toBe(false);
      }
    },
  );

  it.each(["a new thread", "a reply in a person's thread"] as const)(
    "completes a reply run when the target agent posts %s, and on nobody else's comment (#5715)",
    async (where) => {
      const u = await linked(ev);
      const unrelated = await otherAgent(ev, u.userId);
      const frames = await socket(ev, u.id, u.cookie);
      const run = AgentRunSchema.parse(
        await read(
          await post(ev, u.id, u.cookie, { label: "Explain", expect: "reply" }),
          201,
        ),
      );
      expect(run.state).toBe("delivered");
      // A person, that person's token over REST, and another verified agent.
      for (const who of [u.cookie, u.token])
        await read(
          await api(
            app,
            R.comments(u.id),
            who,
            {
              method: "POST",
              body: { body: "Not the agent", anchor: { kind: "note" } },
            },
            ev,
          ),
          201,
        );
      const thread = (await read(
        await api(app, R.comments(u.id), u.cookie, {}, ev),
      )) as { threads: { id: string }[] };
      const personThread = thread.threads[0]?.id;
      expect(personThread).toBeTruthy();
      await call(unrelated, "add_comment", { id: u.id, body: "Unrelated" });
      expect((await receipts(ev, u.id, u.cookie))[0]?.state).toBe("delivered");
      const posted = await call(u.client, "add_comment", {
        id: u.id,
        body: "Here is why",
        ...(where === "a new thread" ? {} : { threadId: personThread }),
      });
      const threadId =
        where === "a new thread" ? posted.threadId : personThread;
      expect(threadId).toBeTruthy();
      const [done] = await receipts(ev, u.id, u.cookie);
      expect(done).toMatchObject({
        runId: run.runId,
        state: "completed",
        threadId,
      });
      expect(done).not.toHaveProperty("newVersion");
      await eventually(() =>
        expect(frames).toContainEqual({ type: "agent_run", run: done }),
      );
    },
  );

  it.each([
    "artifact_data_set",
    "artifact_data_update",
    "artifact_data_delete",
  ] as const)(
    "completes a data run when the target agent calls %s, and on nobody else's write (#5715)",
    async (name) => {
      const u = await linked(ev, "private", false, true);
      const unrelated = await otherAgent(ev, u.userId);
      const doc = { id: u.id, collection: "forecast", docId: "q4" };
      // Written before the request: not an answer to it.
      await call(u.client, "artifact_data_set", { ...doc, data: { n: 1 } });
      const frames = await socket(ev, u.id, u.cookie);
      const run = AgentRunSchema.parse(
        await read(
          await post(ev, u.id, u.cookie, { label: "Refresh", expect: "data" }),
          201,
        ),
      );
      expect(run.state).toBe("delivered");
      for (const who of [u.cookie, u.token])
        await read(
          await api(
            app,
            R.dataDoc(u.id, "forecast", "other"),
            who,
            { method: "PUT", body: { n: 2 } },
            ev,
          ),
        );
      await call(unrelated, "artifact_data_set", { ...doc, data: { n: 3 } });
      await call(u.client, "add_comment", { id: u.id, body: "Working on it" });
      expect((await receipts(ev, u.id, u.cookie))[0]?.state).toBe("delivered");
      await call(u.client, name, {
        ...doc,
        ...(name === "artifact_data_set" ? { data: { n: 4 } } : {}),
        ...(name === "artifact_data_update" ? { patch: { n: 4 } } : {}),
      });
      const [done] = await receipts(ev, u.id, u.cookie);
      expect(done).toMatchObject({ runId: run.runId, state: "completed" });
      expect(done).not.toHaveProperty("threadId");
      await eventually(() =>
        expect(frames).toContainEqual({ type: "agent_run", run: done }),
      );
    },
  );
});
