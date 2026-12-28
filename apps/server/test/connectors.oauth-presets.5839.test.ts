import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import {
  brokerConnectorStatusRequest,
  CONNECTOR_OAUTH_SPECS,
  keyId,
  publicFromPkcs8,
  type StaticOAuthConnectorPreset,
} from "@oa/auth-core";
import { GATE_ROUTES, passGate } from "@oa/broker-core/gate";
import { type ConnectorSummary, R } from "@oa/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import broker, { type Env as BrokerEnv } from "../../auth-broker/src/index.js";
import { clearRegistryCache } from "../../auth-broker/src/registry.js";
import { assistant } from "../src/ai/assistant-stub.js";
import { clearConnectorAvailabilityCache } from "../src/ai/connector-availability.js";
import { app } from "../src/app.js";
import { brokerFetch, withBrokerProps } from "../src/auth/broker-transport.js";
import type { Env } from "../src/env.js";
import { api, login } from "./helpers.js";

// #5839: every 1-click preset must connect, or say why it can't, with no
// half-made "Needs reconnect" row left behind.

const on: Env = {
  ...env,
  FLAG_OVERRIDES: "ai.connectors=true,agents.hosted_ai=true",
};
let seq = 0;
let alice: Awaited<ReturnType<typeof login>>;
beforeEach(async () => {
  alice = await login(`alice5839-${++seq}@example.com`, "owner");
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  clearRegistryCache();
  clearConnectorAvailabilityCache();
});

const request = (
  path: string,
  method = "GET",
  body?: unknown,
  e: Env = on,
  cookie = alice.cookie,
) => api(app as never, path, cookie, { method, body }, e);
type Failure = { error: { code: string; message: string } };
const list = async (e: Env = on) =>
  (await (await request(R.aiConnectors, "GET", undefined, e)).json()) as {
    connectors: ConnectorSummary[];
    catalog: {
      presetId: string;
      available?: boolean;
      unavailableReason?: string;
    }[];
  };

/**
 * The shape of the real Linear and Notion MCP endpoints, captured live on
 * 2026-12-25: a path-based protected-resource document, an authorization
 * server that supports dynamic registration and advertises RFC 9207 issuer
 * identification, and a token endpoint that wants the `resource` indicator.
 */
function dcrServer(
  origin: string,
  opts: { dcr?: "ok" | "forbidden"; token?: "ok" | "invalid_grant" } = {},
) {
  const seen = {
    tokenForms: [] as URLSearchParams[],
    registered: [] as Record<string, unknown>[],
    mcpAuth: [] as (string | null)[],
  };
  const fetchMock = async (
    input: URL | Request | string,
    init?: RequestInit,
  ) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    if (url.origin !== origin) throw new Error(`unexpected fetch ${req.url}`);
    if (url.pathname === "/.well-known/oauth-protected-resource/mcp")
      return Response.json({
        resource: `${origin}/mcp`,
        authorization_servers: [origin],
        bearer_methods_supported: ["header"],
      });
    if (url.pathname === "/.well-known/oauth-authorization-server")
      return Response.json({
        issuer: origin,
        authorization_endpoint: `${origin}/authorize`,
        token_endpoint: `${origin}/token`,
        registration_endpoint: `${origin}/register`,
        response_types_supported: ["code"],
        response_modes_supported: ["query"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        token_endpoint_auth_methods_supported: [
          "client_secret_basic",
          "client_secret_post",
          "none",
        ],
        code_challenge_methods_supported: ["S256"],
        authorization_response_iss_parameter_supported: true,
        client_id_metadata_document_supported: true,
      });
    if (url.pathname === "/register") {
      if (opts.dcr === "forbidden")
        return new Response("Forbidden", { status: 403 });
      const meta = (await req.json()) as Record<string, unknown>;
      seen.registered.push(meta);
      return Response.json(
        { ...meta, client_id: "dcr-client" },
        { status: 201 },
      );
    }
    if (url.pathname === "/token") {
      const form = new URLSearchParams(await req.text());
      seen.tokenForms.push(form);
      if (opts.token === "invalid_grant" || form.get("code") !== "good-code")
        return Response.json({ error: "invalid_grant" }, { status: 400 });
      return Response.json({
        access_token: "access-1",
        token_type: "Bearer",
        refresh_token: "refresh-1",
        expires_in: 3600,
      });
    }
    if (url.pathname === "/mcp") {
      const auth = req.headers.get("authorization");
      seen.mcpAuth.push(auth);
      if (auth !== "Bearer access-1")
        return new Response(null, {
          status: 401,
          headers: {
            "www-authenticate": `Bearer realm="OAuth", resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
          },
        });
      if (req.method === "GET") return new Response(null, { status: 405 });
      // Real servers refuse a POST that does not accept both reply shapes.
      const accept = req.headers.get("accept") ?? "";
      if (
        !accept.includes("application/json") ||
        !accept.includes("text/event-stream")
      )
        return new Response("Not Acceptable", { status: 406 });
      const rpc = (await req.json()) as {
        id?: number;
        method: string;
        params: { protocolVersion?: string };
      };
      if (
        rpc.method !== "initialize" &&
        req.headers.get("mcp-session-id") !== "s1"
      )
        return new Response("Bad Request", { status: 400 });
      if (rpc.id === undefined) return new Response(null, { status: 202 });
      const result =
        rpc.method === "initialize"
          ? {
              protocolVersion: rpc.params.protocolVersion,
              serverInfo: { name: "Mock", version: "1" },
              capabilities: { tools: {} },
            }
          : {
              tools: [
                {
                  name: "search",
                  annotations: { readOnlyHint: true },
                  inputSchema: { type: "object" },
                },
                { name: "create", inputSchema: { type: "object" } },
              ],
            };
      // Linear and Notion answer a POST as a server-sent event stream.
      return new Response(
        `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result })}\n\n`,
        {
          headers: {
            "content-type": "text/event-stream",
            ...(rpc.method === "initialize" && { "mcp-session-id": "s1" }),
          },
        },
      );
    }
    return new Response("not found", { status: 404 });
  };
  vi.stubGlobal("fetch", fetchMock);
  return seen;
}

const start = async (body: Record<string, string>, e: Env = on) => {
  const res = await request(R.aiConnectorsOAuthStart, "POST", body, e);
  return { res, json: (await res.clone().json()) as never };
};
const callback = (query: Record<string, string>) =>
  request(`${R.aiConnectorsOAuthCallback}?${new URLSearchParams(query)}`);

describe.each([
  ["linear", "https://mcp.linear.app"],
  ["notion", "https://mcp.notion.com"],
] as const)("%s (dynamic client registration)", (presetId, origin) => {
  it("registers, authorizes with the resource, exchanges the code and discovers tools", async () => {
    const seen = dcrServer(origin);
    const { res, json } = await start({ presetId });
    expect(res.status).toBe(200);
    const { authorizeUrl, state } = json as {
      authorizeUrl: string;
      state: string;
    };
    const authorize = new URL(authorizeUrl);
    expect(authorize.origin).toBe(origin);
    expect(authorize.searchParams.get("client_id")).toBe("dcr-client");
    expect(authorize.searchParams.get("resource")).toBe(`${origin}/mcp`);
    expect(authorize.searchParams.get("code_challenge_method")).toBe("S256");
    expect(authorize.searchParams.get("state")).toBe(state);
    expect(seen.registered).toHaveLength(1);

    const back = await callback({ code: "good-code", state, iss: origin });
    expect(back.headers.get("location")).toBe(
      `/settings/connectors?connected=${presetId}`,
    );
    const form = seen.tokenForms[0];
    expect(form.get("grant_type")).toBe("authorization_code");
    expect(form.get("client_id")).toBe("dcr-client");
    expect(form.get("resource")).toBe(`${origin}/mcp`);
    expect(form.get("code_verifier")).toBeTruthy();
    expect(seen.mcpAuth).toContain("Bearer access-1");

    const after = await list();
    expect(after.connectors).toHaveLength(1);
    expect(after.connectors[0]).toMatchObject({
      presetId,
      status: "connected",
      readToolCount: 1,
      writeToolCount: 1,
    });
    expect(JSON.stringify(after)).not.toContain("access-1");
  });

  it("names a missing issuer and leaves no Needs reconnect row", async () => {
    dcrServer(origin);
    const { json } = await start({ presetId });
    const { state } = json as { state: string };
    const back = await callback({ code: "good-code", state });
    expect(back.headers.get("location")).toBe(
      "/settings/connectors?oauth_error=issuer_mismatch",
    );
    expect((await list()).connectors).toEqual([]);
  });

  it("names a rejected code and leaves no row", async () => {
    dcrServer(origin);
    const { json } = await start({ presetId });
    const { state } = json as { state: string };
    const back = await callback({ code: "stale-code", state, iss: origin });
    expect(back.headers.get("location")).toBe(
      "/settings/connectors?oauth_error=invalid_grant",
    );
    expect((await list()).connectors).toEqual([]);
  });

  it("keeps the person's decline and leaves no row", async () => {
    dcrServer(origin);
    const { json } = await start({ presetId });
    const { state } = json as { state: string };
    const back = await callback({ error: "access_denied", state, iss: origin });
    expect(back.headers.get("location")).toBe(
      "/settings/connectors?oauth_error=access_denied",
    );
    expect((await list()).connectors).toEqual([]);
  });

  it("starting again after an unfinished attempt reuses the row instead of failing", async () => {
    dcrServer(origin);
    const first = await start({ presetId });
    const again = await start({ presetId });
    expect(again.res.status).toBe(200);
    expect((first.json as { connectorId: string }).connectorId).toBe(
      (again.json as { connectorId: string }).connectorId,
    );
    expect((await list()).connectors).toHaveLength(1);
  });

  it("keeps a connector that once worked when a later reconnect fails", async () => {
    dcrServer(origin);
    const { state, connectorId } = (await start({ presetId })).json as {
      state: string;
      connectorId: string;
    };
    await callback({ code: "good-code", state, iss: origin });
    dcrServer(origin, { dcr: "forbidden" });
    const retry = await start({ connectorId });
    expect(retry.res.status).toBe(502);
    const rows = (await list()).connectors;
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe("needs_reconnect");
  });
});

describe("authorization that cannot start", () => {
  it("says a provider refused registration, and creates nothing", async () => {
    dcrServer("https://mcp.figma.com", { dcr: "forbidden" });
    const { res, json } = await start({ presetId: "figma" });
    expect(res.status).toBe(502);
    const { error } = json as Failure;
    expect(error.code).toBe("connector_oauth_unavailable");
    expect(error.message).toBe(
      "Figma doesn't allow Open Artifacts to connect yet.",
    );
    expect((await list()).connectors).toEqual([]);
  });

  it("says a provider needs a pre-registered app", async () => {
    vi.stubGlobal("fetch", async (input: URL | Request | string) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname.includes("oauth-protected-resource"))
        return Response.json({
          resource: "https://mcp.example.org/mcp",
          authorization_servers: ["https://mcp.example.org"],
        });
      if (url.pathname.includes("oauth-authorization-server"))
        return Response.json({
          issuer: "https://mcp.example.org",
          authorization_endpoint: "https://mcp.example.org/authorize",
          token_endpoint: "https://mcp.example.org/token",
          response_types_supported: ["code"],
          code_challenge_methods_supported: ["S256"],
        });
      return new Response("nope", { status: 404 });
    });
    const { res, json } = await start({
      serverUrl: "https://mcp.example.org/mcp",
      name: "Example",
    });
    expect(res.status).toBe(502);
    expect((json as Failure).error.message).toBe(
      "Example needs an app registered ahead of time and can't be connected yet.",
    );
  });

  it("says when the provider cannot be reached", async () => {
    vi.stubGlobal("fetch", async () => {
      throw new TypeError("fetch failed");
    });
    const { res, json } = await start({ presetId: "linear" });
    expect(res.status).toBe(502);
    expect(json as Failure).toEqual({
      error: {
        code: "connector_unreachable",
        message: "Could not reach Linear. Try again.",
      },
    });
    expect((await list()).connectors).toEqual([]);
  });
});

describe("GitHub and Slack when the sign-in relay holds no app (#5839)", () => {
  const INSTALL_ID = "i5839abcdefg";
  const RELAY = "https://auth.open-artifacts.app";
  const KEY = Buffer.concat([
    Buffer.from("302e020100300506032b657004220420", "hex"),
    Buffer.alloc(32, 9),
  ]).toString("base64url");
  const allow = { limit: async () => ({ success: true }) };

  async function relay(
    configured: Partial<Record<StaticOAuthConnectorPreset, boolean>>,
  ) {
    const pub = await publicFromPkcs8(KEY);
    const registry = new Map([
      [
        `install:${INSTALL_ID}`,
        JSON.stringify({
          installId: INSTALL_ID,
          origin: `https://${on.APP_HOST}`,
          keys: [{ kid: await keyId(pub), x: pub }],
        }),
      ],
    ]);
    const relayEnv = {
      BROKER_ORIGIN: RELAY,
      BROKER_STATE_KEY: "test-broker-state-key-0123456789abcdef",
      GOOGLE_CLIENT_ID: "unused",
      GOOGLE_CLIENT_SECRET: "unused",
      ...(configured.github && {
        GITHUB_MCP_CLIENT_ID: "gh-id",
        GITHUB_MCP_CLIENT_SECRET: "gh-secret",
      }),
      ...(configured.slack && {
        SLACK_MCP_CLIENT_ID: "sl-id",
        SLACK_MCP_CLIENT_SECRET: "sl-secret",
      }),
      ...((configured["google-drive"] ||
        configured.gmail ||
        configured["google-calendar"]) && {
        GOOGLE_MCP_CLIENT_ID: "google-id",
        GOOGLE_MCP_CLIENT_SECRET: "google-secret",
      }),
      BROKER_REGISTRY: {
        get: async (k: string) => {
          const v = registry.get(k);
          return v ? JSON.parse(v) : null;
        },
      } as unknown as KVNamespace,
      RL_BROKER_IP: allow,
      RL_BROKER_INSTALL: allow,
    } as BrokerEnv;
    const calls: string[] = [];
    const binding = {
      fetch: async (r: Request) => {
        calls.push(new URL(r.url).pathname);
        return broker.fetch(r as never, relayEnv);
      },
    } as unknown as Fetcher;
    const hosted: Env = {
      ...on,
      HOSTED: "1",
      AUTH_BROKER_URL: RELAY,
      INSTALL_ID,
      BROKER_SIGNING_KEY: KEY,
      BROKER: binding,
    };
    return { hosted, calls, relayEnv };
  }

  it.each([
    "github",
    "slack",
    "google-drive",
    "gmail",
    "google-calendar",
  ] as const)("shows %s as unavailable and starts nothing", async (preset) => {
    const { hosted, calls } = await relay({});
    const spy = vi.spyOn(globalThis, "fetch");
    const catalog = (await list(hosted)).catalog;
    const item = catalog.find((p) => p.presetId === preset);
    expect(item?.available).toBe(false);
    expect(item?.unavailableReason).toBe(
      `${CONNECTOR_OAUTH_SPECS[preset].name} sign-in isn't set up for this workspace yet. Try again later.`,
    );
    expect(catalog.find((p) => p.presetId === "linear")?.available).toBe(true);
    expect(calls).toContain(`/connectors/${preset}/status`);

    const { res, json } = await start({ presetId: preset }, hosted);
    expect(res.status).toBe(502);
    expect((json as Failure).error).toEqual({
      code: "connector_oauth_unavailable",
      message: item?.unavailableReason,
    });
    expect((await list(hosted)).connectors).toEqual([]);
    expect(spy).not.toHaveBeenCalled();
  });

  it("shows a preset as available once the relay holds its app", async () => {
    const { hosted } = await relay({ github: true });
    const catalog = (await list(hosted)).catalog;
    expect(catalog.find((p) => p.presetId === "github")?.available).toBe(true);
    expect(catalog.find((p) => p.presetId === "slack")?.available).toBe(false);
    expect(catalog.find((p) => p.presetId === "google-drive")?.available).toBe(
      false,
    );

    clearConnectorAvailabilityCache();
    const { hosted: googleHosted } = await relay({ "google-drive": true });
    const googleCatalog = (await list(googleHosted)).catalog;
    expect(
      googleCatalog.find((p) => p.presetId === "google-drive")?.available,
    ).toBe(true);
    expect(googleCatalog.find((p) => p.presetId === "gmail")?.available).toBe(
      true,
    );
    expect(
      googleCatalog.find((p) => p.presetId === "google-calendar")?.available,
    ).toBe(true);
    expect(googleCatalog.find((p) => p.presetId === "github")?.available).toBe(
      false,
    );
  });

  it("asks the relay once per half minute, not on every page load", async () => {
    const { hosted, calls } = await relay({ github: true });
    await list(hosted);
    await list(hosted);
    expect(calls.filter((c) => c === "/connectors/github/status")).toHaveLength(
      1,
    );
  });

  it("starts anyway when the relay cannot answer, then removes the row when it says not_configured", async () => {
    const { hosted, relayEnv } = await relay({});
    // An older relay or a refused gate: no answer, so the flow is allowed to run.
    const refusing = {
      ...hosted,
      BROKER: {
        fetch: async (r: Request) =>
          new URL(r.url).pathname.endsWith("/status")
            ? new Response("not found", { status: 404 })
            : broker.fetch(r as never, relayEnv),
      } as unknown as Fetcher,
    } as Env;
    expect(
      (await list(refusing)).catalog.find((p) => p.presetId === "github")
        ?.available,
    ).toBe(true);
    // The row and its flow live in the member's own object. Give that object
    // the hosted configuration for the start.
    const flow = await runInDurableObject(
      assistant(on, alice.userId),
      async (instance) => {
        (instance as unknown as { env: Env }).env = hosted;
        const out = await instance.manage({
          op: "start",
          input: { presetId: "github" },
        });
        return out;
      },
    );
    expect(flow.error).toBeUndefined();
    const started = flow.data as { authorizeUrl: string; state: string };
    expect(
      started.authorizeUrl.startsWith(`${RELAY}/connectors/github/authorize`),
    ).toBe(true);
    expect((await list(on)).connectors.map((c) => c.status)).toEqual([
      "pending_oauth",
    ]);

    // What the relay does with no app: send the person straight back.
    const sent = await broker.fetch(
      new Request(started.authorizeUrl) as never,
      relayEnv,
    );
    const back = new URL(sent.headers.get("location") ?? "");
    expect(back.searchParams.get("error")).toBe("not_configured");
    const landed = await request(`${back.pathname}${back.search}`);
    expect(landed.headers.get("location")).toBe(
      "/settings/connectors?oauth_error=not_configured",
    );
    expect((await list(on)).connectors).toEqual([]);
  });

  it("removes an old half-made row when it is reconnected and the relay still has no app", async () => {
    const { hosted, relayEnv } = await relay({});
    await runInDurableObject(assistant(on, alice.userId), async (instance) => {
      (instance as unknown as { env: Env }).env = hosted;
      await instance.manage({ op: "start", input: { presetId: "github" } });
    });
    const [orphan] = (await list(on)).connectors;
    expect(orphan.presetId).toBe("github");
    void relayEnv;
    const retry = await start({ connectorId: orphan.id }, hosted);
    expect(retry.res.status).toBe(502);
    expect((retry.json as Failure).error.message).toBe(
      "GitHub sign-in isn't set up for this workspace yet. Try again later.",
    );
    expect((await list(on)).connectors).toEqual([]);
  });

  it("answers a status request only to a signed install and only with a boolean", async () => {
    const { relayEnv } = await relay({ github: true });
    const signer = { url: RELAY, installId: INSTALL_ID, signingKey: KEY };
    const ok = await broker.fetch(
      (await brokerConnectorStatusRequest(signer, "github")) as never,
      relayEnv,
    );
    expect(await ok.json()).toEqual({ configured: true });
    const none = await broker.fetch(
      (await brokerConnectorStatusRequest(signer, "slack")) as never,
      relayEnv,
    );
    expect(await none.json()).toEqual({ configured: false });
    const forged = await brokerConnectorStatusRequest(
      {
        ...signer,
        signingKey: Buffer.concat([
          Buffer.from("302e020100300506032b657004220420", "hex"),
          Buffer.alloc(32, 1),
        ]).toString("base64url"),
      },
      "github",
    );
    expect((await broker.fetch(forged as never, relayEnv)).status).toBe(401);
    const stale = await brokerConnectorStatusRequest(signer, "github", 1);
    expect((await broker.fetch(stale as never, relayEnv)).status).not.toBe(200);
  });

  it("lets the status request through the install gate and nothing else new", async () => {
    expect(GATE_ROUTES.auth).toContain("/connectors/github/status");
    expect(GATE_ROUTES.auth).toContain("/connectors/slack/status");
    expect(GATE_ROUTES.auth).toContain("/connectors/google-drive/status");
    expect(GATE_ROUTES.auth).toContain("/connectors/gmail/status");
    expect(GATE_ROUTES.auth).toContain("/connectors/google-calendar/status");
    const { relayEnv, hosted } = await relay({ github: true });
    const gate = {
      fetch: (r: Request) =>
        passGate(
          r,
          { installId: INSTALL_ID, kind: "auth" },
          {
            AUTH_BROKER: {
              fetch: (br: Request) => broker.fetch(br as never, relayEnv),
            } as unknown as Fetcher,
            DIRECTORY_BROKER: {} as Fetcher,
            AUTH_BROKER_ORIGIN: RELAY,
            DIRECTORY_BROKER_ORIGIN: "https://directory.open-artifacts.app",
          },
        ),
    } as unknown as Fetcher;
    const viaProps = { ...hosted, BROKER: undefined } as Env;
    const res = await withBrokerProps(
      { props: { AUTH_BROKER: gate } },
      async () =>
        brokerFetch(
          viaProps,
          "auth",
          await brokerConnectorStatusRequest(
            { url: RELAY, installId: INSTALL_ID, signingKey: KEY },
            "github",
          ),
        ),
    );
    expect(await res.json()).toEqual({ configured: true });
  });

  it("never names infrastructure or uses an em dash in what a person reads", async () => {
    const { hosted } = await relay({});
    const copy = (await list(hosted)).catalog
      .map((p) => p.unavailableReason ?? "")
      .join("\n");
    expect(copy).not.toMatch(/cloudflare|broker|worker|durable|—/i);
  });
});
