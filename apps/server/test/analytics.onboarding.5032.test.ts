import {
  createExecutionContext,
  waitOnExecutionContext,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import {
  ANALYTICS_ONBOARDING_FLAG,
  DEFAULT_RUNTIME_FLAGS,
  MEMORY_MCP_PATH,
  newId,
  type OnboardingEvent,
  R,
} from "@oa/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { app } from "../src/app.js";
import { createPat } from "../src/auth/pat.js";
import type { Env } from "../src/env.js";
import { noteMcpConnection } from "../src/mcp/analytics.js";
import {
  desktopConnections,
  observeDesktopSetup,
} from "../src/mcp/desktop-connection.js";
import {
  backfillActivation,
  backfillFirstComment,
  memberDistinctId,
  memberFirstKey,
  noteMemberFirst,
  resetAnalyticsMemo,
} from "../src/services/analytics.js";
import { publish } from "../src/services/artifacts.js";
import { addReply } from "../src/services/comments.js";
import { follow } from "../src/services/follows.js";
import {
  commentedKey,
  commentedValue,
  FIRST_COMMENT_SCAN_DONE_KEY,
} from "../src/services/onboarding-firsts.js";
import { getUser } from "../src/services/users.js";
import { sha256Hex } from "../src/util/crypto.js";
import { connectedMachine, FakeHubs } from "./comment-hub.js";
import { api, deferred, login } from "./helpers.js";
import {
  callWorker,
  close,
  connect,
  limiter,
  MEMORY_URL,
  memoryToken,
  oauthToken,
  pkce,
  tool,
} from "./mcp-helpers.js";

const hosted = (over: Partial<Env> = {}) =>
  ({
    ...env,
    HOSTED: "1",
    INSTALL_ID: "inst-5032",
    POSTHOG_KEY: "phc_test",
    FLAG_OVERRIDES:
      "analytics.onboarding=true,memory.enabled=true,desktop.app=true",
    RL_ANON: limiter().RL_ANON,
    ...over,
  }) as Env;
const fetchSpy = vi.fn();
const captures = () =>
  fetchSpy.mock.calls.map(([url, init]) => {
    expect(String(url)).toMatch(
      /^https:\/\/(us|eu)\.i\.posthog\.com\/capture\/$/,
    );
    return JSON.parse(init.body as string);
  });
const events = () => captures().map((body) => body.event);
const member = async (role: "member" | "guest" = "member") => {
  const email = `private-${newId().toLowerCase()}@example.com`;
  return { email, ...(await login(email, role)) };
};
const post = (e: Env, auth: string | null, body: unknown) =>
  api(app, R.onboardingEvents, auth, { method: "POST", body }, e);
const saved = { event: "onboarding_example_saved", surface: "web" } as const;
const connector = {
  client: "claude_code",
  retried: true,
  os: "windows",
} as const;
const steps: OnboardingEvent[] = [
  {
    event: "onboarding_step_viewed",
    stage: "first_artifact",
    surface: "mobile",
  },
  {
    event: "onboarding_desktop_download_clicked",
    os: "macos_arm64",
    surface: "web",
  },
  { event: "onboarding_connector_attempted", ...connector },
  { event: "onboarding_connector_succeeded", ...connector },
  {
    event: "onboarding_connector_failed",
    ...connector,
    failure_stage: "memory_timeout",
  },
  {
    event: "onboarding_demo_interacted",
    demo: "calculator",
    surface: "desktop",
  },
  {
    event: "onboarding_prompt_copied",
    source: "connections",
    surface: "desktop",
  },
  saved,
  { event: "onboarding_first_comment_nudge_clicked", surface: "web" },
];

beforeEach(() => {
  resetAnalyticsMemo();
  fetchSpy.mockReset().mockImplementation(async () => new Response("{}"));
  vi.stubGlobal("fetch", fetchSpy);
});
afterEach(() => vi.unstubAllGlobals());

async function expectMember(userId: string, e: Env) {
  const distinct = await memberDistinctId(e, userId);
  expect(distinct).toMatch(/^[a-f0-9]{32}$/);
  for (const body of captures()) {
    expect(body.distinct_id).toBe(distinct);
    expect(body.properties.$geoip_disable).toBe(true);
    expect(JSON.stringify(body)).not.toContain(userId);
  }
}

describe("authenticated onboarding events (#5032)", () => {
  it("forwards every allowed shape and repeats to the US host with only anonymous server context", async () => {
    const { cookie, userId } = await member();
    const e = hosted();
    const all = [...steps, saved];
    for (const step of all)
      expect((await post(e, cookie, step)).status).toBe(204);
    expect(captures()).toEqual(
      all.map(({ event, ...properties }) => ({
        api_key: "phc_test",
        event,
        distinct_id: expect.any(String),
        properties: {
          ...properties,
          instance_id: "inst-5032",
          $groups: { instance: "inst-5032" },
          $geoip_disable: true,
          plan: null,
          time: expect.any(String),
        },
      })),
    );
    expect(
      fetchSpy.mock.calls.every(
        ([url]) => url === "https://us.i.posthog.com/capture/",
      ),
    ).toBe(true);
    await expectMember(userId, e);
  });

  it("uses the configured EU host and a Desktop PAT without counting the POST as an agent", async () => {
    const { userId } = await member();
    const { token } = await createPat(env, userId, "Secret name");
    const e = hosted({ POSTHOG_HOST: " https://eu.i.posthog.com/// " });
    expect((await post(e, token, steps[2])).status).toBe(204);
    expect(events()).toEqual(["onboarding_connector_attempted"]);
    expect(fetchSpy.mock.calls[0]?.[0]).toBe(
      "https://eu.i.posthog.com/capture/",
    );
    await expectMember(userId, e);
  });

  it("rejects unknown events, server claims, forged properties, free text, invalid shapes and oversize bodies", async () => {
    const { cookie, email } = await member();
    const e = hosted();
    for (const body of [
      {},
      null,
      [],
      "free text",
      { ...saved, event: "other" },
      { event: "onboarding_completed" },
      { ...saved, distinct_id: email },
      { ...saved, title: email },
      { ...saved, $set: { email } },
      { ...saved, properties: { body: email } },
      { ...saved, surface: email },
      { ...steps[0], stage: "https://private.example/" },
      { ...steps[1], surface: "desktop" },
      { ...steps[2], client: "/home/alice" },
      { ...steps[2], os: "unknown" },
      { ...steps[2], retried: "true" },
      { ...steps[3], failure_stage: "other" },
      { ...steps[4], failure_stage: "network failed" },
      { ...steps[5], demo: "private" },
      { ...steps[6], prompt: email },
      { ...steps[6], source: "my custom text" },
      { ...steps[8], comment: "private" },
    ])
      expect((await post(e, cookie, body)).status).toBe(400);
    expect(
      (await post(e, cookie, { ...saved, body: "x".repeat(1024) })).status,
    ).toBe(413);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("denies anonymous callers, guests, read-only credentials and cookie writes without CSRF", async () => {
    const u = await member();
    const guest = await member("guest");
    const ro = await createPat(env, u.userId, "read-only", "read");
    const e = hosted();
    expect((await post(e, null, saved)).status).toBe(401);
    expect((await post(e, guest.cookie, saved)).status).toBe(403);
    expect((await post(e, ro.token, saved)).status).toBe(403);
    expect(
      (
        await api(
          app,
          R.onboardingEvents,
          u.cookie,
          {
            method: "POST",
            headers: { "x-oa-request": "" },
            body: saved,
          },
          e,
        )
      ).status,
    ).toBe(403);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("limits the whole funnel per member before parsing and drops work without a limiter", async () => {
    const u = await member();
    const v = await member();
    const { RL_ANON, counts } = limiter(2);
    const e = hosted({ RL_ANON });
    expect((await post(e, u.cookie, {})).status).toBe(400);
    expect((await post(e, u.cookie, saved)).status).toBe(204);
    const refused = await post(e, u.cookie, steps[4]);
    expect(refused.status).toBe(429);
    expect(refused.headers.get("retry-after")).toBe("60");
    expect((await post(e, v.cookie, saved)).status).toBe(204);
    expect(counts.get(`onboarding-events:u:${u.userId}`)).toBe(3);
    expect(
      (await post(hosted({ RL_ANON: undefined }), u.cookie, saved)).status,
    ).toBe(204);
    expect(events()).toEqual([saved.event, saved.event]);
  });

  it("disables clients and no-ops before decoding, metering or claiming on an unconfigured install", async () => {
    const { cookie, userId } = await member();
    const { RL_ANON, counts } = limiter(0);
    for (const over of [
      { HOSTED: undefined },
      { HOSTED: "0" },
      { POSTHOG_KEY: undefined },
      { POSTHOG_KEY: " " },
      { INSTALL_ID: "  " },
    ]) {
      const e = hosted({ RL_ANON, ...over });
      expect((await post(e, cookie, {})).status).toBe(204);
      const me = await api(app, R.me, cookie, {}, e);
      expect(me.status).toBe(200);
      expect(
        (await me.json<{ flags: Record<string, boolean> }>()).flags[
          ANALYTICS_ONBOARDING_FLAG
        ],
      ).toBe(false);
      const ctx = createExecutionContext();
      await noteMemberFirst(e, userId, "first_memory_saved", ctx);
      await waitOnExecutionContext(ctx);
    }
    expect(counts.size).toBe(0);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(
      await env.DB.prepare("select value from settings where key=?")
        .bind(memberFirstKey("first_memory_saved", userId))
        .first(),
    ).toBeNull();
  });

  it("keeps the new route and milestones off by default, preserves legacy events, and permits later activation", async () => {
    const { cookie, userId } = await member();
    const off = hosted({ FLAG_OVERRIDES: "" });
    const ctx = createExecutionContext();
    expect((await post(off, cookie, saved)).status).toBe(404);
    await noteMemberFirst(
      off,
      userId,
      { event: "agent_connected", via: "token", clientKind: "codex" },
      ctx,
    );
    await noteMemberFirst(off, userId, "first_memory_saved", ctx);
    await waitOnExecutionContext(ctx);
    expect(events()).toEqual(["agent_connected"]);
    expect(captures()[0].properties).not.toHaveProperty("via");
    const e = hosted();
    const me = await api(app, R.me, cookie, {}, e);
    expect(
      (await me.json<{ flags: Record<string, boolean> }>()).flags[
        ANALYTICS_ONBOARDING_FLAG
      ],
    ).toBe(true);
    const again = createExecutionContext();
    await noteMemberFirst(e, userId, "first_memory_saved", again);
    await waitOnExecutionContext(again);
    expect(events()).toEqual(["agent_connected", "first_memory_saved"]);
  });

  it("returns before PostHog responds, and absorbs network and HTTP failures", async () => {
    const { cookie } = await member();
    const e = hosted();
    const slow = deferred<Response>();
    fetchSpy.mockReturnValueOnce(slow.promise);
    const ctx = createExecutionContext();
    const req = new Request(`http://app.localhost${R.onboardingEvents}`, {
      method: "POST",
      headers: {
        cookie,
        "x-oa-request": "1",
        "content-type": "application/json",
      },
      body: JSON.stringify(saved),
    });
    const res = await app.fetch(req, e, ctx);
    expect(res.status).toBe(204);
    slow.resolve(new Response(null, { status: 503 }));
    await waitOnExecutionContext(ctx);
    fetchSpy.mockRejectedValueOnce(new Error("private diagnostic"));
    expect((await post(e, cookie, saved)).status).toBe(204);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });
});

const set = (key: string, value: string) =>
  env.DB.prepare("insert or replace into settings (key,value) values (?,?)")
    .bind(key, value)
    .run();
async function exchange(
  e: Env,
  userId: string,
  os: string,
  client = "desktop",
  badVerifier = false,
) {
  const { challenge, verifier } = await pkce();
  const code = newId() + newId();
  const redirect = "http://127.0.0.1:5321/auth/callback";
  const now = Date.now();
  await env.DB.prepare(`insert into desktop_auth_codes
    (token_hash, kind, user_id, redirect_uri, code_challenge, state, created_at, expires_at, client)
    values (?, 'code', ?, ?, ?, ?, ?, ?, ?)`)
    .bind(
      await sha256Hex(code),
      userId,
      redirect,
      challenge,
      newId(),
      now,
      now + 60_000,
      client,
    )
    .run();
  return callWorker(
    new Request("https://app.localhost/auth/desktop/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        code_verifier: badVerifier ? `${verifier}X` : verifier,
        redirect_uri: redirect,
        os,
      }).toString(),
    }),
    e,
  );
}

describe("server-owned onboarding milestones (#5032)", () => {
  it("counts a successful desktop exchange once, never a failed exchange, iOS, or an account read", async () => {
    const { userId } = await member();
    const e = hosted();
    expect((await exchange(e, userId, "linux", "desktop", true)).status).toBe(
      400,
    );
    expect((await exchange(e, userId, "linux", "ios")).status).toBe(200);
    expect(events()).toEqual([]);
    const res = await exchange(e, userId, "windows");
    expect(res.status).toBe(200);
    const { session_token } = await res.json<{ session_token: string }>();
    expect((await api(app, R.me, session_token, {}, e)).status).toBe(200);
    resetAnalyticsMemo();
    expect((await exchange(e, userId, "macos")).status).toBe(200);
    expect(events()).toEqual(["desktop_signed_in"]);
    expect(captures()[0].properties.os).toBe("windows");
    await expectMember(userId, e);
    const v = await member();
    expect((await exchange(e, v.userId, v.email)).status).toBe(200);
    expect(captures()[1].properties.os).toBe("unknown");
    expect(JSON.stringify(captures())).not.toContain(v.email);
  });

  it("counts only a matching Desktop app handshake, never the setup probe", async () => {
    const { userId } = await member();
    const e = hosted();
    const { id } = await createPat(e, userId, "private");
    const start = {
      client: "claude-code",
      attempt: crypto.randomUUID(),
    } as const;
    const origin = "https://app.localhost";
    await desktopConnections(e, id, userId, origin, { start });
    const handshake = async (name: string) => {
      const ctx = createExecutionContext();
      await observeDesktopSetup(
        e,
        new Request(`${origin}/mcp?oa_setup=${start.attempt}`, {
          method: "POST",
          body: JSON.stringify({
            id: 1,
            method: "initialize",
            params: { clientInfo: { name } },
          }),
        }),
        { user: userId, ctx },
        async () =>
          Response.json({ id: 1, result: { serverInfo: { name: "OA" } } }),
      );
      await waitOnExecutionContext(ctx);
    };
    await handshake("open-artifacts-desktop-probe");
    expect(events()).toEqual([]);
    await handshake("claude-code");
    await handshake("claude-code");
    expect(events()).toEqual(["agent_connected"]);
    expect(captures()[0].properties).toMatchObject({
      via: "desktop",
      client_kind: "claude_code",
    });
    await expectMember(userId, e);
  });

  it("keeps a token's Memory connection and sealed saves separate from agent and artifact milestones", async () => {
    const { userId, email } = await member();
    const e = hosted();
    const { token } = await createPat(e, userId, "private name");
    const memory = await connect(token, { url: MEMORY_URL, env: e });
    try {
      expect(events()).toEqual(["memory_connected"]);
      expect(captures()[0].properties.via).toBe("token");
      expect((await tool(memory, "save_memory", {})).isError).toBe(true);
      expect(events()).toEqual(["memory_connected"]);
      for (const title of ["Private file path", "Sensitive summary"]) {
        const saved = await tool(memory, "save_memory", {
          title,
          summary: "classified",
          body: email,
          confirmNew: true,
        });
        expect(saved.isError).not.toBe(true);
        resetAnalyticsMemo();
      }
    } finally {
      await close(memory);
    }
    expect(events()).toEqual(["memory_connected", "first_memory_saved"]);
    expect(JSON.stringify(captures())).not.toMatch(
      /sensitive|classified|private/i,
    );
    await expectMember(userId, e);
    await backfillActivation(e);
    const id = await memberDistinctId(e, userId);
    expect(
      captures()
        .filter((b) => b.distinct_id === id)
        .map((b) => b.event),
    ).not.toContain("agent_connected");
    expect(
      captures()
        .filter((b) => b.distinct_id === id)
        .map((b) => b.event),
    ).not.toContain("first_page_published");
    fetchSpy.mockClear();
    const client = await connect(token, {
      env: e,
      clientInfo: { name: "codex", version: "private-version" },
    });
    await close(client);
    expect(events()).toEqual(["agent_connected"]);
    expect(captures()[0].properties).toMatchObject({
      via: "token",
      client_kind: "codex",
    });
    await expectMember(userId, e);
  });

  it.each([
    ["VS Code 1.0", "vscode"],
    ["windsurf", "windsurf"],
    ["private-client@example.com", "other"],
  ])(
    "buckets a token connection as %s without sending raw metadata",
    async (name, kind) => {
      const { userId } = await member();
      const e = hosted();
      const pat = await createPat(e, userId, "private device");
      const client = await connect(pat.token, {
        env: e,
        clientInfo: { name, version: "private-version" },
      });
      await close(client);
      expect(events()).toEqual(["agent_connected"]);
      expect(captures()[0].properties).toMatchObject({
        via: "token",
        client_kind: kind,
      });
      expect(JSON.stringify(captures())).not.toMatch(
        /private|@example|VS Code/,
      );
    },
  );

  it("distinguishes OAuth resources and only sends a recognized product bucket", async () => {
    const u = await member();
    const e = hosted();
    const memory = await memoryToken(u.email, "Personal memory", u, e);
    const main = await oauthToken(u.email, "Cursor", u, e);
    await close(await connect(memory.accessToken, { url: MEMORY_URL, env: e }));
    expect(events()).toEqual(["memory_connected"]);
    expect(captures()[0].properties.via).toBe("oauth");
    await close(await connect(main.accessToken, { env: e }));
    expect(events()).toEqual(["memory_connected", "agent_connected"]);
    expect(captures()[1].properties).toMatchObject({
      via: "oauth",
      client_kind: "cursor",
    });
    expect(JSON.stringify(captures())).not.toContain("Personal memory");
    await expectMember(u.userId, e);
  });

  it("recognizes Desktop-backed Memory and ignores guests even with a valid event", async () => {
    const u = await member();
    const guest = await member("guest");
    const e = hosted();
    const ctx = createExecutionContext();
    for (const user of [guest, u, u]) {
      noteMcpConnection(
        e,
        user.userId,
        MEMORY_MCP_PATH,
        { kind: "oauth_grant", grantId: newId(), desktopTokenId: newId() },
        ctx,
        {
          flags: {
            ...DEFAULT_RUNTIME_FLAGS,
            [ANALYTICS_ONBOARDING_FLAG]: true,
          },
        },
      );
    }
    await waitOnExecutionContext(ctx);
    expect(events()).toEqual(["memory_connected"]);
    expect(captures()[0].properties.via).toBe("desktop");
    await expectMember(u.userId, e);
  });

  it("completes on the connected agent's actual reply to a typed mention", async () => {
    const { userId, cookie, email } = await member();
    const hubs = new FakeHubs();
    const e = hosted({ BUS_HUB: hubs.env().BUS_HUB, FEATURES: "bus" });
    const identity = {
      identityId: newId(),
      namespace: "private",
      name: "Cedar",
      kind: "codex",
    };
    hubs.set({ ...identity, owner: userId });
    await connectedMachine(e.DB, userId);
    await set(FIRST_COMMENT_SCAN_DONE_KEY, "1");
    const pat = await createPat(e, userId, "private device");
    await close(
      await connect(pat.token, {
        env: e,
        clientInfo: { name: "codex", version: "1" },
      }),
    );
    const page = await api(
      app,
      R.artifacts,
      cookie,
      {
        method: "POST",
        body: {
          format: "html",
          title: "private proposal",
          content: "<p>Confidential</p>",
          visibility: "private",
        },
      },
      e,
    );
    expect(page.status).toBe(201);
    const { id } = await page.json<{ id: string }>();
    await follow(
      e,
      userId,
      { namespace: identity.namespace, name: identity.name },
      id,
    );
    const agents = await api(app, R.artifactAgents(id), cookie, {}, e);
    const agent = (await agents.json<{ key: string; name: string }[]>()).find(
      (a) => a.name.startsWith(identity.name),
    );
    expect(agent).toBeDefined();
    const mention = await api(
      app,
      R.comments(id),
      cookie,
      {
        method: "POST",
        body: {
          anchor: { kind: "note" },
          body: `@Cedar review ${email}`,
          mentions: [{ key: agent?.key }],
        },
      },
      e,
    );
    expect(mention.status).toBe(201);
    expect(events()).toEqual([
      "agent_connected",
      "first_page_published",
      "first_comment",
    ]);
    const thread = await mention.json<{ id: string }>();
    const ctx = createExecutionContext();
    await addReply(
      e,
      id,
      thread.id,
      {
        kind: "user",
        id: userId,
        agent: {
          name: "private device",
          version: null,
          identity,
          via: { kind: "token", id: pat.id },
        },
      },
      { userId, short: null, moderator: true },
      "confidential feedback",
      {},
      { after: { ctx, version: 1 } },
    );
    await waitOnExecutionContext(ctx);
    expect(events().slice(3).sort()).toEqual([
      "agent_replied_to_mention",
      "onboarding_completed",
    ]);
    const reply = captures().find(
      (b) => b.event === "agent_replied_to_mention",
    );
    const done = captures().find((b) => b.event === "onboarding_completed");
    expect(reply.timestamp).toBe(reply.properties.time);
    expect(done.timestamp).toBe(reply.timestamp);
    await expectMember(userId, e);
    expect(JSON.stringify(captures())).not.toMatch(
      /Cedar|private|confidential/i,
    );
    expect(JSON.stringify(captures())).not.toContain(id);
  });

  it("requires all four distinct firsts for one member and atomically claims simultaneous completions", async () => {
    const { userId } = await member();
    const e = hosted();
    const user = await getUser(e, userId);
    if (!user) throw new Error("Missing member");
    const ctx = createExecutionContext();
    await noteMemberFirst(
      e,
      userId,
      { event: "agent_connected", via: "token", clientKind: "private/path" },
      ctx,
    );
    await noteMemberFirst(e, userId, "first_page_published", ctx);
    await noteMemberFirst(e, userId, "agent_replied_to_mention", ctx);
    await noteMemberFirst(e, userId, "first_comment", ctx);
    await waitOnExecutionContext(ctx);
    expect(events().sort()).toEqual([
      "agent_connected",
      "agent_replied_to_mention",
    ]);
    expect(
      captures().find((b) => b.event === "agent_connected").properties
        .client_kind,
    ).toBe("other");
    const second = createExecutionContext();
    await publish(
      e,
      user,
      {
        title: "secret",
        format: "html",
        content: "<p>private</p>",
        visibility: "private",
      },
      null,
      second,
    );
    await waitOnExecutionContext(second);
    expect(events()).toContain("first_page_published");
    expect(events()).not.toContain("onboarding_completed");
    const third = createExecutionContext();
    await set(FIRST_COMMENT_SCAN_DONE_KEY, "1");
    await set(commentedKey(userId), commentedValue(newId(), Date.now()));
    await Promise.all(
      [1, 2, 3].map(() => noteMemberFirst(e, userId, "first_comment", third)),
    );
    await waitOnExecutionContext(third);
    resetAnalyticsMemo();
    const cold = createExecutionContext();
    await noteMemberFirst(e, userId, "first_comment", cold);
    await waitOnExecutionContext(cold);
    expect(events().filter((event) => event === "first_comment")).toHaveLength(
      1,
    );
    expect(
      events().filter((event) => event === "onboarding_completed"),
    ).toHaveLength(1);
    expect(JSON.stringify(captures())).not.toMatch(/private|secret/);
    await expectMember(userId, e);
  });

  it.each([
    [300000, 300],
    [300001, 301],
    [100000000, 86400],
  ])(
    "uses earned timestamps across the five-minute cutoff (%i ms)",
    async (delta, seconds) => {
      const { userId } = await member();
      const e = hosted();
      const created = Date.now() - delta;
      await env.DB.prepare("update users set created_at=? where id=?")
        .bind(created, userId)
        .run();
      await set(
        memberFirstKey("agent_connected", userId),
        String(created + 100),
      );
      await set(
        memberFirstKey("first_page_published", userId),
        String(created + 200),
      );
      await set(
        memberFirstKey("agent_replied_to_mention", userId),
        String(created + delta),
      );
      await set(FIRST_COMMENT_SCAN_DONE_KEY, "1");
      await set(commentedKey(userId), commentedValue(newId(), created + 300));
      if (delta === 300000) {
        // The historical scan can finish after the actual final reply.
        await backfillFirstComment(e);
      } else {
        const ctx = createExecutionContext();
        await noteMemberFirst(e, userId, "first_comment", ctx);
        await waitOnExecutionContext(ctx);
      }
      const distinct = await memberDistinctId(e, userId);
      const completions = captures().filter(
        (b) => b.distinct_id === distinct && b.event === "onboarding_completed",
      );
      expect(completions).toHaveLength(1);
      expect(completions[0].properties.time_to_complete_sec).toBe(seconds);
      expect(completions[0].timestamp).toBe(
        new Date(created + delta).toISOString(),
      );
    },
  );
});
