import { env } from "cloudflare:workers";
import {
  type Member,
  newId,
  OnboardingSchema,
  R,
  setupSteps,
} from "@oa/shared";
import { describe, expect, it, onTestFinished } from "vitest";
import {
  memoryCredentialGuardSql,
  oauthTokenIdOf,
} from "../src/mcp/memory-auth.js";
import { KV_WRITES_OFF_KEY } from "../src/mcp/oauth-store.js";
import { sha256Hex } from "../src/util/crypto.js";
import { daemon, hello, upgrade, waitFor } from "./bus/helpers.js";
import { login } from "./helpers.js";
import {
  APP,
  callWorker,
  close,
  connect,
  E,
  MCP_URL,
  MEMORY_URL,
  oauthToken,
  pkce,
  tokenRequest,
  tool,
} from "./mcp-helpers.js";

const flags = (memory: boolean, overrides = {}) =>
  E({
    ...overrides,
    FLAG_OVERRIDES: `desktop.app=1,memory.enabled=${memory ? 1 : 0}`,
  });
const loopback = "http://127.0.0.1:5321/auth/callback";
const tokenUrl = `${APP}/auth/desktop/token`;
const row = "Read and change your private Memory";
const form = { "content-type": "application/x-www-form-urlencoded" };

async function signIn({
  redirect = loopback,
  client = "desktop",
  request = true,
  redeem = true,
  enabled = [true, true, true],
  overrides = {},
} = {}) {
  const email = `desk-${newId().toLowerCase()}@example.com`;
  const { cookie, userId } = await login(email);
  const { verifier, challenge } = await pkce();
  const url = `${APP}/auth/desktop/authorize`;
  const q = new URLSearchParams({
    client,
    response_type: "code",
    redirect_uri: redirect,
    state: newId() + newId(),
    code_challenge_method: "S256",
    code_challenge: challenge,
    ...(request ? { memory: "1" } : {}),
  });
  const page = await callWorker(
    new Request(`${url}?${q}`, { headers: { cookie } }),
    flags(!!enabled[0], overrides),
  );
  expect(page.status).toBe(200);
  const html = await page.text();
  const hidden = (name: string) =>
    new RegExp(`name="${name}"\\s+value="([^"]+)"`).exec(html)?.[1] ?? "";
  const approval = await callWorker(
    new Request(url, {
      method: "POST",
      headers: { ...form, cookie },
      body: new URLSearchParams({
        csrf: hidden("csrf"),
        request: hidden("request"),
        decision: "approve",
      }).toString(),
    }),
    flags(!!enabled[1], overrides),
  );
  expect(approval.status).toBe(302);
  const callback = new URL(approval.headers.get("location") ?? "");
  expect([...callback.searchParams.keys()].sort()).toEqual(["code", "state"]);
  const response = await callWorker(
    new Request(tokenUrl, {
      method: "POST",
      headers: form,
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: callback.searchParams.get("code") ?? "",
        redirect_uri: redirect,
        code_verifier: verifier,
        bus_machine_label: "Test",
        ...(redeem ? { memory: "1" } : {}),
      }).toString(),
    }),
    flags(!!enabled[2], overrides),
  );
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toContain("no-store");
  const { token_id, session_token, memory_oauth, bus_machine } =
    (await response.json()) as {
      token_id: string;
      session_token: string;
      memory_oauth?: { client_id: string; code: string };
      bus_machine?: { machine_token: string };
    };
  return {
    userId,
    cookie,
    email,
    verifier,
    html,
    token_id,
    session_token,
    memory_oauth,
    bus_machine,
  };
}

async function connections(pat: string, e: unknown, body = {}) {
  const r = await callWorker(
    new Request(APP + R.desktopConnections, {
      method: "POST",
      headers: {
        authorization: `Bearer ${pat}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    }),
    e,
  );
  expect(r.status).toBe(200);
  return r.json<{ memory?: unknown; connections: unknown[] }>();
}

async function onboarding(cookie: string, e: unknown) {
  const r = await callWorker(
    new Request(APP + R.onboarding, { headers: { cookie } }),
    e,
  );
  return OnboardingSchema.parse(await r.json());
}

function toolsList(url: string, bearer: string, e: unknown = flags(true)) {
  return callWorker(
    new Request(url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${bearer}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    }),
    e,
  );
}

describe("Desktop Memory consent (#4889)", () => {
  it.each([
    ["pre-upgrade loopback", { request: false }, false],
    [
      "iOS",
      { client: "ios", redirect: "open-artifacts://auth/callback" },
      false,
    ],
    ["flag off when rendering", { enabled: [false, true, true] }, false],
    ["flag off before approval", { enabled: [true, false, true] }, true],
    ["flag off before redemption", { enabled: [true, true, false] }, true],
    ["legacy redemption", { redeem: false }, true],
  ])(
    "never widens an approval from the token request (%s)",
    async (_, options, visible) => {
      const { html, memory_oauth } = await signIn(options);
      expect(html.includes(row)).toBe(visible);
      expect(html).not.toContain("{{desktop_memory}}");
      expect(memory_oauth).toBeUndefined();
    },
  );

  it.each([false, true])(
    "Desktop combined consent renders a single Memory bullet with no duplicate /mcp recall row (hosted=%s)",
    async (hosted) => {
      const overrides = hosted
        ? { HOSTED: "1", OAUTH_STORE: "d1", OAUTH_KV: undefined }
        : {};
      if (hosted) {
        onTestFinished(async () => {
          await env.DB.prepare("delete from settings where key = ?")
            .bind(KV_WRITES_OFF_KEY)
            .run();
        });
      }
      const s = await signIn({ enabled: [true, true, true], overrides });
      expect(s.html).toContain(row);
      expect(s.html).not.toContain("Search and read your private Memory");
      expect(s.html).not.toContain("{{desktop_memory}}");
      expect(s.html).not.toContain("\u2014");
      expect(s.html.match(/<li>/g)).toHaveLength(4);
    },
  );

  it("binds the private-scheme signup grant to the same PKCE verifier", async () => {
    const s = await signIn({
      redirect: "open-artifacts://auth/callback",
      request: false,
    });
    expect(s.html).toContain(row);
    if (!s.memory_oauth) throw new Error("Missing Memory authorization");
    const wrong = await tokenRequest(
      {
        ...s.memory_oauth,
        grant_type: "authorization_code",
        redirect_uri: tokenUrl,
        resource: MEMORY_URL,
        code_verifier: (await pkce()).verifier,
      },
      flags(true),
    );
    expect(wrong.status).toBe(400);
  });

  it("uses a separate resource-bound OAuth grant, rejects the enrolled machine, and stops reads, writes and refresh at sign-out", async () => {
    const s = await signIn();
    expect(s.html).toContain(row);
    expect(s.html).toContain(
      "AI apps you connect can read, save and delete global and project notes.",
    );
    expect((await connections(s.session_token, flags(true))).memory).toEqual({
      userId: s.userId,
      profile: await sha256Hex(s.token_id),
    });
    expect(
      (await connections(s.session_token, flags(false))).memory,
    ).toBeNull();
    if (!s.memory_oauth || !s.bus_machine)
      throw new Error("Missing grant or enrolled machine");
    expect(Object.keys(s.memory_oauth).sort()).toEqual(["client_id", "code"]);
    expect(s.bus_machine.machine_token).toMatch(/^oa_machine_/);
    expect(
      (await toolsList(MEMORY_URL, s.bus_machine.machine_token)).status,
    ).toBe(401);
    const exchange = await tokenRequest(
      {
        ...s.memory_oauth,
        grant_type: "authorization_code",
        redirect_uri: tokenUrl,
        resource: MEMORY_URL,
        code_verifier: s.verifier,
      },
      flags(true),
    );
    expect(exchange.status).toBe(200);
    type Tokens = { access_token: string; refresh_token: string };
    const grant = (await exchange.json()) as Tokens;
    expect((await toolsList(MCP_URL, grant.access_token)).status).toBe(401);
    const refresh = (tokens: Tokens) =>
      tokenRequest(
        {
          grant_type: "refresh_token",
          resource: MEMORY_URL,
          client_id: s.memory_oauth?.client_id ?? "",
          refresh_token: tokens.refresh_token,
        },
        flags(true),
      );
    const rotated = await refresh(grant);
    expect(rotated.status).toBe(200);
    const tokens = (await rotated.json()) as Tokens;
    const client = await connect(tokens.access_token, {
      url: MEMORY_URL,
      env: flags(true),
    });
    try {
      expect((await client.listTools()).tools.map((t) => t.name)).toContain(
        "load_memory",
      );
      expect((await tool(client, "load_memory", {})).isError).not.toBe(true);
    } finally {
      await close(client);
    }
    // A regular client's successful Memory tools also leave Artifacts unconnected.
    expect((await onboarding(s.cookie, flags(true))).agentConnected).toBe(
      false,
    );
    // A revocation racing a write must also fail the statement's SQL predicate.
    const guard = memoryCredentialGuardSql(env, s.userId, {
      kind: "oauth_grant",
      grantId: tokens.access_token.split(":")[1] ?? null,
      tokenId: await oauthTokenIdOf(tokens.access_token),
      desktopTokenId: s.token_id,
      issuedAt: Date.now(),
    });
    const allowed = () =>
      env.DB.prepare(`select 1 where ${guard.sql}`)
        .bind(...guard.params)
        .first();
    expect(await allowed()).not.toBeNull();
    await env.DB.prepare("update tokens set revoked_at=?1 where id=?2")
      .bind(Date.now(), s.token_id)
      .run();
    expect(await allowed()).toBeNull();
    if (guard.beforeCommit)
      await expect(guard.beforeCommit()).rejects.toThrow(/revoked/);
    expect((await toolsList(MEMORY_URL, tokens.access_token)).status).toBe(401);
    const denied = await refresh(tokens);
    expect(denied.status).toBe(400);
    expect(await denied.json()).toMatchObject({ error: "invalid_grant" });
  });
});

async function probe(token: string, url: string, e: unknown) {
  const client = await connect(token, {
    env: e,
    url,
    clientInfo: { name: "open-artifacts-desktop-probe", version: "1" },
  });
  try {
    expect((await client.listTools()).tools.length).toBeGreaterThan(0);
  } finally {
    await close(client);
  }
}

describe.each([false, true])(
  "Desktop onboarding (#5090, hosted=%s)",
  (hosted) => {
    it.each([
      { memory: false, bus: false },
      { memory: false, bus: true },
      { memory: true, bus: false },
      { memory: true, bus: true },
    ])(
      "waits for the first Artifacts client (Memory=$memory, bus=$bus)",
      async ({ memory, bus }) => {
        const overrides = {
          ...(hosted && {
            HOSTED: "1",
            OAUTH_STORE: "d1",
            OAUTH_KV: undefined,
          }),
          FEATURES: bus ? "bus" : "",
          ...(!bus && { BUS_HUB: undefined }),
        };
        const e = flags(memory, overrides);
        const s = await signIn({
          enabled: [memory, memory, memory],
          overrides,
        });
        const owner = await login(
          `owner-${newId().toLowerCase()}@example.com`,
          "owner",
        );
        const progress = async (connected: boolean) => {
          const state = await onboarding(s.cookie, e);
          expect(state.agentConnected).toBe(connected);
          const counts = { done: connected ? 1 : 0, total: bus ? 6 : 4 };
          expect(setupSteps(state)).toMatchObject(counts);
          const response = await callWorker(
            new Request(APP + R.members, { headers: { cookie: owner.cookie } }),
            e,
          );
          const members = await response.json<Member[]>();
          expect(members.find((m) => m.id === s.userId)?.setup).toMatchObject(
            counts,
          );
        };
        const setup = (body = {}) => connections(s.session_token, e, body);
        expect(!!s.bus_machine).toBe(bus);
        if (s.bus_machine) {
          const d = await daemon(
            s.bus_machine.machine_token,
            {},
            (token, headers) => upgrade(token, headers, e),
          );
          d.send(hello());
          await waitFor(d, "hello_ok");
        }
        expect(await setup()).toMatchObject({ connections: [] });
        await progress(false);
        const start = { client: "codex", attempt: crypto.randomUUID() };
        await setup({ start });
        const url = `${MCP_URL}?oa_setup=${start.attempt}`;
        if (s.bus_machine) await probe(s.bus_machine.machine_token, url, e);
        expect(!!s.memory_oauth).toBe(memory);
        if (s.memory_oauth) {
          const exchange = await tokenRequest(
            {
              ...s.memory_oauth,
              grant_type: "authorization_code",
              redirect_uri: tokenUrl,
              resource: MEMORY_URL,
              code_verifier: s.verifier,
            },
            e,
          );
          expect(exchange.status).toBe(200);
          const { access_token } = await exchange.json<{
            access_token: string;
          }>();
          await probe(access_token, MEMORY_URL, e);
        }
        expect(await setup()).toMatchObject({
          connections: [{ state: "added" }],
        });
        await progress(false);
        await progress(false); // dashboard reload
        const token =
          s.bus_machine?.machine_token ??
          (await oauthToken(s.email, "Codex", s, e)).accessToken;
        // A stateless tools/list request works without an MCP handshake.
        const list = await toolsList(MCP_URL, token, e);
        expect(list.status).toBe(200);
        await list.text();
        await progress(false);
        const client = await connect(token, {
          env: e,
          url,
          clientInfo: { name: "codex", version: "1" },
        });
        await close(client);
        expect(await setup()).toMatchObject({
          connections: [{ state: "verified" }],
        });
        await progress(true);
      },
    );
  },
);
