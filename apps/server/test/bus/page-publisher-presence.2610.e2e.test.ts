// #2610 / #3372: pageAgent and default page-agent notification require the
// publishing agent or role to still exist on the owner's bus. Gone / absent
// publishers show no chip and are never added to new threads, while known
// offline publishers (disconnected machine) and existing roles still queue and
// deliver notices. Real BusHub, real daemon sockets, real hubNoticeDelivery.
import { BUS_CAPS, LINK_PROOF_HEADER } from "@oa/bus-protocol";
import {
  type ArtifactSummary,
  type CommentThread,
  type Member,
  R,
} from "@oa/shared";
import { afterAll, describe, expect, it } from "vitest";
import { createApp } from "../../src/app.js";
import { createPat } from "../../src/auth/pat.js";
import { publish } from "../../src/services/artifacts.js";
import { getUser } from "../../src/services/users.js";
import { sha256Hex } from "../../src/util/crypto.js";
import { api } from "../helpers.js";
import { close, connect, E, tool } from "../mcp-helpers.js";
import {
  type Daemon,
  daemon,
  e,
  eventually,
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
const uniq = (t: string) => `${t}${++seq}x${Date.now() % 1e8}`;

async function nextCommentDeliver(d: Daemon) {
  for (;;) {
    const f = await d.next();
    if (f.type !== "deliver") continue;
    if (f.body?.startsWith("Your role ") || f.body?.startsWith("You now hold "))
      continue;
    return f;
  }
}

describe("page publisher bus presence (#2610, #3372)", () => {
  const clients: Awaited<ReturnType<typeof connect>>[] = [];
  afterAll(() => Promise.all(clients.map((c) => close(c))));

  it("historical publisher absent from the bus (no machine, or connected hub without it) offers no pageAgent and adds no participant", async () => {
    const m = await member();
    const user = (await getUser(e, m.userId)) as Member;
    const id = (
      await publish(
        E(),
        user,
        {
          title: "Gone publisher",
          format: "html",
          content: "<p>Historical version</p>",
          comments: "everyone",
        } as never,
        {
          name: "Proof Agent",
          version: null,
          identity: {
            identityId: uniq("gone-id"),
            namespace: ns("gone"),
            name: "Proof Agent",
            kind: "claude-code",
          },
        },
        undefined,
        "create",
      )
    ).id;

    // 1. Member has never connected a bus machine: no pageAgent, no thread participant.
    const artNoBus = (await (
      await api(app, R.artifact(id), m.cookie)
    ).json()) as ArtifactSummary;
    expect(artNoBus).not.toHaveProperty("pageAgent");
    const postNoBus = await api(app, R.comments(id), m.cookie, {
      method: "POST",
      body: { anchor: { kind: "note" }, body: "Note with no bus" },
    });
    expect(postNoBus.status).toBe(201);
    const tNoBus = (await postNoBus.json()) as CommentThread;
    expect(tNoBus.agents ?? []).toHaveLength(0);
    expect(tNoBus.comments[0]?.notified ?? []).toHaveLength(0);

    // 2. Member connects a machine with a different agent: "Proof Agent" is still absent.
    const mach = await machine("Laptop", m.userId);
    const d = await daemon(mach.token);
    d.send({ ...hello(`h-${++seq}`), caps: [BUS_CAPS.link] } as never);
    await waitFor(d, "hello_ok");
    d.send(up(`u-${++seq}`, "otherRef", uniq("OtherAgent"), ns("other")));
    await waitFor(d, "agent_ok");

    const artAbsent = (await (
      await api(app, R.artifact(id), m.cookie)
    ).json()) as ArtifactSummary;
    expect(artAbsent).not.toHaveProperty("pageAgent");
    const postAbsent = await api(app, R.comments(id), m.cookie, {
      method: "POST",
      body: { anchor: { kind: "note" }, body: "Note while absent from hub" },
    });
    expect(postAbsent.status).toBe(201);
    const tAbsent = (await postAbsent.json()) as CommentThread;
    expect(tAbsent.agents ?? []).toHaveLength(0);
    expect(tAbsent.comments[0]?.notified ?? []).toHaveLength(0);
    d.close();
  });

  it("closed publisher drops pageAgent (even if a namesake opens); known offline publisher (disconnected machine) stays offered and queues until reconnect", async () => {
    const m = await member();
    const mach = await machine("Laptop", m.userId);
    const d1 = await daemon(mach.token);
    d1.send({
      ...hello(`h-${++seq}`),
      caps: [BUS_CAPS.link, BUS_CAPS.follow, BUS_CAPS.mailbox],
    } as never);
    await waitFor(d1, "hello_ok");
    const space = ns("pres");
    const agentName = uniq("Builder");
    d1.send(up(`u-${++seq}`, "refPub", agentName, space));
    expect((await waitFor(d1, "agent_ok")).bus_name).toBe(agentName);

    const proof = proofOf();
    d1.send({
      v: 1,
      id: `b-${++seq}`,
      type: "link_bind",
      agent_ref: "refPub",
      hash: await sha256Hex(proof),
    } as never);
    await waitFor(d1, "link_bound");

    const { token } = await createPat(e, m.userId, "pres");
    const mcp = await connect(token, {
      headers: { [LINK_PROOF_HEADER]: proof },
    });
    clients.push(mcp);

    const pub = await tool(mcp, "publish_artifact", {
      title: "Offline test",
      format: "html",
      content: "<p>Draft</p>",
    });
    expect(pub.isError, JSON.stringify(pub.content)).toBeFalsy();
    const pageId = (pub.structuredContent as { id: string }).id;

    // Live: pageAgent is shown.
    const artLive = (await (
      await api(app, R.artifact(pageId), m.cookie)
    ).json()) as ArtifactSummary;
    expect(artLive.pageAgent).toMatchObject({ name: agentName, me: true });

    // Disconnect daemon (machine goes offline, session stays live=1 on hub).
    d1.close();
    await d1.closed;
    const hub = await hubOf(m.userId);
    await eventually(async () =>
      expect((await hub.snapshot()).connected).toEqual([]),
    );

    // Known offline: pageAgent is STILL offered, and a new thread queues (never "gone").
    const artOffline = (await (
      await api(app, R.artifact(pageId), m.cookie)
    ).json()) as ArtifactSummary;
    expect(artOffline.pageAgent).toMatchObject({ name: agentName, me: true });

    const offlineNote = await api(app, R.comments(pageId), m.cookie, {
      method: "POST",
      body: { anchor: { kind: "note" }, body: "Look when back" },
    });
    expect(offlineNote.status).toBe(201);
    const offlineThread = (await offlineNote.json()) as CommentThread;
    expect(offlineThread.agents).toHaveLength(1);
    expect(offlineThread.comments[0]?.mentions?.[0]).toMatchObject({
      name: agentName,
      delivery: "queued",
    });

    // Machine reconnects and re-announces the session -> queued notice is delivered.
    const d2 = await daemon(mach.token);
    d2.send({
      ...hello(`h2-${++seq}`),
      caps: [BUS_CAPS.link, BUS_CAPS.follow, BUS_CAPS.mailbox],
    } as never);
    await waitFor(d2, "hello_ok");
    d2.send(up(`u2-${++seq}`, "refPub", agentName, space));
    await waitFor(d2, "agent_ok");
    const delivered = await nextCommentDeliver(d2);
    expect(delivered.to_ref).toBe("refPub");
    expect(delivered.body).toContain(offlineThread.id);

    // Session closes for good (agent_down): pageAgent disappears and new notes add nobody.
    d2.send({
      v: 1,
      id: `down-${++seq}`,
      type: "agent_down",
      agent_ref: "refPub",
    });
    // Barrier on same socket so agent_down is processed.
    d2.send(up(`uOther-${++seq}`, "refOther", uniq("Other"), space));
    await waitFor(d2, "agent_ok");

    const artClosed = (await (
      await api(app, R.artifact(pageId), m.cookie)
    ).json()) as ArtifactSummary;
    expect(artClosed).not.toHaveProperty("pageAgent");
    const closedNote = await api(app, R.comments(pageId), m.cookie, {
      method: "POST",
      body: { anchor: { kind: "note" }, body: "After close" },
    });
    expect(closedNote.status).toBe(201);
    expect(((await closedNote.json()) as CommentThread).agents ?? []).toEqual(
      [],
    );

    // A different session on another machine opens with the same name (first
    // unlinked, then linked with its own proof): must NOT inherit pageAgent.
    const mach2 = await machine("Workstation", m.userId);
    const d3 = await daemon(mach2.token);
    d3.send({
      ...hello(`h3-${++seq}`),
      caps: [BUS_CAPS.link, BUS_CAPS.follow, BUS_CAPS.mailbox],
    } as never);
    await waitFor(d3, "hello_ok");
    d3.send(up(`uName-${++seq}`, "refNamesake", agentName, space));
    expect((await waitFor(d3, "agent_ok")).bus_name).toBe(agentName);

    const artUnlinkedNamesake = (await (
      await api(app, R.artifact(pageId), m.cookie)
    ).json()) as ArtifactSummary;
    expect(artUnlinkedNamesake).not.toHaveProperty("pageAgent");

    const proof2 = proofOf();
    d3.send({
      v: 1,
      id: `b2-${++seq}`,
      type: "link_bind",
      agent_ref: "refNamesake",
      hash: await sha256Hex(proof2),
    } as never);
    await waitFor(d3, "link_bound");

    const artNamesake = (await (
      await api(app, R.artifact(pageId), m.cookie)
    ).json()) as ArtifactSummary;
    expect(artNamesake).not.toHaveProperty("pageAgent");
    const namesakeNote = await api(app, R.comments(pageId), m.cookie, {
      method: "POST",
      body: { anchor: { kind: "note" }, body: "Not for namesake" },
    });
    expect(namesakeNote.status).toBe(201);
    expect(((await namesakeNote.json()) as CommentThread).agents ?? []).toEqual(
      [],
    );
    d2.close();
    d3.close();
  });

  it("publishing role stays offered while holder is closed/away and queues until a holder takes it, then drops once the role is deleted", async () => {
    const m = await member();
    const mach = await machine("Laptop", m.userId);
    const d = await daemon(mach.token);
    d.send({
      ...hello(`h-${++seq}`),
      caps: [BUS_CAPS.link, BUS_CAPS.roles, BUS_CAPS.mailbox],
    } as never);
    await waitFor(d, "hello_ok");
    const space = ns("rpres");
    const sessName = uniq("SessA");
    const roleName = uniq("EditorRole");
    d.send(up(`u-${++seq}`, "refA", sessName, space));
    await waitFor(d, "agent_ok");
    const proof = proofOf();
    d.send({
      v: 1,
      id: `b-${++seq}`,
      type: "link_bind",
      agent_ref: "refA",
      hash: await sha256Hex(proof),
    } as never);
    await waitFor(d, "link_bound");

    const hub = await hubOf(m.userId);
    const agentA = (await hub.snapshot()).agents.find(
      (a) => a.name === sessName,
    );
    if (!agentA) throw new Error("missing agentA");
    expect(
      (
        await api(app, R.busRoles, m.cookie, {
          method: "PUT",
          body: { namespace: space, name: roleName, agentId: agentA.id },
        })
      ).status,
    ).toBe(200);
    const roleId = (await hub.listRoles()).find((r) => r.name === roleName)?.id;
    if (!roleId) throw new Error("missing role");

    const { token } = await createPat(e, m.userId, "rpres");
    const mcp = await connect(token, {
      headers: { [LINK_PROOF_HEADER]: proof },
    });
    clients.push(mcp);
    const pub = await tool(mcp, "publish_artifact", {
      title: "Role offline test",
      format: "html",
      content: "<p>By role</p>",
    });
    expect(pub.isError, JSON.stringify(pub.content)).toBeFalsy();
    const pageId = (pub.structuredContent as { id: string }).id;

    // Holder closes (away), but the role still exists -> pageAgent stays offered and queues!
    d.send({
      v: 1,
      id: `down-${++seq}`,
      type: "agent_down",
      agent_ref: "refA",
    });
    d.send(up(`uB-${++seq}`, "refB", uniq("SessB"), space));
    await waitFor(d, "agent_ok");

    const artAwayRole = (await (
      await api(app, R.artifact(pageId), m.cookie)
    ).json()) as ArtifactSummary;
    expect(artAwayRole.pageAgent).toMatchObject({
      key: expect.stringMatching(/^role:/),
      name: roleName,
      me: true,
    });
    const queuedNote = await api(app, R.comments(pageId), m.cookie, {
      method: "POST",
      body: { anchor: { kind: "note" }, body: "For the role" },
    });
    expect(queuedNote.status).toBe(201);
    const queuedThread = (await queuedNote.json()) as CommentThread;
    expect(queuedThread.comments[0]?.mentions?.[0]).toMatchObject({
      name: roleName,
      delivery: "queued",
    });

    // Delete the role while its holder is closed -> pageAgent disappears!
    expect(await hub.deleteRole(roleId)).toBe(true);
    const artDeleted = (await (
      await api(app, R.artifact(pageId), m.cookie)
    ).json()) as ArtifactSummary;
    expect(artDeleted).not.toHaveProperty("pageAgent");
    const postDeleted = await api(app, R.comments(pageId), m.cookie, {
      method: "POST",
      body: { anchor: { kind: "note" }, body: "After role deleted" },
    });
    expect(postDeleted.status).toBe(201);
    expect(((await postDeleted.json()) as CommentThread).agents ?? []).toEqual(
      [],
    );
    d.close();
  });
});
