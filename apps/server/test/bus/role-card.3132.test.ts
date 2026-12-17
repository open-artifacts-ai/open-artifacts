// #3132 slice 2b part 2: the handover card. A take-over request is a role
// proposal (bus_role_propose set by a session that does not hold the role).
// The member answers it with one click in their own browser session
// (POST R.busRoleProposal(id)), from For you or Agents > Roles; no token
// answers for them. The card stays open for a day while the one-time link
// works only 15 minutes. Real hub and daemon sockets; time is
// BusHub.setTestClock; waits are frames.
import { runInDurableObject } from "cloudflare:test";
import {
  BUS_ROLE_PROPOSAL_CARD_TTL_MS,
  BUS_ROLE_PROPOSAL_TTL_MS,
  type BusRole,
  type BusRoleProposal,
  type BusRoles,
  type Inbox,
  InboxFacetsResponseSchema,
  InboxSearchResponseSchema,
  type Me,
  R,
} from "@oa/shared";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../../src/app.js";
import { createPat } from "../../src/auth/pat.js";
import { BusHub } from "../../src/bus/hub.js";
import {
  DEFAULT_ROLE_BODY,
  pushPayload,
  ROLE_PUSH_PREFIX,
} from "../../src/services/push.js";
import { sha256Hex } from "../../src/util/crypto.js";
import { api, errOf } from "../helpers.js";
import { oauthToken } from "../mcp-helpers.js";
import {
  closing,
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
let seq = 0;
const uniq = (t: string) => `${t}${++seq}x${Date.now() % 1e8}`;
const base = () => Date.now() + 3_600_000 + ++seq * 1000;

const clocked = new Set<string>();
afterEach(async () => {
  for (const u of clocked)
    await runInDurableObject(await hubOf(u), (i: BusHub) =>
      BusHub.setTestClock(i, null),
    );
  clocked.clear();
});
const setClock = async (userId: string, ms: number) => {
  clocked.add(userId);
  await runInDurableObject(await hubOf(userId), (i: BusHub) =>
    BusHub.setTestClock(i, ms),
  );
};

/** A member with two open sessions in one namespace; the first holds the role "platform". */
async function setup() {
  const who = await member();
  const mach = await machine("Laptop", who.userId);
  const d = await daemon(mach.token);
  d.send({ ...hello("h"), caps: ["roles", "rename"] } as never);
  await waitFor(d, "hello_ok");
  const namespace = ns("card");
  const names: string[] = [];
  for (const [i, n] of [uniq("PlatL"), uniq("PlatW")].entries()) {
    d.send(up(`u${i}`, `ref${i}`, n, namespace));
    names.push((await waitFor(d, "agent_ok")).bus_name);
  }
  const hub = await hubOf(who.userId);
  const agents = (await hub.snapshot()).agents;
  const idOf = (name: string) => agents.find((a) => a.name === name)?.id ?? "";
  const put = await api(app, R.busRoles, who.cookie, {
    method: "PUT",
    body: { namespace, name: "platform", agentId: idOf(names[0] as string) },
  });
  expect(put.status).toBe(200);
  const secret = `s${uniq("x")}`;
  const propose = async (name = "platform", agent = names[1] as string) => {
    const r = await hub.proposeRole(
      { action: "set", namespace, name, agent, credential: null },
      await sha256Hex(secret + name + agent),
    );
    if (!r.ok) throw new Error(`propose refused: ${r.reason}`);
    return {
      proposal: r.proposal,
      hash: await sha256Hex(secret + name + agent),
    };
  };
  return {
    who,
    d,
    hub,
    namespace,
    names,
    idOf,
    propose,
    machineToken: mach.token,
  };
}

async function makeAway(s: Awaited<ReturnType<typeof setup>>) {
  // Away holder: since the hub's own away_since.
  const t = base();
  await runInDurableObject(s.hub, (_: BusHub, st) =>
    st.storage.sql.exec(
      "update agents set live = 0, away_since = ? where name = 'platform'",
      t,
    ),
  );
  return t;
}

const decide = (
  auth: string | null,
  id: string,
  decision: "confirm" | "reject" | "bogus" = "confirm",
) =>
  api(app, R.busRoleProposal(id), auth, {
    method: "POST",
    body: { decision },
  });
const rolesOf = async (cookie: string) =>
  ((await (await api(app, R.busRoles, cookie)).json()) as BusRoles).roles;
const inboxOf = async (cookie: string) =>
  (await (await api(app, R.meInbox, cookie)).json()) as Inbox;
const rows = async (userId: string) =>
  (
    await e.DB.prepare(
      "select action, detail from audit_events where target_id = ? and action like 'bus.role.%' order by at",
    )
      .bind(userId)
      .all<{ action: string; detail: string }>()
  ).results.map((r) => r.action);

describe("the handover card (#3132)", () => {
  it("uses the holder's socket and actual disconnect time in Inbox (#4904)", async () => {
    const s = await setup();
    const { proposal } = await s.propose();
    const search = async () => {
      const r = await api(
        app,
        `${R.inboxSearch}?scope=needs_you`,
        s.who.cookie,
      );
      return InboxSearchResponseSchema.parse(await r.json()).items[0];
    };
    expect(await search()).toMatchObject({
      id: `role:${proposal.id}`,
      agentState: "live",
      liveBucket: "live",
    });
    const at = base();
    await setClock(s.who.userId, at);
    await closing(s.hub, () => s.d.close());
    expect(await search()).toMatchObject({
      agentState: "away",
      awaySince: new Date(at).toISOString(),
      liveBucket: "live",
    });
    // No disconnect timestamp. A last-update time cannot substitute for one.
    await runInDurableObject(s.hub, (_, st) => {
      st.storage.sql.exec(
        "update agents set live = 0, away_since = null where name = 'platform'",
      );
    });
    expect(await search()).toMatchObject({
      agentState: null,
      liveBucket: "live",
    });
  });

  it("filters a pageless handover by its bus project and counts it once (#4600)", async () => {
    const s = await setup();
    try {
      const { proposal } = await s.propose();
      const query = new URLSearchParams({
        scope: "needs_you",
        q: `project:${s.namespace}`,
      });
      const result = await api(app, `${R.inboxSearch}?${query}`, s.who.cookie);
      expect(
        InboxSearchResponseSchema.parse(await result.json()).items,
      ).toMatchObject([
        {
          id: `role:${proposal.id}`,
          artifact: null,
          project: { namespace: s.namespace },
        },
      ]);
      const facets = await api(
        app,
        `${R.inboxFacets}?kind=project&scope=needs_you`,
        s.who.cookie,
      );
      expect(
        InboxFacetsResponseSchema.parse(await facets.json()).facets,
      ).toMatchObject([{ id: s.namespace, count: 1 }]);
    } finally {
      s.d.close();
    }
  });

  it("a take-over request is a Needs-you item with who asks, who holds it and its count; it goes once decided", async () => {
    const s = await setup();
    const { proposal } = await s.propose();
    expect(proposal.action).toBe("repoint");
    // Live holder.
    let box = await inboxOf(s.who.cookie);
    expect(box.counts.needsYou).toBe(1);
    expect(box.needsYou[0]?.role?.holder?.state).toBe("live");
    expect(
      ((await (await api(app, R.me, s.who.cookie)).json()) as Me).inbox
        ?.needsYou,
    ).toBe(1);
    const listed = (await (
      await api(app, R.busRoles, s.who.cookie)
    ).json()) as BusRoles;
    expect(listed.proposals.map((p) => p.id)).toContain(proposal.id);
    const ordinary = await s.propose("unheld");
    expect((await inboxOf(s.who.cookie)).counts.needsYou).toBe(2);
    expect(
      (await decide(s.who.cookie, ordinary.proposal.id, "reject")).status,
    ).toBe(200);
    const t = await makeAway(s);
    box = await inboxOf(s.who.cookie);
    const item = box.needsYou.find((i) => i.id === `role:${proposal.id}`);
    expect(item).toMatchObject({
      kind: "role",
      level: "needs_you",
      artifact: null,
      href: `/agents/roles?proposal=${proposal.id}`,
      role: {
        proposalId: proposal.id,
        action: "repoint",
        name: "platform",
        namespace: s.namespace,
        agentName: s.names[1],
        priorHolderName: "platform",
        holder: { state: "away", since: new Date(t).toISOString() },
        expiresAt: proposal.expiresAt,
      },
      text: expect.stringContaining(
        "A new session on the Laptop wants to take over platform from the Laptop session (away",
      ),
    });
    expect(box.counts.needsYou).toBe(1);
    expect(
      ((await (await api(app, R.me, s.who.cookie)).json()) as Me).inbox
        ?.needsYou,
    ).toBe(1);
    box = await inboxOf(s.who.cookie);
    expect(box.needsYou[0]?.role?.holder).toEqual({
      state: "away",
      since: new Date(t).toISOString(),
    });
    // Another member sees nothing of it.
    const other = await member();
    expect((await inboxOf(other.cookie)).needsYou).toEqual([]);

    expect((await decide(s.who.cookie, proposal.id, "reject")).status).toBe(
      200,
    );
    box = await inboxOf(s.who.cookie);
    expect(box.needsYou.filter((i) => i.kind === "role")).toEqual([]);
    expect(box.counts.needsYou).toBe(0);
    s.d.close();
  });

  it("no token answers for the member: a PAT, an OAuth grant or a machine token; guests and anonymous get nothing", async () => {
    const s = await setup();
    const { proposal } = await s.propose();
    const pat = (await createPat(e, s.who.userId, "agent")).token;
    const { accessToken } = await oauthToken("", "Agent", s.who);
    expect((await decide(pat, proposal.id)).status).toBe(404);
    // An OAuth grant or a machine token isn't a REST credential at all.
    for (const token of [accessToken, s.machineToken])
      expect((await decide(token, proposal.id)).status).toBe(401);
    expect((await decide(null, proposal.id)).status).toBe(401);
    const guest = await member("guest");
    expect((await decide(guest.cookie, proposal.id)).status).toBe(404);
    // Another member's browser finds no such proposal in their own hub.
    const other = await member();
    expect((await decide(other.cookie, proposal.id)).status).toBe(404);
    expect((await decide(s.who.cookie, "bad id!")).status).toBe(400);
    expect((await decide(s.who.cookie, proposal.id, "bogus")).status).toBe(400);
    const roles = await rolesOf(s.who.cookie);
    expect(roles[0]?.holderName).toBe("platform");
    s.d.close();
  });

  it("Yes moves the role to the asking session and audits confirmed and moved; it is single use", async () => {
    const s = await setup();
    const { proposal } = await s.propose();
    const r = await decide(s.who.cookie, proposal.id, "confirm");
    expect(r.status).toBe(200);
    const body = (await r.json()) as {
      proposal: BusRoleProposal;
      role: BusRole | null;
    };
    expect(body.proposal).toMatchObject({ id: proposal.id, status: "applied" });
    expect(body.role).toMatchObject({
      name: "platform",
      agentId: s.idOf(s.names[1] as string),
    });
    const roles = await rolesOf(s.who.cookie);
    expect(roles).toHaveLength(1);
    expect(roles[0]?.holderName).toBe("platform");
    expect(await rows(s.who.userId)).toEqual(
      expect.arrayContaining(["bus.role.confirmed", "bus.role.moved"]),
    );
    const again = await decide(s.who.cookie, proposal.id, "confirm");
    expect(again.status).toBe(409);
    expect((await errOf(again)).details).toEqual({ reason: "used" });
    s.d.close();
  });

  it("No refuses it, changes nothing and audits refused", async () => {
    const s = await setup();
    const { proposal } = await s.propose();
    await makeAway(s);
    const r = await decide(s.who.cookie, proposal.id, "reject");
    expect(r.status).toBe(200);
    expect(
      ((await r.json()) as { proposal: BusRoleProposal }).proposal,
    ).toMatchObject({
      status: "refused",
      reason: "rejected",
    });
    expect((await rolesOf(s.who.cookie))[0]?.holderName).toBe("platform");
    const a = await rows(s.who.userId);
    expect(a).toContain("bus.role.refused");
    expect(a).not.toContain("bus.role.moved");
    s.d.close();
  });

  it("if the role moved since it was asked, Yes refuses `changed` and moves nothing", async () => {
    const s = await setup();
    const { proposal } = await s.propose();
    // The member re-points the role themself first.
    await api(app, R.busRoles, s.who.cookie, {
      method: "PUT",
      body: {
        namespace: s.namespace,
        name: "platform",
        agentId: s.idOf(s.names[1] as string),
      },
    });
    const r = await decide(s.who.cookie, proposal.id);
    expect(r.status).toBe(409);
    expect((await errOf(r)).details).toEqual({ reason: "changed" });
    expect(await rows(s.who.userId)).toContain("bus.role.refused");
    s.d.close();
  });

  it("the link works 15 minutes; the card works a day", async () => {
    expect(BUS_ROLE_PROPOSAL_TTL_MS).toBe(15 * 60_000);
    expect(BUS_ROLE_PROPOSAL_CARD_TTL_MS).toBe(24 * 3_600_000);
    const s = await setup();
    const t0 = base();
    await setClock(s.who.userId, t0);
    const a = await s.propose();
    await makeAway(s);
    expect(
      Date.parse(a.proposal.expiresAt) - Date.parse(a.proposal.createdAt),
    ).toBe(BUS_ROLE_PROPOSAL_CARD_TTL_MS);
    // Just inside 15 minutes: the link still shows it.
    await setClock(s.who.userId, t0 + BUS_ROLE_PROPOSAL_TTL_MS - 1);
    expect((await s.hub.viewRoleProposal(a.hash)).ok).toBe(true);
    // Past 15 minutes: the link says expired (view and decide), nothing is decided, the card still shows and decides.
    await setClock(s.who.userId, t0 + BUS_ROLE_PROPOSAL_TTL_MS);
    expect(await s.hub.viewRoleProposal(a.hash)).toMatchObject({
      ok: false,
      reason: "expired",
    });
    expect(await s.hub.decideRoleProposal(a.hash, "confirm")).toMatchObject({
      ok: false,
      reason: "expired",
    });
    expect(
      (await inboxOf(s.who.cookie)).needsYou.some(
        (i) => i.id === `role:${a.proposal.id}`,
      ),
    ).toBe(true);
    const r = await decide(s.who.cookie, a.proposal.id);
    expect(r.status).toBe(200);
    expect((await rolesOf(s.who.cookie))[0]?.holderName).toBe("platform");

    // A second request, a day on: the card answers expired too, and leaves For you.
    s.d.send(up("u2", "ref2", uniq("PlatC"), s.namespace));
    const third = (await waitFor(s.d, "agent_ok")).bus_name;
    const b = await s.propose("unheld", third);
    await setClock(
      s.who.userId,
      t0 + BUS_ROLE_PROPOSAL_TTL_MS + BUS_ROLE_PROPOSAL_CARD_TTL_MS,
    );
    expect(
      (await inboxOf(s.who.cookie)).needsYou.filter((i) => i.kind === "role"),
    ).toEqual([]);
    const late = await decide(s.who.cookie, b.proposal.id);
    expect(late.status).toBe(409);
    expect((await errOf(late)).details).toEqual({ reason: "expired" });
    expect((await rolesOf(s.who.cookie))[0]?.holderName).toBe("platform");
    s.d.close();
  });

  it("queues one browser push only when previous holder is away, pointing at the pending card (#3314)", async () => {
    const s = await setup();
    const env = e;
    // Enroll a push device with a recent last_sent_at so the 10-minute bundle
    // holds the queued push row in push_pending for deterministic inspection.
    const now = Date.now();
    await env.DB.prepare(
      `insert into push_subscriptions (id, user_id, endpoint, p256dh, auth, created_at, last_sent_at)
       values (?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        uniq("sub"),
        s.who.userId,
        `https://fcm.googleapis.com/fcm/send/${uniq("ep")}`,
        "p256dh",
        "auth",
        now - 60_000,
        now,
      )
      .run();

    // Case 1: previous holder is LIVE -> handles directly, no browser push queued.
    const liveReq = await s.propose();
    const afterLive = await env.DB.prepare(
      "select key from push_pending where user_id = ?",
    )
      .bind(s.who.userId)
      .all<{ key: string }>();
    expect(afterLive.results).toEqual([]);
    await decide(s.who.cookie, liveReq.proposal.id, "reject");

    // Case 2: previous holder is AWAY -> takeover needs the member, queues one push.
    await makeAway(s);
    const awayRes = await s.hub.proposeRole(
      {
        action: "set",
        namespace: s.namespace,
        name: "platform",
        agent: s.names[1] as string,
        credential: null,
      },
      await sha256Hex(uniq("away_tok")),
    );
    if (!awayRes.ok)
      throw new Error(`unexpected propose failure: ${awayRes.reason}`);
    const awayReq = { proposal: awayRes.proposal };
    const pendingRows = await env.DB.prepare(
      "select key, kind, artifact_id, thread_id, asker_name, excerpt from push_pending where user_id = ?",
    )
      .bind(s.who.userId)
      .all<{
        key: string;
        kind: "ask" | "later" | "update";
        artifact_id: string;
        thread_id: string;
        asker_name: string;
        excerpt: string;
      }>();
    expect(pendingRows.results.map((r) => r.key)).toEqual([
      `${ROLE_PUSH_PREFIX}${awayReq.proposal.id}`,
    ]);
    const row = pendingRows.results[0];
    expect(row).toBeDefined();
    if (!row) throw new Error("missing pending push row");
    const generic = pushPayload([row], false, "Open Artifacts");
    expect(generic.body).toBe(DEFAULT_ROLE_BODY);
    expect(generic.href).toBe(
      `/agents/roles?proposal=${encodeURIComponent(awayReq.proposal.id)}`,
    );
    const detailed = pushPayload([row], true, "Open Artifacts");
    expect(detailed.body).toContain("platform");
    expect(detailed.href).toBe(generic.href);

    // Answering the proposal drops any queued push row.
    expect((await decide(s.who.cookie, awayReq.proposal.id)).status).toBe(200);
    const afterDecide = await env.DB.prepare(
      "select key from push_pending where user_id = ? and key = ?",
    )
      .bind(s.who.userId, `${ROLE_PUSH_PREFIX}${awayReq.proposal.id}`)
      .all<{ key: string }>();
    expect(afterDecide.results).toEqual([]);
    s.d.close();
  });

  it("reports open asks, mentions, and followed pages on both Inbox and Roles using move ownership rules (#3314)", async () => {
    const s = await setup();
    const env = e;
    const role = (await rolesOf(s.who.cookie))[0];
    if (!role) throw new Error("missing role");
    const heldFrom = Date.parse(role.setAt);

    // Create two live artifacts: one followed BEFORE holding the role (excluded),
    // one followed WHILE holding the role (included).
    const artBefore = uniq("art_pre_");
    const artDuring = uniq("art_dur_");
    for (const artId of [artBefore, artDuring]) {
      await env.DB.prepare(
        `insert into artifacts (id, owner_id, title, format, visibility, current_version, created_at, updated_at)
         values (?, ?, ?, 'html', 'private', 1, ?, ?)`,
      )
        .bind(artId, s.who.userId, artId, heldFrom - 5000, heldFrom - 5000)
        .run();
    }
    await env.DB.prepare(
      `insert into follows (user_id, artifact_id, namespace, agent_name, created_at)
       values (?, ?, ?, ?, ?), (?, ?, ?, ?, ?)`,
    )
      .bind(
        s.who.userId,
        artBefore,
        s.namespace,
        "platform",
        heldFrom - 10_000,
        s.who.userId,
        artDuring,
        s.namespace,
        "platform",
        heldFrom + 1_000,
      )
      .run();

    // Give the prior holder a verified bus identity so linked asks forward on handover.
    const priorIdentityId = "id_prior_holder";
    await runInDurableObject(s.hub, (i: BusHub) => {
      const sql = (i as unknown as { ctx: DurableObjectState }).ctx.storage.sql;
      sql.exec(
        "update agents set identity_id = ? where id = ?",
        priorIdentityId,
        role.agentId,
      );
    });

    // Four open asks:
    // - c_pre: prior holder's identity BEFORE heldFrom (excluded)
    // - c_dur: prior holder's identity AFTER heldFrom (included)
    // - c_unlinked: unlinked agent with display name "platform" AFTER heldFrom (excluded: askingAddress returns null)
    // - c_other_id: different identityId with display name "platform" AFTER heldFrom (excluded)
    const linkedAsker = JSON.stringify({
      kind: "user",
      ref: s.who.userId,
      agent: {
        name: "platform",
        via: null,
        identity: {
          identityId: priorIdentityId,
          name: "platform",
          kind: "claude",
        },
      },
    });
    const unlinkedAsker = JSON.stringify({
      kind: "user",
      ref: s.who.userId,
      agent: { name: "platform", via: null },
    });
    const otherIdentityAsker = JSON.stringify({
      kind: "user",
      ref: s.who.userId,
      agent: {
        name: "platform",
        via: null,
        identity: {
          identityId: "id_other_session",
          name: "platform",
          kind: "claude",
        },
      },
    });
    await env.DB.prepare(
      `insert into artifact_asks (artifact_id, thread_id, comment_id, addressee, open, answered, question, asker, asked_at, held)
       values (?, 't1', 'c_pre', ?, 1, 0, 'Pre?', ?, ?, 0),
              (?, 't2', 'c_dur', ?, 1, 0, 'During?', ?, ?, 0),
              (?, 't3', 'c_unlinked', ?, 1, 0, 'Unlinked?', ?, ?, 0),
              (?, 't4', 'c_other_id', ?, 1, 0, 'Other?', ?, ?, 0)`,
    )
      .bind(
        artBefore,
        s.who.userId,
        linkedAsker,
        new Date(heldFrom - 10_000).toISOString(),
        artDuring,
        s.who.userId,
        linkedAsker,
        new Date(heldFrom + 2_000).toISOString(),
        artDuring,
        s.who.userId,
        unlinkedAsker,
        new Date(heldFrom + 2_500).toISOString(),
        artDuring,
        s.who.userId,
        otherIdentityAsker,
        new Date(heldFrom + 3_000).toISOString(),
      )
      .run();

    // Queue two unexpired mention notices in BusHub:
    // - comment:m1 parked on the role id (to_identity NULL): transferable (included)
    // - comment:m_personal pinned to priorIdentityId: personal to prior holder (excluded)
    await runInDurableObject(s.hub, (i: BusHub) => {
      const sql = (i as unknown as { ctx: DurableObjectState }).ctx.storage.sql;
      sql.exec(
        `insert into notices (to_ns, to_lname, to_identity, ckey, id, text, not_before, expires_at, parked, ack, fold_n)
         values (?, ?, null, 'comment:m1', 'n1', 'mentioned', 0, ?, 0, ?, 0),
                (?, ?, ?, 'comment:m_personal', 'n2', 'personal mention', 0, ?, 0, ?, 0)`,
        s.namespace,
        `:${role.id}`,
        Date.now() + 600_000,
        JSON.stringify({
          a: artDuring,
          c: "c_m1",
          k: "mention",
          key: "agent:platform",
        }),
        s.namespace,
        "platform",
        priorIdentityId,
        Date.now() + 600_000,
        JSON.stringify({
          a: artDuring,
          c: "c_m2",
          k: "mention",
          key: "agent:platform",
        }),
      );
    });

    await makeAway(s);
    const req = await s.propose();

    // Check Inbox card.
    const inbox = await inboxOf(s.who.cookie);
    const inboxCard = inbox.needsYou.find(
      (i) => i.id === `role:${req.proposal.id}`,
    );
    expect(inboxCard?.role?.transfer).toEqual({
      asks: 1,
      mentions: 1,
      pages: 1,
    });

    // Check Roles card.
    const rolesRes = await api(app, R.busRoles, s.who.cookie);
    expect(rolesRes.status).toBe(200);
    const rolesBody = (await rolesRes.json()) as BusRoles;
    const roleProp = rolesBody.proposals.find((p) => p.id === req.proposal.id);
    expect(roleProp?.transfer).toEqual({
      asks: 1,
      mentions: 1,
      pages: 1,
    });
    s.d.close();
  });

  it("two pending takeovers of one away role: approving one closes the other across Inbox, Roles, and queued pushes (#3524)", async () => {
    const s = await setup();
    const env = e;
    // Open a third live session in the same namespace so two contenders can ask to take over.
    const thirdName = uniq("PlatThree");
    s.d.send(up("u2", "ref2", thirdName, s.namespace));
    const contender2 = (await waitFor(s.d, "agent_ok")).bus_name;
    const contender1 = s.names[1] as string;
    const snap = await s.hub.snapshot();
    const contender1Id =
      snap.agents.find((a) => a.name === contender1)?.id ?? "";
    expect(contender1Id).toBeTruthy();

    // Enroll a push device with recent last_sent_at so queued role pushes stay in push_pending.
    const now = Date.now();
    await env.DB.prepare(
      `insert into push_subscriptions (id, user_id, endpoint, p256dh, auth, created_at, last_sent_at)
       values (?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        uniq("sub"),
        s.who.userId,
        `https://fcm.googleapis.com/fcm/send/${uniq("ep")}`,
        "p256dh",
        "auth",
        now - 60_000,
        now,
      )
      .run();

    await makeAway(s);
    const p1 = (await s.propose("platform", contender1)).proposal;
    const p2 = (await s.propose("platform", contender2)).proposal;

    // Before approval: both takeovers show in Inbox, Roles, and push_pending.
    const beforeInbox = await inboxOf(s.who.cookie);
    expect(beforeInbox.needsYou.map((i) => i.id).sort()).toEqual(
      [`role:${p1.id}`, `role:${p2.id}`].sort(),
    );
    expect(beforeInbox.counts.needsYou).toBe(2);
    const beforeRoles = (await (
      await api(app, R.busRoles, s.who.cookie)
    ).json()) as BusRoles;
    expect(
      beforeRoles.proposals
        .filter((p) => p.status === "pending")
        .map((p) => p.id)
        .sort(),
    ).toEqual([p1.id, p2.id].sort());
    const beforePushes = await env.DB.prepare(
      "select key from push_pending where user_id = ? order by key",
    )
      .bind(s.who.userId)
      .all<{ key: string }>();
    expect(beforePushes.results.map((r) => r.key)).toEqual(
      [`${ROLE_PUSH_PREFIX}${p1.id}`, `${ROLE_PUSH_PREFIX}${p2.id}`].sort(),
    );

    // Approve p1 -> role moves to contender1 and p2 closes immediately.
    const approve = await decide(s.who.cookie, p1.id, "confirm");
    expect(approve.status).toBe(200);

    // Inbox, /me count, Roles pending proposals, and queued pushes must all have ZERO stale cards.
    const afterInbox = await inboxOf(s.who.cookie);
    expect(afterInbox.needsYou.filter((i) => i.kind === "role")).toEqual([]);
    expect(afterInbox.counts.needsYou).toBe(0);
    expect(
      ((await (await api(app, R.me, s.who.cookie)).json()) as Me).inbox
        ?.needsYou,
    ).toBe(0);
    const afterRoles = (await (
      await api(app, R.busRoles, s.who.cookie)
    ).json()) as BusRoles;
    expect(afterRoles.roles[0]?.agentId).toBe(contender1Id);
    expect(afterRoles.proposals.filter((p) => p.status === "pending")).toEqual(
      [],
    );
    expect(afterRoles.proposals.find((p) => p.id === p2.id)).toMatchObject({
      status: "refused",
      reason: "changed",
    });
    const afterPushes = await env.DB.prepare(
      "select key from push_pending where user_id = ?",
    )
      .bind(s.who.userId)
      .all<{ key: string }>();
    expect(afterPushes.results).toEqual([]);

    // A stale browser tab clicking Yes on p2 still gets 409 changed and moves nothing.
    const stale = await decide(s.who.cookie, p2.id, "confirm");
    expect(stale.status).toBe(409);
    expect((await errOf(stale)).details).toEqual({ reason: "changed" });
    expect((await rolesOf(s.who.cookie))[0]?.agentId).toBe(contender1Id);
    s.d.close();
  });

  it("moving or deleting a role directly closes pending takeovers and sweeps pre-existing stale rows (#3524)", async () => {
    const s = await setup();
    const thirdName = uniq("PlatDirect");
    s.d.send(up("u2", "ref2", thirdName, s.namespace));
    const contender2 = (await waitFor(s.d, "agent_ok")).bus_name;
    const snap = await s.hub.snapshot();
    const contender2Id =
      snap.agents.find((a) => a.name === contender2)?.id ?? "";
    expect(contender2Id).toBeTruthy();

    await makeAway(s);
    const p1 = (await s.propose("platform", s.names[1] as string)).proposal;
    expect((await inboxOf(s.who.cookie)).counts.needsYou).toBe(1);

    // Direct PUT /api/v1/bus/roles moves platform to contender2 -> p1 closes at once.
    const moved = await api(app, R.busRoles, s.who.cookie, {
      method: "PUT",
      body: { namespace: s.namespace, name: "platform", agentId: contender2Id },
    });
    expect(moved.status).toBe(200);
    expect((await inboxOf(s.who.cookie)).needsYou).toEqual([]);
    const afterPutRoles = (await (
      await api(app, R.busRoles, s.who.cookie)
    ).json()) as BusRoles;
    expect(
      afterPutRoles.proposals.filter((p) => p.status === "pending"),
    ).toEqual([]);

    // Now simulate a pre-existing stale pending row (e.g. from before deploy) where role holder already moved on.
    const roleId = afterPutRoles.roles[0]?.id ?? "";
    const staleId = uniq("stale_");
    await runInDurableObject(s.hub, (_: BusHub, st) => {
      st.storage.sql.exec(
        `insert into role_proposals (id, org_id, token_hash, action, namespace, name, lname, role_id, agent_id, agent_name, prior_agent_id, prior_holder_name, created_at, expires_at, status)
         values (?, 'owner', ?, 'repoint', ?, 'platform', 'platform', ?, ?, ?, ?, 'platform', ?, ?, 'pending')`,
        staleId,
        `hash_${staleId}`,
        s.namespace,
        roleId,
        s.idOf(s.names[1] as string),
        s.names[1] as string,
        s.idOf(s.names[0] as string),
        Date.now() - 60_000,
        Date.now() + 3_600_000,
      );
    });
    // Reading Inbox sweeps the stale row so no card ever names the old away holder.
    expect((await inboxOf(s.who.cookie)).needsYou).toEqual([]);
    const afterSweepRoles = (await (
      await api(app, R.busRoles, s.who.cookie)
    ).json()) as BusRoles;
    expect(
      afterSweepRoles.proposals.find((p) => p.id === staleId),
    ).toMatchObject({ status: "refused", reason: "changed" });

    // Direct DELETE /api/v1/bus/roles/:id closes pending proposals for that role too.
    await runInDurableObject(s.hub, (_: BusHub, st) =>
      st.storage.sql.exec(
        "update agents set live = 0, away_since = ? where id = ?",
        base(),
        contender2Id,
      ),
    );
    const p3Res = await s.hub.proposeRole(
      {
        action: "set",
        namespace: s.namespace,
        name: "platform",
        agent: s.names[1] as string,
        credential: null,
      },
      await sha256Hex(uniq("del_tok")),
    );
    if (!p3Res.ok) throw new Error(`propose refused: ${p3Res.reason}`);
    const p3 = p3Res.proposal;
    expect((await inboxOf(s.who.cookie)).counts.needsYou).toBe(1);
    const del = await api(app, R.busRole(roleId), s.who.cookie, {
      method: "DELETE",
    });
    expect(del.status).toBe(204);
    expect((await inboxOf(s.who.cookie)).needsYou).toEqual([]);
    const afterDelRoles = (await (
      await api(app, R.busRoles, s.who.cookie)
    ).json()) as BusRoles;
    expect(afterDelRoles.proposals.find((p) => p.id === p3.id)).toMatchObject({
      status: "refused",
      reason: "no_role",
    });
    s.d.close();
  });
});

describe("role system Asks (#4730)", () => {
  const on = { ...e, FLAG_OVERRIDES: "asks.system=true,inbox.search_v2=true" };
  it.each(["confirm", "reject"])(
    "keeps the existing Inbox card and one decision on %s",
    async (optionId) => {
      const s = await setup();
      const { proposal } = await s.propose();
      const cookie = s.who.cookie;
      const page = (await (
        await api(app, R.meInbox, cookie, {}, on)
      ).json()) as Inbox;
      const item = page.needsYou[0];
      expect(page.needsYou).toHaveLength(1);
      expect(item).toMatchObject({
        kind: "role",
        id: `role:${proposal.id}`,
        systemAsk: {
          id: `role_${proposal.id}`,
          kind: "bus_role_handover",
          artifactId: null,
        },
      });
      const card = item?.systemAsk;
      if (!item || !card) throw new Error("Missing role Ask");
      const search = await api(
        app,
        `${R.inboxSearch}?scope=needs_you`,
        cookie,
        {},
        on,
      );
      expect(
        InboxSearchResponseSchema.parse(await search.json()).items[0],
      ).toMatchObject({ id: item.id, systemAsk: card });
      const later = await api(
        app,
        R.meInboxLater(item.id),
        cookie,
        { method: "POST", body: { until: "hour" } },
        on,
      );
      expect(later.status, await later.clone().text()).toBe(200);
      expect(
        await (await api(app, R.meInbox, cookie, {}, on)).json(),
      ).toMatchObject({
        needsYou: [],
        later: [{ id: item.id }],
        counts: { needsYou: 0 },
      });
      if (optionId === "confirm") {
        const legacy = await api(
          app,
          R.busRoleProposal(proposal.id),
          cookie,
          { method: "POST", body: { decision: optionId } },
          on,
        );
        expect(legacy.status, await legacy.clone().text()).toBe(200);
        expect(await legacy.json()).toMatchObject({
          role: { agentId: s.idOf(s.names[1] as string) },
        });
      }
      const decide = () =>
        api(
          app,
          R.systemAskAnswer(card.id),
          cookie,
          { method: "POST", body: { optionId } },
          on,
        );
      const r = await decide();
      expect(r.status, await r.clone().text()).toBe(200);
      await e.DB.prepare(
        "update ask_effects set status='pending', result_json=null, decided_at=null where id=?",
      )
        .bind(card.id)
        .run();
      const recovered = await decide();
      expect(recovered.status, await recovered.clone().text()).toBe(200);
      expect(await recovered.json()).toMatchObject({
        result: { status: optionId === "confirm" ? "applied" : "refused" },
      });
      expect(await (await decide()).json()).toMatchObject({
        result: { status: optionId === "confirm" ? "applied" : "refused" },
      });
      expect(
        (await rows(s.who.userId)).filter(
          (a) => a === "bus.role.confirmed" || a === "bus.role.refused",
        ),
      ).toHaveLength(1);
      expect(
        await (await api(app, R.meInbox, cookie, {}, on)).json(),
      ).toMatchObject({ needsYou: [], later: [] });
      s.d.close();
    },
  );
});
