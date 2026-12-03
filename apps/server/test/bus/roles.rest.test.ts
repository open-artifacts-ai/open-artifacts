// #1296 role addresses over REST: GET R.busRoles lists the member's roles,
// PUT R.busRoles sets, re-points or vacates one, DELETE R.busRole(id)
// removes it. Only the member, in a browser session: a PAT, an OAuth grant
// or a machine token never sets one, so no AI agent can set or claim a role.
// Another member's call reaches only their own hub.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { BUS_CAPS, type ClientFrame } from "@oa/bus-protocol";
import {
  type ArtifactAgent,
  type BusNotice,
  type BusRole,
  type Member,
  NOTICE_SENDER,
  newId,
  R,
} from "@oa/shared";
import { describe, expect, it } from "vitest";
import { createApp } from "../../src/app.js";
import { createPat } from "../../src/auth/pat.js";
import { BusHub } from "../../src/bus/hub.js";
import { publish } from "../../src/services/artifacts.js";
import { getUser } from "../../src/services/users.js";
import { api, errOf, fetchAndWait } from "../helpers.js";
import { E, limiter } from "../mcp-helpers.js";
import {
  daemon,
  e,
  hubOf,
  machine,
  member,
  ns,
  up,
  waitFor,
} from "./helpers.js";

const app = createApp();
let seq = 0;
const uniq = (t: string) => `${t}-${++seq}x${Date.now() % 1e8}`;

/** A member with a connected machine and one open agent; returns its id. */
async function withAgent(namespace: string) {
  const who = await member();
  const m = await machine("MacBook", who.userId);
  const d = await daemon(m.token);
  d.send({
    v: 1,
    id: "h",
    type: "hello",
    machine_label: "MacBook",
    client_version: "0.0.0",
    caps: [BUS_CAPS.roles, BUS_CAPS.follow],
  });
  await waitFor(d, "hello_ok");
  const name = uniq("alice");
  d.send({
    v: 1,
    id: "u",
    type: "agent_up",
    agent_ref: "a",
    kind: "opencode",
    proposed_name: name,
    namespace,
    global: false,
  });
  await waitFor(d, "agent_ok");
  const agent = (await (await hubOf(who.userId)).snapshot()).agents[0];
  if (!agent) throw new Error("no agent");
  return { who, d, m, agentId: agent.id, name };
}

const putRole = (auth: string | null, body: unknown) =>
  api(app, R.busRoles, auth, { method: "PUT", body });

describe("roles REST (#1296)", () => {
  it("shows a former name's holder and expiry in Settings and on conflict (#3755)", async () => {
    const namespace = ns("hold");
    const { who, d, agentId, name } = await withAgent(namespace);
    expect(
      (await putRole(who.cookie, { namespace, name: "Product", agentId }))
        .status,
    ).toBe(200);
    const lookup = await api(
      app,
      R.busRoles + "?reservedName=" + encodeURIComponent(name.toUpperCase()),
      who.cookie,
    );
    const { reservations } = (await lookup.json()) as {
      reservations: { holder: string; machine: string; expiresAt: string }[];
    };
    expect(reservations).toMatchObject([
      {
        holder: "Product",
        machine: "MacBook",
        namespace,
        name,
        expiresAt: expect.any(String),
      },
    ]);
    const conflict = await putRole(who.cookie, { namespace, name, agentId });
    expect(conflict.status).toBe(409);
    expect((await errOf(conflict)).message).toContain(
      `Product on MacBook until ${reservations[0]?.expiresAt}`,
    );
    const other = await member();
    expect(
      await (
        await api(app, R.busRoles + "?reservedName=" + name, other.cookie)
      ).json(),
    ).toEqual({ reservations: [] });
    const until = reservations[0]?.expiresAt;
    if (!until) throw new Error("Missing expiry");
    await runInDurableObject(await hubOf(who.userId), (hub) =>
      BusHub.setTestClock(hub, Date.parse(until)),
    );
    expect(
      await (
        await api(app, R.busRoles + "?reservedName=" + name, who.cookie)
      ).json(),
    ).toEqual({ reservations: [] });
    d.close();
  });

  it("the member sets, lists, re-points, vacates and removes a role", async () => {
    const n = ns("rr");
    const { who, d, agentId, name } = await withAgent(n);
    const set = await putRole(who.cookie, {
      namespace: n,
      name: "backend-lead",
      agentId,
    });
    expect(set.status).toBe(200);
    const { role } = (await set.json()) as { role: BusRole };
    expect(role).toMatchObject({
      namespace: n,
      name: "backend-lead",
      agentId,
      holderName: "backend-lead",
      vacant: false,
    });
    expect(Object.keys(role).sort()).toEqual(
      [
        "agentId",
        "holderName",
        "id",
        "name",
        "namespace",
        "setAt",
        "vacant",
      ].sort(),
    );

    const list = await api(app, R.busRoles, who.cookie);
    expect(list.status).toBe(200);
    expect(await list.json()).toEqual({
      roles: [role],
      proposals: [],
      live: true,
    });

    const vacated = await putRole(who.cookie, {
      namespace: n,
      name: "Backend-Lead",
      agentId: null,
    });
    expect(vacated.status).toBe(200);
    expect(((await vacated.json()) as { role: BusRole }).role).toMatchObject({
      id: role.id,
      name: "Backend-Lead",
      agentId: null,
      vacant: true,
    });

    const del = await api(app, R.busRole(role.id), who.cookie, {
      method: "DELETE",
    });
    expect(del.status).toBe(204);
    // Idempotent.
    expect(
      (await api(app, R.busRole(role.id), who.cookie, { method: "DELETE" }))
        .status,
    ).toBe(204);
    expect(await (await api(app, R.busRoles, who.cookie)).json()).toEqual({
      roles: [],
      proposals: [],
      live: true,
    });
    d.close();
  });

  it.each(["move", "free"])(
    "guards the away holder and lets the member %s its name",
    async (operation) => {
      const n = ns("away");
      const { who, d, agentId, name } = await withAgent(n);
      const announce = (ref: string) =>
        d.send({
          ...up(uniq("up"), ref, name, n),
          name_chosen: true,
        } as ClientFrame);
      announce("next");
      await waitFor(d, "agent_ok");
      const hub = await hubOf(who.userId);
      const role = (await hub.listRoles()).find((r) => r.name === name)!;
      const target = (await hub.snapshot()).agents.find(
        (a) => a.id !== agentId,
      )!;
      const act = (targetId: string | null) =>
        api(app, R.busRoles, who.cookie, {
          method: "POST",
          body: { roleId: role.id, holderId: agentId, targetId },
        });
      expect((await act(null)).status).toBe(409);
      d.send({ v: 1, id: "down", type: "agent_down", agent_ref: "a" });
      d.send({ v: 1, id: "barrier", type: "list", from_ref: "next" });
      await waitFor(d, "roster");
      expect(
        (await hub.listRoles()).find((r) => r.id === role.id),
      ).toMatchObject({
        awayHolder: true,
        awayMachine: "MacBook",
        awaySince: expect.stringMatching(/^\d{4}-/),
      });
      expect((await act("missing")).status).toBe(409);
      if (operation === "move") {
        expect((await act(target.id)).status).toBe(204);
        expect(
          (await hub.listRoles()).find((r) => r.id === role.id)?.agentId,
        ).toBe(target.id);
        expect((await act(null)).status).toBe(409);
        expect(
          (await hub.snapshot()).agents.find((a) => a.id === target.id)?.role,
        ).toBe(name);
        // Free after a handover must release the first holder's old reservation too.
        d.send({
          v: 1,
          id: "away-again",
          type: "agent_down",
          agent_ref: "next",
        });
        d.send(up("barrier-up", "barrier", uniq("Observer"), n));
        await waitFor(d, "agent_ok");
        const freed = await api(app, R.busRoles, who.cookie, {
          method: "POST",
          body: { roleId: role.id, holderId: target.id, targetId: null },
        });
        expect(freed.status).toBe(204);
        announce("after-move");
        expect((await waitFor(d, "agent_ok")).bus_name).toBe(name);
      } else {
        expect((await act(null)).status).toBe(204);
        const waiting = (await hub.snapshot()).agents.find(
          (a) => a.id === target.id,
        );
        expect(waiting).toMatchObject({
          name: target.name,
          privateSessionName: true,
          state: "live",
        });
        expect(waiting?.pendingRole).toBeUndefined();
        announce("fresh");
        expect((await waitFor(d, "agent_ok")).bus_name).toBe(name);
        const doc = await publish(
          E(),
          (await getUser(e, who.userId)) as Member,
          {
            title: "Free name",
            format: "html",
            content: "<p>Notes</p>",
            comments: "everyone",
          } as never,
          null,
          undefined,
          "create",
        );
        const response = await api(app, R.artifactAgents(doc.id), who.cookie);
        expect(response.status).toBe(200);
        const body = (await response.json()) as
          | ArtifactAgent[]
          | { agents: ArtifactAgent[] };
        const mentions = Array.isArray(body) ? body : body.agents;
        expect(mentions.map((a) => a.name)).toContain(name);
        expect(mentions.map((a) => a.name)).not.toContain(target.name);
      }
      d.close();
    },
  );

  it("Free prevents an old address-only ask answer from reaching the next session", async () => {
    const namespace = ns("free-answer");
    const { who, d, name, agentId } = await withAgent(namespace);
    const hub = await hubOf(who.userId);
    d.send({
      ...up("collision", "waiting", name, namespace),
      name_chosen: true,
    } as ClientFrame);
    await waitFor(d, "agent_ok");
    const role = (await hub.listRoles()).find((r) => r.agentId === agentId)!;
    const answer: BusNotice = {
      kind: "ask_answered",
      id: newId(),
      artifactId: "doc",
      version: 1,
      url: "https://app.test/a/doc",
      from: NOTICE_SENDER,
      to: { namespace, name },
      text: "Answer for the original asker",
      coalesceKey: "ask-answer",
    };
    const originAt = Date.parse(role.setAt);
    expect(
      await hub.deliverNotice({
        ...answer,
        originAt,
        notBefore: Date.now() + 60_000,
      }),
    ).toBe("held");
    d.send({ v: 1, id: "close", type: "agent_down", agent_ref: "a" });
    d.send({ v: 1, id: "barrier", type: "list", from_ref: "waiting" });
    await waitFor(d, "roster");
    expect(
      await hub.actOnAwayRole({
        roleId: role.id,
        holderId: agentId,
        targetId: null,
      }),
    ).toMatchObject({ ok: true });
    expect(
      await runInDurableObject(hub, (_, state) =>
        state.storage.sql
          .exec("select ckey from notices where ckey = ?", answer.coalesceKey)
          .toArray(),
      ),
    ).toEqual([]);
    d.send(up("reuse", "unrelated", name, namespace));
    expect((await waitFor(d, "agent_ok")).bus_name).toBe(name);
    expect(await hub.deliverNotice({ ...answer, originAt })).toBe("dropped");
    expect(await hub.deliverNotice(answer)).toBe("dropped");
    expect(
      await hub.deliverNotice({
        ...answer,
        kind: "comment",
        text: "New mention",
      }),
    ).toBe("delivered");
    const received = await waitFor(d, "deliver");
    expect(received).toMatchObject({
      to_ref: "unrelated",
      body: "New mention",
    });
    d.close();
  });

  it("409 conflict for a taken name, a holder that isn't open there, and the cap", async () => {
    const n = ns("rr");
    const { who, d, agentId, name } = await withAgent(n);
    const taken = await putRole(who.cookie, { namespace: n, name, agentId });
    expect(taken.status).toBe(409);
    expect((await errOf(taken)).code).toBe("conflict");
    const wrongNs = await putRole(who.cookie, {
      namespace: ns("other"),
      name: "lead",
      agentId,
    });
    expect(wrongNs.status).toBe(409);
    d.close();
  });

  it("400 for an invalid body, name or namespace", async () => {
    const n = ns("rr");
    const { who, d, agentId } = await withAgent(n);
    for (const body of [
      { namespace: n, name: "lead" },
      { namespace: n, name: "lead", agentId, extra: 1 },
      { namespace: n, name: "bad@name", agentId },
      { namespace: n, name: "open-artifacts", agentId },
      { namespace: n, name: "openbus", agentId },
      { namespace: "Not Canonical", name: "lead", agentId },
      { namespace: n, name: "lead", agentId: 7 },
    ]) {
      const r = await putRole(who.cookie, body);
      expect(r.status, JSON.stringify(body)).toBe(400);
    }
    expect(await (await hubOf(who.userId)).listRoles()).toEqual([]);
    d.close();
  });

  it("DELETE takes an id of at most 64 id characters (400 otherwise); a guest gets 404 first", async () => {
    const n = ns("rr");
    const { who, d } = await withAgent(n);
    const del = (id: string, cookie = who.cookie) =>
      api(app, `${R.busRoles}/${id}`, cookie, { method: "DELETE" });
    expect((await del("a".repeat(64))).status).toBe(204);
    for (const bad of ["a".repeat(65), "a%20b", "a.b", "%E2%9C%93"]) {
      const r = await del(bad);
      expect(r.status, bad).toBe(400);
      expect((await errOf(r)).details).toEqual({ field: "id" });
    }
    const guest = await member("guest");
    expect((await del("a".repeat(65), guest.cookie)).status).toBe(404);
    d.close();
  });

  it("another member reaches only their own hub: they can't see, set or remove the member's role", async () => {
    const n = ns("rr");
    const { who, d, agentId } = await withAgent(n);
    const mallory = await withAgent(n);
    const set = await putRole(who.cookie, {
      namespace: n,
      name: "lead",
      agentId,
    });
    const { role } = (await set.json()) as { role: BusRole };
    expect(
      await (await api(app, R.busRoles, mallory.who.cookie)).json(),
    ).toEqual({ roles: [], proposals: [], live: true });
    // The member's agent id means nothing in Mallory's hub.
    const steal = await putRole(mallory.who.cookie, {
      namespace: n,
      name: "lead",
      agentId,
    });
    expect(steal.status).toBe(409);
    expect(
      (
        await api(app, R.busRole(role.id), mallory.who.cookie, {
          method: "DELETE",
        })
      ).status,
    ).toBe(204);
    expect(await (await hubOf(who.userId)).listRoles()).toEqual([role]);
    d.close();
    mallory.d.close();
  });

  it("a PAT may read but never set or remove; guests, capped and anonymous callers get nothing", async () => {
    const n = ns("rr");
    const { who, d, agentId, m } = await withAgent(n);
    const { role } = (await (
      await putRole(who.cookie, { namespace: n, name: "lead", agentId })
    ).json()) as { role: BusRole };
    const { token } = await createPat(e, who.userId, "agent");
    expect((await api(app, R.busRoles, token)).status).toBe(200);
    expect(
      (await putRole(token, { namespace: n, name: "lead", agentId: null }))
        .status,
    ).toBe(404);
    expect(
      (await api(app, R.busRole(role.id), token, { method: "DELETE" })).status,
    ).toBe(404);

    const guest = await member("guest");
    const capped = await member();
    await e.DB.prepare("update users set restricted_manual = 1 where id = ?")
      .bind(capped.userId)
      .run();
    for (const c of [guest.cookie, capped.cookie]) {
      expect((await api(app, R.busRoles, c)).status).toBe(404);
      expect(
        (await putRole(c, { namespace: n, name: "lead", agentId: null }))
          .status,
      ).toBe(404);
      expect(
        (await api(app, R.busRole(role.id), c, { method: "DELETE" })).status,
      ).toBe(404);
    }
    expect((await api(app, R.busRoles, null)).status).toBe(401);
    expect(
      (await putRole(null, { namespace: n, name: "lead", agentId: null }))
        .status,
    ).toBe(401);
    expect(
      (await api(app, R.busRole(role.id), null, { method: "DELETE" })).status,
    ).toBe(401);
    // The machine token is bus-only.
    const r = await api(app, R.busRoles, null, {
      method: "PUT",
      headers: { authorization: `Bearer ${m.token}` },
      body: { namespace: n, name: "lead", agentId: null },
    });
    expect(r.status).toBe(401);
    expect(await (await hubOf(who.userId)).listRoles()).toEqual([role]);
    d.close();
  });

  it("a member with no machine that connected never reaches a BusHub", async () => {
    const dave = await member();
    await machine("never", dave.userId);
    // Any touch of the binding fails the request.
    const ev = {
      ...env,
      BUS_HUB: {
        idFromName: () => {
          throw new Error("reached the BusHub");
        },
        get: () => {
          throw new Error("reached the BusHub");
        },
      },
    };
    const call = (path: string, method = "GET", body?: unknown) =>
      fetchAndWait(
        app,
        new Request(`http://app.localhost${path}`, {
          method,
          headers: {
            cookie: dave.cookie,
            "x-oa-request": "1",
            ...(body === undefined
              ? {}
              : { "content-type": "application/json" }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
        ev,
      );
    const list = await call(R.busRoles);
    expect(list.status).toBe(200);
    expect(await list.json()).toEqual({
      roles: [],
      proposals: [],
      live: false,
    });
    const put = await call(R.busRoles, "PUT", {
      namespace: "x/y",
      name: "lead",
      agentId: "nope",
    });
    expect(put.status).toBe(409);
    expect((await call(R.busRole("nope"), "DELETE")).status).toBe(204);
  });

  it("PUT and DELETE are rate-limited per member (#1358): over the limit is 429 rate_limited, normal use passes, reads are free", async () => {
    const n = ns("rl");
    const { who, d, agentId } = await withAgent(n);
    const l = limiter(3);
    const ev = { ...env, ...l };
    const call = (path: string, method: string, body?: unknown) =>
      fetchAndWait(
        app,
        new Request(`http://app.localhost${path}`, {
          method,
          headers: {
            "x-oa-request": "1",
            cookie: who.cookie,
            ...(body === undefined
              ? {}
              : { "content-type": "application/json" }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
        ev,
      );
    for (let i = 0; i < 3; i++) {
      expect((await call(R.busRoles, "GET")).status).toBe(200);
    }
    expect([...l.counts.keys()]).toEqual([]);
    const put = (name: string) =>
      call(R.busRoles, "PUT", { namespace: n, name, agentId, replace: true });
    expect((await put("lead-a")).status).toBe(200);
    expect((await call(R.busRole("nope"), "DELETE")).status).toBe(204);
    expect((await put("lead-b")).status).toBe(200);
    const over = await put("lead-c");
    expect(over.status).toBe(429);
    expect((await errOf(over)).code).toBe("rate_limited");
    expect((await call(R.busRole("nope"), "DELETE")).status).toBe(429);
    d.close();
  });
});
