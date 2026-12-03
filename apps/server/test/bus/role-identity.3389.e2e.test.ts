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
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../../src/app.js";
import { createPat } from "../../src/auth/pat.js";
import { OWNER_ORG_ID } from "../../src/bus/hub.js";
import { migrateHub } from "../../src/bus/schema.js";
import { publish } from "../../src/services/artifacts.js";
import { LINK_LOOKUP_MS, lookupBounds } from "../../src/services/bus.js";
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
  // #2700: live role/name lookups are bounded at LINK_LOOKUP_MS and fail soft;
  // on a loaded runner that drops a face, so wait for the hub's real answer.
  beforeAll(() => {
    lookupBounds.link = null;
  });
  afterAll(async () => {
    lookupBounds.link = LINK_LOOKUP_MS;
    await Promise.all(clients.map((c) => close(c)));
  });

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

  it("migrateHub is additive on a real pre-#3389 hub; reconnect lazily syncs single-role holders, rekeys follows, merges notices, and leaves multi-role & away state intact", async () => {
    const m = await member();
    const user = (await getUser(e, m.userId)) as Member;
    const mach = await machine("Laptop", m.userId);
    const d = await daemon(mach.token);
    d.send({
      ...hello(id("h")),
      caps: [
        BUS_CAPS.roles,
        BUS_CAPS.rename,
        BUS_CAPS.follow,
        BUS_CAPS.mailbox,
      ],
    } as never);
    await waitFor(d, "hello_ok");
    const space = ns("mig");
    const targetNs = ns("reach-target");

    // 1. Live single-role pre-#3389 holder ("OA Manager L" holding role "Manager").
    d.send({
      ...up(id("u"), "refM", "OA Manager L", space),
      name_chosen: true,
    } as ClientFrame);
    expect((await waitFor(d, "agent_ok")).bus_name).toBe("OA Manager L");

    // 2. Live session that will hold TWO person-created roles ("Frontend" + "Backend").
    d.send({
      ...up(id("u"), "refTwo", "TwoRolesSession", space),
      name_chosen: true,
    } as ClientFrame);
    expect((await waitFor(d, "agent_ok")).bus_name).toBe("TwoRolesSession");

    // 3. Away session holding a role ("AwayLead") with an away mailbox reservation.
    d.send({
      ...up(id("u"), "refAway", "AwaySession", space),
      name_chosen: true,
    } as ClientFrame);
    expect((await waitFor(d, "agent_ok")).bus_name).toBe("AwaySession");
    d.send({ v: 1, id: id("down"), type: "agent_down", agent_ref: "refAway" });
    await ask(d, { type: "list", from_ref: "refM" }, "roster");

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
    // D1 follow stored under the pre-#3389 name "OA Manager L".
    await ask(
      d,
      { type: "follow", from_ref: "refM", artifact: doc.id },
      "followed",
    );

    const hub = await hubOf(m.userId);
    const snap = await hub.snapshot();
    const agentM = snap.agents.find((a) => a.name === "OA Manager L");
    const agentTwo = snap.agents.find((a) => a.name === "TwoRolesSession");
    if (!agentM || !agentTwo) throw new Error("missing agents");
    const agentAwayId = await runInDurableObject(
      hub,
      (_, state) =>
        state.storage.sql
          .exec<{ id: string }>(
            "select id from agents where native_ref = 'refAway'",
          )
          .one().id,
    );

    const keepId = uniq("rk");
    const feId = uniq("rfe");
    const beId = uniq("rbe");
    const awayRoleId = uniq("raway");
    const now = Date.now();

    // Reconstruct a REAL pre-#3389 schema (drop auto_name, superseded_name, roles_agent)
    // with pre-#3389 rows, then run migrateHub from scratch.
    await runInDurableObject(hub, (_, state) => {
      const sql = state.storage.sql;
      sql.exec("drop index if exists roles_agent");
      sql.exec("delete from roles where org_id = ?", OWNER_ORG_ID);
      sql.exec("alter table roles drop column auto_name");
      sql.exec("alter table agents drop column superseded_name");
      sql.exec(
        `insert into roles (id, org_id, namespace, name, lname, agent_id, set_at, held_since)
         values (?, ?, ?, 'Manager', 'manager', ?, 2000, 2000),
                (?, ?, ?, 'Frontend', 'frontend', ?, 1500, 1500),
                (?, ?, ?, 'Backend', 'backend', ?, 2500, 2500),
                (?, ?, ?, 'AwayLead', 'awaylead', ?, 1200, 1200)`,
        keepId,
        OWNER_ORG_ID,
        space,
        agentM.id,
        feId,
        OWNER_ORG_ID,
        space,
        agentTwo.id,
        beId,
        OWNER_ORG_ID,
        space,
        agentTwo.id,
        awayRoleId,
        OWNER_ORG_ID,
        space,
        agentAwayId,
      );
      // Explicit reach on Frontend (must never be deleted or widened to Backend).
      sql.exec(
        `insert into reach_grants (id, org_id, role_ns, role_name, lname, mode, target_ns, created_at)
         values ('rg-fe', ?, ?, 'Frontend', 'frontend', 'reach', ?, 1600)`,
        OWNER_ORG_ID,
        space,
        targetNs,
      );
      // Clashing unbound waiting notices (not yet due, so they stay in `notices`
      // across reconnect) on the pre-#3389 session name and the role name.
      sql.exec(
        `insert into notices (to_ns, to_lname, ckey, id, text, not_before, expires_at, parked, ack, fold_n, fold_ref, fold_acks)
         values (?, 'manager', 'k1', 'n-old', 'older', ?, ?, 0, 'ack-old', 0, null, null),
                (?, 'oa manager l', 'k1', 'n-new', 'newer', ?, ?, 0, 'ack-new', 1, ?, ?)`,
        space,
        now + 20_000,
        now + 30_000,
        space,
        now + 25_000,
        now + 60_000,
        doc.id,
        JSON.stringify(["ack-prev"]),
      );
      migrateHub(sql, now);
    });

    // 1. Migration is 100% additive: NO roles deleted, NO agents renamed, away hold intact,
    //    and all pre-#3389 roles remain auto_name = 0.
    const afterMig = await runInDurableObject(hub, (_, state) => {
      const sql = state.storage.sql;
      return {
        roles: sql
          .exec<{ id: string; name: string; auto_name: number }>(
            "select id, name, auto_name from roles where org_id = ? order by name",
            OWNER_ORG_ID,
          )
          .toArray(),
        agentMName: sql
          .exec<{ name: string }>(
            "select name from agents where id = ?",
            agentM.id,
          )
          .one().name,
        awayRows: sql
          .exec<{ kind: string; lname: string }>(
            "select kind, lname from former_names where agent_id = ? and kind = 'away'",
            agentAwayId,
          )
          .toArray(),
      };
    });
    expect(afterMig.agentMName).toBe("OA Manager L");
    expect(afterMig.awayRows).toEqual([{ kind: "away", lname: "awaysession" }]);
    expect(afterMig.roles).toEqual([
      { id: awayRoleId, name: "AwayLead", auto_name: 0 },
      { id: beId, name: "Backend", auto_name: 0 },
      { id: feId, name: "Frontend", auto_name: 0 },
      { id: keepId, name: "Manager", auto_name: 0 },
    ]);

    // 2. Reconnecting refM lazily renames refM -> Manager, rekeys D1 follows,
    //    and merges clashing unbound waiting notices!
    d.send({
      ...up(id("reupM"), "refM", "OA Manager L", space),
      name_chosen: true,
    } as ClientFrame);
    expect((await waitFor(d, "agent_ok")).bus_name).toBe("Manager");

    // Wait for async D1 follow rekey via `following` round trip.
    const followedAfter = (await ask(
      d,
      { type: "following", from_ref: "refM" },
      "follows",
    )) as Extract<ServerFrame, { type: "follows" }>;
    expect(followedAfter.follows.map((f) => f.artifact_id)).toEqual([doc.id]);

    // Clashing notices merged (newer kept, fold_n = 1 + 0 + 1 = 2, both acks preserved!).
    const postSync = await runInDurableObject(hub, (_, state) =>
      state.storage.sql
        .exec<{
          to_lname: string;
          id: string;
          fold_n: number;
          fold_acks: string | null;
        }>(
          "select to_lname, id, fold_n, fold_acks from notices where ckey = 'k1'",
        )
        .toArray(),
    );
    expect(postSync).toEqual([
      {
        to_lname: "manager",
        id: "n-new",
        fold_n: 2,
        fold_acks: JSON.stringify(["ack-old", "ack-prev"]),
      },
    ]);

    // @ menu shows only ONE "Manager" (OA Manager L gone).
    const menu = (await (
      await api(app, R.artifactAgents(doc.id), m.cookie)
    ).json()) as ArtifactAgent[];
    expect(
      menu.filter((a) => a.name.toLowerCase().includes("man")),
    ).toMatchObject([{ name: "Manager", online: true }]);

    // 3. Reconnecting refTwo (which holds TWO person-created roles: Frontend + Backend)
    //    does NOT silently delete either role or widen Frontend's reach to Backend!
    d.send({
      ...up(id("reupTwo"), "refTwo", "TwoRolesSession", space),
      name_chosen: true,
    } as ClientFrame);
    expect((await waitFor(d, "agent_ok")).bus_name).toBe("TwoRolesSession");
    const rolesForTwo = (await hub.listRoles()).filter(
      (r) => r.agentId === agentTwo.id,
    );
    expect(rolesForTwo.map((r) => r.name).sort()).toEqual([
      "Backend",
      "Frontend",
    ]);
    const reachAfter = await hub.listReach();
    expect(reachAfter.map((g) => [g.roleName, g.namespace])).toEqual([
      ["Frontend", targetNs],
    ]);
    // Assigning another role to refTwo refuses 409 holds_role until confirmed.
    const conflictTwo = await api(app, R.busRoles, m.cookie, {
      method: "PUT",
      body: { namespace: space, name: "Lead", agentId: agentTwo.id },
    });
    expect(conflictTwo.status).toBe(409);
    expect((await errOf(conflictTwo)).details).toMatchObject({
      reason: "holds_role",
    });

    d.close();
  });

  it("migrateHub never misclassifies or deletes a pre-#3389 manually created role matching the session name", async () => {
    const m = await member();
    const mach = await machine("Laptop", m.userId);
    const d = await daemon(mach.token);
    d.send({
      ...hello(id("h")),
      caps: [BUS_CAPS.roles, BUS_CAPS.rename, BUS_CAPS.mailbox],
    } as never);
    await waitFor(d, "hello_ok");
    const space = ns("ambig");

    // Pre-#3389 chosen session name "OA Manager L" holding TWO manually created
    // roles: "OA Manager L" (matching the session name, created directly in
    // Roles with no moves, proposals, or reach) AND "Manager".
    d.send({
      ...up(id("u"), "refAmbig", "OA Manager L", space),
      name_chosen: true,
    } as ClientFrame);
    expect((await waitFor(d, "agent_ok")).bus_name).toBe("OA Manager L");

    const hub = await hubOf(m.userId);
    const agent = (await hub.snapshot()).agents.find(
      (a) => a.name === "OA Manager L",
    );
    if (!agent) throw new Error("missing agent");
    const sameNameRoleId = uniq("rsame");
    const otherRoleId = uniq("rother");
    const now = Date.now();

    await runInDurableObject(hub, (_, state) => {
      const sql = state.storage.sql;
      sql.exec("drop index if exists roles_agent");
      sql.exec("delete from roles where org_id = ?", OWNER_ORG_ID);
      sql.exec("alter table roles drop column auto_name");
      sql.exec("alter table agents drop column superseded_name");
      sql.exec(
        `insert into roles (id, org_id, namespace, name, lname, agent_id, set_at, held_since)
         values (?, ?, ?, 'OA Manager L', 'oa manager l', ?, 1000, 1000),
                (?, ?, ?, 'Manager', 'manager', ?, 2000, 2000)`,
        sameNameRoleId,
        OWNER_ORG_ID,
        space,
        agent.id,
        otherRoleId,
        OWNER_ORG_ID,
        space,
        agent.id,
      );
      migrateHub(sql, now);
    });

    // Both roles have ambiguous pre-#3389 provenance: neither may be marked auto_name = 1.
    const afterMig = await runInDurableObject(hub, (_, state) =>
      state.storage.sql
        .exec<{ id: string; name: string; auto_name: number }>(
          "select id, name, auto_name from roles where org_id = ? order by name",
          OWNER_ORG_ID,
        )
        .toArray(),
    );
    expect(afterMig).toEqual([
      { id: otherRoleId, name: "Manager", auto_name: 0 },
      { id: sameNameRoleId, name: "OA Manager L", auto_name: 0 },
    ]);

    // Reconnect must NOT fold or delete the same-name role.
    d.send({
      ...up(id("reup"), "refAmbig", "OA Manager L", space),
      name_chosen: true,
    } as ClientFrame);
    expect((await waitFor(d, "agent_ok")).bus_name).toBe("OA Manager L");

    const rolesAfterReconnect = (await hub.listRoles()).filter(
      (r) => r.agentId === agent.id,
    );
    expect(rolesAfterReconnect.map((r) => r.name).sort()).toEqual([
      "Manager",
      "OA Manager L",
    ]);

    // Assigning another role still asks (409 holds_role) rather than silently deleting.
    const conflict = await api(app, R.busRoles, m.cookie, {
      method: "PUT",
      body: { namespace: space, name: "Director", agentId: agent.id },
    });
    expect(conflict.status).toBe(409);
    expect((await errOf(conflict)).details).toMatchObject({
      reason: "holds_role",
    });

    d.close();
  });

  it("ignores non-chosen renames (false or omitted) for non-global and global holders, while person /rename renames in place", async () => {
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
    // Also a global agent holding a role (#3389 review #10).
    d.send({
      ...up(id("ug"), "refG", "GlobalHelper", ns("ghome"), true),
      name_chosen: true,
    } as ClientFrame);
    await waitFor(d, "agent_ok");
    const hub = await hubOf(m.userId);
    const snap = await hub.snapshot();
    const agent = snap.agents.find((a) => a.name === "OA Manager L");
    const globalAgent = snap.agents.find((a) => a.name === "GlobalHelper");
    if (!agent || !globalAgent) throw new Error("missing agents");

    const put = await api(app, R.busRoles, m.cookie, {
      method: "PUT",
      body: { namespace: space, name: "Manager", agentId: agent.id },
    });
    expect(put.status).toBe(200);
    await waitFor(d, "renamed");

    const putG = await api(app, R.busRoles, m.cookie, {
      method: "PUT",
      body: { namespace: space, name: "Coord", agentId: globalAgent.id },
    });
    expect(putG.status).toBe(200);
    expect((await waitFor(d, "renamed")).bus_name).toBe("Coord");

    const roleId = (await hub.listRoles()).find(
      (r) => r.name === "Manager",
    )?.id;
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

    // Older daemon omitting `name_chosen` also does not overwrite the role (#3389 review #8).
    const omittedReply = (await ask(
      d,
      {
        type: "rename",
        agent_ref: "refC",
        proposed_name: "Old Daemon Auto Title",
      },
      "renamed",
    )) as Extract<ServerFrame, { type: "renamed" }>;
    expect(omittedReply.bus_name).toBe("Manager");
    expect((await hub.listRoles()).find((r) => r.id === roleId)?.name).toBe(
      "Manager",
    );

    // Global holder keeps "Coord" on reconnect with old title AND ignores auto-title rename (#3389 review #10).
    d.send({
      ...up(id("reupG"), "refG", "GlobalHelper", ns("ghome"), true),
      name_chosen: true,
    } as ClientFrame);
    expect((await waitFor(d, "agent_ok")).bus_name).toBe("Coord");
    const globalAuto = (await ask(
      d,
      {
        type: "rename",
        agent_ref: "refG",
        proposed_name: "Auto Global Title",
        name_chosen: false,
      },
      "renamed",
    )) as Extract<ServerFrame, { type: "renamed" }>;
    expect(globalAuto.bus_name).toBe("Coord");

    // Person /rename (name_chosen: true) renames the non-global role in place.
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
    expect((await hub.listRoles()).find((r) => r.id === roleId)?.name).toBe(
      "Director",
    );
    d.close();
  });

  it("preserves auto_name on plain re-save, protects reach from silent fold, and keeps session name when deleting an auto role", async () => {
    const m = await member();
    const mach = await machine("Laptop", m.userId);
    const d = await daemon(mach.token);
    d.send({
      ...hello(id("h")),
      caps: [BUS_CAPS.roles, BUS_CAPS.rename],
    } as never);
    await waitFor(d, "hello_ok");
    const space = ns("edge");

    // 1. Plain re-save of an auto name-role preserves auto_name = 1 (#3389 review #13).
    d.send({
      ...up(id("u1"), "ref1", "AutoOne", space),
      name_chosen: true,
    } as ClientFrame);
    await waitFor(d, "agent_ok");
    const hub = await hubOf(m.userId);
    const id1 = (await hub.snapshot()).agents.find(
      (a) => a.name === "AutoOne",
    )?.id;
    if (!id1) throw new Error("missing AutoOne");
    const resave = await api(app, R.busRoles, m.cookie, {
      method: "PUT",
      body: { namespace: space, name: "AutoOne", agentId: id1 },
    });
    expect(resave.status).toBe(200);
    expect(
      ((await resave.json()) as { role: { autoName?: true } }).role.autoName,
    ).toBe(true);
    // Assigning "Manager" still renames silently (no 409 holds_role).
    const assignAfterResave = await api(app, R.busRoles, m.cookie, {
      method: "PUT",
      body: { namespace: space, name: "Manager", agentId: id1 },
    });
    expect(assignAfterResave.status).toBe(200);
    expect((await waitFor(d, "renamed")).bus_name).toBe("Manager");

    // 2. Granting explicit reach to an auto name-role marks it non-auto (#3389 review #3):
    //    next assign asks 409 holds_role and never widens reach to another role.
    d.send({
      ...up(id("u2"), "ref2", "AutoReach", space),
      name_chosen: true,
    } as ClientFrame);
    await waitFor(d, "agent_ok");
    const id2 = (await hub.snapshot()).agents.find(
      (a) => a.name === "AutoReach",
    )?.id;
    if (!id2) throw new Error("missing AutoReach");
    const targetNs = ns("other");
    expect((await hub.putReach(space, "AutoReach", targetNs)).ok).toBe(true);
    const tryReplace = await api(app, R.busRoles, m.cookie, {
      method: "PUT",
      body: { namespace: space, name: "OtherRole", agentId: id2 },
    });
    expect(tryReplace.status).toBe(409);
    expect((await errOf(tryReplace)).details).toEqual({
      reason: "holds_role",
      currentRole: "AutoReach",
    });
    // Confirming replace: true vacates AutoReach (keeping its reach on AutoReach, NOT widening to OtherRole).
    const confirmed = await api(app, R.busRoles, m.cookie, {
      method: "PUT",
      body: {
        namespace: space,
        name: "OtherRole",
        agentId: id2,
        replace: true,
      },
    });
    expect(confirmed.status).toBe(200);
    expect(
      (await hub.listReach()).map((g) => [g.roleName, g.namespace]),
    ).toEqual([["AutoReach", targetNs]]);

    // 3. Deleting an auto name-role drops only the role and keeps the session's name (#3389 review #11).
    d.send({
      ...up(id("u3"), "ref3", "KeepMyName", space),
      name_chosen: true,
    } as ClientFrame);
    await waitFor(d, "agent_ok");
    const autoRole3 = (await hub.listRoles()).find(
      (r) => r.name === "KeepMyName",
    );
    expect(autoRole3?.autoName).toBe(true);
    expect(await hub.deleteRole(autoRole3?.id ?? "")).toBe(true);
    expect(
      (await hub.snapshot()).agents.some((a) => a.name === "KeepMyName"),
    ).toBe(true);

    // 4. Folding a post-#3389 auto name-role into an existing role merges clashing `:roleId` notices and role_follows (#3389 review #12).
    d.send({
      ...up(id("u4"), "ref4", "AutoFoldSrc", space),
      name_chosen: true,
    } as ClientFrame);
    await waitFor(d, "agent_ok");
    const id4 = (await hub.snapshot()).agents.find(
      (a) => a.name === "AutoFoldSrc",
    )?.id;
    if (!id4) throw new Error("missing AutoFoldSrc");
    const srcAutoRole = (await hub.listRoles()).find(
      (r) => r.name === "AutoFoldSrc",
    );
    const dstExistingRole = (await hub.listRoles()).find(
      (r) => r.name === "AutoReach",
    );
    if (!srcAutoRole || !dstExistingRole) throw new Error("missing fold roles");
    const foldNow = Date.now();
    await runInDurableObject(hub, (_, state) => {
      const sql = state.storage.sql;
      sql.exec(
        "insert into role_follows (role_id, artifact_id) values (?, 'art-fold')",
        srcAutoRole.id,
      );
      sql.exec(
        `insert into notices (to_ns, to_lname, ckey, id, text, not_before, expires_at, parked, ack, fold_n, fold_ref, fold_acks)
         values (?, ?, 'kf', 'nf-old', 'older', ?, ?, 0, 'ack-f1', 0, null, null),
                (?, ?, 'kf', 'nf-new', 'newer', ?, ?, 0, 'ack-f2', 1, 'art-fold', ?)`,
        space,
        `:${dstExistingRole.id}`,
        foldNow + 20_000,
        foldNow + 30_000,
        space,
        `:${srcAutoRole.id}`,
        foldNow + 25_000,
        foldNow + 60_000,
        JSON.stringify(["ack-f0"]),
      );
    });
    const foldPut = await api(app, R.busRoles, m.cookie, {
      method: "PUT",
      body: { namespace: space, name: "AutoReach", agentId: id4 },
    });
    expect(foldPut.status).toBe(200);
    expect((await waitFor(d, "renamed")).bus_name).toBe("AutoReach");
    const folded = await runInDurableObject(hub, (_, state) => ({
      follows: state.storage.sql
        .exec<{ role_id: string }>(
          "select role_id from role_follows where artifact_id = 'art-fold'",
        )
        .toArray(),
      notices: state.storage.sql
        .exec<{
          to_lname: string;
          id: string;
          fold_n: number;
          fold_acks: string | null;
        }>(
          "select to_lname, id, fold_n, fold_acks from notices where ckey = 'kf'",
        )
        .toArray(),
    }));
    expect(folded.follows).toEqual([{ role_id: dstExistingRole.id }]);
    expect(folded.notices).toEqual([
      {
        to_lname: `:${dstExistingRole.id}`,
        id: "nf-new",
        fold_n: 2,
        fold_acks: JSON.stringify(["ack-f1", "ack-f0"]),
      },
    ]);
    d.close();
  });
});
