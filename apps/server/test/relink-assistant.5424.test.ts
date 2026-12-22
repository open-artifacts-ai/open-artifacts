// #5424: link @Assistant to a page via PUT /linked-agent and default unlinked
// pages to @Assistant when agents.hosted_ai is enabled (both HOSTED=1 and
// self-hosted). Verifies fail-closed flag-off, explicit Unlink agent opt-out,
// live bus agent precedence, gone bus agent fallback, guest/outside ACLs,
// inbox project hygiene, and direct hosted-runtime comment invocation (zero
// BusHub calls, zero sleeps).
import { env } from "cloudflare:workers";
import {
  type ArtifactSummary,
  type CommentThread,
  HOSTED_AI_AGENT_KEY,
  HOSTED_AI_AGENT_NAME,
  HOSTED_AI_ATTRIBUTION_PRODUCT,
  HOSTED_AI_FLAG,
  HOSTED_AI_IDENTITY_ID,
  HOSTED_AI_IDENTITY_KIND,
  HOSTED_AI_IDENTITY_NAMESPACE,
  HOSTED_AI_SELF_HOSTED_ATTRIBUTION_PRODUCT,
  type Member,
  newId,
  R,
  RELINK_AGENT_FLAG,
} from "@oa/shared";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as dispatch from "../src/ai/dispatch.js";
import { createApp } from "../src/app.js";
import { createPat } from "../src/auth/pat.js";
import type { Env } from "../src/env.js";
import { mintRequestCaller } from "../src/page-reads/caller.js";
import { readProjectsForPages } from "../src/page-reads/inbox-search.js";
import { pagePublisher } from "../src/page-reads/page-publisher.js";
import type { AgentAttr } from "../src/services/agent-usage.js";
import { publish } from "../src/services/artifacts.js";
import { pageAgentFor } from "../src/services/comments.js";
import { putShare } from "../src/services/shares.js";
import { getUser } from "../src/services/users.js";
import { connectedMachine, FakeHubs } from "./comment-hub.js";
import { api, errOf, login } from "./helpers.js";

const app = createApp();
const tag = newId().slice(0, 6).toLowerCase();

const makeEnv = (opts: { hosted: boolean; aiOn: boolean }): Env => {
  const flags = [
    `${RELINK_AGENT_FLAG}=true`,
    `${HOSTED_AI_FLAG}=${opts.aiOn}`,
  ].join(",");
  return {
    ...(env as object),
    HOSTED: opts.hosted ? "1" : undefined,
    FEATURES: "bus",
    QUONFIG_SDK_KEY: undefined,
    QUONFIG_ENV: undefined,
    FLAG_OVERRIDES: flags,
  } as unknown as Env;
};

type Who = { cookie: string; userId: string; member: Member };

let owner: Who;
let reader: Who;
let guest: Who;
let outsider: Who;
let ownerPat: string;

beforeAll(async () => {
  const baseEnv = makeEnv({ hosted: true, aiOn: true });
  const mk = async (name: string, role: "member" | "guest" = "member") => {
    const email = `asst5424-${name}-${tag}@x.com`;
    const l = await login(email, role);
    const m = (await getUser(baseEnv, l.userId)) as Member;
    return { ...l, member: m };
  };
  owner = await mk("owner");
  reader = await mk("reader");
  guest = await mk("guest", "guest");
  outsider = await mk("outsider");
  await baseEnv.DB.prepare("update users set email = ? where id = ?")
    .bind(`asst5424-outsider-${tag}@outside.example`, outsider.userId)
    .run();
  outsider.member = (await getUser(baseEnv, outsider.userId)) as Member;
  await connectedMachine(baseEnv.DB, owner.userId);
  ownerPat = (await createPat(baseEnv, owner.userId, "agent-token")).token;
});

async function createPage(e: Env, title: string): Promise<string> {
  const r = await api(
    app,
    R.artifacts,
    owner.cookie,
    {
      method: "POST",
      body: {
        title,
        format: "markdown",
        content: `# ${title}`,
        visibility: "private",
      },
    },
    e,
  );
  expect(r.status, await r.clone().text()).toBe(201);
  return ((await r.json()) as { id: string }).id;
}

describe.each([
  {
    label: "hosted (HOSTED=1)",
    hosted: true,
    product: HOSTED_AI_ATTRIBUTION_PRODUCT,
  },
  {
    label: "self-hosted",
    hosted: false,
    product: HOSTED_AI_SELF_HOSTED_ATTRIBUTION_PRODUCT,
  },
])("#5424 $label", ({ hosted, product }) => {
  const ON = makeEnv({ hosted, aiOn: true });
  const OFF = makeEnv({ hosted, aiOn: false });
  const OUTSIDE_ON: Env = {
    ...ON,
    AUTH_DOMAINS: "x.com",
  };

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("rejects PUT /linked-agent with hosted:assistant when agents.hosted_ai is OFF", async () => {
    const id = await createPage(OFF, "flag-off-relink");
    const r = await api(
      app,
      R.artifactLinkedAgent(id),
      owner.cookie,
      { method: "PUT", body: { agentKey: HOSTED_AI_AGENT_KEY } },
      OFF,
    );
    expect(r.status).toBe(400);
    const err = await errOf(r);
    expect(err.code).toBe("bad_request");

    // Unlinked page stays pageAgent=undefined when flag is OFF.
    const g = await api(app, R.artifact(id), owner.cookie, {}, OFF);
    expect(g.status).toBe(200);
    const detail = (await g.json()) as ArtifactSummary;
    expect(detail.pageAgent).toBeUndefined();
    expect(detail.linkedAgent).toBeUndefined();
  });

  it("explicitly links @Assistant via PUT /linked-agent (204) without touching BusHub", async () => {
    const id = await createPage(ON, "explicit-link");
    const hub = new FakeHubs();
    const hubEnv: Env = { ...ON, BUS_HUB: hub.env().BUS_HUB };
    const r = await api(
      app,
      R.artifactLinkedAgent(id),
      owner.cookie,
      { method: "PUT", body: { agentKey: HOSTED_AI_AGENT_KEY } },
      hubEnv,
    );
    expect(r.status, await r.clone().text()).toBe(204);

    // Zero BusHub calls when reading detail or resolving pagePublisher.
    const beforeCalls = hub.asked.length;
    const g = await api(app, R.artifact(id), owner.cookie, {}, hubEnv);
    expect(g.status).toBe(200);
    const detail = (await g.json()) as ArtifactSummary;
    expect(detail.linkedAgent).toMatchObject({
      key: HOSTED_AI_AGENT_KEY,
      name: HOSTED_AI_AGENT_NAME,
      hosted: true,
      linked: true,
      me: true,
      product,
    });
    expect(detail.pageAgent).toMatchObject({
      key: HOSTED_AI_AGENT_KEY,
      name: HOSTED_AI_AGENT_NAME,
      hosted: true,
      linked: true,
      me: true,
      product,
    });
    expect(hub.asked.length).toBe(beforeCalls);

    // Stored identity is canonical hosted-ai identity.
    const row = await ON.DB.prepare(
      "select linked_agent_identity as identity, linked_agent_user_id as userId from artifacts where id = ?",
    )
      .bind(id)
      .first<{ identity: string | null; userId: string | null }>();
    expect(row?.userId).toBe(owner.userId);
    expect(JSON.parse(row?.identity ?? "{}")).toEqual({
      identityId: HOSTED_AI_IDENTITY_ID,
      namespace: HOSTED_AI_IDENTITY_NAMESPACE,
      name: HOSTED_AI_AGENT_NAME,
      kind: HOSTED_AI_IDENTITY_KIND,
    });

    // Linking @Assistant never hijacks inbox project labels to "hosted".
    const projects = await readProjectsForPages(
      ON,
      mintRequestCaller({ kind: "user", user: owner.member } as never) as never,
      [id],
    );
    expect(projects.has(id)).toBe(false);

    // Flipping agents.hosted_ai OFF fails closed for both linkedAgent and pageAgent.
    const gOff = await api(app, R.artifact(id), owner.cookie, {}, OFF);
    expect(gOff.status).toBe(200);
    const detailOff = (await gOff.json()) as ArtifactSummary;
    expect(detailOff.linkedAgent).toBeNull();
    expect(detailOff.pageAgent).toBeUndefined();
  });

  it("defaults human-created unlinked pages to @Assistant when agents.hosted_ai is ON", async () => {
    const id = await createPage(ON, "default-assistant");
    const hub = new FakeHubs();
    const hubEnv: Env = { ...ON, BUS_HUB: hub.env().BUS_HUB };
    const g = await api(app, R.artifact(id), owner.cookie, {}, hubEnv);
    expect(g.status).toBe(200);
    const detail = (await g.json()) as ArtifactSummary;
    expect(detail.pageAgent).toMatchObject({
      key: HOSTED_AI_AGENT_KEY,
      name: HOSTED_AI_AGENT_NAME,
      hosted: true,
      linked: true,
      me: true,
      product,
    });
    // Not an explicit override, so linkedAgent remains undefined.
    expect(detail.linkedAgent).toBeUndefined();
    expect(hub.asked).toHaveLength(0);
  });

  it("keeps explicit Unlink agent (agentKey: null) unlinked instead of falling back to @Assistant", async () => {
    const id = await createPage(ON, "explicit-unlink");
    const unlinkRes = await api(
      app,
      R.artifactLinkedAgent(id),
      owner.cookie,
      { method: "PUT", body: { agentKey: null } },
      ON,
    );
    expect(unlinkRes.status).toBe(204);

    const g = await api(app, R.artifact(id), owner.cookie, {}, ON);
    expect(g.status).toBe(200);
    const detail = (await g.json()) as ArtifactSummary;
    expect(detail.linkedAgent).toBeNull();
    expect(detail.pageAgent).toBeUndefined();

    // Explicit unlink also stops pagePublisher from defaulting to @Assistant.
    const pub = await pagePublisher(
      ON,
      { id, currentVersion: 1 },
      { kind: "user", id: owner.userId, typed: true },
    );
    expect(pub).toBeNull();

    // Relinking back to @Assistant restores both linkedAgent and pageAgent.
    const relinkRes = await api(
      app,
      R.artifactLinkedAgent(id),
      owner.cookie,
      { method: "PUT", body: { agentKey: HOSTED_AI_AGENT_KEY } },
      ON,
    );
    expect(relinkRes.status).toBe(204);
    const g2 = await api(app, R.artifact(id), owner.cookie, {}, ON);
    const detail2 = (await g2.json()) as ArtifactSummary;
    expect(detail2.linkedAgent?.key).toBe(HOSTED_AI_AGENT_KEY);
    expect(detail2.pageAgent?.key).toBe(HOSTED_AI_AGENT_KEY);
  });

  it("prefers a live bus publisher over default @Assistant, and falls back when the bus agent is gone", async () => {
    const liveIdn = `id-live-${tag}-${hosted ? "h" : "s"}`;
    const goneIdn = `id-gone-${tag}-${hosted ? "h" : "s"}`;
    const liveAttr: AgentAttr = {
      name: "Product",
      version: null,
      identity: {
        identityId: liveIdn,
        namespace: "ns-p",
        name: "Product",
        kind: "claude",
      },
    };
    const goneAttr: AgentAttr = {
      name: "OldDesign",
      version: null,
      identity: {
        identityId: goneIdn,
        namespace: "ns-d",
        name: "OldDesign",
        kind: "claude",
      },
    };

    const livePage = await publish(
      ON,
      owner.member,
      {
        title: "bus-live-page",
        format: "html",
        content: "<p>live</p>",
        visibility: "private",
      },
      liveAttr,
      undefined,
      "create",
    );
    const gonePage = await publish(
      ON,
      owner.member,
      {
        title: "bus-gone-page",
        format: "html",
        content: "<p>gone</p>",
        visibility: "private",
      },
      goneAttr,
      undefined,
      "create",
    );

    const hub = new FakeHubs();
    const hubEnv: Env = { ...ON, BUS_HUB: hub.env().BUS_HUB };
    hub.set({
      owner: owner.userId,
      identityId: liveIdn,
      namespace: "ns-p",
      name: "Product",
      state: "live",
    });

    const liveAgent = await pageAgentFor(
      hubEnv,
      { id: livePage.id, currentVersion: livePage.version },
      owner.userId,
    );
    expect(liveAgent?.name).toBe("Product");
    expect(liveAgent?.key).not.toBe(HOSTED_AI_AGENT_KEY);

    const goneAgent = await pageAgentFor(
      hubEnv,
      { id: gonePage.id, currentVersion: gonePage.version },
      owner.userId,
    );
    expect(goneAgent).toMatchObject({
      key: HOSTED_AI_AGENT_KEY,
      name: HOSTED_AI_AGENT_NAME,
      hosted: true,
      linked: true,
      product,
    });
  });

  it("never exposes or defaults @Assistant to guests, outside members, or unauthorized callers", async () => {
    const id = await createPage(OUTSIDE_ON, "acl-page");
    await putShare(OUTSIDE_ON, owner.member, id, {
      email: reader.member.email,
      role: "viewer",
    });
    await putShare(OUTSIDE_ON, owner.member, id, {
      email: guest.member.email,
      role: "viewer",
    });
    await putShare(OUTSIDE_ON, owner.member, id, {
      email: outsider.member.email,
      role: "viewer",
    });

    // Authorized non-owner member with access sees @Assistant when flag is ON.
    const rView = await api(app, R.artifact(id), reader.cookie, {}, OUTSIDE_ON);
    expect(rView.status).toBe(200);
    expect(((await rView.json()) as ArtifactSummary).pageAgent?.key).toBe(
      HOSTED_AI_AGENT_KEY,
    );

    // Non-editor cannot relink to @Assistant.
    const rPut = await api(
      app,
      R.artifactLinkedAgent(id),
      reader.cookie,
      { method: "PUT", body: { agentKey: HOSTED_AI_AGENT_KEY } },
      OUTSIDE_ON,
    );
    expect([403, 404]).toContain(rPut.status);

    // Even with an editor share, an outside member or guest fails closed with 400 on PUT hosted:assistant.
    const editId = await createPage(OUTSIDE_ON, "outside-editor-acl");
    await putShare(OUTSIDE_ON, owner.member, editId, {
      email: outsider.member.email,
      role: "editor",
    });
    await putShare(OUTSIDE_ON, owner.member, editId, {
      email: guest.member.email,
      role: "editor",
    });
    const oPut = await api(
      app,
      R.artifactLinkedAgent(editId),
      outsider.cookie,
      { method: "PUT", body: { agentKey: HOSTED_AI_AGENT_KEY } },
      OUTSIDE_ON,
    );
    expect(oPut.status).toBe(400);
    const gPut = await api(
      app,
      R.artifactLinkedAgent(editId),
      guest.cookie,
      { method: "PUT", body: { agentKey: HOSTED_AI_AGENT_KEY } },
      OUTSIDE_ON,
    );
    // Guests are blocked at the route layer (404 on hosted) or refused with 403 in relinkAgent.
    expect([403, 404]).toContain(gPut.status);
    // Guests also cannot unlink an artifact's linked agent on self-hosted.
    const gUnlink = await api(
      app,
      R.artifactLinkedAgent(editId),
      guest.cookie,
      { method: "PUT", body: { agentKey: null } },
      OUTSIDE_ON,
    );
    expect([403, 404]).toContain(gUnlink.status);

    // Guest and outside member never see @Assistant.
    const gView = await api(app, R.artifact(id), guest.cookie, {}, OUTSIDE_ON);
    expect(gView.status).toBe(200);
    expect(((await gView.json()) as ArtifactSummary).pageAgent).toBeUndefined();

    const oView = await api(
      app,
      R.artifact(id),
      outsider.cookie,
      {},
      OUTSIDE_ON,
    );
    expect(oView.status).toBe(200);
    expect(((await oView.json()) as ArtifactSummary).pageAgent).toBeUndefined();

    expect(
      await pagePublisher(
        OUTSIDE_ON,
        { id, currentVersion: 1 },
        { kind: "user", id: guest.userId, typed: true },
      ),
    ).toBeNull();
    expect(
      await pagePublisher(
        OUTSIDE_ON,
        { id, currentVersion: 1 },
        { kind: "user", id: outsider.userId, typed: true },
      ),
    ).toBeNull();
    expect(
      await pagePublisher(
        OUTSIDE_ON,
        { id, currentVersion: 1 },
        {
          kind: "user",
          id: owner.userId,
          agent: { name: "CLI", version: null },
        },
      ),
    ).toBeNull();
  });

  it("invokes @Assistant hosted runtime on new comments unless unticked, unlinked, flag-off, or posted via API token", async () => {
    const spy = vi
      .spyOn(dispatch, "scheduleHostedAiCommentReply")
      .mockImplementation(() => {});

    const id = await createPage(ON, "comment-trigger");
    const hub = new FakeHubs();
    const hubEnv: Env = { ...ON, BUS_HUB: hub.env().BUS_HUB };

    // 1. Default @Assistant page agent: plain comment notifies @Assistant directly (no BusHub).
    const r1 = await api(
      app,
      R.comments(id),
      owner.cookie,
      {
        method: "POST",
        body: { anchor: { kind: "note" }, body: "Summarize this page" },
      },
      hubEnv,
    );
    expect(r1.status, await r1.clone().text()).toBe(201);
    const t1 = (await r1.json()) as CommentThread;
    expect(t1.comments[0]?.mentions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          key: HOSTED_AI_AGENT_KEY,
          delivery: "delivered",
        }),
      ]),
    );
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        artifactId: id,
        threadId: t1.id,
        prompt: "Summarize this page",
      }),
    );
    expect(hub.asked).toHaveLength(0);

    // 2. Unticking Notify chip (notifyPageAgent: false) skips @Assistant.
    spy.mockClear();
    const r2 = await api(
      app,
      R.comments(id),
      owner.cookie,
      {
        method: "POST",
        body: {
          anchor: { kind: "note" },
          body: "Just a human note",
          notifyPageAgent: false,
        },
      },
      hubEnv,
    );
    expect(r2.status).toBe(201);
    const t2 = (await r2.json()) as CommentThread;
    expect(t2.comments[0]?.mentions ?? []).toHaveLength(0);
    expect(spy).not.toHaveBeenCalled();

    // 3. API token caller never auto-invokes @Assistant as page agent.
    const rToken = await app.request(
      `http://localhost${R.comments(id)}`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${ownerPat}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          anchor: { kind: "note" },
          body: "Automated note",
        }),
      },
      hubEnv,
    );
    expect(rToken.status, await rToken.clone().text()).toBe(201);
    const tToken = (await rToken.json()) as CommentThread;
    expect(tToken.comments[0]?.mentions ?? []).toHaveLength(0);
    expect(spy).not.toHaveBeenCalled();

    // 4. Flag OFF never invokes @Assistant.
    const rOff = await api(
      app,
      R.comments(id),
      owner.cookie,
      {
        method: "POST",
        body: { anchor: { kind: "note" }, body: "Flag off note" },
      },
      OFF,
    );
    expect(rOff.status).toBe(201);
    const tOff = (await rOff.json()) as CommentThread;
    expect(tOff.comments[0]?.mentions ?? []).toHaveLength(0);
    expect(spy).not.toHaveBeenCalled();

    // 5. Explicit Unlink agent never invokes @Assistant.
    await api(
      app,
      R.artifactLinkedAgent(id),
      owner.cookie,
      { method: "PUT", body: { agentKey: null } },
      ON,
    );
    const rUnlinked = await api(
      app,
      R.comments(id),
      owner.cookie,
      {
        method: "POST",
        body: { anchor: { kind: "note" }, body: "Unlinked note" },
      },
      hubEnv,
    );
    expect(rUnlinked.status).toBe(201);
    const tUnlinked = (await rUnlinked.json()) as CommentThread;
    expect(tUnlinked.comments[0]?.mentions ?? []).toHaveLength(0);
    expect(spy).not.toHaveBeenCalled();

    // 6. Explicit relink to @Assistant invokes @Assistant cleanly again.
    await api(
      app,
      R.artifactLinkedAgent(id),
      owner.cookie,
      { method: "PUT", body: { agentKey: HOSTED_AI_AGENT_KEY } },
      ON,
    );
    const rRelinked = await api(
      app,
      R.comments(id),
      owner.cookie,
      {
        method: "POST",
        body: { anchor: { kind: "note" }, body: "Relinked note" },
      },
      hubEnv,
    );
    expect(rRelinked.status).toBe(201);
    const tRelinked = (await rRelinked.json()) as CommentThread;
    expect(tRelinked.comments[0]?.mentions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          key: HOSTED_AI_AGENT_KEY,
          delivery: "delivered",
        }),
      ]),
    );
    expect(spy).toHaveBeenCalledTimes(1);
    expect(hub.asked).toHaveLength(0);

    // 7. notifyPageAgent: false suppresses body-text @Assistant wakeup when no explicit mention is sent.
    spy.mockClear();
    const rBodySuppressed = await api(
      app,
      R.comments(id),
      owner.cookie,
      {
        method: "POST",
        body: {
          anchor: { kind: "note" },
          body: "Hey @Assistant ignore this",
          notifyPageAgent: false,
        },
      },
      hubEnv,
    );
    expect(rBodySuppressed.status).toBe(201);
    const tBodySuppressed = (await rBodySuppressed.json()) as CommentThread;
    expect(tBodySuppressed.comments[0]?.mentions ?? []).toHaveLength(0);
    expect(spy).not.toHaveBeenCalled();

    // 8. Explicit mentions: [{ key: HOSTED_AI_AGENT_KEY }] still invokes @Assistant even with notifyPageAgent: false.
    const rExplicit = await api(
      app,
      R.comments(id),
      owner.cookie,
      {
        method: "POST",
        body: {
          anchor: { kind: "note" },
          body: "Hey @Assistant answer this",
          mentions: [{ key: HOSTED_AI_AGENT_KEY }],
          notifyPageAgent: false,
        },
      },
      hubEnv,
    );
    expect(rExplicit.status).toBe(201);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(hub.asked).toHaveLength(0);
  });
});
