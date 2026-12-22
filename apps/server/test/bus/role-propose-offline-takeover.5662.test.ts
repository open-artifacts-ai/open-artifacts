// #5662: allow bus_role_propose to propose user-confirmed takeover of a name
// held by an offline (queued) session of the same user, and stop describing
// offline machines as "while live".

import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { BUS_CAPS, newId } from "@oa/bus-protocol";
import {
  type BusNameReservation,
  type BusRole,
  type BusRoleProposal,
  type BusRoles,
  NOTICE_SENDER,
  R,
  roleCardText,
} from "@oa/shared";
import { describe, expect, it } from "vitest";
import { createApp } from "../../src/app.js";
import { createPat } from "../../src/auth/pat.js";
import { sessionCookieName, signSession } from "../../src/auth/session.js";
import { checkRole } from "../../src/bus/roles.js";
import { roleBinding } from "../../src/services/system-ask-bindings.js";
import { api, errOf } from "../helpers.js";
import { connect, E, type ToolResult, textOf, tool } from "../mcp-helpers.js";
import { confirmBrowser } from "./confirm-browser.js";
import {
  type Daemon,
  daemon,
  hubOf,
  machine,
  member,
  ns,
  seedNoticeArtifact,
  waitFor,
} from "./helpers.js";

const app = createApp();
const APP = "http://app.localhost";
const BASE = "/bus/roles/confirm";
const browser = confirmBrowser(app, APP, BASE);

let seq = 0;
const uniq = (t: string) => `${t}-${++seq}x${Date.now() % 1e8}`;

async function sessionCookie(userId: string) {
  const now = Date.now();
  const row = await env.DB.prepare(
    "select session_epoch e from users where id = ?",
  )
    .bind(userId)
    .first<{ e: number }>();
  const s = await signSession(env, userId, now, {
    provider: "access",
    epoch: row?.e ?? 0,
    authAt: now,
  });
  return `${sessionCookieName(env)}=${s}`;
}

async function connectMachine(
  userId: string,
  label: string,
  existingToken?: string,
) {
  const mach = existingToken
    ? { id: "", token: existingToken, userId }
    : await machine(label, userId);
  const d = await daemon(mach.token);
  d.send({
    v: 1,
    id: `h-${++seq}`,
    type: "hello",
    machine_label: label,
    client_version: "0.0.0",
    caps: [BUS_CAPS.roles, BUS_CAPS.rename, BUS_CAPS.follow],
  });
  await waitFor(d, "hello_ok");
  return { d, machineId: mach.id, token: mach.token };
}

async function openAgent(
  userId: string,
  d: Daemon,
  namespace: string,
  name: string,
  opts?: {
    ref?: string;
    global?: boolean;
    nameKind?: "default" | "chosen";
    nameChosen?: true;
  },
) {
  const ref = opts?.ref ?? `ref-${++seq}`;
  d.send({
    v: 1,
    id: `u-${++seq}`,
    type: "agent_up",
    agent_ref: ref,
    kind: "opencode",
    proposed_name: name,
    namespace,
    global: opts?.global ?? false,
    ...(opts?.nameKind ? { name_kind: opts.nameKind } : {}),
    ...(opts?.nameChosen ? { name_chosen: true as const } : {}),
  });
  const ok = await waitFor(d, "agent_ok");
  const snap = await (await hubOf(userId)).snapshot();
  const agent = snap.agents.find((a) => a.name === ok.bus_name);
  if (!agent) throw new Error(`agent ${ok.bus_name} not in snapshot`);
  return { ref, name: ok.bus_name, id: agent.id };
}

async function proposeMcp(
  pat: string,
  args: Record<string, unknown>,
  envOverride?: unknown,
): Promise<ToolResult> {
  const c = await connect(pat, { env: (envOverride ?? E()) as never });
  try {
    return await tool(c, "bus_role_propose", args);
  } finally {
    await c.close();
  }
}

type Proposed = { proposal: BusRoleProposal; confirmUrl: string };
const parseProposed = (r: ToolResult): Proposed & { secret: string } => {
  expect(r.isError, textOf(r)).toBeFalsy();
  const sc = r.structuredContent as Proposed;
  const m = /\/bus\/roles\/confirm#([A-Za-z0-9_-]{43})$/.exec(sc.confirmUrl);
  if (!m?.[1]) throw new Error(`no confirm link: ${sc.confirmUrl}`);
  return { ...sc, secret: m[1] };
};

const csrfOf = (html: string) => {
  const m = /name="csrf" value="([^"]+)"/.exec(html);
  if (!m?.[1]) throw new Error("missing csrf token in confirm page");
  return m[1];
};

async function confirmInBrowser(
  cookie: string,
  secret: string,
  decision: "confirm" | "reject" = "confirm",
  e: unknown = env,
) {
  const page = await browser.get(secret, { cookie }, e);
  expect(page.status).toBe(200);
  const html = await page.text();
  return {
    html,
    res: await browser.post(
      secret,
      { cookie },
      [
        ["csrf", csrfOf(html)],
        ["decision", decision],
      ],
      e,
    ),
  };
}

/** Closes `dA` and waits deterministically for `dB` in the same namespace to receive `roster_changed`. */
async function disconnectAndWait(dA: Daemon, dB: Daemon) {
  dA.close();
  await waitFor(dB, "roster_changed");
}

const rolesOf = async (uid: string): Promise<BusRole[]> =>
  (await hubOf(uid)).listRoles();

describe("offline (queued) named session role takeover & accurate state copy (#5662)", () => {
  it("distinguishes connected (live) vs disconnected (queued) machines in nameReservations and conflict copy", async () => {
    const base = await member();
    const cookie = await sessionCookie(base.userId);
    const pat = (await createPat(env, base.userId, "agent")).token;
    const namespace = ns("copy");

    const mac = await connectMachine(base.userId, "Leonardo's MacBook Pro");
    const ws = await connectMachine(base.userId, "Leo-Workstation");
    const runtime = await openAgent(base.userId, mac.d, namespace, "Runtime");
    const agy = await openAgent(base.userId, ws.d, namespace, "agy-5");

    // 1. While Machine A is connected: kind is "live" and copy says "while live".
    const liveLookup = (await (
      await api(app, `${R.busRoles}?reservedName=Runtime`, cookie)
    ).json()) as { reservations: BusNameReservation[] };
    expect(liveLookup.reservations).toMatchObject([
      {
        name: runtime.name,
        namespace,
        holder: "Runtime",
        machine: "Leonardo's MacBook Pro",
        kind: "live",
        expiresAt: null,
      },
    ]);

    const livePut = await api(app, R.busRoles, cookie, {
      method: "PUT",
      body: { namespace, name: "Runtime", agentId: agy.id },
    });
    expect(livePut.status).toBe(409);
    expect((await errOf(livePut)).message).toContain(
      "In use by Runtime on Leonardo's MacBook Pro while live.",
    );

    const livePropose = await proposeMcp(pat, {
      action: "set",
      namespace,
      name: "Runtime",
      agent: agy.name,
    });
    expect(livePropose.isError).toBe(true);
    expect(textOf(livePropose)).toContain(
      "In use by Runtime on Leonardo's MacBook Pro while live.",
    );

    // 2. Disconnect Machine A: session stays live=1 in SQLite but state is "queued".
    await disconnectAndWait(mac.d, ws.d);

    const offlineLookup = (await (
      await api(app, `${R.busRoles}?reservedName=Runtime`, cookie)
    ).json()) as { reservations: BusNameReservation[] };
    expect(offlineLookup.reservations).toMatchObject([
      {
        name: runtime.name,
        namespace,
        holder: "Runtime",
        machine: "Leonardo's MacBook Pro",
        kind: "queued",
        expiresAt: null,
      },
    ]);

    // Direct PUT still conflicts, and MUST NOT claim the offline machine is "while live".
    const offlinePut = await api(app, R.busRoles, cookie, {
      method: "PUT",
      body: { namespace, name: "Runtime", agentId: agy.id },
    });
    expect(offlinePut.status).toBe(409);
    const offlineMsg = (await errOf(offlinePut)).message;
    expect(offlineMsg).toContain(
      "Held by offline (queued) session Runtime on Leonardo's MacBook Pro.",
    );
    expect(offlineMsg).not.toContain("while live");

    ws.d.close();
  });

  it("proposes and atomically confirms takeover of an offline named session, flushes queued mentions, and keeps reconnect clean", async () => {
    const base = await member();
    const cookie = await sessionCookie(base.userId);
    const pat = (await createPat(env, base.userId, "agent")).token;
    const namespace = ns("takeover");

    const mac = await connectMachine(base.userId, "Leonardo's MacBook Pro");
    const ws = await connectMachine(base.userId, "Leo-Workstation");
    const runtime = await openAgent(base.userId, mac.d, namespace, "Runtime", {
      nameChosen: true,
    });
    const agy = await openAgent(base.userId, ws.d, namespace, "agy-5");

    // Machine A goes offline while Runtime remains queued.
    await disconnectAndWait(mac.d, ws.d);

    // Queue an unbound mention notice addressed to Runtime while Machine A is offline.
    const artifactId = `art_${newId().slice(0, 12)}`;
    await seedNoticeArtifact(artifactId, base.userId);
    const hub = await hubOf(base.userId);
    expect(
      await hub.deliverNotice({
        id: newId(),
        kind: "comment",
        from: NOTICE_SENDER,
        artifactId,
        version: 1,
        url: `https://app.test/a/${artifactId}`,
        to: { namespace, name: "Runtime" },
        text: "Leo mentioned @Runtime: please take over on workstation",
        coalesceKey: `mention:${artifactId}:c1`,
      }),
    ).toBe("held");

    // Machine B's agy-5 proposes claiming Runtime via MCP bus_role_propose.
    const r = await proposeMcp(pat, {
      action: "set",
      namespace,
      name: "Runtime",
      agent: agy.name,
    });
    const p = parseProposed(r);
    expect(p.proposal).toMatchObject({
      action: "set",
      namespace,
      name: "Runtime",
      roleId: null,
      agentId: agy.id,
      agentName: "agy-5",
      priorAgentId: runtime.id,
      priorHolderName: "Runtime",
      priorMachine: "Leonardo's MacBook Pro",
      status: "pending",
    });
    expect(textOf(r)).toContain(
      "displacing offline session Runtime on Leonardo's MacBook Pro",
    );
    expect(textOf(r)).toContain("Nothing has changed.");
    expect(textOf(r)).not.toContain("while live");

    // Verify roleBinding and roleCardText clearly disclose the offline session + machine.
    const ask = roleBinding(base.userId, p.proposal, p.proposal.createdAt);
    const askPayload = JSON.parse(ask.payloadJson) as { question: string };
    expect(askPayload.question).toContain("offline session Runtime");
    expect(askPayload.question).toContain("Leonardo's MacBook Pro");
    const cardSummary = roleCardText({
      proposalId: p.proposal.id,
      action: p.proposal.action,
      name: p.proposal.name,
      namespace: p.proposal.namespace,
      agentName: p.proposal.agentName,
      priorHolderName: p.proposal.priorHolderName,
      priorMachine: p.proposal.priorMachine,
      holder: { state: "away", since: null },
      expiresAt: p.proposal.expiresAt,
    });
    expect(cardSummary).toContain("offline session Runtime");
    expect(cardSummary).toContain("Leonardo's MacBook Pro");

    // Zero mutations before user confirmation!
    expect(await rolesOf(base.userId)).toEqual([]);
    const beforeSnap = await hub.snapshot();
    expect(beforeSnap.agents).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: runtime.id,
          name: "Runtime",
          state: "queued",
        }),
        expect.objectContaining({
          id: agy.id,
          name: "agy-5",
          state: "live",
        }),
      ]),
    );

    // Dashboard roles view enriches targetMachine, priorMachine, and awaySince.
    const listed = (await (
      await api(app, R.busRoles, cookie)
    ).json()) as BusRoles;
    expect(listed.proposals[0]).toMatchObject({
      id: p.proposal.id,
      action: "set",
      priorAgentId: runtime.id,
      priorHolderName: "Runtime",
      priorMachine: "Leonardo's MacBook Pro",
      targetMachine: "Leo-Workstation",
      awaySince: expect.any(String),
    });

    // User views and confirms in the browser.
    const { html, res } = await confirmInBrowser(cookie, p.secret, "confirm");
    expect(html).toContain(
      "Offline (queued) session Runtime on Leonardo&#39;s MacBook Pro (will be displaced)",
    );
    expect(html).toContain("agy-5");
    expect(html).not.toContain("while live");
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("Role updated");

    // Machine B receives the rename AND the queued mention notice!
    const renamed = await waitFor(ws.d, "renamed");
    expect(renamed).toMatchObject({
      agent_ref: agy.ref,
      bus_name: "Runtime",
    });
    const deliveredNotice = await waitFor(ws.d, "deliver");
    expect(deliveredNotice).toMatchObject({
      from_name: NOTICE_SENDER,
      to_ref: agy.ref,
      body: "Leo mentioned @Runtime: please take over on workstation",
    });

    // Role is created and points to agy-5; offline session was displaced to a minted personal route.
    expect(await rolesOf(base.userId)).toMatchObject([
      {
        namespace,
        name: "Runtime",
        agentId: agy.id,
        holderName: "Runtime",
        vacant: false,
      },
    ]);
    const afterSnap = await hub.snapshot();
    const displaced = afterSnap.agents.find((a) => a.id === runtime.id);
    const newHolder = afterSnap.agents.find((a) => a.id === agy.id);
    expect(displaced).toBeDefined();
    expect(displaced?.name).not.toBe("Runtime");
    expect(displaced?.unnamed).toBe(true);
    expect(newHolder).toMatchObject({
      id: agy.id,
      name: "Runtime",
      role: "Runtime",
      state: "live",
    });

    // Confirm link is single-use.
    expect((await browser.get(p.secret, { cookie }, env)).status).toBe(410);

    // Machine A later reconnects and replays its old local title "Runtime":
    // released_name keeps it on its displaced personal route without fighting Machine B!
    const macBack = await connectMachine(
      base.userId,
      "Leonardo's MacBook Pro",
      mac.token,
    );
    macBack.d.send({
      v: 1,
      id: `rejoin-${++seq}`,
      type: "agent_up",
      agent_ref: runtime.ref,
      kind: "opencode",
      proposed_name: "Runtime",
      name_chosen: true,
      namespace,
      global: false,
    });
    const rejoined = await waitFor(macBack.d, "agent_ok");
    expect(rejoined.bus_name).toBe(displaced?.name);
    expect(rejoined.bus_name).not.toBe("Runtime");
    expect(await rolesOf(base.userId)).toMatchObject([
      { namespace, name: "Runtime", agentId: agy.id, vacant: false },
    ]);

    macBack.d.close();
    ws.d.close();
  });

  it("leaves zero mutations when the user rejects an offline takeover proposal", async () => {
    const base = await member();
    const cookie = await sessionCookie(base.userId);
    const pat = (await createPat(env, base.userId, "agent")).token;
    const namespace = ns("reject");

    const mac = await connectMachine(base.userId, "MacBook Pro");
    const ws = await connectMachine(base.userId, "Workstation");
    const runtime = await openAgent(base.userId, mac.d, namespace, "Runtime");
    const agy = await openAgent(base.userId, ws.d, namespace, "agy-5");

    await disconnectAndWait(mac.d, ws.d);

    const p = parseProposed(
      await proposeMcp(pat, {
        action: "set",
        namespace,
        name: "Runtime",
        agent: agy.name,
      }),
    );

    const { res } = await confirmInBrowser(cookie, p.secret, "reject");
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("Change turned down");

    expect(await rolesOf(base.userId)).toEqual([]);
    const hub = await hubOf(base.userId);
    const snap = await hub.snapshot();
    expect(snap.agents).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: runtime.id,
          name: "Runtime",
          state: "queued",
        }),
        expect.objectContaining({
          id: agy.id,
          name: "agy-5",
          state: "live",
        }),
      ]),
    );
    const { proposals } = await hub.listRoleProposals();
    expect(proposals[0]).toMatchObject({
      id: p.proposal.id,
      status: "refused",
      reason: "rejected",
    });

    ws.d.close();
  });

  it("fails closed if the offline machine reconnects before the user confirms (no silent live steal)", async () => {
    const base = await member();
    const cookie = await sessionCookie(base.userId);
    const pat = (await createPat(env, base.userId, "agent")).token;
    const namespace = ns("race");

    const mac = await connectMachine(base.userId, "Leonardo's MacBook Pro");
    const ws = await connectMachine(base.userId, "Leo-Workstation");
    const runtime = await openAgent(base.userId, mac.d, namespace, "Runtime");
    const agy = await openAgent(base.userId, ws.d, namespace, "agy-5");

    await disconnectAndWait(mac.d, ws.d);

    const p = parseProposed(
      await proposeMcp(pat, {
        action: "set",
        namespace,
        name: "Runtime",
        agent: agy.name,
      }),
    );

    // Load the confirm page while Machine A is still offline (capture valid CSRF token).
    const viewBefore = await browser.get(p.secret, { cookie }, env);
    expect(viewBefore.status).toBe(200);
    const csrf = csrfOf(await viewBefore.text());

    // RACE: Machine A reconnects BEFORE the user submits Confirm!
    const macBack = await connectMachine(
      base.userId,
      "Leonardo's MacBook Pro",
      mac.token,
    );

    // Viewing now refuses with 409 and accurate "while live" copy.
    const viewAfter = await browser.get(p.secret, { cookie }, env);
    expect(viewAfter.status).toBe(409);
    expect(await viewAfter.text()).toContain(
      "In use by Runtime on Leonardo&#39;s MacBook Pro while live.",
    );

    // Submitting Confirm with the earlier CSRF also fails closed with 409.
    const postRes = await browser.post(
      p.secret,
      { cookie },
      [
        ["csrf", csrf],
        ["decision", "confirm"],
      ],
      env,
    );
    expect(postRes.status).toBe(409);
    expect(await postRes.text()).toContain(
      "In use by Runtime on Leonardo&#39;s MacBook Pro while live.",
    );

    // ZERO mutation: Machine A's reconnected Runtime kept its name, no role created.
    expect(await rolesOf(base.userId)).toEqual([]);
    const hub = await hubOf(base.userId);
    expect((await hub.snapshot()).agents).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: runtime.id,
          name: "Runtime",
          state: "live",
        }),
        expect.objectContaining({
          id: agy.id,
          name: "agy-5",
          state: "live",
        }),
      ]),
    );
    expect((await hub.listRoleProposals()).proposals[0]).toMatchObject({
      id: p.proposal.id,
      status: "refused",
      reason: "name_taken",
    });

    macBack.d.close();
    ws.d.close();
  });

  it("enforces same-user and same-org security boundaries and rejects non-displaceable reservations", async () => {
    const userA = await member();
    const userB = await member();
    const cookieA = await sessionCookie(userA.userId);
    const cookieB = await sessionCookie(userB.userId);
    const patA = (await createPat(env, userA.userId, "agent")).token;
    const patB = (await createPat(env, userB.userId, "agent")).token;
    const namespace = ns("sec");

    // User A: offline Runtime on MacBook, live agy-5 on Workstation.
    const macA = await connectMachine(userA.userId, "UserA MacBook");
    const wsA = await connectMachine(userA.userId, "UserA Workstation");
    const runtimeA = await openAgent(
      userA.userId,
      macA.d,
      namespace,
      "Runtime",
    );
    const agyA = await openAgent(userA.userId, wsA.d, namespace, "agy-5");
    await disconnectAndWait(macA.d, wsA.d);

    // User A proposes takeover.
    const pA = parseProposed(
      await proposeMcp(patA, {
        action: "set",
        namespace,
        name: "Runtime",
        agent: agyA.name,
      }),
    );

    // User B has their own connected machine: cannot view or confirm User A's proposal.
    const wsB = await connectMachine(userB.userId, "UserB Workstation");
    const agyB = await openAgent(userB.userId, wsB.d, namespace, "agy-b");
    expect(
      (await browser.get(pA.secret, { cookie: cookieB }, env)).status,
    ).toBe(404);
    expect(
      (
        await api(app, `${R.busRoles}/proposals/${pA.proposal.id}`, cookieB, {
          method: "POST",
          body: { decision: "confirm" },
        })
      ).status,
    ).toBe(404);

    // User B proposing Runtime only touches User B's isolated hub (never User A's offline session).
    const pB = parseProposed(
      await proposeMcp(patB, {
        action: "set",
        namespace,
        name: "Runtime",
        agent: agyB.name,
      }),
    );
    expect(pB.proposal.priorAgentId).toBeNull();
    // User A's offline Runtime is completely untouched.
    const hubA = await hubOf(userA.userId);
    expect((await hubA.snapshot()).agents).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: runtimeA.id,
          name: "Runtime",
          state: "queued",
        }),
      ]),
    );

    // Cross-org SQL boundary: checkRole in a different orgId cannot see or displace "owner"'s offline session.
    const crossOrgCheck = await runInDurableObject(hubA, (_hub, state) =>
      checkRole(
        state.storage.sql,
        "other-org",
        namespace,
        "Runtime",
        agyA.id,
        Date.now(),
        undefined,
        {
          isMachineOnline: () => false,
          allowOfflineTakeover: true,
        },
      ),
    );
    expect(crossOrgCheck).toEqual({ ok: false, reason: "agent_not_open" });

    // Non-displaceable: minted default name on an offline machine MUST stay name_taken.
    const macMinted = await connectMachine(userA.userId, "Minted Mac");
    const minted = await openAgent(userA.userId, macMinted.d, namespace, "pi", {
      nameKind: "default",
    });
    await disconnectAndWait(macMinted.d, wsA.d);
    const mintedAttempt = await proposeMcp(patA, {
      action: "set",
      namespace,
      name: minted.name,
      agent: agyA.name,
    });
    expect(mintedAttempt.isError).toBe(true);
    expect(textOf(mintedAttempt)).toContain("with no expiry");

    // Normal set proposal (created when name was free) MUST NOT silently displace
    // an offline session that appeared later before confirm.
    const freshName = uniq("late");
    const normalSet = parseProposed(
      await proposeMcp(patA, {
        action: "set",
        namespace,
        name: freshName,
        agent: agyA.name,
      }),
    );
    expect(normalSet.proposal.priorAgentId).toBeNull();
    const macLate = await connectMachine(userA.userId, "Late Mac");
    await openAgent(userA.userId, macLate.d, namespace, freshName);
    await disconnectAndWait(macLate.d, wsA.d);
    const lateView = await browser.get(
      normalSet.secret,
      { cookie: cookieA },
      env,
    );
    expect(lateView.status).toBe(409);
    const lateViewHtml = await lateView.text();
    expect(lateViewHtml).toContain(
      `Held by offline (queued) session ${freshName} on Late Mac.`,
    );
    expect(lateViewHtml).not.toContain("while live");

    // Non-displaceable: an offline global session holding a role in another namespace
    // MUST stay name_taken so we never yank a name off another namespace's role holder.
    const otherNs = ns("otherns");
    const macGlobal = await connectMachine(userA.userId, "Global Mac");
    const glob = await openAgent(
      userA.userId,
      macGlobal.d,
      otherNs,
      "GlobalLead",
      {
        global: true,
      },
    );
    expect(
      (
        await api(app, R.busRoles, cookieA, {
          method: "PUT",
          body: { namespace: otherNs, name: "GlobalRole", agentId: glob.id },
        })
      ).status,
    ).toBe(200);
    await waitFor(macGlobal.d, "renamed");
    await disconnectAndWait(macGlobal.d, wsA.d);
    const globAttempt = await proposeMcp(patA, {
      action: "set",
      namespace,
      name: "GlobalRole",
      agent: agyA.name,
    });
    expect(globAttempt.isError).toBe(true);
    expect(textOf(globAttempt)).toContain(
      "Held by offline (queued) session GlobalRole on Global Mac.",
    );
    expect(textOf(globAttempt)).not.toContain("while live");

    wsA.d.close();
    wsB.d.close();
  });

  it("works identically in hosted mode (HOSTED=1 with FEATURES=bus) via dashboard proposal confirm API", async () => {
    const hostedEnv = { ...env, HOSTED: "1", FEATURES: "bus" };
    const base = await member();
    const cookie = await sessionCookie(base.userId);
    const pat = (await createPat(env, base.userId, "agent")).token;
    const namespace = ns("hosted");

    const mac = await connectMachine(base.userId, "Laptop");
    const ws = await connectMachine(base.userId, "Desktop");
    const runtime = await openAgent(base.userId, mac.d, namespace, "Runtime");
    const agy = await openAgent(base.userId, ws.d, namespace, "agy-5");

    await disconnectAndWait(mac.d, ws.d);

    const p = parseProposed(
      await proposeMcp(
        pat,
        {
          action: "set",
          namespace,
          name: "Runtime",
          agent: agy.name,
        },
        hostedEnv,
      ),
    );
    expect(p.proposal).toMatchObject({
      action: "set",
      priorAgentId: runtime.id,
      priorHolderName: "Runtime",
      priorMachine: "Laptop",
    });

    // Confirm via dashboard card endpoint under HOSTED=1.
    const decide = await api(
      app,
      `${R.busRoles}/proposals/${p.proposal.id}`,
      cookie,
      { method: "POST", body: { decision: "confirm" } },
      hostedEnv,
    );
    expect(decide.status, await decide.clone().text()).toBe(200);
    expect(await decide.json()).toMatchObject({
      proposal: { id: p.proposal.id, status: "applied" },
      role: { namespace, name: "Runtime", agentId: agy.id, vacant: false },
    });

    const renamed = await waitFor(ws.d, "renamed");
    expect(renamed.bus_name).toBe("Runtime");

    ws.d.close();
  });
});
