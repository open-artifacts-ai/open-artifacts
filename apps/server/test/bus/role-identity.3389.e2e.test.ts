// #3389 / #3132: one identity per session. A session holds at most one role;
// its bus name, agent_ok/hello, @ menu entry, comment author and reply identity
// are all that role's name. Assigning a role to a session holding its auto
// name-role renames/replaces it cleanly (freeing the old name-role and moving
// mail & follows). Assigning to a session holding a separately created role
// refuses `holds_role` until confirmed with `replace: true` and never stacks.
// Hub migration folds pre-fix double-role sessions into the assigned role.
// Real hub, real daemon sockets, real /mcp link proofs, real REST routes;
// waits are frames and signals, never sleeps.
import { runInDurableObject } from "cloudflare:test";
import {
  BUS_CAPS,
  type ClientFrame,
  LINK_PROOF_HEADER,
  type ServerFrame,
} from "@oa/bus-protocol";
import {
  type ArtifactAgent,
  type BusRoles,
  type CommentList,
  type CommentThread,
  type Member,
  R,
} from "@oa/shared";
import { afterAll, describe, expect, it } from "vitest";
import { createApp } from "../../src/app.js";
import { createPat } from "../../src/auth/pat.js";
import { OWNER_ORG_ID } from "../../src/bus/hub.js";
import { migrateHub } from "../../src/bus/schema.js";
import { publish } from "../../src/services/artifacts.js";
import { resetNameClashCache } from "../../src/services/comments.js";
import { getUser } from "../../src/services/users.js";
import { sha256Hex } from "../../src/util/crypto.js";
import { api, errOf } from "../helpers.js";
import { close, connect, E, tool } from "../mcp-helpers.js";
import {
  type Daemon,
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
const proofOf = () =>
  `${"p".repeat(11)}${crypto.randomUUID().replaceAll("-", "")}`;
let seq = 0;
const id = (t: string) => `${t}-${++seq}`;
const uniq = (t: string) => `${t}${++seq}x${Date.now() % 1e8}`;

const isRoleText = (f: ServerFrame) =>
  f.type === "deliver" &&
  /^(Your role "|A proposal would move your role ")/.test(f.body ?? "");

async function openLinkedSession(
  userId: string,
  pat: string,
  machineLabel: string,
  ref: string,
  name: string,
  namespace: string,
  clients: Awaited<ReturnType<typeof connect>>[],
  chosen = true,
) {
  const m = await machine(machineLabel, userId);
  const d = await daemon(m.token);
  d.send({
    ...hello(id("h")),
    machine_label: machineLabel,
    caps: [BUS_CAPS.link, BUS_CAPS.follow, BUS_CAPS.roles, BUS_CAPS.rename],
  } as never);
  await waitFor(d, "hello_ok");
  d.send({
    ...up(id("u"), ref, name, namespace),
    ...(chosen ? { name_chosen: true } : {}),
  } as ClientFrame);
  const busName = (await waitFor(d, "agent_ok")).bus_name;
  const proof = proofOf();
  d.send({
    v: 1,
    id: id("b"),
    type: "link_bind",
    agent_ref: ref,
    hash: await sha256Hex(proof),
  } as never);
  await waitFor(d, "link_bound");
  const mcp = await connect(pat, {
    headers: { [LINK_PROOF_HEADER]: proof },
  });
  clients.push(mcp);
  const hub = await hubOf(userId);
  const agent = (await hub.snapshot()).agents.find((a) => a.name === busName);
  if (!agent) throw new Error(`missing agent ${busName}`);
  return { d, mcp, agentId: agent.id, ref, busName };
}

async function ask(
  d: Daemon,
  frame: Record<string, unknown>,
  expectedType: ServerFrame["type"],
) {
  const fid = id("f");
  d.send({ v: 1, id: fid, ...frame } as never);
  for (;;) {
    const f = await d.next();
    if (f.id === fid) {
      expect(f.type).toBe(expectedType);
      return f;
    }
  }
}

describe("one identity per session (#3389, #3132)", () => {
  const clients: Awaited<ReturnType<typeof connect>>[] = [];
  afterAll(() => Promise.all(clients.map((c) => close(c))));

  it("assigning Manager to a named session renames it everywhere, frees the name-role, and hands every surface to a second session", async () => {
    const m = await member();
    const user = (await getUser(e, m.userId)) as Member;
    const { token: pat } = await createPat(e, m.userId, "roles-3389");
    const space = ns("oneid");

    const s1 = await openLinkedSession(
      m.userId,
      pat,
      "Laptop",
      "refL",
      "OA Manager L",
      space,
      clients,
      true,
    );
    const peer = await openLinkedSession(
      m.userId,
      pat,
      "Peer",
      "refPeer",
      "OA Peer",
      space,
      clients,
      false,
    );

    const doc = await publish(
      E(),
      user,
      {
        title: "Plan",
        format: "html",
        content: "<p>Roles plan</p>",
        comments: "everyone",
      } as never,
      null,
      undefined,
      "create",
    );

    // Follow the doc while under the auto name-role "OA Manager L".
    await ask(
      s1.d,
      { type: "follow", from_ref: "refL", artifact: doc.id },
      "followed",
    );

    // Precondition: #3252 auto-created the name-role "OA Manager L".
    const rolesBefore = (await (
      await api(app, R.busRoles, m.cookie)
    ).json()) as BusRoles;
    expect(rolesBefore.roles).toMatchObject([
      { name: "OA Manager L", agentId: s1.agentId, autoName: true },
    ]);

    // 1. Assign "Manager" in the UI to the named session "OA Manager L".
    const put1 = await api(app, R.busRoles, m.cookie, {
      method: "PUT",
      body: { namespace: space, name: "Manager", agentId: s1.agentId },
    });
    expect(put1.status, await put1.clone().text()).toBe(200);

    // Live daemon receives `renamed` so `oa_bus self` and adapter hello become "Manager".
    const renamed1 = await waitFor(s1.d, "renamed");
    expect(renamed1).toMatchObject({
      agent_ref: "refL",
      bus_name: "Manager",
      former: "OA Manager L",
    });

    // Re-announcing with the old harness title still answers `bus_name: "Manager"`.
    s1.d.send({
      ...up(id("reup"), "refL", "OA Manager L", space),
      name_chosen: true,
    } as ClientFrame);
    expect((await waitFor(s1.d, "agent_ok")).bus_name).toBe("Manager");

    // Roles table has ONLY "Manager" (the old name-role "OA Manager L" is freed).
    const rolesAfter1 = (await (
      await api(app, R.busRoles, m.cookie)
    ).json()) as BusRoles;
    expect(rolesAfter1.roles).toHaveLength(1);
    expect(rolesAfter1.roles[0]).toMatchObject({
      id: rolesBefore.roles[0]?.id,
      name: "Manager",
      agentId: s1.agentId,
      holderName: "Manager",
      vacant: false,
    });
    expect(rolesAfter1.roles[0]?.autoName).toBeUndefined();

    // Follows moved from "OA Manager L" to "Manager".
    const followed1 = (await ask(
      s1.d,
      { type: "following", from_ref: "refL" },
      "follows",
    )) as Extract<ServerFrame, { type: "follows" }>;
    expect(followed1.follows.map((f) => f.artifact_id)).toEqual([doc.id]);

    // In-flight bus mail to "OA Manager L" still reaches the session during grace.
    const graceReceipt = (await ask(
      peer.d,
      {
        type: "send",
        from_ref: "refPeer",
        to_name: "OA Manager L",
        body: "in-flight mail",
      },
      "receipt",
    )) as Extract<ServerFrame, { type: "receipt" }>;
    expect(graceReceipt).toMatchObject({
      state: "pending",
      to_name: "Manager",
    });
    await ask(s1.d, { type: "list", from_ref: "refL" }, "roster");
    expect(
      framesSeen(s1.d).some(
        (f) => f.type === "deliver" && f.msg_id === graceReceipt.msg_id,
      ),
    ).toBe(true);

    // @ menu lists ONLY ONE "Manager" (and NO "OA Manager L").
    const rosterOf = async () => {
      const r = await api(app, R.artifactAgents(doc.id), m.cookie);
      expect(r.status).toBe(200);
      return (await r.json()) as ArtifactAgent[];
    };
    const menu1 = await rosterOf();
    const manMatches1 = menu1.filter((a) =>
      a.name.toLowerCase().includes("man"),
    );
    expect(manMatches1).toMatchObject([
      { name: "Manager", online: true, machine: "Laptop" },
    ]);

    // Next comment by the session is authored "Manager".
    const c1 = await tool(s1.mcp, "add_comment", {
      id: doc.id,
      body: "Checking as Manager.",
    });
    expect(c1.isError, JSON.stringify(c1.content)).toBeFalsy();
    resetNameClashCache();
    const list1 = (await (
      await api(app, R.comments(doc.id), m.cookie)
    ).json()) as CommentList;
    const comment1 = list1.threads
      .flatMap((t) => t.comments)
      .find((c) => c.body === "Checking as Manager.");
    expect(comment1?.author).toMatchObject({
      kind: "agent",
      name: "Manager",
      role: { name: "Manager", machine: "Laptop" },
    });

    // Mentioning @Manager delivers to s1.
    const managerEntry1 = manMatches1[0];
    if (!managerEntry1) throw new Error("missing Manager entry");
    const mentionPost = await api(app, R.comments(doc.id), m.cookie, {
      method: "POST",
      body: {
        anchor: { kind: "note" },
        body: "@Manager please take a look",
        mentions: [{ key: managerEntry1.key }],
      },
    });
    expect(mentionPost.status).toBe(201);
    const mentionThread = (await mentionPost.json()) as CommentThread;
    await ask(s1.d, { type: "list", from_ref: "refL" }, "roster");
    expect(
      framesSeen(s1.d).some(
        (f) =>
          f.type === "deliver" &&
          !isRoleText(f) &&
          f.body?.includes(mentionThread.id),
      ),
    ).toBe(true);

    // 2. Second named session "OA Manager W" joins on Workstation, and receives "Manager".
    const s2 = await openLinkedSession(
      m.userId,
      pat,
      "Workstation",
      "refW",
      "OA Manager W",
      space,
      clients,
      true,
    );
    const put2 = await api(app, R.busRoles, m.cookie, {
      method: "PUT",
      body: { namespace: space, name: "Manager", agentId: s2.agentId },
    });
    expect(put2.status, await put2.clone().text()).toBe(200);

    // s1 is moved off "Manager" and s2 becomes "Manager".
    const renamedOld = await waitFor(s1.d, "renamed");
    expect(renamedOld.agent_ref).toBe("refL");
    expect(renamedOld.bus_name).not.toBe("Manager");

    const renamed2 = await waitFor(s2.d, "renamed");
    expect(renamed2).toMatchObject({
      agent_ref: "refW",
      bus_name: "Manager",
      former: "OA Manager W",
    });

    // s2 re-announcing with "OA Manager W" still answers "Manager".
    s2.d.send({
      ...up(id("reup2"), "refW", "OA Manager W", space),
      name_chosen: true,
    } as ClientFrame);
    expect((await waitFor(s2.d, "agent_ok")).bus_name).toBe("Manager");

    // Roles table has ONLY "Manager" on s2 ("OA Manager W" is freed).
    const rolesAfter2 = (await (
      await api(app, R.busRoles, m.cookie)
    ).json()) as BusRoles;
    expect(rolesAfter2.roles).toHaveLength(1);
    expect(rolesAfter2.roles[0]).toMatchObject({
      id: rolesBefore.roles[0]?.id,
      name: "Manager",
      agentId: s2.agentId,
      holderName: "Manager",
      vacant: false,
    });

    // @ menu lists ONLY ONE "Manager" on Workstation (old names and handed-over s1 gone).
    const menu2 = await rosterOf();
    const manMatches2 = menu2.filter((a) =>
      a.name.toLowerCase().includes("man"),
    );
    expect(manMatches2).toMatchObject([
      {
        key: managerEntry1.key,
        name: "Manager",
        online: true,
        machine: "Workstation",
      },
    ]);
    expect(menu2.some((a) => a.name === renamedOld.bus_name)).toBe(false);

    // s2's next comment is authored "Manager" on Workstation; s1's earlier comment shows handover.
    const c2 = await tool(s2.mcp, "add_comment", {
      id: doc.id,
      body: "Picked up on Workstation.",
    });
    expect(c2.isError, JSON.stringify(c2.content)).toBeFalsy();
    resetNameClashCache();
    const list2 = (await (
      await api(app, R.comments(doc.id), m.cookie)
    ).json()) as CommentList;
    const allComments = list2.threads.flatMap((t) => t.comments);
    expect(
      allComments.find((c) => c.body === "Picked up on Workstation.")?.author,
    ).toMatchObject({
      kind: "agent",
      name: "Manager",
      role: { name: "Manager", machine: "Workstation" },
    });
    expect(
      allComments.find((c) => c.body === "Checking as Manager.")?.author,
    ).toMatchObject({
      kind: "agent",
      name: "Manager",
      role: {
        name: "Manager",
        machine: "Laptop",
        holderMachine: "Workstation",
      },
    });

    // Replying in the @Manager thread delivers ONLY to s2 (Workstation), NOT s1 (Laptop).
    const s1DeliverBefore = framesSeen(s1.d).filter(
      (f) => f.type === "deliver" && !isRoleText(f),
    ).length;
    const replyRes = await api(
      app,
      R.commentReplies(doc.id, mentionThread.id),
      m.cookie,
      { method: "POST", body: { body: "Follow up for new holder." } },
    );
    expect(replyRes.status).toBe(201);
    const { id: replyId } = (await replyRes.json()) as { id: string };
    await ask(s1.d, { type: "list", from_ref: "refL" }, "roster");
    await ask(s2.d, { type: "list", from_ref: "refW" }, "roster");
    expect(
      framesSeen(s2.d).some(
        (f) => f.type === "deliver" && f.body?.includes(replyId),
      ),
    ).toBe(true);
    expect(
      framesSeen(s1.d).filter((f) => f.type === "deliver" && !isRoleText(f)),
    ).toHaveLength(s1DeliverBefore);

    s1.d.close();
    s2.d.close();
    peer.d.close();
  });

  it("refuses stacking a separately created role until confirmed with replace: true", async () => {
    const m = await member();
    const { token: pat } = await createPat(e, m.userId, "replace-3389");
    const space = ns("replace");
    const s1 = await openLinkedSession(
      m.userId,
      pat,
      "Laptop",
      "refA",
      "OA Dev",
      space,
      clients,
      true,
    );

    // Assign first separately created role "Backend" (silently replaces auto name-role "OA Dev").
    const r1 = await api(app, R.busRoles, m.cookie, {
      method: "PUT",
      body: { namespace: space, name: "Backend", agentId: s1.agentId },
    });
    expect(r1.status).toBe(200);
    expect((await waitFor(s1.d, "renamed")).bus_name).toBe("Backend");

    // Trying to assign a new role "Manager" without replace refuses 409 holds_role.
    const refusedNew = await api(app, R.busRoles, m.cookie, {
      method: "PUT",
      body: { namespace: space, name: "Manager", agentId: s1.agentId },
    });
    expect(refusedNew.status).toBe(409);
    expect((await errOf(refusedNew)).details).toEqual({
      reason: "holds_role",
      currentRole: "Backend",
    });

    // Confirmed with replace: true -> vacates Backend, creates Manager, renames session.
    const replacedNew = await api(app, R.busRoles, m.cookie, {
      method: "PUT",
      body: {
        namespace: space,
        name: "Manager",
        agentId: s1.agentId,
        replace: true,
      },
    });
    expect(replacedNew.status).toBe(200);
    expect((await waitFor(s1.d, "renamed")).bus_name).toBe("Manager");

    const roles1 = (await (
      await api(app, R.busRoles, m.cookie)
    ).json()) as BusRoles;
    expect(roles1.roles.map((r) => [r.name, r.agentId, r.vacant])).toEqual([
      ["Backend", null, true],
      ["Manager", s1.agentId, false],
    ]);

    // Assigning an existing vacant role ("Backend") without replace refuses holds_role.
    const refusedExisting = await api(app, R.busRoles, m.cookie, {
      method: "PUT",
      body: { namespace: space, name: "Backend", agentId: s1.agentId },
    });
    expect(refusedExisting.status).toBe(409);
    expect((await errOf(refusedExisting)).details).toEqual({
      reason: "holds_role",
      currentRole: "Manager",
    });

    // Confirmed with replace: true -> vacates Manager, points Backend at s1, renames to Backend.
    const replacedExisting = await api(app, R.busRoles, m.cookie, {
      method: "PUT",
      body: {
        namespace: space,
        name: "Backend",
        agentId: s1.agentId,
        replace: true,
      },
    });
    expect(replacedExisting.status).toBe(200);
    expect((await waitFor(s1.d, "renamed")).bus_name).toBe("Backend");

    const roles2 = (await (
      await api(app, R.busRoles, m.cookie)
    ).json()) as BusRoles;
    expect(roles2.roles.map((r) => [r.name, r.agentId, r.vacant])).toEqual([
      ["Backend", s1.agentId, false],
      ["Manager", null, true],
    ]);
    s1.d.close();
  });

  it("migrateHub folds pre-fix double-role sessions into the assigned role and enforces one-role-per-agent", async () => {
    const m = await member();
    const user = (await getUser(e, m.userId)) as Member;
    const mach = await machine("Laptop", m.userId);
    const d = await daemon(mach.token);
    d.send({
      ...hello(id("h")),
      caps: [BUS_CAPS.roles, BUS_CAPS.rename],
    } as never);
    await waitFor(d, "hello_ok");
    const space = ns("mig");
    d.send({
      ...up(id("u"), "refM", "OA Manager L", space),
      name_chosen: true,
    } as ClientFrame);
    expect((await waitFor(d, "agent_ok")).bus_name).toBe("OA Manager L");

    const hub = await hubOf(m.userId);
    const agent = (await hub.snapshot()).agents[0];
    if (!agent) throw new Error("missing agent");
    const doc = await publish(
      E(),
      user,
      {
        title: "Migrated",
        format: "html",
        content: "<p>Fold</p>",
        comments: "everyone",
      } as never,
      null,
      undefined,
      "create",
    );

    // Seed pre-fix state: two roles on the same agent_id ("OA Manager L" and "Manager")
    // plus a role_follows row and parked notice on the old name-role.
    const keepId = uniq("rk");
    const dropId = uniq("rd");
    await runInDurableObject(hub, (_, state) => {
      const sql = state.storage.sql;
      sql.exec("drop index if exists roles_one_per_agent");
      sql.exec("delete from roles where org_id = ?", OWNER_ORG_ID);
      sql.exec(
        `insert into roles (id, org_id, namespace, name, lname, agent_id, set_at, held_since)
         values (?, ?, ?, 'OA Manager L', 'oa manager l', ?, 1000, 1000),
                (?, ?, ?, 'Manager', 'manager', ?, 2000, 2000)`,
        dropId,
        OWNER_ORG_ID,
        space,
        agent.id,
        keepId,
        OWNER_ORG_ID,
        space,
        agent.id,
      );
      sql.exec(
        "insert into role_follows (role_id, artifact_id) values (?, ?)",
        dropId,
        doc.id,
      );
      sql.exec(
        `insert into notices (to_ns, to_lname, ckey, id, text, not_before, expires_at, parked)
         values (?, ?, 'k1', 'n1', 'hello', 0, ?, 1)`,
        space,
        `:${dropId}`,
        Date.now() + 60_000,
      );
      migrateHub(sql, Date.now());
    });

    // Folded into the single assigned role "Manager", and agent name synced.
    const rolesAfter = (await (
      await api(app, R.busRoles, m.cookie)
    ).json()) as BusRoles;
    expect(rolesAfter.roles).toMatchObject([
      { id: keepId, name: "Manager", agentId: agent.id, holderName: "Manager" },
    ]);
    expect(rolesAfter.roles[0]?.autoName).toBeUndefined();

    // role_follows and parked notice folded onto keepId, and unique index rejects a 2nd role.
    const check = await runInDurableObject(hub, (_, state) => {
      const sql = state.storage.sql;
      const follows = sql
        .exec<{ role_id: string }>(
          "select role_id from role_follows where artifact_id = ?",
          doc.id,
        )
        .toArray();
      const notices = sql
        .exec<{ to_lname: string }>(
          "select to_lname from notices where ckey = 'k1'",
        )
        .toArray();
      let stacked = false;
      try {
        sql.exec(
          `insert into roles (id, org_id, namespace, name, lname, agent_id, set_at, held_since)
           values ('extra', ?, ?, 'Extra', 'extra', ?, 3000, 3000)`,
          OWNER_ORG_ID,
          space,
          agent.id,
        );
        stacked = true;
      } catch {
        stacked = false;
      }
      return { follows, notices, stacked };
    });
    expect(check.follows).toEqual([{ role_id: keepId }]);
    expect(check.notices).toEqual([{ to_lname: `:${keepId}` }]);
    expect(check.stacked).toBe(false);

    // Reconnecting with the old harness title keeps "Manager".
    d.send({
      ...up(id("reupM"), "refM", "OA Manager L", space),
      name_chosen: true,
    } as ClientFrame);
    expect((await waitFor(d, "agent_ok")).bus_name).toBe("Manager");

    // @ menu shows only ONE "Manager".
    const menu = (await (
      await api(app, R.artifactAgents(doc.id), m.cookie)
    ).json()) as ArtifactAgent[];
    expect(
      menu.filter((a) => a.name.toLowerCase().includes("man")),
    ).toMatchObject([{ name: "Manager", online: true }]);
    d.close();
  });

  it("ignores harness auto-title renames (name_chosen: false) while holding a role, while person /rename renames the role in place", async () => {
    const m = await member();
    const mach = await machine("Laptop", m.userId);
    const d = await daemon(mach.token);
    d.send({
      ...hello(id("h")),
      caps: [BUS_CAPS.roles, BUS_CAPS.rename],
    } as never);
    await waitFor(d, "hello_ok");
    const space = ns("auto");
    d.send({
      ...up(id("u"), "refC", "OA Manager L", space),
      name_chosen: true,
    } as ClientFrame);
    await waitFor(d, "agent_ok");
    const hub = await hubOf(m.userId);
    const agent = (await hub.snapshot()).agents[0];
    if (!agent) throw new Error("missing agent");
    const put = await api(app, R.busRoles, m.cookie, {
      method: "PUT",
      body: { namespace: space, name: "Manager", agentId: agent.id },
    });
    expect(put.status).toBe(200);
    await waitFor(d, "renamed");
    const roleId = (await hub.listRoles())[0]?.id;
    expect(roleId).toBeTruthy();

    // Harness auto-title (name_chosen: false) does not overwrite the role.
    const autoReply = (await ask(
      d,
      {
        type: "rename",
        agent_ref: "refC",
        proposed_name: "Check PR 123",
        name_chosen: false,
      },
      "renamed",
    )) as Extract<ServerFrame, { type: "renamed" }>;
    expect(autoReply.bus_name).toBe("Manager");
    expect((await hub.listRoles()).map((r) => [r.id, r.name])).toEqual([
      [roleId, "Manager"],
    ]);

    // Person /rename (name_chosen: true) renames the role in place.
    const chosenReply = (await ask(
      d,
      {
        type: "rename",
        agent_ref: "refC",
        proposed_name: "Director",
        name_chosen: true,
      },
      "renamed",
    )) as Extract<ServerFrame, { type: "renamed" }>;
    expect(chosenReply).toMatchObject({
      bus_name: "Director",
      former: "Manager",
    });
    expect((await hub.listRoles()).map((r) => [r.id, r.name])).toEqual([
      [roleId, "Director"],
    ]);
    d.close();
  });
});
