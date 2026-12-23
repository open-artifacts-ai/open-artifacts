// #3527: a bus-linked publish shows the linked agent's session/role name
// (resolving current bus name and role name like comments do) across
// GET /versions, GET /artifact, GET /artifacts (Library + ?agent=), GET /search,
// GET /trash, MCP list_versions/get_artifact, and live versionEvent — never the
// raw OAuth client string (e.g. "Claude Code (open-artifacts-mit-ai)") or a PAT
// label. Unlinked publishes fall back cleanly, and hidesAgents outsider privacy
// stays intact.
import { runInDurableObject } from "cloudflare:test";
import { BUS_CAPS, LINK_PROOF_HEADER } from "@oa/bus-protocol";
import {
  type ArtifactSummary,
  type Member,
  newId,
  type Page,
  R,
  type SearchHit,
  type TrashItem,
  type VersionInfo,
} from "@oa/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../../src/app.js";
import { callerOf } from "../../src/auth/authz.js";
import { createPat } from "../../src/auth/pat.js";
import { faceOf, SCRUBBED_VIA } from "../../src/services/agent-display.js";
import {
  list,
  listVersions,
  publish,
  softDelete,
  versionEvent,
} from "../../src/services/artifacts.js";
import {
  FACE_LOOKUP_MS,
  LINK_LOOKUP_MS,
  lookupBounds,
} from "../../src/services/bus.js";
import {
  NAMES_OWNERS_MAX,
  resetNameClashCache,
} from "../../src/services/comments.js";
import { putShare } from "../../src/services/shares.js";
import { getUser } from "../../src/services/users.js";
import { sha256Hex } from "../../src/util/crypto.js";
import { api, requestCallerFor as mintTestCaller } from "../helpers.js";
import { close, connect, E, tool } from "../mcp-helpers.js";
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

const RAW_OAUTH_CLIENT = "Claude Code (open-artifacts-mit-ai)";

describe("linked publisher agent name (#3527)", () => {
  const clients: Awaited<ReturnType<typeof connect>>[] = [];
  const daemons: Awaited<ReturnType<typeof daemon>>[] = [];
  // #2700: live role/name lookups are bounded at LINK_LOOKUP_MS and fail soft;
  // on a loaded runner that drops a face, so wait for the hub's real answer.
  beforeAll(() => {
    lookupBounds.link = null;
    lookupBounds.face = null;
  });
  afterAll(async () => {
    lookupBounds.link = LINK_LOOKUP_MS;
    lookupBounds.face = FACE_LOOKUP_MS;
    await Promise.all(clients.map((c) => close(c)));
    for (const d of daemons) d.close();
  });

  /**
   * #2700: NAMES_OWNERS_MAX + 1 other linked publishers with newer team pages,
   * so a ?agent= request runs out of its owner budget before older pages.
   */
  async function seedNewerOwners() {
    const tag = ++seq;
    for (let i = 0; i < NAMES_OWNERS_MAX + 1; i++) {
      const other = await member();
      const otherUser = (await getUser(e, other.userId)) as Member;
      await machine("Laptop", other.userId);
      await publish(
        E(),
        otherUser,
        {
          title: `Other ${i}`,
          format: "html",
          content: "<p>o</p>",
          visibility: "team",
        } as never,
        {
          name: "Claude Code",
          version: "1.0",
          via: { kind: "grant", id: newId() },
          identity: {
            identityId: `id-cap-${tag}-${i}`,
            namespace: "ns",
            name: `Other${i}`,
            kind: "claude-code",
          },
        },
        undefined,
        "create",
      );
    }
  }

  /** Every ?agent= match across pages; each cursor must move on. */
  async function listByAgent(agentName: string, cookie: string, limit = 50) {
    const items: ArtifactSummary[] = [];
    const seen = new Set<string>();
    let cursor: string | null = null;
    do {
      resetNameClashCache();
      const r = await api(
        app,
        `${R.artifacts}?scope=all&limit=${limit}&agent=${encodeURIComponent(agentName)}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
        cookie,
      );
      expect(r.status).toBe(200);
      const p = (await r.json()) as Page<ArtifactSummary>;
      expect(p.items.length).toBeLessThanOrEqual(limit);
      items.push(...p.items);
      if (p.nextCursor !== null) {
        expect(seen.has(p.nextCursor), "cursor moves on").toBe(false);
        seen.add(p.nextCursor);
      }
      cursor = p.nextCursor;
    } while (cursor);
    return { items, pages: seen.size + 1 };
  }

  async function linkedSession(opts: {
    userId: string;
    name: string;
    namespace: string;
    machineLabel?: string;
    kind?: string;
    chosen?: boolean;
    patLabel?: string;
  }) {
    const mach = await machine(opts.machineLabel ?? "Laptop", opts.userId);
    const d = await daemon(mach.token);
    daemons.push(d);
    d.send({
      ...hello(`h-${++seq}`),
      caps: [BUS_CAPS.link, "rename"],
    } as never);
    await waitFor(d, "hello_ok");
    const ref = `ref-${++seq}`;
    d.send({
      ...up(`u-${++seq}`, ref, opts.name, opts.namespace),
      kind: opts.kind ?? "claude-code",
      ...(opts.chosen ? { name_chosen: true } : {}),
    } as never);
    const ok = await waitFor(d, "agent_ok");
    const proof = proofOf();
    d.send({
      v: 1,
      id: `b-${++seq}`,
      type: "link_bind",
      agent_ref: ref,
      hash: await sha256Hex(proof),
    } as never);
    await waitFor(d, "link_bound");
    const hub = await hubOf(opts.userId);
    const agent = (await hub.snapshot()).agents.find(
      (a) => a.name === ok.bus_name,
    );
    const ident = await hub.identityOf(opts.namespace, ok.bus_name);
    const { token } = await createPat(
      e,
      opts.userId,
      opts.patLabel ?? "secret-pat-label",
    );
    const mcp = await connect(token, {
      headers: { [LINK_PROOF_HEADER]: proof },
    });
    clients.push(mcp);
    return {
      d,
      ref,
      hub,
      mcp,
      busName: ok.bus_name,
      agentId: agent?.id ?? "",
      identityId: ident?.identityId ?? "",
    };
  }

  it("shows the linked agent name (not raw OAuth client string or PAT label) across versions, artifact, Library, search, trash, and MCP", async () => {
    const owner = await member();
    const teammate = await member();
    const ownerUser = (await getUser(e, owner.userId)) as Member;
    const mateUser = (await getUser(e, teammate.userId)) as Member;
    await e.DB.prepare(
      "update users set display_name = 'Leo Urbina' where id = ?",
    )
      .bind(owner.userId)
      .run();

    const space = ns("pub3527");
    const kerberos = uniq("Kerberos");
    const s = await linkedSession({
      userId: owner.userId,
      name: kerberos,
      namespace: space,
      kind: "claude-code",
      machineLabel: "Studio.private.example",
      patLabel: "private-pat-never-show",
    });
    expect(s.identityId).toBeTruthy();
    const animal = faceOf(s.identityId);

    // 1. Linked OAuth-style publish whose stored agent_name is the raw OAuth client string.
    const word = uniq("kerberosword");
    const oauthPage = await publish(
      E(),
      ownerUser,
      {
        title: `Report ${word}`,
        format: "html",
        content: `<p>${word} body</p>`,
        visibility: "team",
      } as never,
      {
        name: RAW_OAUTH_CLIENT,
        version: "2.1.0",
        via: { kind: "grant", id: newId() },
        identity: {
          identityId: s.identityId,
          namespace: space,
          name: s.busName,
          kind: "claude-code",
        },
      },
      undefined,
      "create",
    );

    // 2. Linked PAT publish via real /mcp (stores PAT label in versions.agent_name).
    const patPub = await tool(s.mcp, "publish_artifact", {
      title: `PAT page ${word}`,
      format: "html",
      content: `<p>pat ${word}</p>`,
      visibility: "team",
    });
    expect(patPub.isError, JSON.stringify(patPub.content)).toBeFalsy();
    const patPageId = (patPub.structuredContent as { id: string }).id;

    for (const [label, cookie] of [
      ["owner", owner.cookie],
      ["teammate", teammate.cookie],
    ] as const) {
      resetNameClashCache();
      for (const pid of [oauthPage.id, patPageId]) {
        const vRes = await api(app, R.versions(pid), cookie);
        expect(vRes.status, `${label} versions`).toBe(200);
        const versions = (await vRes.json()) as VersionInfo[];
        expect(versions[0]?.agent, `${label} version agent`).toMatchObject({
          name: s.busName,
          linked: true,
          product: "Claude Code",
          animal,
        });
        expect(versions[0]?.agent?.masked).toBeUndefined();
        // Only the real proof recorded a machine. The older linked row must
        // not borrow it, even with an exact session match.
        expect(versions[0]?.agent?.machine).toBe(
          label === "owner" && pid === patPageId ? "Studio" : undefined,
        );
        expect(JSON.stringify(versions)).not.toContain("private.example");
        expect(JSON.stringify(versions)).not.toContain(RAW_OAUTH_CLIENT);
        expect(JSON.stringify(versions)).not.toContain(
          "private-pat-never-show",
        );

        const aRes = await api(app, R.artifact(pid), cookie);
        expect(aRes.status, `${label} artifact`).toBe(200);
        const art = (await aRes.json()) as ArtifactSummary;
        expect(art.lastAgent, `${label} artifact.lastAgent`).toMatchObject({
          name: s.busName,
          linked: true,
          product: "Claude Code",
          animal,
        });
        expect(art.lastAgent?.masked).toBeUndefined();
        expect(JSON.stringify(art)).not.toContain(RAW_OAUTH_CLIENT);
        expect(JSON.stringify(art)).not.toContain("private-pat-never-show");
      }

      // Library list + ?agent=<linked name> filter.
      const listRes = await api(
        app,
        `${R.artifacts}?scope=all&agent=${encodeURIComponent(s.busName)}`,
        cookie,
      );
      expect(listRes.status).toBe(200);
      const lib = (await listRes.json()) as Page<ArtifactSummary>;
      expect(lib.items.map((x) => x.id)).toContain(oauthPage.id);
      expect(lib.items.map((x) => x.id)).toContain(patPageId);
      for (const item of lib.items.filter(
        (x) => x.id === oauthPage.id || x.id === patPageId,
      )) {
        expect(item.lastAgent?.name).toBe(s.busName);
        expect(item.lastAgent?.linked).toBe(true);
      }

      // Raw OAuth client string and PAT label must NOT match linked rows.
      for (const bogus of [RAW_OAUTH_CLIENT, "private-pat-never-show"]) {
        const missRes = await api(
          app,
          `${R.artifacts}?scope=all&agent=${encodeURIComponent(bogus)}`,
          cookie,
        );
        const miss = (await missRes.json()) as Page<ArtifactSummary>;
        expect(miss.items.map((x) => x.id)).not.toContain(oauthPage.id);
        expect(miss.items.map((x) => x.id)).not.toContain(patPageId);
      }

      // Search hit carries linked lastAgent name.
      const searchRes = await api(
        app,
        `${R.search}?q=${encodeURIComponent(word)}`,
        cookie,
      );
      expect(searchRes.status).toBe(200);
      const hits = (await searchRes.json()) as Page<SearchHit>;
      const foundOauth = hits.items.find((h) => h.id === oauthPage.id);
      const foundPat = hits.items.find((h) => h.id === patPageId);
      expect(foundOauth?.lastAgent?.name).toBe(s.busName);
      expect(foundPat?.lastAgent?.name).toBe(s.busName);
    }

    // MCP list_versions and get_artifact also return the linked agent name.
    const { token: matePat } = await createPat(e, teammate.userId, "mate-mcp");
    const mateMcp = await connect(matePat);
    clients.push(mateMcp);
    const mcpVer = await tool(mateMcp, "list_versions", { id: oauthPage.id });
    expect(mcpVer.isError).toBeFalsy();
    const mcpItems = (mcpVer.structuredContent as { items: VersionInfo[] })
      .items;
    expect(mcpItems[0]?.agent?.name).toBe(s.busName);
    const mcpGet = await tool(mateMcp, "get_artifact", { id: oauthPage.id });
    expect(mcpGet.isError).toBeFalsy();
    const got = mcpGet.structuredContent as {
      artifact: ArtifactSummary;
      version: VersionInfo;
    };
    expect(got.artifact.lastAgent?.name).toBe(s.busName);
    expect(got.version.agent?.name).toBe(s.busName);

    // Trash also resolves linked lastAgent name.
    await softDelete(E(), ownerUser, oauthPage.id);
    resetNameClashCache();
    const trashRes = await api(app, R.trash, owner.cookie);
    expect(trashRes.status).toBe(200);
    const trash = (await trashRes.json()) as Page<TrashItem>;
    const trashed = trash.items.find((x) => x.id === oauthPage.id);
    expect(trashed?.lastAgent?.name).toBe(s.busName);
    expect(JSON.stringify(trashed)).not.toContain(RAW_OAUTH_CLIENT);

    // Verify mateUser variable is exercised (owner-vs-mate service call check).
    const mateList = await list(E(), callerOf(mateUser), {
      scope: "all",
      limit: 50,
      includeDeleted: false,
    });
    expect(
      mateList.items.find((x) => x.id === patPageId)?.lastAgent?.name,
    ).toBe(s.busName);
  });

  it("resolves live renamed session names and role names (including after role move) across versions, artifact, and Library ?agent= filter", async () => {
    const owner = await member();
    const teammate = await member();
    const guest = await member("guest");
    const restricted = await member();
    const ownerUser = (await getUser(e, owner.userId)) as Member;
    await e.DB.prepare("update users set restricted_manual = 1 where id = ?")
      .bind(restricted.userId)
      .run();

    const space = ns("role3527");
    const first = await linkedSession({
      userId: owner.userId,
      name: uniq("PlatL"),
      namespace: space,
      machineLabel: "Laptop",
      kind: "claude-code",
    });
    const second = await linkedSession({
      userId: owner.userId,
      name: uniq("PlatW"),
      namespace: space,
      machineLabel: "Workstation",
      kind: "codex",
    });

    // v1 published BEFORE holding any role (team-visible so teammate sees it too).
    const pub1 = await tool(first.mcp, "publish_artifact", {
      title: "Role timeline",
      format: "html",
      content: "<p>v1 personal</p>",
      visibility: "team",
    });
    expect(pub1.isError).toBeFalsy();
    const pageId = (pub1.structuredContent as { id: string }).id;

    // A second page published before the role that will stay on v1.
    const preRole = await tool(first.mcp, "publish_artifact", {
      title: "Pre-role page",
      format: "html",
      content: "<p>pre-role</p>",
      visibility: "team",
    });
    expect(preRole.isError).toBeFalsy();
    const preRolePageId = (preRole.structuredContent as { id: string }).id;

    // Rename the session while it has no role; v1 and Library ?agent= should reflect the renamed session name.
    const renamedTo = uniq("RenamedBot");
    first.d.send({
      v: 1,
      id: `ren-${++seq}`,
      type: "rename",
      agent_ref: first.ref,
      proposed_name: renamedTo,
    } as never);
    await waitFor(first.d, "renamed");
    // #2700: newer pages from more owners than one request reads, so the
    // ?agent= checks below must follow the cursor (merge-queue run 47002875852).
    await seedNewerOwners();

    resetNameClashCache();
    const afterRename = (await (
      await api(app, R.versions(pageId), owner.cookie)
    ).json()) as VersionInfo[];
    expect(afterRename[0]?.agent?.name).toBe(renamedTo);
    const artAfterRename = (await (
      await api(app, R.artifact(pageId), owner.cookie)
    ).json()) as ArtifactSummary;
    expect(artAfterRename.lastAgent?.name).toBe(renamedTo);

    // Library ?agent=<renamed> must find both pages for owner and teammate; old stored name must NOT match.
    for (const [label, cookie] of [
      ["owner", owner.cookie],
      ["teammate", teammate.cookie],
    ] as const) {
      const hit = await listByAgent(renamedTo, cookie);
      expect(
        hit.items.map((x) => x.id),
        `${label} ?agent=renamed`,
      ).toContain(pageId);
      expect(
        hit.items.map((x) => x.id),
        `${label} ?agent=renamed`,
      ).toContain(preRolePageId);
      expect(hit.pages, `${label} ?agent=renamed continues`).toBeGreaterThan(1);
      for (const item of hit.items.filter(
        (x) => x.id === pageId || x.id === preRolePageId,
      )) {
        expect(item.lastAgent?.name).toBe(renamedTo);
      }
      const stale = await listByAgent(first.busName, cookie);
      expect(
        stale.items.map((x) => x.id),
        `${label} ?agent=oldName`,
      ).not.toContain(pageId);
    }

    // Pagination with limit=1 across interspersed non-matching linked page from `second`.
    const distractor = await tool(second.mcp, "publish_artifact", {
      title: "Distractor from second",
      format: "html",
      content: "<p>other agent</p>",
      visibility: "team",
    });
    expect(distractor.isError).toBeFalsy();
    const distractorId = (distractor.structuredContent as { id: string }).id;
    const paged = await listByAgent(renamedTo, teammate.cookie, 1);
    const pagedIds = paged.items.map((x) => x.id);
    expect(pagedIds).toEqual([preRolePageId, pageId]);
    expect(pagedIds).not.toContain(distractorId);

    // Assign a role to `first` and publish v2 while holding the role.
    const roleName = uniq("KerberosRole");
    expect((await first.hub.putRole(space, roleName, first.agentId)).ok).toBe(
      true,
    );
    const pub2 = await tool(first.mcp, "publish_artifact", {
      id: pageId,
      format: "html",
      content: "<p>v2 as role</p>",
    });
    expect(pub2.isError, JSON.stringify(pub2.content)).toBeFalsy();

    // Also publish a page whose stored agent_identity.name is the pre-role bus name
    // while its created_at falls inside the role interval (e.g. pre-#3389 / role-name drift).
    const roleDriftPage = await publish(
      E(),
      ownerUser,
      {
        title: "Role drift page",
        format: "html",
        content: "<p>stored name != role name</p>",
        visibility: "team",
      } as never,
      {
        name: RAW_OAUTH_CLIENT,
        version: "1.0",
        via: { kind: "grant", id: newId() },
        identity: {
          identityId: first.identityId,
          namespace: space,
          name: first.busName,
          kind: "claude-code",
        },
      },
      undefined,
      "create",
    );

    resetNameClashCache();
    const withRole = (await (
      await api(app, R.versions(pageId), owner.cookie)
    ).json()) as VersionInfo[];
    const v2 = withRole.find((v) => v.version === 2);
    expect(v2?.agent?.name).toBe(roleName);
    expect(v2?.agent?.animal).toEqual(faceOf(first.identityId));
    const artWithRole = (await (
      await api(app, R.artifact(pageId), owner.cookie)
    ).json()) as ArtifactSummary;
    expect(artWithRole.lastAgent?.name).toBe(roleName);

    // Library ?agent=<roleName> returns both role-attributed pages (including stored-name drift) for owner & teammate.
    for (const [label, cookie] of [
      ["owner", owner.cookie],
      ["teammate", teammate.cookie],
    ] as const) {
      const byRole = await listByAgent(roleName, cookie);
      expect(
        byRole.items.map((x) => x.id),
        `${label} ?agent=role`,
      ).toContain(pageId);
      expect(
        byRole.items.map((x) => x.id),
        `${label} ?agent=role`,
      ).toContain(roleDriftPage.id);
      const byOld = await listByAgent(first.busName, cookie);
      expect(
        byOld.items.map((x) => x.id),
        `${label} ?agent=preRoleName`,
      ).not.toContain(roleDriftPage.id);
    }

    // Move the role to `second` and purge `first`'s old agent row from the hub.
    expect((await first.hub.putRole(space, roleName, second.agentId)).ok).toBe(
      true,
    );
    await runInDurableObject(first.hub, (_inst, state) => {
      state.storage.sql.exec("delete from agents where id = ?", first.agentId);
    });

    resetNameClashCache();
    const afterMove = (await (
      await api(app, R.versions(pageId), owner.cookie)
    ).json()) as VersionInfo[];
    // v2 (published while holding the role) still resolves to roleName via role_moves.
    expect(afterMove.find((v) => v.version === 2)?.agent?.machine).toBe(
      "Laptop",
    );
    expect(afterMove.find((v) => v.version === 2)?.agent?.name).toBe(roleName);
    expect(afterMove.find((v) => v.version === 2)?.agent?.animal).toEqual(
      faceOf(first.identityId),
    );
    // v1 (published before holding the role) falls back to its stored session name, not roleName.
    expect(afterMove.find((v) => v.version === 1)?.agent?.name).toBe(
      first.busName,
    );
    const artAfterMove = (await (
      await api(app, R.artifact(pageId), owner.cookie)
    ).json()) as ArtifactSummary;
    expect(artAfterMove.lastAgent?.name).toBe(roleName);

    // After role move + old session purge:
    // - ?agent=<roleName> returns role-interval pages (pageId, roleDriftPage) and NOT preRolePageId.
    // - ?agent=<first.busName> returns preRolePageId and NOT role-interval pages.
    for (const [label, cookie] of [
      ["owner", owner.cookie],
      ["teammate", teammate.cookie],
    ] as const) {
      const byRole = await listByAgent(roleName, cookie);
      const roleIds = byRole.items.map((x) => x.id);
      expect(roleIds, `${label} after move ?agent=role`).toContain(pageId);
      expect(roleIds, `${label} after move ?agent=role`).toContain(
        roleDriftPage.id,
      );
      expect(roleIds, `${label} after move ?agent=role`).not.toContain(
        preRolePageId,
      );

      const byStored = await listByAgent(first.busName, cookie);
      const storedIds = byStored.items.map((x) => x.id);
      expect(storedIds, `${label} after move ?agent=stored`).toContain(
        preRolePageId,
      );
      expect(storedIds, `${label} after move ?agent=stored`).not.toContain(
        pageId,
      );
      expect(storedIds, `${label} after move ?agent=stored`).not.toContain(
        roleDriftPage.id,
      );
    }

    // Outsiders (guest + restricted) get [] for renamed and role names (zero oracle).
    const guestUser = (await getUser(e, guest.userId)) as Member;
    const restrictedUser = (await getUser(e, restricted.userId)) as Member;
    await putShare(E(), ownerUser, pageId, {
      email: guestUser.email,
      role: "viewer",
    });
    await putShare(E(), ownerUser, pageId, {
      email: restrictedUser.email,
      role: "viewer",
    });
    for (const cookie of [guest.cookie, restricted.cookie]) {
      for (const name of [renamedTo, roleName, first.busName]) {
        const res = await listByAgent(name, cookie);
        // Outsiders read no owners, so the budget never splits their page.
        expect(res.items).toEqual([]);
        expect(res.pages).toBe(1);
      }
    }
  });

  it("preserves unlinked fallback, #1894 sanitization, scrubbed rows, and hidesAgents outsider privacy", async () => {
    const owner = await member();
    const teammate = await member();
    const guest = await member("guest");
    const restricted = await member();
    const ownerUser = (await getUser(e, owner.userId)) as Member;
    const mateUser = (await getUser(e, teammate.userId)) as Member;
    const restrictedUser = (await getUser(e, restricted.userId)) as Member;

    await e.DB.prepare(
      "update users set display_name = 'Leo Urbina' where id = ?",
    )
      .bind(owner.userId)
      .run();
    await e.DB.prepare("update users set restricted_manual = 1 where id = ?")
      .bind(restricted.userId)
      .run();

    // Linked publish (stored identity only — no live hub row: tests stored fallback too).
    const linked = await publish(
      E(),
      ownerUser,
      {
        title: "Public linked",
        format: "html",
        content: "<p>hi</p>",
        visibility: "public",
      } as never,
      {
        name: RAW_OAUTH_CLIENT,
        version: "1.0",
        via: { kind: "grant", id: newId() },
        identity: {
          identityId: "id-stored-only-3527",
          namespace: "ns",
          name: "KerberosStored",
          kind: "claude-code",
        },
      },
      undefined,
      "create",
    );

    // Unlinked OAuth publish (no identity) and pending-timeout identity.
    const unlinked = await publish(
      E(),
      ownerUser,
      {
        title: "Public unlinked",
        format: "html",
        content: "<p>u</p>",
        visibility: "public",
      } as never,
      {
        name: RAW_OAUTH_CLIENT,
        version: "1.0",
        via: { kind: "grant", id: newId() },
      },
      undefined,
      "create",
    );
    await publish(
      E(),
      ownerUser,
      { id: unlinked.id, format: "html", content: "<p>u2</p>" } as never,
      {
        name: "Claude Code",
        version: "1.0",
        via: { kind: "grant", id: newId() },
      },
      undefined,
      "version",
    );
    await e.DB.prepare(
      "update versions set agent_identity = ? where artifact_id = ? and version = 2",
    )
      .bind(JSON.stringify({ reason: "timeout", ticket: "t1" }), unlinked.id)
      .run();

    // Stored fallback when hub has no row for id-stored-only-3527.
    resetNameClashCache();
    const linkedVers = (await (
      await api(app, R.versions(linked.id), teammate.cookie)
    ).json()) as VersionInfo[];
    expect(linkedVers[0]?.agent).toMatchObject({
      name: "KerberosStored",
      linked: true,
      product: "Claude Code",
      animal: faceOf("id-stored-only-3527"),
    });
    const linkedArt = (await (
      await api(app, R.artifact(linked.id), teammate.cookie)
    ).json()) as ArtifactSummary;
    expect(linkedArt.lastAgent).toMatchObject({
      name: "KerberosStored",
      linked: true,
      product: "Claude Code",
      animal: faceOf("id-stored-only-3527"),
    });

    // Unlinked fallback: owner sees raw client name on v1; teammate sees masked on non-product v1 and canonical product on timeout v2.
    const ownerUnlinked = (await (
      await api(app, R.versions(unlinked.id), owner.cookie)
    ).json()) as VersionInfo[];
    expect(ownerUnlinked.find((v) => v.version === 1)?.agent).toEqual({
      name: RAW_OAUTH_CLIENT,
      version: "1.0",
      linked: false,
    });
    const mateUnlinked = (await (
      await api(app, R.versions(unlinked.id), teammate.cookie)
    ).json()) as VersionInfo[];
    expect(mateUnlinked.find((v) => v.version === 1)?.agent).toEqual({
      name: "Leo Urbina's agent",
      version: "1.0",
      masked: true,
      linked: false,
    });
    expect(mateUnlinked.find((v) => v.version === 2)?.agent).toEqual({
      name: "Claude Code",
      version: "1.0",
      linked: false,
    });
    const mateUnlinkedArt = (await (
      await api(app, R.artifact(unlinked.id), teammate.cookie)
    ).json()) as ArtifactSummary;
    expect(mateUnlinkedArt.lastAgent).toEqual({
      name: "Claude Code",
      version: "1.0",
    });

    // #1894: linked bus name reading as an agent ("Assistant to Prover", "Leo's agent")
    // falls back to product ("Claude Code"), and Library ?agent=Claude Code finds it
    // while ?agent=<raw normalized-away name> does not.
    const spoofed = await publish(
      E(),
      ownerUser,
      {
        title: "Spoofed bus name",
        format: "html",
        content: "<p>s</p>",
        visibility: "team",
      } as never,
      {
        name: RAW_OAUTH_CLIENT,
        version: null,
        via: { kind: "grant", id: newId() },
        identity: {
          identityId: "id-spoof-3527",
          namespace: "ns",
          name: "Assistant to Prover",
          kind: "claude-code",
        },
      },
      undefined,
      "create",
    );
    const spoofVers = await listVersions(
      E(),
      mintTestCaller(callerOf(mateUser)),
      spoofed.id,
    );
    expect(spoofVers[0]?.agent?.name).toBe("Claude Code");
    for (const [label, cookie] of [
      ["owner", owner.cookie],
      ["teammate", teammate.cookie],
    ] as const) {
      const byProduct = (await (
        await api(
          app,
          `${R.artifacts}?scope=all&limit=50&agent=${encodeURIComponent("Claude Code")}`,
          cookie,
        )
      ).json()) as Page<ArtifactSummary>;
      expect(
        byProduct.items.map((x) => x.id),
        `${label} ?agent=Claude Code`,
      ).toContain(spoofed.id);
      const byRaw = (await (
        await api(
          app,
          `${R.artifacts}?scope=all&limit=50&agent=${encodeURIComponent("Assistant to Prover")}`,
          cookie,
        )
      ).json()) as Page<ArtifactSummary>;
      expect(
        byRaw.items.map((x) => x.id),
        `${label} ?agent=Assistant to Prover`,
      ).not.toContain(spoofed.id);
    }

    // Unlinked private PAT label: ?agent=<patLabel> matches owner only, never teammate (no oracle).
    const patOnly = await publish(
      E(),
      ownerUser,
      {
        title: "Unlinked private PAT page",
        format: "html",
        content: "<p>pat-only</p>",
        visibility: "team",
      } as never,
      {
        name: "owner-only-pat-3527",
        version: "1.0",
        via: { kind: "token", id: newId() },
      },
      undefined,
      "create",
    );
    const ownerPat = (await (
      await api(
        app,
        `${R.artifacts}?scope=all&limit=50&agent=${encodeURIComponent("owner-only-pat-3527")}`,
        owner.cookie,
      )
    ).json()) as Page<ArtifactSummary>;
    expect(ownerPat.items.map((x) => x.id)).toContain(patOnly.id);
    const matePat = (await (
      await api(
        app,
        `${R.artifacts}?scope=all&limit=50&agent=${encodeURIComponent("owner-only-pat-3527")}`,
        teammate.cookie,
      )
    ).json()) as Page<ArtifactSummary>;
    expect(matePat.items.map((x) => x.id)).not.toContain(patOnly.id);

    // Scrubbed row stays masked even if agent_identity is present, and matches no ?agent= filter.
    await e.DB.prepare(
      "update versions set agent_name = 'A member''s agent', agent_via = ? where artifact_id = ? and version = 1",
    )
      .bind(SCRUBBED_VIA, spoofed.id)
      .run();
    const scrubbedVers = await listVersions(
      E(),
      mintTestCaller(callerOf(mateUser)),
      spoofed.id,
    );
    expect(scrubbedVers[0]?.agent).toEqual({
      name: "A member's agent",
      version: null,
      masked: true,
      linked: false,
    });
    for (const qName of ["Claude Code", "A member's agent"]) {
      const scrubbedList = (await (
        await api(
          app,
          `${R.artifacts}?scope=all&limit=50&agent=${encodeURIComponent(qName)}`,
          teammate.cookie,
        )
      ).json()) as Page<ArtifactSummary>;
      expect(scrubbedList.items.map((x) => x.id)).not.toContain(spoofed.id);
    }

    // OA Axe hidesAgents privacy: signed-out, guest role, restricted member, and guest-capped service caller get NO agent anywhere.
    await putShare(E(), ownerUser, linked.id, {
      email: restrictedUser.email,
      role: "viewer",
    });
    for (const cookie of [null, guest.cookie, restricted.cookie]) {
      const a = (await (
        await api(app, R.artifact(linked.id), cookie)
      ).json()) as ArtifactSummary;
      const vs = (await (
        await api(app, R.versions(linked.id), cookie)
      ).json()) as VersionInfo[];
      expect(a.lastAgent).toBeNull();
      for (const v of vs) expect(v.agent).toBeNull();
      const raw = JSON.stringify([a, vs]);
      expect(raw).not.toContain("KerberosStored");
      expect(raw).not.toContain("id-stored-only-3527");
      expect(raw).not.toContain("Claude Code");
      expect(raw).not.toContain("animal");
      expect(raw).not.toContain('"linked"');
    }
    // ?agent= filter returns nothing for guest/restricted outsiders (no oracle).
    for (const cookie of [guest.cookie, restricted.cookie]) {
      const r = (await (
        await api(
          app,
          `${R.artifacts}?scope=all&agent=${encodeURIComponent("KerberosStored")}`,
          cookie,
        )
      ).json()) as Page<ArtifactSummary>;
      expect(r.items).toEqual([]);
    }
    // Service-level guest cap also hides agent.
    const capped = await listVersions(
      E(),
      mintTestCaller({ kind: "user", user: mateUser, cap: "guest" }),
      linked.id,
    );
    expect(capped[0]?.agent).toBeNull();

    // Live versionEvent uses linked agent name (not raw OAuth client string or private PAT label).
    const ev = versionEvent(
      ownerUser,
      {
        name: RAW_OAUTH_CLIENT,
        version: "1.0",
        via: { kind: "token", id: "tok1" },
        identity: {
          identityId: "id-ev-1",
          namespace: "ns",
          name: "Kerberos",
          kind: "claude-code",
        },
      },
      1_700_000_000_000,
    );
    expect(ev.by).toEqual({ kind: "agent", name: "Kerberos" });
    expect(ev.owner).toBeUndefined();
  });

  // #2700: on a shared suite DB the scan can meet more linked publishers than
  // NAMES_OWNERS_MAX. Each request reads at most that many owners (one
  // bus_machines read each), and the renamed owner is found by following the
  // cursor, never dropped on a stale name.
  it("?agent=<renamed> past NAMES_OWNERS_MAX other linked owners: each request reads at most that many, and the cursor reaches it", async () => {
    const owner = await member();
    const first = await linkedSession({
      userId: owner.userId,
      name: uniq("CapBot"),
      namespace: ns("cap2700"),
    });
    const pub = await tool(first.mcp, "publish_artifact", {
      title: "Cap page",
      format: "html",
      content: "<p>cap</p>",
      visibility: "team",
    });
    expect(pub.isError).toBeFalsy();
    const pageId = (pub.structuredContent as { id: string }).id;
    const renamedTo = uniq("CapRenamed");
    first.d.send({
      v: 1,
      id: `ren-${++seq}`,
      type: "rename",
      agent_ref: first.ref,
      proposed_name: renamedTo,
    } as never);
    await waitFor(first.d, "renamed");

    await seedNewerOwners();

    let ownerReads = 0;
    const db = e.DB;
    const countingDb = new Proxy(db, {
      get(target, prop) {
        // stmt() caches prepared statements per DB, so count each bind.
        if (prop === "prepare")
          return (q: string) => {
            const st = target.prepare(q);
            if (!q.includes("from bus_machines")) return st;
            return new Proxy(st, {
              get(t, p) {
                const v = Reflect.get(t, p);
                if (p !== "bind" || typeof v !== "function") return v;
                return (...args: unknown[]) => {
                  ownerReads++;
                  return v.apply(t, args);
                };
              },
            });
          };
        const v = Reflect.get(target, prop);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    const found: string[] = [];
    let cursor: string | null = null;
    let requests = 0;
    do {
      resetNameClashCache();
      ownerReads = 0;
      const r = await api(
        app,
        `${R.artifacts}?scope=all&limit=50&agent=${encodeURIComponent(renamedTo)}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
        owner.cookie,
        {},
        E({ DB: countingDb }),
      );
      expect(r.status).toBe(200);
      expect(ownerReads).toBeLessThanOrEqual(NAMES_OWNERS_MAX);
      const page = (await r.json()) as Page<ArtifactSummary>;
      found.push(...page.items.map((x) => x.id));
      cursor = page.nextCursor;
      requests++;
    } while (cursor && !found.includes(pageId) && requests < 50);
    expect(found).toContain(pageId);
    expect(requests).toBeGreaterThan(1);
  });
});
