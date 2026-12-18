import { env } from "cloudflare:workers";
import { newId, R } from "@oa/shared";
import { describe, expect, it } from "vitest";
import {
  memoryCredentialGuardSql,
  oauthTokenIdOf,
} from "../src/mcp/memory-auth.js";
import { sha256Hex } from "../src/util/crypto.js";
import { login } from "./helpers.js";
import {
  APP,
  callWorker,
  close,
  connect,
  E,
  MCP_URL,
  MEMORY_URL,
  pkce,
  tokenRequest,
  tool,
} from "./mcp-helpers.js";

const flags = (memory: boolean) =>
  E({ FLAG_OVERRIDES: `desktop.app=1,memory.enabled=${memory ? 1 : 0}` });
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
} = {}) {
  const { cookie, userId } = await login(
    `desk-${newId().toLowerCase()}@example.com`,
  );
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
    flags(!!enabled[0]),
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
    flags(!!enabled[1]),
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
    flags(!!enabled[2]),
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
    verifier,
    html,
    token_id,
    session_token,
    memory_oauth,
    bus_machine,
  };
}

async function capability(pat: string, on: boolean) {
  const r = await callWorker(
    new Request(APP + R.desktopConnections, {
      method: "POST",
      headers: {
        authorization: `Bearer ${pat}`,
        "content-type": "application/json",
      },
      body: "{}",
    }),
    flags(on),
  );
  expect(r.status).toBe(200);
  return ((await r.json()) as { memory?: unknown }).memory;
}

function toolsList(url: string, bearer: string) {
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
    flags(true),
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
    expect(await capability(s.session_token, true)).toEqual({
      userId: s.userId,
      profile: await sha256Hex(s.token_id),
    });
    expect(await capability(s.session_token, false)).toBeNull();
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
