// #3452: role-keyed agent entries carry the live holder's linked/product/appKind/animal
// face everywhere agents are listed: Notifying chip (GET R.artifact pageAgent),
// thread participants/mentions (POST/GET R.comments), and @ menu (GET R.artifactAgents).
// Real BusHub, real daemon sockets, real /mcp link proofs, real REST routes; no sleeps.
import { runInDurableObject } from "cloudflare:test";
import { BUS_CAPS, LINK_PROOF_HEADER } from "@oa/bus-protocol";
import {
  type ArtifactAgent,
  type ArtifactSummary,
  type Comment,
  type CommentList,
  type CommentThread,
  type Member,
  R,
  type VersionInfo,
} from "@oa/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../../src/app.js";
import { createPat } from "../../src/auth/pat.js";
import type { RoleFaceRow } from "../../src/bus/roles.js";
import { faceOf } from "../../src/services/agent-display.js";
import {
  FACE_LOOKUP_MS,
  LINK_LOOKUP_MS,
  lookupBounds,
} from "../../src/services/bus.js";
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
  identityId?: string;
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

  const hub = await hubOf(opts.userId);
  const agent = (await hub.snapshot()).agents.find((a) => a.name === busName);
  if (!agent) throw new Error(`missing agent ${busName}`);

  let mcp: Awaited<ReturnType<typeof connect>> | null = null;
  if (opts.link !== false) {
    // bindProof preserves an existing identity. Seed it before linking so the
    // MCP session and every later holder lookup see the same fixture.
    if (opts.identityId) {
      const identityId = opts.identityId;
      await runInDurableObject(hub, (_hub, state) => {
        state.storage.sql.exec(
          "update agents set identity_id = ? where id = ?",
          identityId,
          agent.id,
        );
      });
    }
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
    lookupBounds.face = null;
  });
  afterAll(async () => {
    lookupBounds.link = LINK_LOOKUP_MS;
    lookupBounds.face = FACE_LOOKUP_MS;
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
      identityId: "1".padStart(32, "0"),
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
      identityId: "2".padStart(32, "0"),
      name: uniq("OtherCodex"),
      namespace: space,
      kind: "codex",
      chosen: false,
      clients,
    });
    expect(s2.identityId).toBeTruthy();
    const animal2 = faceOf(s2.identityId as string);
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

type RolesOf = (real: () => Promise<RoleFaceRow[]>) => Promise<RoleFaceRow[]>;

/** The pool's env with every hub's `rolesOf` replaced; all else is the real hub. */
function envWithRolesOf(rolesOf: RolesOf) {
  const bus = e.BUS_HUB as unknown as DurableObjectNamespace;
  return {
    ...e,
    BUS_HUB: {
      idFromName: (n: string) => bus.idFromName(n),
      get: (id: DurableObjectId) => {
        const stub = bus.get(id) as unknown as {
          rolesOf: (ids: string[]) => Promise<RoleFaceRow[]>;
        };
        return new Proxy(stub, {
          get(target, prop) {
            if (prop === "rolesOf")
              return (ids: string[]) => rolesOf(() => target.rolesOf(ids));
            if (prop === "then") return undefined;
            const v = Reflect.get(target, prop, target);
            return typeof v === "function"
              ? (...args: unknown[]) =>
                  (v as (...a: unknown[]) => unknown)(...args)
              : v;
          },
        });
      },
    },
  };
}

const unreachable = () =>
  envWithRolesOf(() => Promise.reject(new Error("hub unreachable")));

describe("a role keeps its last-known face when the hub does not answer (#5687)", () => {
  const clients: Awaited<ReturnType<typeof connect>>[] = [];
  beforeAll(() => {
    lookupBounds.link = null;
    lookupBounds.face = null;
  });
  afterAll(async () => {
    lookupBounds.link = LINK_LOOKUP_MS;
    lookupBounds.face = FACE_LOOKUP_MS;
    await Promise.all(clients.map((c) => close(c)));
  });

  /** An owner's page, with a role held by a linked Claude Code session. */
  async function rolePage() {
    const owner = await member();
    const { token } = await createPat(e, owner.userId, "face-miss");
    const space = ns("face-miss");
    const roleName = uniq("Product");
    const open = (name: string, identityId: string, kind: string) =>
      openSession({
        userId: owner.userId,
        pat: token,
        machineLabel: "Laptop",
        ref: uniq("ref"),
        identityId,
        name,
        namespace: space,
        kind,
        chosen: true,
        clients,
      });
    const s1 = await open(uniq("First"), crypto.randomUUID(), "claude-code");
    const hub = await hubOf(owner.userId);
    expect((await hub.putRole(space, roleName, s1.agentId)).ok).toBe(true);
    await waitFor(s1.d, "renamed");
    const made = await api(app, R.artifacts, owner.cookie, {
      method: "POST",
      body: {
        title: "Role page",
        format: "html",
        content: "<p>x</p>",
        comments: "everyone",
      },
    });
    expect(made.status, await made.clone().text()).toBe(201);
    const page = (await made.json()) as ArtifactSummary;
    const roleKey = (await rosterOf(page.id, owner.cookie)).find(
      (a) => a.name === roleName,
    )?.key as string;
    expect(roleKey).toMatch(/^role:/);

    const call = async <T>(
      path: string,
      body?: unknown,
      env: unknown = e,
    ): Promise<T> => {
      resetNameClashCache();
      const r = await api(
        app,
        path,
        owner.cookie,
        body === undefined ? {} : { method: "POST", body },
        env,
      );
      expect(r.status, await r.clone().text()).toBeLessThan(300);
      return (await r.json()) as T;
    };
    const startThread = (mention: boolean, env?: unknown) =>
      call<CommentThread>(
        R.comments(page.id),
        {
          anchor: { kind: "note" },
          body: "Please look",
          notifyPageAgent: false,
          ...(mention ? { mentions: [{ key: roleKey }] } : {}),
        },
        env,
      );
    const reply = (threadId: string, mention: boolean, env?: unknown) =>
      call<Comment>(
        R.commentReplies(page.id, threadId),
        {
          body: "And this",
          ...(mention ? { mentions: [{ key: roleKey }] } : {}),
        },
        env,
      );
    const read = async (threadId: string, env?: unknown) => {
      const list = await call<CommentList>(R.comments(page.id), undefined, env);
      return list.threads.find((t) => t.id === threadId) as CommentThread;
    };
    const handTo = async (agentId: string | null) => {
      const r = await api(app, R.busRoles, owner.cookie, {
        method: "PUT",
        body: { namespace: space, name: roleName, agentId },
      });
      expect(r.status, await r.clone().text()).toBe(200);
    };
    return {
      owner,
      page,
      roleKey,
      s1,
      open,
      startThread,
      reply,
      read,
      handTo,
    };
  }

  const faceFor = (identityId: string | undefined, product: string) => ({
    linked: true,
    product,
    animal: faceOf(identityId as string),
  });
  const noFace = (party: object | undefined) => {
    expect(party).toBeDefined();
    expect(party).not.toHaveProperty("linked");
    expect(party).not.toHaveProperty("animal");
    expect(party).not.toHaveProperty("product");
  };

  it.each(["self-hosted", "hosted"])(
    "the POST response and later reads keep the face of a mentioned role (%s)",
    async (mode) => {
      const t = await rolePage();
      const face = faceFor(t.s1.identityId, "Claude Code");
      const install = mode === "hosted" ? { HOSTED: "1", FEATURES: "bus" } : {};
      const unreachable = () => ({
        ...envWithRolesOf(() => Promise.reject(new Error("hub unreachable"))),
        ...install,
      });

      const created = await t.startThread(true, unreachable());
      expect(created.comments[0]?.mentions?.[0]).toMatchObject(face);
      expect(created.agents?.[0]).toMatchObject(face);

      const mentioned = await t.reply(created.id, true, unreachable());
      expect(mentioned.mentions?.[0]).toMatchObject(face);

      const plain = await t.reply(created.id, false, unreachable());
      expect(plain.notified?.[0]).toMatchObject({ key: t.roleKey, ...face });

      const later = await t.read(created.id, unreachable());
      expect(later.agents?.[0]).toMatchObject(face);
      expect(later.comments[0]?.mentions?.[0]).toMatchObject(face);
      expect(later.comments[1]?.mentions?.[0]).toMatchObject(face);
      expect(later.comments[2]?.notified?.[0]).toMatchObject(face);

      // A lookup that never answers is a miss too, not only one that fails.
      lookupBounds.face = 0;
      try {
        const hung = await t.read(created.id, {
          ...envWithRolesOf(() => new Promise<never>(() => {})),
          ...install,
        });
        expect(hung.agents?.[0]).toMatchObject(face);
      } finally {
        lookupBounds.face = null;
      }
      t.s1.d.close();
    },
  );

  it("a live answer always wins: a new holder, a vacant role, a removed role", async () => {
    const t = await rolePage();
    const first = faceFor(t.s1.identityId, "Claude Code");
    const created = await t.startThread(true);
    expect(created.comments[0]?.mentions?.[0]).toMatchObject(first);

    const s2 = await t.open(uniq("Second"), crypto.randomUUID(), "codex");
    await t.handTo(s2.agentId);
    const second = faceFor(s2.identityId, "Codex");
    const moved = await t.read(created.id);
    expect(moved.agents?.[0]).toMatchObject(second);
    expect(moved.comments[0]?.mentions?.[0]).toMatchObject(second);

    // Mentioned again after the move: the stored face moves with it.
    await t.reply(created.id, true);
    const missed = await t.read(created.id, unreachable());
    expect(missed.agents?.[0]).toMatchObject(second);
    expect(missed.comments[1]?.mentions?.[0]).toMatchObject(second);
    expect(missed.comments[0]?.mentions?.[0]).toMatchObject(first);

    // The hub answers without the role: it is gone, so no stored face.
    const removed = await t.read(
      created.id,
      envWithRolesOf(async () => []),
    );
    noFace(removed.agents?.[0]);
    noFace(removed.comments[0]?.mentions?.[0]);

    await t.handTo(null);
    const vacant = await t.read(created.id);
    noFace(vacant.agents?.[0]);
    noFace(vacant.comments[0]?.mentions?.[0]);

    // Mentioned while vacant: the thread forgets the old holder.
    await t.reply(created.id, true);
    const after = await t.read(created.id, unreachable());
    noFace(after.agents?.[0]);
    noFace(after.comments[2]?.mentions?.[0]);
    t.s1.d.close();
    s2.d.close();
  });

  it("a role holder's own reply records its face", async () => {
    const t = await rolePage();
    const created = await t.startThread(false);
    expect(created.agents).toBeUndefined();
    if (!t.s1.mcp) throw new Error("expected linked mcp for s1");
    const posted = await tool(t.s1.mcp, "add_comment", {
      id: t.page.id,
      threadId: created.id,
      body: "On it.",
    });
    expect(posted.isError, JSON.stringify(posted.content)).toBeFalsy();
    const later = await t.read(created.id, unreachable());
    expect(later.agents?.[0]).toMatchObject({
      key: t.roleKey,
      ...faceFor(t.s1.identityId, "Claude Code"),
    });
    t.s1.d.close();
  });

  it("never shows the stored face to a guest", async () => {
    const t = await rolePage();
    const created = await t.startThread(true);
    const guest = await member("guest");
    await api(app, R.shares(t.page.id), t.owner.cookie, {
      method: "PUT",
      body: {
        email: ((await getUser(e, guest.userId)) as Member).email,
        role: "editor",
      },
    });
    resetNameClashCache();
    const r = await api(
      app,
      R.comments(t.page.id),
      guest.cookie,
      {},
      unreachable(),
    );
    expect(r.status, await r.clone().text()).toBe(200);
    const thread = ((await r.json()) as CommentList).threads.find(
      (x) => x.id === created.id,
    );
    noFace(thread?.comments[0]?.mentions?.[0]);
    t.s1.d.close();
  });
});
