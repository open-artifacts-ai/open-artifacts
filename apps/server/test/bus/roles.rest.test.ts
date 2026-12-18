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
import { migrateHub } from "../../src/bus/schema.js";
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
  ready,
  up,
  waitFor,
  waitForId,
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

  it("recovers a legacy holder title after its former-name reservation expired", async () => {
    const namespace = ns("upgrade");
    const { who, d, agentId, name } = await withAgent(namespace);
    expect(
      (await putRole(who.cookie, { namespace, name: "Product", agentId }))
        .status,
    ).toBe(200);
    const hub = await hubOf(who.userId);
    await runInDurableObject(hub, (_, state) => {
      const sql = state.storage.sql;
      sql.exec("alter table agents drop column session_name");
      sql.exec("delete from former_names where agent_id = ?", agentId);
      sql.exec(
        "update agents set last_join_name = ?, superseded_name = ? where id = ?",
        name.toUpperCase(),
        name.toLowerCase(),
        agentId,
      );
      migrateHub(sql);
      migrateHub(sql);
    });
    expect(await hub.listRoles()).toMatchObject([
      { name: "Product", sessionName: name.toUpperCase() },
    ]);
    d.close();
  });

  it("backfills auto-name holders and preserves the original title when adopting the first explicit role", async () => {
    const namespace = ns("auto");
    const { who, d, agentId, name } = await withAgent(namespace);
    const hub = await hubOf(who.userId);
    await runInDurableObject(hub, (_, { storage: { sql } }) => {
      sql.exec(
        `insert into roles(id, org_id, namespace, name, lname, agent_id, set_at, auto_name)
        select ?, org_id, namespace, name, lower(name), id, updated_at, 1 from agents where id = ?`,
        newId(),
        agentId,
      );
      sql.exec("alter table agents drop column session_name");
      migrateHub(sql);
      expect(
        sql.exec("select session_name from agents where id = ?", agentId).one()
          .session_name,
      ).toBe(name);
      // A hub that already ran the earlier backfill can still have a missing title.
      sql.exec("update agents set session_name = null where id = ?", agentId);
    });
    expect(
      (await putRole(who.cookie, { namespace, name: "Product", agentId }))
        .status,
    ).toBe(200);
    expect(await hub.listRoles()).toMatchObject([
      { name: "Product", sessionName: name },
    ]);
    d.close();
  });

  it("preserves the independent title on a normalized, mixed-case address replay without role sync", async () => {
    const namespace = ns("replay");
    const { who, d, agentId, name } = await withAgent(namespace);
    const hub = await hubOf(who.userId);
    await runInDurableObject(hub, (_, { storage: { sql } }) => {
      sql.exec(
        "update agents set session_name = 'Original Title' where id = ?",
        agentId,
      );
    });
    d.send(up("again", "a", `(${name.toUpperCase()})`, namespace));
    await waitFor(d, "agent_ok");
    expect(await hub.snapshot()).toMatchObject({
      agents: [{ id: agentId, sessionName: "Original Title" }],
    });
    d.close();
  });

  it("refreshes the held session title independently of its routing address and remembers it after Free", async () => {
    const namespace = ns("sessions");
    const { who, d, agentId } = await withAgent(namespace);
    expect(
      (await putRole(who.cookie, { namespace, name: "Product", agentId }))
        .status,
    ).toBe(200);
    const rejoin = async (sessionName?: string) => {
      d.send({
        ...up(uniq("rejoin"), "a", "Product", namespace),
        kind: "antigravity",
        name_chosen: true,
        ...(sessionName ? { session_name: sessionName } : {}),
      } as ClientFrame);
      expect((await waitFor(d, "agent_ok")).bus_name).toBe("Product");
    };
    const watcher = await ready((await machine("Watcher", who.userId)).token);
    watcher.send(up("watch", "w", "Observer", namespace));
    await waitFor(watcher, "agent_ok");
    // Historical chosen titles can exceed the automatic-title limits.
    const longTitle = "Original planning session for the release";
    const hub = await hubOf(who.userId);
    await runInDurableObject(hub, (_, { storage: { sql } }) => {
      sql.exec(
        "update agents set session_name = null, superseded_name = ? where id = ?",
        longTitle.toLowerCase(),
        agentId,
      );
    });
    await rejoin(longTitle);
    expect(await hub.listRoles()).toMatchObject([{ sessionName: longTitle }]);
    await waitFor(watcher, "roster_changed");
    await rejoin("Before Update");
    await waitFor(watcher, "roster_changed");
    await rejoin("product");
    await rejoin("a long automatically generated session title");
    await rejoin("Observer writes reports");
    expect(await hub.listRoles()).toMatchObject([
      { sessionName: "Before Update" },
    ]);
    const rename = async (title: string) => {
      const id = uniq("title");
      d.send({
        v: 1,
        id,
        type: "rename",
        agent_ref: "a",
        proposed_name: title,
      });
      await waitForId(d, "renamed", id);
    };
    await rename("product");
    expect(await hub.listRoles()).toMatchObject([
      { sessionName: "Before Update" },
    ]);
    await rename("OA Product");
    expect((await waitFor(watcher, "roster_changed")).namespace).toBe(
      namespace,
    );
    watcher.close();
    await rejoin();
    const identity = {
      sessionName: "OA Product",
      kind: "antigravity",
      product: "Antigravity",
      machineLabel: "MacBook",
    };
    const agentList = await (await api(app, R.busAgents, who.cookie)).json();
    expect(agentList).toMatchObject({
      agents: expect.arrayContaining([
        expect.objectContaining({
          ...identity,
          name: "Product",
          role: "Product",
          id: agentId,
        }),
      ]),
    });
    expect(await (await api(app, R.busRoles, who.cookie)).json()).toMatchObject(
      { roles: [{ ...identity, name: "Product", agentId }] },
    );
    const free = await putRole(who.cookie, {
      namespace,
      name: "Product",
      agentId: null,
    });
    expect(await free.json()).toMatchObject({
      role: { lastHolderName: "OA Product", vacant: true, agentId: null },
    });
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
      sessionName: name,
      kind: "opencode",
      product: "OpenCode",
      machineLabel: "MacBook",
      vacant: false,
    });
    expect(Object.keys(role).sort()).toEqual(
      [
        "agentId",
        "freedAt",
        "holderLinked",
        "sessionName",
        "product",
        "kind",
        "machineLabel",
        "holderName",
        "id",
        "lastHolderName",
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
      const roleName = uniq("Manager");
      expect(
        (await putRole(who.cookie, { namespace: n, name: roleName, agentId }))
          .status,
      ).toBe(200);
      const announce = (ref: string) =>
        d.send({
          ...up(uniq("up"), ref, roleName, n),
          name_chosen: true,
        } as ClientFrame);
      announce("next");
      await waitFor(d, "agent_ok");
      const hub = await hubOf(who.userId);
      const role = (await hub.listRoles()).find((r) => r.name === roleName)!;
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
        awayKind: "opencode",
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
        ).toBe(roleName);
      } else {
        expect((await act(null)).status).toBe(204);
        // #3933: Free vacates, never deletes: the role stays vacant and
        // remembers its last holder.
        expect(
          (await hub.listRoles()).find((r) => r.id === role.id),
        ).toMatchObject({
          vacant: true,
          lastHolderName: name,
        });
      }
      d.close();
    },
  );

  it("Free vacates the role so an old address-only ask answer reaches no one", async () => {
    const namespace = ns("free-answer");
    const { who, d, agentId, name } = await withAgent(namespace);
    const roleName = uniq("Manager");
    expect(
      (await putRole(who.cookie, { namespace, name: roleName, agentId }))
        .status,
    ).toBe(200);
    const hub = await hubOf(who.userId);
    const role = (await hub.listRoles()).find((r) => r.agentId === agentId)!;
    d.send(up("obs", "observer", uniq("Obs"), namespace));
    await waitFor(d, "agent_ok");
    d.send({ v: 1, id: "close", type: "agent_down", agent_ref: "a" });
    d.send({ v: 1, id: "barrier", type: "list", from_ref: "observer" });
    await waitFor(d, "roster");
    expect(
      await hub.actOnAwayRole({
        roleId: role.id,
        holderId: agentId,
        targetId: null,
      }),
    ).toMatchObject({ ok: true });
    // Free vacates, never deletes: the role stays, vacant, with its last holder.
    expect((await hub.listRoles()).find((r) => r.id === role.id)).toMatchObject(
      {
        vacant: true,
        lastHolderName: name,
      },
    );
    const answer: BusNotice = {
      kind: "ask_answered",
      id: newId(),
      artifactId: "doc",
      version: 1,
      url: "https://app.test/a/doc",
      from: NOTICE_SENDER,
      to: { namespace, name: roleName },
      text: "Answer for the original asker",
      coalesceKey: "ask-answer",
    };
    expect(await hub.deliverNotice(answer)).toBe("dropped");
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
      live: true,
      needsSetup: true,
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
