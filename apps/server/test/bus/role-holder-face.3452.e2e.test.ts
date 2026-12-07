// #3452: role-keyed agent entries carry the live holder's linked/product/appKind/animal
// face everywhere agents are listed: Notifying chip (GET R.artifact pageAgent),
// thread participants/mentions (POST/GET R.comments), and @ menu (GET R.artifactAgents).
// Real BusHub, real daemon sockets, real /mcp link proofs, real REST routes; no sleeps.
import { runInDurableObject } from "cloudflare:test";
import { BUS_CAPS, LINK_PROOF_HEADER } from "@oa/bus-protocol";
import {
  type ArtifactAgent,
  type ArtifactSummary,
  type CommentList,
  type CommentThread,
  type Member,
  R,
  type VersionInfo,
} from "@oa/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../../src/app.js";
import { createPat } from "../../src/auth/pat.js";
import { faceOf } from "../../src/services/agent-display.js";
import { LINK_LOOKUP_MS, lookupBounds } from "../../src/services/bus.js";
import { resetNameClashCache } from "../../src/services/comments.js";
import { getUser } from "../../src/services/users.js";
import { sha256Hex } from "../../src/util/crypto.js";
import { api } from "../helpers.js";
import { close, connect, tool } from "../mcp-helpers.js";
import {
  daemon,
  e,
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

async function openSession(opts: {
  userId: string;
  pat: string;
  machineLabel: string;
  ref: string;
  name: string;
  namespace: string;
  kind?: string;
  chosen?: boolean;
  link?: boolean;
  clients: Awaited<ReturnType<typeof connect>>[];
}) {
  const mach = await machine(opts.machineLabel, opts.userId);
  const d = await daemon(mach.token);
  d.send({
    ...hello(`h-${++seq}`),
    machine_label: opts.machineLabel,
    caps: [BUS_CAPS.link, BUS_CAPS.follow, BUS_CAPS.roles, BUS_CAPS.rename],
  } as never);
  await waitFor(d, "hello_ok");
  d.send({
    ...up(`u-${++seq}`, opts.ref, opts.name, opts.namespace),
    kind: opts.kind ?? "claude-code",
    ...(opts.chosen ? { name_chosen: true } : {}),
  } as never);
  const busName = (await waitFor(d, "agent_ok")).bus_name;

  let mcp: Awaited<ReturnType<typeof connect>> | null = null;
  if (opts.link !== false) {
    const proof = proofOf();
    d.send({
      v: 1,
      id: `b-${++seq}`,
      type: "link_bind",
      agent_ref: opts.ref,
      hash: await sha256Hex(proof),
    } as never);
    await waitFor(d, "link_bound");
    mcp = await connect(opts.pat, {
      headers: { [LINK_PROOF_HEADER]: proof },
    });
    opts.clients.push(mcp);
  }

  const hub = await hubOf(opts.userId);
  const agent = (await hub.snapshot()).agents.find((a) => a.name === busName);
  if (!agent) throw new Error(`missing agent ${busName}`);
  const ident = await hub.identityOf(opts.namespace, busName);
  return { d, mcp, agentId: agent.id, busName, identityId: ident?.identityId };
}

async function rosterOf(artifactId: string, cookie: string | null) {
  const r = await api(app, R.artifactAgents(artifactId), cookie);
  expect(r.status).toBe(200);
  const body = (await r.json()) as
    | ArtifactAgent[]
    | { agents: ArtifactAgent[] };
  return Array.isArray(body) ? body : body.agents;
}

describe("role-keyed agent entries carry the live holder's face (#3452)", () => {
  const clients: Awaited<ReturnType<typeof connect>>[] = [];
  // #2700: every face below needs a hub answer. Under the 300 ms production
  // bound a loaded shard can answer late, and the view then drops the face
  // (fail-soft), so this suite waits for the hub's answer instead of the clock.
  beforeAll(() => {
    lookupBounds.link = null;
  });
  afterAll(async () => {
    lookupBounds.link = LINK_LOOKUP_MS;
    await Promise.all(clients.map((c) => close(c)));
  });

  it("auto name-role publisher carries live holder's linked/product/animal in pageAgent, thread agents, mentions and @ menu, and follows handover", async () => {
    const owner = await member();
    const editor = await member();
    const editorUser = (await getUser(e, editor.userId)) as Member;
    const { token } = await createPat(e, owner.userId, "face-role");
    const space = ns("face-role");
    const roleName = uniq("OAMgr");

    // 1. Linked Claude Code session with a chosen name, then an explicit role.
    const sessionName = uniq("Session");
    const s1 = await openSession({
      userId: owner.userId,
      pat: token,
      machineLabel: "Laptop",
      ref: "ref1",
      name: sessionName,
      namespace: space,
      kind: "claude-code",
      chosen: true,
      clients,
    });
    expect(s1.identityId).toBeTruthy();
    const animal1 = faceOf(s1.identityId as string);
    const hub = await hubOf(owner.userId);
    expect((await hub.putRole(space, roleName, s1.agentId)).ok).toBe(true);
    await waitFor(s1.d, "renamed");

    // Publish an artifact as s1 (holding its auto name-role).
    if (!s1.mcp) throw new Error("expected linked mcp for s1");
    const pub = await tool(s1.mcp, "publish_artifact", {
      title: "Status page",
      format: "html",
      content: "<p>Published by role holder</p>",
      comments: "everyone",
    });
    expect(pub.isError, JSON.stringify(pub.content)).toBeFalsy();
    const pageId = (pub.structuredContent as { id: string }).id;

    expect(
      (
        await api(app, R.shares(pageId), owner.cookie, {
          method: "PUT",
          body: { email: editorUser.email, role: "editor" },
        })
      ).status,
    ).toBe(200);

    // Version face baseline (matches s1's animal).
    const versionsRes = await api(app, R.versions(pageId), owner.cookie);
    expect(versionsRes.status).toBe(200);
    const versions = (await versionsRes.json()) as VersionInfo[];
    expect(versions[0]?.agent).toMatchObject({
      linked: true,
      product: "Claude Code",
      animal: animal1,
    });

    // Surface 1: GET R.artifact pageAgent (feeds the composer "Notifying" chip).
    const artOwner = (await (
      await api(app, R.artifact(pageId), owner.cookie)
    ).json()) as ArtifactSummary;
    expect(artOwner.pageAgent).toMatchObject({
      key: expect.stringMatching(/^role:/),
      name: roleName,
      me: true,
      linked: true,
      product: "Claude Code",
      animal: animal1,
    });
    const roleKey = artOwner.pageAgent?.key ?? "";
    expect(roleKey).toMatch(/^role:/);

    const artEditor = (await (
      await api(app, R.artifact(pageId), editor.cookie)
    ).json()) as ArtifactSummary;
    expect(artEditor.pageAgent).toMatchObject({
      key: roleKey,
      name: roleName,
      me: false,
      linked: true,
      product: "Claude Code",
      animal: animal1,
    });

    // Surface 2: GET R.artifactAgents (@ menu).
    const menu1 = await rosterOf(pageId, owner.cookie);
    const roleInMenu1 = menu1.find((a) => a.key === roleKey);
    expect(roleInMenu1).toMatchObject({
      key: roleKey,
      name: roleName,
      linked: true,
      product: "Claude Code",
      animal: animal1,
    });

    // Surface 3: POST & GET R.comments (thread.agents + comment.mentions).
    const postRes = await api(app, R.comments(pageId), owner.cookie, {
      method: "POST",
      body: { anchor: { kind: "note" }, body: "Check this status" },
    });
    expect(postRes.status, await postRes.clone().text()).toBe(201);
    const created = (await postRes.json()) as CommentThread;
    expect(created.agents).toHaveLength(1);
    expect(created.agents?.[0]).toMatchObject({
      key: roleKey,
      name: roleName,
      linked: true,
      product: "Claude Code",
      animal: animal1,
      machine: "Laptop",
    });
    expect(created.comments[0]?.mentions?.[0]).toMatchObject({
      key: roleKey,
      name: roleName,
      linked: true,
      product: "Claude Code",
      animal: animal1,
    });

    resetNameClashCache();
    const list1 = (await (
      await api(app, R.comments(pageId), owner.cookie)
    ).json()) as CommentList;
    const t1 = list1.threads.find((t) => t.id === created.id);
    expect(t1?.agents?.[0]).toMatchObject({
      key: roleKey,
      name: roleName,
      linked: true,
      product: "Claude Code",
      animal: animal1,
      machine: "Laptop",
    });

    // 2. Hand the role over to a second linked Codex session on Workstation.
    const s2 = await openSession({
      userId: owner.userId,
      pat: token,
      machineLabel: "Workstation",
      ref: "ref2",
      name: uniq("OtherCodex"),
      namespace: space,
      kind: "codex",
      chosen: false,
      clients,
    });
    expect(s2.identityId).toBeTruthy();
    // #3876: pin s2's identity_id to one whose faceOf() differs from animal1
    // so the handover assertion never flakes on a random face collision.
    let s2IdentityId = "id-3452-holder-2-0";
    for (let i = 0; i < 64; i++) {
      const candidate = `id-3452-holder-2-${i}`;
      if (faceOf(candidate).id !== animal1.id) {
        s2IdentityId = candidate;
        break;
      }
    }
    await runInDurableObject(hub, (_hub, state) => {
      state.storage.sql.exec(
        "update agents set identity_id = ? where id = ?",
        s2IdentityId,
        s2.agentId,
      );
    });
    const animal2 = faceOf(s2IdentityId);
    expect(animal2).not.toEqual(animal1);

    expect(
      (
        await api(app, R.busRoles, owner.cookie, {
          method: "PUT",
          body: { namespace: space, name: roleName, agentId: s2.agentId },
        })
      ).status,
    ).toBe(200);

    // All three surfaces now carry Session 2's live linked/product/animal face.
    const artAfterMove = (await (
      await api(app, R.artifact(pageId), owner.cookie)
    ).json()) as ArtifactSummary;
    expect(artAfterMove.pageAgent).toMatchObject({
      key: roleKey,
      name: roleName,
      me: true,
      linked: true,
      product: "Codex",
      animal: animal2,
    });

    const menu2 = await rosterOf(pageId, owner.cookie);
    const roleInMenu2 = menu2.find((a) => a.key === roleKey);
    expect(roleInMenu2).toMatchObject({
      key: roleKey,
      name: roleName,
      linked: true,
      product: "Codex",
      animal: animal2,
    });

    resetNameClashCache();
    const list2 = (await (
      await api(app, R.comments(pageId), owner.cookie)
    ).json()) as CommentList;
    const t2 = list2.threads.find((t) => t.id === created.id);
    expect(t2?.agents?.[0]).toMatchObject({
      key: roleKey,
      name: roleName,
      linked: true,
      product: "Codex",
      animal: animal2,
      machine: "Workstation",
    });
    expect(t2?.comments[0]?.mentions?.[0]).toMatchObject({
      key: roleKey,
      name: roleName,
      linked: true,
      product: "Codex",
      animal: animal2,
    });

    s1.d.close();
    s2.d.close();
  });

  it("vacant role and unlinked holder emit no stale animal; unknown hub kind emits appKind; non-role linked publisher carries face", async () => {
    const owner = await member();
    const { token } = await createPat(e, owner.userId, "face-states");
    const space = ns("face-states");
    const roleName = uniq("LeadRole");

    // 1. Linked session publishes WITHOUT holding a role yet (name_chosen: false).
    const direct = await openSession({
      userId: owner.userId,
      pat: token,
      machineLabel: "Laptop",
      ref: "refDirect",
      name: uniq("DirectBot"),
      namespace: space,
      kind: "claude-code",
      chosen: false,
      clients,
    });
    const directAnimal = faceOf(direct.identityId as string);
    if (!direct.mcp) throw new Error("expected linked mcp for direct");
    const directPub = await tool(direct.mcp, "publish_artifact", {
      title: "Direct page",
      format: "html",
      content: "<p>Direct session</p>",
    });
    expect(directPub.isError).toBeFalsy();
    const directPageId = (directPub.structuredContent as { id: string }).id;

    const directArt = (await (
      await api(app, R.artifact(directPageId), owner.cookie)
    ).json()) as ArtifactSummary;
    expect(directArt.pageAgent).toMatchObject({
      key: expect.stringMatching(/^agent:/),
      name: direct.busName,
      me: true,
      linked: true,
      product: "Claude Code",
      animal: directAnimal,
    });

    // 2. Role held by linked session -> published -> vacated -> unlinked holder -> custom appKind holder.
    const linkedHolder = await openSession({
      userId: owner.userId,
      pat: token,
      machineLabel: "Laptop",
      ref: "refLinked",
      name: uniq("LinkedHolder"),
      namespace: space,
      kind: "claude-code",
      chosen: true,
      clients,
    });
    if (!linkedHolder.mcp)
      throw new Error("expected linked mcp for linkedHolder");
    const hub = await hubOf(owner.userId);
    expect((await hub.putRole(space, roleName, linkedHolder.agentId)).ok).toBe(
      true,
    );
    await waitFor(linkedHolder.d, "renamed");
    const pub = await tool(linkedHolder.mcp, "publish_artifact", {
      title: "Role transitions",
      format: "html",
      content: "<p>Transitions</p>",
      comments: "everyone",
    });
    expect(pub.isError).toBeFalsy();
    const pageId = (pub.structuredContent as { id: string }).id;

    const noteRes = await api(app, R.comments(pageId), owner.cookie, {
      method: "POST",
      body: { anchor: { kind: "note" }, body: "Track role face" },
    });
    expect(noteRes.status).toBe(201);
    const thread = (await noteRes.json()) as CommentThread;
    const roleKey = thread.agents?.[0]?.key as string;
    expect(roleKey).toMatch(/^role:/);

    // Hand to an unlinked session (no link_bind): no animal, linked is false/absent.
    const unlinkedHolder = await openSession({
      userId: owner.userId,
      pat: token,
      machineLabel: "Workstation",
      ref: "refUnlinked",
      name: uniq("UnlinkedOne"),
      namespace: space,
      kind: "claude-code",
      chosen: false,
      link: false,
      clients,
    });
    expect(
      (
        await api(app, R.busRoles, owner.cookie, {
          method: "PUT",
          body: {
            namespace: space,
            name: roleName,
            agentId: unlinkedHolder.agentId,
          },
        })
      ).status,
    ).toBe(200);

    const artUnlinked = (await (
      await api(app, R.artifact(pageId), owner.cookie)
    ).json()) as ArtifactSummary;
    expect(artUnlinked.pageAgent).toMatchObject({
      key: roleKey,
      name: roleName,
      linked: false,
    });
    expect(artUnlinked.pageAgent?.animal).toBeUndefined();
    expect(artUnlinked.pageAgent?.product).toBeUndefined();

    const menuUnlinked = await rosterOf(pageId, owner.cookie);
    const unlinkedEntry = menuUnlinked.find((a) => a.key === roleKey);
    expect(unlinkedEntry?.linked).toBeUndefined();
    expect(unlinkedEntry?.animal).toBeUndefined();

    resetNameClashCache();
    const listUnlinked = (await (
      await api(app, R.comments(pageId), owner.cookie)
    ).json()) as CommentList;
    const tUnlinked = listUnlinked.threads.find((t) => t.id === thread.id);
    expect(tUnlinked?.agents?.[0]?.linked).toBeUndefined();
    expect(tUnlinked?.agents?.[0]?.animal).toBeUndefined();

    // Vacate the role: no stale animal or product anywhere.
    expect(
      (
        await api(app, R.busRoles, owner.cookie, {
          method: "PUT",
          body: { namespace: space, name: roleName, agentId: null },
        })
      ).status,
    ).toBe(200);

    const artVacant = (await (
      await api(app, R.artifact(pageId), owner.cookie)
    ).json()) as ArtifactSummary;
    expect(artVacant.pageAgent).toMatchObject({
      key: roleKey,
      name: roleName,
      me: true,
      linked: false,
    });
    expect(artVacant.pageAgent?.animal).toBeUndefined();
    expect(artVacant.pageAgent?.product).toBeUndefined();

    const menuVacant = await rosterOf(pageId, owner.cookie);
    const vacantEntry = menuVacant.find((a) => a.key === roleKey);
    expect(vacantEntry?.linked).toBeUndefined();
    expect(vacantEntry?.animal).toBeUndefined();

    resetNameClashCache();
    const listVacant = (await (
      await api(app, R.comments(pageId), owner.cookie)
    ).json()) as CommentList;
    const tVacant = listVacant.threads.find((t) => t.id === thread.id);
    expect(tVacant?.agents?.[0]?.linked).toBeUndefined();
    expect(tVacant?.agents?.[0]?.animal).toBeUndefined();

    // Hand to a linked session with a custom hub kind ("kiro"): carries appKind + animal.
    const customHolder = await openSession({
      userId: owner.userId,
      pat: token,
      machineLabel: "Lab",
      ref: "refKiro",
      name: uniq("KiroOne"),
      namespace: space,
      kind: "claude-code",
      chosen: false,
      clients,
    });
    await runInDurableObject(await hubOf(owner.userId), (_hub, state) => {
      state.storage.sql.exec(
        "update agents set kind = ? where id = ?",
        "kiro",
        customHolder.agentId,
      );
    });
    const kiroAnimal = faceOf(customHolder.identityId as string);
    expect(
      (
        await api(app, R.busRoles, owner.cookie, {
          method: "PUT",
          body: {
            namespace: space,
            name: roleName,
            agentId: customHolder.agentId,
          },
        })
      ).status,
    ).toBe(200);

    const artKiro = (await (
      await api(app, R.artifact(pageId), owner.cookie)
    ).json()) as ArtifactSummary;
    expect(artKiro.pageAgent).toMatchObject({
      key: roleKey,
      name: roleName,
      linked: true,
      appKind: "kiro",
      animal: kiroAnimal,
    });
    expect(artKiro.pageAgent?.product).toBeUndefined();

    resetNameClashCache();
    const listKiro = (await (
      await api(app, R.comments(pageId), owner.cookie)
    ).json()) as CommentList;
    const tKiro = listKiro.threads.find((t) => t.id === thread.id);
    expect(tKiro?.agents?.[0]).toMatchObject({
      key: roleKey,
      name: roleName,
      linked: true,
      appKind: "kiro",
      animal: kiroAnimal,
    });

    const menuKiro = await rosterOf(pageId, owner.cookie);
    expect(menuKiro.find((a) => a.key === roleKey)).toMatchObject({
      key: roleKey,
      linked: true,
      appKind: "kiro",
      animal: kiroAnimal,
    });

    direct.d.close();
    linkedHolder.d.close();
    unlinkedHolder.d.close();
    customHolder.d.close();
  });

  it("never leaks pageAgent or holder faces to anonymous, guest, or restricted viewers", async () => {
    const owner = await member();
    const guest = await member("guest");
    const restricted = await member();
    await e.DB.prepare("update users set restricted_manual = 1 where id = ?")
      .bind(restricted.userId)
      .run();

    const { token } = await createPat(e, owner.userId, "face-privacy");
    const space = ns("face-priv");
    const roleName = uniq("PrivateLead");

    const s = await openSession({
      userId: owner.userId,
      pat: token,
      machineLabel: "Laptop",
      ref: "refPriv",
      name: roleName,
      namespace: space,
      kind: "claude-code",
      chosen: true,
      clients,
    });
    if (!s.mcp) throw new Error("expected linked mcp for s");
    const pub = await tool(s.mcp, "publish_artifact", {
      title: "Public role page",
      format: "html",
      content: "<p>Public</p>",
      visibility: "public",
      comments: "everyone",
    });
    expect(pub.isError).toBeFalsy();
    const pageId = (pub.structuredContent as { id: string }).id;

    expect(
      (
        await api(app, R.comments(pageId), owner.cookie, {
          method: "POST",
          body: { anchor: { kind: "note" }, body: "Owner note" },
        })
      ).status,
    ).toBe(201);

    for (const { cookie, masksName } of [
      { cookie: null, masksName: true },
      { cookie: guest.cookie, masksName: true },
      { cookie: restricted.cookie, masksName: false },
    ]) {
      resetNameClashCache();
      const art = (await (
        await api(app, R.artifact(pageId), cookie)
      ).json()) as ArtifactSummary;
      expect(art).not.toHaveProperty("pageAgent");
      expect(art.lastAgent).toBeNull();
      const comments = (await (
        await api(app, R.comments(pageId), cookie)
      ).json()) as CommentList;
      for (const t of comments.threads) expect(t.agents).toBeUndefined();
      const raw = JSON.stringify([art, comments]);
      if (masksName) expect(raw).not.toContain(roleName);
      expect(raw).not.toContain("animal");
      expect(raw).not.toContain("Claude Code");
      expect(raw).not.toContain('"linked"');
    }

    // Guest gets empty @ menu.
    expect(await rosterOf(pageId, guest.cookie)).toEqual([]);
    s.d.close();
  });
});
