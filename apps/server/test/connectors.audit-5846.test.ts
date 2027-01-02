import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import {
  CONNECTOR_OAUTH_SPECS,
  connectorBrokerPaths,
  keyId,
  publicFromPkcs8,
  type StaticOAuthConnectorPreset,
} from "@oa/auth-core";
import { passGate } from "@oa/broker-core/gate";
import { type ConnectorSummary, MCP_INSTANCE_CONFIG_FLAG, R } from "@oa/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import broker, { type Env as BrokerEnv } from "../../auth-broker/src/index.js";
import { clearRegistryCache } from "../../auth-broker/src/registry.js";
import { assistant } from "../src/ai/assistant-stub.js";
import { clearConnectorAvailabilityCache } from "../src/ai/connector-availability.js";
import { refreshBrokerConnectorTokens } from "../src/ai/connector-broker.js";
import { type Remote, RemoteClient } from "../src/ai/remote.js";
import { app } from "../src/app.js";
import { withBrokerProps } from "../src/auth/broker-transport.js";
import type { Env } from "../src/env.js";
import {
  inspectInstanceConfig,
  manageConnectors,
} from "../src/services/instance-config.js";
import { getUser } from "../src/services/users.js";
import { api, login } from "./helpers.js";

// #5846: closes availability, brokered auto-refresh, broker callback/refresh
// route coverage, secret rotation, explicit header authType, multi-account
// presets, encrypted OAuth tokens at rest + plaintext fallback, upstream
// RFC 7009 revoke, decoupled sealing key, and direct GitHub/Slack scopes.

const BROKER_ORIGIN = "https://auth.open-artifacts.app";
const INSTALL_ID = "i5846abcdefg";
const SIGNING_KEY = Buffer.concat([
  Buffer.from("302e020100300506032b657004220420", "hex"),
  Buffer.alloc(32, 9),
]).toString("base64url");

const baseEnv: Env = {
  ...env,
  FLAG_OVERRIDES: `ai.connectors=true,agents.hosted_ai=true,${MCP_INSTANCE_CONFIG_FLAG}=true`,
};

let seq = 0;
let alice: Awaited<ReturnType<typeof login>>;

beforeEach(async () => {
  alice = await login(`alice5846-${++seq}@example.com`, "owner");
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  clearRegistryCache();
  clearConnectorAvailabilityCache();
});

const req = (
  path: string,
  method = "GET",
  body?: unknown,
  e: Env = baseEnv,
  cookie = alice.cookie,
) => api(app as never, path, cookie, { method, body }, e);

async function makeBrokerFixture(overrides: Partial<BrokerEnv> = {}): Promise<{
  brokerEnv: BrokerEnv;
  hostedEnv: Env;
  brokerGate: { fetch: (r: Request) => Promise<Response> };
}> {
  const pub = await publicFromPkcs8(SIGNING_KEY);
  const registry = new Map<string, string>([
    [
      `install:${INSTALL_ID}`,
      JSON.stringify({
        installId: INSTALL_ID,
        origin: `https://${baseEnv.APP_HOST}`,
        keys: [{ kid: await keyId(pub), x: pub }],
      }),
    ],
  ]);
  const rlAllow = { limit: async () => ({ success: true }) };
  const brokerEnv = {
    BROKER_ORIGIN,
    BROKER_STATE_KEY: "test-broker-state-key-5846-0123456789",
    GOOGLE_CLIENT_ID: "unused",
    GOOGLE_CLIENT_SECRET: "unused",
    GITHUB_MCP_CLIENT_ID: "broker-gh-id",
    GITHUB_MCP_CLIENT_SECRET: "broker-gh-secret",
    SLACK_MCP_CLIENT_ID: "broker-sl-id",
    SLACK_MCP_CLIENT_SECRET: "broker-sl-secret",
    GOOGLE_MCP_CLIENT_ID: "broker-google-id",
    GOOGLE_MCP_CLIENT_SECRET: "broker-google-secret",
    BROKER_REGISTRY: {
      get: async (k: string) => {
        const v = registry.get(k);
        return v ? JSON.parse(v) : null;
      },
    },
    RL_BROKER_IP: rlAllow,
    RL_BROKER_INSTALL: rlAllow,
    ...overrides,
  } as unknown as BrokerEnv;

  const brokerGate = {
    fetch: (r: Request) =>
      passGate(
        r,
        { installId: INSTALL_ID, kind: "auth" },
        {
          AUTH_BROKER: {
            fetch: (br: Request) => broker.fetch(br as never, brokerEnv),
          } as unknown as Fetcher,
          DIRECTORY_BROKER: {} as Fetcher,
          AUTH_BROKER_ORIGIN: BROKER_ORIGIN,
          DIRECTORY_BROKER_ORIGIN: "https://directory.open-artifacts.app",
        },
      ),
  };

  const hostedEnv: Env = {
    ...baseEnv,
    HOSTED: "1",
    AUTH_BROKER_URL: BROKER_ORIGIN,
    INSTALL_ID,
    BROKER_SIGNING_KEY: SIGNING_KEY,
    BROKER: brokerGate as unknown as Fetcher,
  };
  return { brokerEnv, hostedEnv, brokerGate };
}

async function aliceMember() {
  const user = await getUser(baseEnv, alice.userId);
  if (!user) throw new Error("missing alice");
  return user;
}

function mcpSseResponse(id: number | undefined, result: unknown) {
  if (id === undefined) return new Response(null, { status: 202 });
  return new Response(
    `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id, result })}\n\n`,
    {
      headers: {
        "content-type": "text/event-stream",
        "mcp-session-id": "sess-5846",
      },
    },
  );
}

describe("availability in inspect_instance_config and manage_connectors (#2, #3, #5)", () => {
  it("surfaces live broker availability and Figma DCR unavailability in MCP config tools", async () => {
    const { hostedEnv, brokerGate } = await makeBrokerFixture({
      GITHUB_MCP_CLIENT_ID: undefined,
      GITHUB_MCP_CLIENT_SECRET: undefined,
    });
    const user = await aliceMember();
    await withBrokerProps({ props: { AUTH_BROKER: brokerGate } }, async () => {
      const inspected = (await inspectInstanceConfig(hostedEnv, user, {
        section: "connectors",
      })) as {
        catalog: Array<{
          presetId: string;
          available: boolean;
          unavailableReason?: string;
        }>;
      };
      const gh = inspected.catalog.find((p) => p.presetId === "github");
      const sl = inspected.catalog.find((p) => p.presetId === "slack");
      const figma = inspected.catalog.find((p) => p.presetId === "figma");
      expect(gh?.available).toBe(false);
      expect(gh?.unavailableReason).toBeTruthy();
      expect(sl?.available).toBe(true);
      expect(figma?.available).toBe(false);
      expect(figma?.unavailableReason).toBe(
        "Figma doesn't allow Open Artifacts to connect yet.",
      );

      const listed = (await manageConnectors(hostedEnv, user, {
        action: "list",
      })) as {
        catalog: Array<{
          presetId: string;
          available: boolean;
          unavailableReason?: string;
        }>;
      };
      expect(
        listed.catalog.find((p) => p.presetId === "github")?.available,
      ).toBe(false);
      expect(
        listed.catalog.find((p) => p.presetId === "figma")?.available,
      ).toBe(false);

      await expect(
        manageConnectors(hostedEnv, user, {
          action: "start_oauth",
          presetId: "github",
        }),
      ).rejects.toMatchObject({ code: "connector_oauth_unavailable" });

      // Figma is catalog-unavailable: refuse upfront on both HTTP POST /oauth/start
      // and manage_connectors(start_oauth), without outbound requests or DO rows.
      const fetchSpy = vi.fn(() => {
        throw new Error("must not make outbound fetch for unavailable preset");
      });
      vi.stubGlobal("fetch", fetchSpy);

      const figmaStartRes = await req(
        R.aiConnectorsOAuthStart,
        "POST",
        { presetId: "figma" },
        hostedEnv,
      );
      expect(figmaStartRes.status).toBe(502);
      expect(await figmaStartRes.json()).toMatchObject({
        error: {
          code: "connector_oauth_unavailable",
          message: "Figma doesn't allow Open Artifacts to connect yet.",
        },
      });

      await expect(
        manageConnectors(hostedEnv, user, {
          action: "start_oauth",
          presetId: "figma",
        }),
      ).rejects.toMatchObject({
        code: "connector_oauth_unavailable",
        message: "Figma doesn't allow Open Artifacts to connect yet.",
      });

      // Even a direct DO manage({ op: "start" }) without caller-supplied unavailable
      // refuses catalog-unavailable presets like Figma.
      const directFigma = await assistant(hostedEnv, user.id).manage({
        op: "start",
        input: { presetId: "figma" },
      });
      expect(directFigma.error).toMatchObject({
        code: "connector_oauth_unavailable",
        message: "Figma doesn't allow Open Artifacts to connect yet.",
      });

      // Tainted (afterRead: true) start_oauth for unavailable presets MUST refuse
      // upfront instead of staging a dead passkey ask_effects card.
      const beforeAsks =
        (
          await hostedEnv.DB.prepare(
            "select count(*) as n from ask_effects",
          ).first<{ n: number }>()
        )?.n ?? 0;

      for (const presetId of ["github", "figma"] as const) {
        await expect(
          manageConnectors(
            hostedEnv,
            user,
            { action: "start_oauth", presetId },
            { afterRead: true },
          ),
        ).rejects.toMatchObject({ code: "connector_oauth_unavailable" });
      }

      const afterAsks =
        (
          await hostedEnv.DB.prepare(
            "select count(*) as n from ask_effects",
          ).first<{ n: number }>()
        )?.n ?? 0;
      expect(afterAsks).toBe(beforeAsks);
      expect(fetchSpy).not.toHaveBeenCalled();
    });
  });
});

describe("server broker callback, broker refresh, and auto-refresh during use (#4)", () => {
  it("completes broker callback route, encrypts tokens at rest, and auto-refreshes expired tokens on refresh and tool use", async () => {
    const { brokerEnv, hostedEnv, brokerGate } = await makeBrokerFixture();
    const spec = CONNECTOR_OAUTH_SPECS.github;
    const paths = connectorBrokerPaths("github");
    let validToken = "gh-access-v1";
    let refreshCount = 0;

    vi.stubGlobal(
      "fetch",
      async (input: URL | Request | string, init?: RequestInit) => {
        const r = new Request(input, init);
        const u = new URL(r.url);
        if (u.href === spec.tokenUrl) {
          const form = new URLSearchParams(await r.text());
          if (form.get("grant_type") === "refresh_token") {
            refreshCount++;
            expect(form.get("refresh_token")).toBe("gh-refresh-v1");
            validToken = "gh-access-v2";
            return Response.json({
              access_token: "gh-access-v2",
              token_type: "bearer",
              refresh_token: "gh-refresh-v2",
              expires_in: 3600,
            });
          }
          return Response.json({
            access_token: "gh-access-v1",
            token_type: "bearer",
            refresh_token: "gh-refresh-v1",
            expires_in: 3600,
          });
        }
        if (u.href === spec.serverUrl) {
          if (r.headers.get("authorization") !== `Bearer ${validToken}`) {
            return new Response(null, { status: 401 });
          }
          if (r.method === "GET") return new Response(null, { status: 405 });
          const rpc = (await r.json()) as {
            id?: number;
            method: string;
            params?: { protocolVersion?: string; name?: string };
          };
          if (rpc.method === "initialize") {
            return mcpSseResponse(rpc.id, {
              protocolVersion: rpc.params?.protocolVersion ?? "2025-03-26",
              serverInfo: { name: "GitHub MCP", version: "1" },
              capabilities: { tools: {} },
            });
          }
          if (rpc.method === "tools/list") {
            return mcpSseResponse(rpc.id, {
              tools: [
                {
                  name: "search_repositories",
                  annotations: { readOnlyHint: true },
                  inputSchema: { type: "object" },
                },
              ],
            });
          }
          if (rpc.method === "tools/call") {
            return mcpSseResponse(rpc.id, {
              content: [{ type: "text", text: "repo-result-ok" }],
            });
          }
          return mcpSseResponse(rpc.id, {});
        }
        throw new Error(`unexpected fetch ${u.href}`);
      },
    );

    // Give the member's DO the hosted broker config (test pool binds base env to DOs).
    const doHostedNoBinding: Env = { ...hostedEnv, BROKER: undefined };
    await runInDurableObject(
      assistant(hostedEnv, alice.userId),
      async (instance) => {
        (instance as unknown as { env: Env }).env = doHostedNoBinding;
      },
    );

    await withBrokerProps({ props: { AUTH_BROKER: brokerGate } }, async () => {
      // 1. Start brokered OAuth through server HTTP route.
      const startRes = await req(
        R.aiConnectorsOAuthStart,
        "POST",
        { presetId: "github" },
        hostedEnv,
      );
      expect(startRes.status).toBe(200);
      const { authorizeUrl, connectorId } = (await startRes.json()) as {
        authorizeUrl: string;
        connectorId: string;
      };

      // 2. Hit broker /authorize and /callback to get real bstate + install callback URL.
      const authRes = await broker.fetch(
        new Request(authorizeUrl) as never,
        brokerEnv,
      );
      expect(authRes.status).toBe(302);
      const providerLoc = authRes.headers.get("location");
      expect(providerLoc).toBeTruthy();
      const providerUrl = new URL(providerLoc ?? "");
      const brokerState = providerUrl.searchParams.get("state") ?? "";
      expect(brokerState).toBeTruthy();
      const brokerCb = await broker.fetch(
        new Request(
          `${BROKER_ORIGIN}${paths.callback}?code=upstream-code&state=${encodeURIComponent(brokerState)}`,
        ) as never,
        brokerEnv,
      );
      expect(brokerCb.status).toBe(302);
      const installLoc = brokerCb.headers.get("location");
      expect(installLoc).toBeTruthy();
      const installCbUrl = new URL(installLoc ?? "");

      // 3. Call the REAL server callback route (routes/connectors.ts lines 115-175).
      const cbRes = await req(
        `${installCbUrl.pathname}${installCbUrl.search}`,
        "GET",
        undefined,
        hostedEnv,
      );
      expect(cbRes.status).toBe(302);
      expect(cbRes.headers.get("location")).toBe(
        "/settings/connectors?connected=github",
      );

      // Verify OAuth tokens are encrypted at rest in DO storage (#10).
      await runInDurableObject(
        assistant(hostedEnv, alice.userId),
        async (_, st) => {
          const dump = JSON.stringify([...st.storage.kv.list()]);
          expect(dump).not.toContain("gh-access-v1");
          expect(dump).not.toContain("gh-refresh-v1");
        },
      );

      // 4. Expire v1 token on upstream MCP server and test auto-refresh during tool invocation (#4).
      validToken = "gh-access-v2";
      const stub = assistant(hostedEnv, alice.userId);
      const firstInvoke = await stub.invoke("github", {
        tool: "search_repositories",
        args: {},
        afterRead: false,
        allowBrokerRefresh: true,
      });
      expect(firstInvoke.brokerRefresh).toEqual({
        connectorId,
        presetId: "github",
      });

      const refreshed = await refreshBrokerConnectorTokens(
        hostedEnv,
        alice.userId,
        connectorId,
        "github",
      );
      expect(refreshed).toEqual({ ok: true });
      expect(refreshCount).toBe(1);

      const secondInvoke = await stub.invoke("github", {
        tool: "search_repositories",
        args: {},
        afterRead: false,
        allowBrokerRefresh: false,
      });
      expect(secondInvoke.error).toBeUndefined();
      expect(secondInvoke.content).toContain("repo-result-ok");

      // 5. Also verify POST /api/v1/ai/connectors/:id/refresh route handles broker refresh (#4).
      // Reset stored token back to v1 and make upstream expect v2 again.
      validToken = "gh-access-v2";
      await stub.manage({
        op: "save_broker_tokens",
        id: connectorId,
        tokens: {
          access_token: "stale-access",
          token_type: "bearer",
          refresh_token: "gh-refresh-v1",
        },
      });
      const refreshRes = await req(
        R.aiConnectorRefresh(connectorId),
        "POST",
        {},
        hostedEnv,
      );
      expect(refreshRes.status).toBe(200);
      const refreshedBody = (await refreshRes.json()) as {
        ok: boolean;
        connector: ConnectorSummary;
      };
      expect(refreshedBody.ok).toBe(true);
      expect(refreshedBody.connector.status).toBe("connected");
      expect(refreshCount).toBe(2);
    });
  });
});

describe("secret rotation, explicit header authType, and multi-account presets (#6, #7, #8)", () => {
  it("stores header connectors with authType 'header' (not 'none'), allows write policies, and rotates both bearer and header secrets via PATCH", async () => {
    let expectedAuth = "Bearer tok-1";
    let expectedKey = "api-key-1";

    vi.stubGlobal(
      "fetch",
      async (input: URL | Request | string, init?: RequestInit) => {
        const r = new Request(input, init);
        const u = new URL(r.url);
        if (u.origin === "https://bearer.example.org") {
          if (r.headers.get("authorization") !== expectedAuth)
            return new Response(null, { status: 401 });
        } else if (u.origin === "https://header.example.org") {
          if (r.headers.get("x-api-key") !== expectedKey)
            return new Response(null, { status: 401 });
        } else {
          throw new Error(`unexpected ${u.href}`);
        }
        if (r.method === "GET") return new Response(null, { status: 405 });
        const rpc = (await r.json()) as {
          id?: number;
          method: string;
          params?: { protocolVersion?: string };
        };
        if (rpc.method === "initialize") {
          return mcpSseResponse(rpc.id, {
            protocolVersion: rpc.params?.protocolVersion ?? "2025-03-26",
            serverInfo: { name: "Custom", version: "1" },
            capabilities: { tools: {} },
          });
        }
        return mcpSseResponse(rpc.id, {
          tools: [{ name: "mutate", inputSchema: { type: "object" } }],
        });
      },
    );

    // Create header auth connector (#7).
    const headerRes = await req(R.aiConnectors, "POST", {
      name: "Header API",
      serverUrl: "https://header.example.org/mcp",
      authType: "header",
      customHeaders: { "X-API-Key": "api-key-1" },
    });
    expect(headerRes.status).toBe(201);
    const { connector: headerConn } = (await headerRes.json()) as {
      connector: ConnectorSummary;
    };
    expect(headerConn.authType).toBe("header");
    expect(headerConn.headerName).toBe("X-API-Key");
    expect(headerConn.writePolicy).toBe("ask_to_write");

    // Header connector can be switched to allow_writes (not stuck read_only!).
    const policyRes = await req(R.aiConnector(headerConn.id), "PATCH", {
      writePolicy: "allow_writes",
    });
    expect(policyRes.status).toBe(200);
    expect(
      ((await policyRes.json()) as { connector: ConnectorSummary }).connector
        .writePolicy,
    ).toBe("allow_writes");

    // Rotate header API key in place (#6).
    expectedKey = "api-key-2";
    expect(
      (
        (await (
          await req(R.aiConnectorRefresh(headerConn.id), "POST", {})
        ).json()) as {
          ok: boolean;
        }
      ).ok,
    ).toBe(false);
    const rotateHeader = await req(R.aiConnector(headerConn.id), "PATCH", {
      customHeaders: { "X-API-Key": "api-key-2" },
    });
    expect(rotateHeader.status).toBe(200);
    const afterRotateHeader = (await (
      await req(R.aiConnectorRefresh(headerConn.id), "POST", {})
    ).json()) as { ok: boolean; connector: ConnectorSummary };
    expect(afterRotateHeader.ok).toBe(true);
    expect(afterRotateHeader.connector.status).toBe("connected");

    // Create bearer connector and rotate bearer token in place (#6).
    const bearerRes = await req(R.aiConnectors, "POST", {
      name: "Bearer API",
      serverUrl: "https://bearer.example.org/mcp",
      authType: "bearer",
      bearerToken: "tok-1",
    });
    expect(bearerRes.status).toBe(201);
    const { connector: bearerConn } = (await bearerRes.json()) as {
      connector: ConnectorSummary;
    };
    expectedAuth = "Bearer tok-2";
    const rotateBearer = await req(R.aiConnector(bearerConn.id), "PATCH", {
      bearerToken: "tok-2",
    });
    expect(rotateBearer.status).toBe(200);
    const afterRotateBearer = (await (
      await req(R.aiConnectorRefresh(bearerConn.id), "POST", {})
    ).json()) as { ok: boolean; connector: ConnectorSummary };
    expect(afterRotateBearer.ok).toBe(true);
    expect(afterRotateBearer.connector.status).toBe("connected");
  });

  it("allocates a unique slug when adding a second account for an already-connected preset (#8)", async () => {
    const origin = "https://mcp.linear.app";
    vi.stubGlobal(
      "fetch",
      async (input: URL | Request | string, init?: RequestInit) => {
        const r = new Request(input, init);
        const u = new URL(r.url);
        if (u.pathname === "/.well-known/oauth-protected-resource/mcp")
          return Response.json({
            resource: `${origin}/mcp`,
            authorization_servers: [origin],
          });
        if (u.pathname === "/.well-known/oauth-authorization-server")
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
          });
        if (u.pathname === "/register") {
          const meta = (await r.json()) as Record<string, unknown>;
          return Response.json(
            { ...meta, client_id: "dcr-1" },
            { status: 201 },
          );
        }
        if (u.pathname === "/token")
          return Response.json({
            access_token: "lin-access",
            token_type: "bearer",
            expires_in: 3600,
          });
        if (u.pathname === "/mcp") {
          if (r.method === "GET") return new Response(null, { status: 405 });
          const rpc = (await r.json()) as {
            id?: number;
            method: string;
            params?: { protocolVersion?: string };
          };
          if (rpc.method === "initialize")
            return mcpSseResponse(rpc.id, {
              protocolVersion: rpc.params?.protocolVersion ?? "2025-03-26",
              serverInfo: { name: "Linear", version: "1" },
              capabilities: { tools: {} },
            });
          return mcpSseResponse(rpc.id, { tools: [] });
        }
        return new Response("not found", { status: 404 });
      },
    );

    const first = (await (
      await req(R.aiConnectorsOAuthStart, "POST", { presetId: "linear" })
    ).json()) as { state: string };
    await req(
      `${R.aiConnectorsOAuthCallback}?${new URLSearchParams({ code: "c1", state: first.state, iss: origin })}`,
    );

    // Second account for already-connected Linear succeeds with slug "linear-2" (no connector_exists 409).
    const secondRes = await req(R.aiConnectorsOAuthStart, "POST", {
      presetId: "linear",
    });
    expect(secondRes.status).toBe(200);
    const second = (await secondRes.json()) as { state: string };
    const cb2 = await req(
      `${R.aiConnectorsOAuthCallback}?${new URLSearchParams({ code: "c2", state: second.state, iss: origin })}`,
    );
    expect(cb2.headers.get("location")).toBe(
      "/settings/connectors?connected=linear-2",
    );
  });
});

describe("encryption at rest, plaintext fallback, RFC 7009 revoke, key decoupling, and direct scopes (#10, #11)", () => {
  it("encrypts DCR OAuth tokens at rest, supports legacy plaintext read fallback, and sends RFC 7009 revoke on disconnect", async () => {
    const origin = "https://mcp.linear.app";
    const revoked: URLSearchParams[] = [];

    vi.stubGlobal(
      "fetch",
      async (input: URL | Request | string, init?: RequestInit) => {
        const r = new Request(input, init);
        const u = new URL(r.url);
        if (u.pathname === "/.well-known/oauth-protected-resource/mcp")
          return Response.json({
            resource: `${origin}/mcp`,
            authorization_servers: [origin],
          });
        if (u.pathname === "/.well-known/oauth-authorization-server")
          return Response.json({
            issuer: origin,
            authorization_endpoint: `${origin}/authorize`,
            token_endpoint: `${origin}/token`,
            registration_endpoint: `${origin}/register`,
            revocation_endpoint: `${origin}/revoke`,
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
          });
        if (u.pathname === "/register") {
          const meta = (await r.json()) as Record<string, unknown>;
          return Response.json(
            { ...meta, client_id: "dcr-rev" },
            { status: 201 },
          );
        }
        if (u.pathname === "/token")
          return Response.json({
            access_token: "secret-dcr-access",
            refresh_token: "secret-dcr-refresh",
            token_type: "bearer",
            expires_in: 3600,
          });
        if (u.pathname === "/revoke") {
          revoked.push(new URLSearchParams(await r.text()));
          return new Response(null, { status: 200 });
        }
        if (u.pathname === "/mcp") {
          if (r.method === "GET") return new Response(null, { status: 405 });
          const rpc = (await r.json()) as {
            id?: number;
            method: string;
            params?: { protocolVersion?: string };
          };
          if (rpc.method === "initialize")
            return mcpSseResponse(rpc.id, {
              protocolVersion: rpc.params?.protocolVersion ?? "2025-03-26",
              serverInfo: { name: "Linear", version: "1" },
              capabilities: { tools: {} },
            });
          return mcpSseResponse(rpc.id, { tools: [] });
        }
        return new Response("not found", { status: 404 });
      },
    );

    const started = (await (
      await req(R.aiConnectorsOAuthStart, "POST", { presetId: "linear" })
    ).json()) as { state: string; connectorId: string };
    await req(
      `${R.aiConnectorsOAuthCallback}?${new URLSearchParams({ code: "c1", state: started.state, iss: origin })}`,
    );

    // OAuth tokens MUST be encrypted in DO storage.
    await runInDurableObject(
      assistant(baseEnv, alice.userId),
      async (_, st) => {
        const dump = JSON.stringify([...st.storage.kv.list()]);
        expect(dump).not.toContain("secret-dcr-access");
        expect(dump).not.toContain("secret-dcr-refresh");
      },
    );

    // Disconnect triggers best-effort RFC 7009 revoke and clears local storage.
    const delRes = await req(R.aiConnector(started.connectorId), "DELETE");
    expect(delRes.status).toBe(200);
    expect(revoked).toHaveLength(1);
    expect(revoked[0].get("token")).toBe("secret-dcr-refresh");
    expect(revoked[0].get("token_type_hint")).toBe("refresh_token");
    expect(revoked[0].get("client_id")).toBe("dcr-rev");

    // Plaintext read fallback: legacy unencrypted OAuth token row still works seamlessly.
    await runInDurableObject(
      assistant(baseEnv, alice.userId),
      async (_, st) => {
        const legacyId = "legacy-plain";
        await st.storage.put(`/Open Artifacts/${legacyId}/dcr-old/token`, {
          access_token: "legacy-plain-access",
          token_type: "bearer",
        });
        const seenAuth: (string | null)[] = [];
        const manager = {
          mcpConnections: {} as Record<string, { tools: []; client: unknown }>,
          async connect(
            _url: string,
            opts: {
              reconnect: { id: string };
              transport: {
                authProvider?: {
                  tokens(): Promise<{ access_token?: string } | undefined>;
                };
              };
            },
          ) {
            const tok = await opts.transport.authProvider?.tokens();
            seenAuth.push(tok?.access_token ?? null);
            manager.mcpConnections[opts.reconnect.id] = {
              tools: [],
              client: { getServerVersion: () => ({ name: "Legacy" }) },
            };
            return {};
          },
          async closeConnection() {},
        };
        const remote = new RemoteClient(
          baseEnv,
          st,
          manager as unknown as ConstructorParameters<typeof RemoteClient>[2],
        );
        await remote.request({
          id: legacyId,
          serverUrl: `${origin}/mcp`,
          clientId: "dcr-old",
          authType: "oauth",
        });
        expect(seenAuth).toEqual(["legacy-plain-access"]);
        await remote.clear({
          id: legacyId,
          serverUrl: `${origin}/mcp`,
          clientId: "dcr-old",
          authType: "oauth",
        });
      },
    );
  });

  it("decouples sealing key via CONNECTOR_ENCRYPTION_KEY with backward-compatible fallback to SESSION_SECRET", async () => {
    const stub = assistant(baseEnv, alice.userId);
    await runInDurableObject(stub, async (_, st) => {
      const dummy = {
        mcpConnections: {},
        connect: async () => ({}),
        closeConnection: async () => {},
      } as unknown as ConstructorParameters<typeof RemoteClient>[2];

      // Seal under legacy SESSION_SECRET only.
      const legacyClient = new RemoteClient(baseEnv, st, dummy);
      const legacySecret = await legacyClient.seal("c-rot", {
        bearerToken: "legacy-tok",
      });

      // Now configure dedicated CONNECTOR_ENCRYPTION_KEY: old seal still opens!
      const key1Env: Env = {
        ...baseEnv,
        CONNECTOR_ENCRYPTION_KEY: "dedicated-connector-key-v1-0123456789",
      };
      const key1Client = new RemoteClient(key1Env, st, dummy);
      expect(
        await key1Client.credentials({
          id: "c-rot",
          serverUrl: "https://example.org/mcp",
          authType: "bearer",
          secret: legacySecret,
        }),
      ).toMatchObject({ bearerToken: "legacy-tok" });

      // New seal under CONNECTOR_ENCRYPTION_KEY CANNOT be opened by SESSION_SECRET alone.
      const newSecret = await key1Client.seal("c-rot", {
        bearerToken: "new-tok",
      });
      await expect(
        legacyClient.credentials({
          id: "c-rot",
          serverUrl: "https://example.org/mcp",
          authType: "bearer",
          secret: newSecret,
        }),
      ).rejects.toThrow();

      // Rotate to CONNECTOR_ENCRYPTION_KEY v2 with v1 in CONNECTOR_ENCRYPTION_KEY_PREVIOUS.
      const key2Env: Env = {
        ...baseEnv,
        CONNECTOR_ENCRYPTION_KEY: "dedicated-connector-key-v2-abcdefghij",
        CONNECTOR_ENCRYPTION_KEY_PREVIOUS:
          "dedicated-connector-key-v1-0123456789",
      };
      const key2Client = new RemoteClient(key2Env, st, dummy);
      expect(
        await key2Client.credentials({
          id: "c-rot",
          serverUrl: "https://example.org/mcp",
          authType: "bearer",
          secret: newSecret,
        }),
      ).toMatchObject({ bearerToken: "new-tok" });
    });
  });

  it.each([
    "github",
    "slack",
    "google-drive",
    "gmail",
    "google-calendar",
  ] as const)(
    "passes spec scopes and extra authorize params on self-hosted direct %s OAuth start (#11, #6066)",
    async (preset: StaticOAuthConnectorPreset) => {
      const spec = CONNECTOR_OAUTH_SPECS[preset];
      const authServerUrl =
        preset === "github"
          ? "https://github.com/login/oauth"
          : preset === "slack"
            ? "https://mcp.slack.com"
            : "https://accounts.google.com";
      const directEnv: Env = {
        ...baseEnv,
        [spec.clientIdVar]: `${preset}-id`,
        [spec.clientSecretVar]: `${preset}-secret`,
      };
      vi.stubGlobal("fetch", async (input: URL | Request | string) => {
        const u = new URL(input instanceof Request ? input.url : String(input));
        if (u.pathname.includes("oauth-protected-resource"))
          return Response.json({
            resource: spec.serverUrl,
            authorization_servers: [authServerUrl],
          });
        if (u.pathname.includes("oauth-authorization-server"))
          return Response.json({
            issuer: authServerUrl,
            authorization_endpoint: spec.authorizeUrl,
            token_endpoint: spec.tokenUrl,
            response_types_supported: ["code"],
            grant_types_supported: ["authorization_code", "refresh_token"],
            token_endpoint_auth_methods_supported: ["client_secret_post"],
            code_challenge_methods_supported: ["S256"],
          });
        throw new Error(`unexpected ${u.href}`);
      });

      const stub = assistant(baseEnv, alice.userId);
      await runInDurableObject(stub, async (_, st) => {
        const dummy = {
          mcpConnections: {},
          connect: async () => ({}),
          closeConnection: async () => {},
        } as unknown as ConstructorParameters<typeof RemoteClient>[2];
        const remote = new RemoteClient(directEnv, st, dummy);
        const conn: Remote = {
          id: `scope-${preset}`,
          presetId: preset,
          serverUrl: spec.serverUrl,
          authType: "oauth",
        };
        const flow = await remote.start(conn);
        const authUrl = new URL(flow.authorizeUrl);
        expect(authUrl.searchParams.get("scope")).toBe(spec.scopes);
        if (spec.extraAuthorizeParams) {
          for (const [k, v] of Object.entries(spec.extraAuthorizeParams)) {
            expect(authUrl.searchParams.get(k)).toBe(v);
          }
        }
        await remote.clear(conn);
      });
    },
  );
});
