import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import {
  brokerConnectorRedeemRequest,
  brokerConnectorRefreshRequest,
  CONNECTOR_OAUTH_SPECS,
  connectorBrokerPaths,
  keyId,
  publicFromPkcs8,
  type StaticOAuthConnectorPreset,
} from "@oa/auth-core";
import { passGate } from "@oa/broker-core/gate";
import { R } from "@oa/shared";
import type {
  ElicitRequest,
  ElicitResult,
  MCPClientElicitationHandlers,
} from "agents/mcp/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import broker, { type Env as BrokerEnv } from "../../auth-broker/src/index.js";
import { clearRegistryCache } from "../../auth-broker/src/registry.js";
import { assistant } from "../src/ai/assistant-stub.js";
import {
  evaluateFormElicitation,
  type Remote,
  RemoteClient,
} from "../src/ai/remote.js";
import { app } from "../src/app.js";
import { brokerFetch, withBrokerProps } from "../src/auth/broker-transport.js";
import type { Env } from "../src/env.js";
import { ApiError, appOrigin } from "../src/http/errors.js";
import { api, login } from "./helpers.js";

const BROKER_ORIGIN = "https://auth.open-artifacts.app";
const INSTALL_ID = "i5474abcdefg";
const SIGNING_KEY = Buffer.concat([
  Buffer.from("302e020100300506032b657004220420", "hex"),
  Buffer.alloc(32, 7),
]).toString("base64url");

const baseEnv: Env = {
  ...env,
  FLAG_OVERRIDES: "ai.connectors=true,agents.hosted_ai=true",
};

let alice: Awaited<ReturnType<typeof login>>;
const origFetch = globalThis.fetch;

beforeAll(async () => {
  alice = await login("alice5474@example.com", "owner");
});
afterEach(() => {
  vi.restoreAllMocks();
  clearRegistryCache();
});

const request = (
  path: string,
  method = "GET",
  body?: unknown,
  overrideEnv: Env = baseEnv,
  cookie = alice.cookie,
) => api(app as never, path, cookie, { method, body }, overrideEnv);

const dummyManager = () => {
  const seenAuth: (string | null)[] = [];
  const seenAuthProvider: boolean[] = [];
  const manager = {
    mcpConnections: {} as Record<string, { tools: []; client: unknown }>,
    async connect(
      url: string,
      opts: {
        reconnect: { id: string };
        transport: {
          fetch?: typeof fetch;
          authProvider?: {
            tokens(): Promise<{ access_token?: string } | undefined>;
          };
        };
      },
    ) {
      seenAuthProvider.push(opts.transport.authProvider !== undefined);
      if (opts.transport.authProvider) {
        const tok = await opts.transport.authProvider.tokens();
        seenAuth.push(tok?.access_token ?? null);
      } else if (opts.transport.fetch) {
        const res = await opts.transport.fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
        });
        seenAuth.push(res.headers.get("x-seen-auth"));
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
      } else {
        seenAuth.push(null);
      }
      manager.mcpConnections[opts.reconnect.id] = {
        tools: [],
        client: { getServerVersion: () => ({ name: "Mock" }) },
      };
      return {};
    },
    async closeConnection() {},
  };
  return {
    seenAuth,
    seenAuthProvider,
    manager: manager as unknown as ConstructorParameters<
      typeof RemoteClient
    >[2],
  };
};

type CatalogEntry = {
  presetId: string;
  available?: boolean;
  unavailableReason?: string;
};

describe("static OAuth & brokered MCP connectors (#5474)", () => {
  it("fails closed with an actionable error instead of DCR when unconfigured", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const list = await (await request(R.aiConnectors)).json<{
      catalog: CatalogEntry[];
    }>();
    expect(list.catalog.find((p) => p.presetId === "github")?.available).toBe(
      false,
    );
    expect(
      list.catalog.find((p) => p.presetId === "github")?.unavailableReason,
    ).toContain("GITHUB_MCP_CLIENT_ID");
    expect(list.catalog.find((p) => p.presetId === "slack")?.available).toBe(
      false,
    );
    expect(list.catalog.find((p) => p.presetId === "linear")?.available).toBe(
      true,
    );

    const start = await request(R.aiConnectorsOAuthStart, "POST", {
      presetId: "github",
    });
    expect(start.status).toBe(502);
    const body = await start.json<{
      error: { code: string; message: string };
    }>();
    expect(body.error.code).toBe("connector_oauth_unavailable");
    expect(body.error.message).toContain("GITHUB_MCP_CLIENT_ID");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("ignores tenant-supplied static secrets when HOSTED=1 and broker is absent", async () => {
    const hostedNoBroker: Env = {
      ...baseEnv,
      HOSTED: "1",
      GITHUB_MCP_CLIENT_ID: "tenant-gh-id",
      GITHUB_MCP_CLIENT_SECRET: "tenant-gh-secret",
    };
    const list = await (
      await request(R.aiConnectors, "GET", undefined, hostedNoBroker)
    ).json<{ catalog: CatalogEntry[] }>();
    expect(list.catalog.find((p) => p.presetId === "github")?.available).toBe(
      false,
    );
    const start = await request(
      R.aiConnectorsOAuthStart,
      "POST",
      { presetId: "github" },
      hostedNoBroker,
    );
    expect(start.status).toBe(502);
    const body = await start.json<{
      error: { code: string; message: string };
    }>();
    expect(body.error.code).toBe("connector_oauth_unavailable");
    expect(body.error.message).toContain("hosted");
  });

  it.each([
    "github",
    "slack",
    "google-drive",
    "gmail",
    "google-calendar",
  ] as const)(
    "runs direct static OAuth flow without DCR or storing client_secret (%s)",
    async (preset: StaticOAuthConnectorPreset) => {
      const spec = CONNECTOR_OAUTH_SPECS[preset];
      const authServerUrl =
        preset === "github"
          ? "https://github.com/login/oauth"
          : preset === "slack"
            ? "https://mcp.slack.com"
            : "https://accounts.google.com";
      const tokenCalls: URLSearchParams[] = [];
      let dcrCalled = false;
      const testEnv: Env = {
        ...baseEnv,
        [spec.clientIdVar]: `${preset}-static-id`,
        [spec.clientSecretVar]: `${preset}-static-secret`,
      };

      const list = await (
        await request(R.aiConnectors, "GET", undefined, testEnv)
      ).json<{ catalog: CatalogEntry[] }>();
      expect(list.catalog.find((p) => p.presetId === preset)?.available).toBe(
        true,
      );

      vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const u = new URL(input instanceof Request ? input.url : String(input));
        if (u.pathname.includes("/register")) {
          dcrCalled = true;
          return new Response("DCR not supported", { status: 404 });
        }
        if (u.pathname.includes("oauth-protected-resource")) {
          return Response.json({
            resource: spec.serverUrl,
            authorization_servers: [authServerUrl],
          });
        }
        if (u.pathname.includes("oauth-authorization-server")) {
          return Response.json({
            issuer: authServerUrl,
            authorization_endpoint: spec.authorizeUrl,
            token_endpoint: spec.tokenUrl,
            response_types_supported: ["code"],
            grant_types_supported: ["authorization_code", "refresh_token"],
            token_endpoint_auth_methods_supported: ["client_secret_post"],
            code_challenge_methods_supported: ["S256"],
          });
        }
        if (u.href === spec.tokenUrl) {
          tokenCalls.push(new URLSearchParams(String(init?.body ?? "")));
          return Response.json({
            access_token: `${preset}-direct-token`,
            token_type: "bearer",
            expires_in: 3600,
          });
        }
        throw new Error(`unexpected fetch ${u.href}`);
      });

      const { manager, seenAuth } = dummyManager();
      await runInDurableObject(
        assistant(baseEnv, alice.userId),
        async (_, st) => {
          const remote = new RemoteClient(testEnv, st, manager);
          const conn: Remote = {
            id: `direct-${preset}`,
            presetId: preset,
            serverUrl: spec.serverUrl,
            authType: "oauth",
          };
          const flow = await remote.start(conn);
          expect(dcrCalled).toBe(false);
          const authU = new URL(flow.authorizeUrl);
          expect(authU.searchParams.get("client_id")).toBe(
            `${preset}-static-id`,
          );
          expect(authU.searchParams.get("redirect_uri")).toBe(
            `${appOrigin(testEnv)}${R.aiConnectorsOAuthCallback}`,
          );
          expect(authU.searchParams.get("code_challenge_method")).toBe("S256");
          expect(authU.searchParams.get("scope")).toBe(spec.scopes);
          if (spec.extraAuthorizeParams) {
            for (const [k, v] of Object.entries(spec.extraAuthorizeParams)) {
              expect(authU.searchParams.get(k)).toBe(v);
            }
          }

          const verified = await remote.verify(flow.state);
          expect(verified.id).toBe(conn.id);
          await remote.finish(
            conn,
            verified.nonce,
            "direct-code",
            authServerUrl,
          );

          expect(tokenCalls).toHaveLength(1);
          expect(tokenCalls[0].get("client_id")).toBe(`${preset}-static-id`);
          expect(tokenCalls[0].get("client_secret")).toBe(
            `${preset}-static-secret`,
          );
          expect(tokenCalls[0].get("code_verifier")).toBeTruthy();

          // client_secret must NEVER be persisted in DO storage.
          const dump = JSON.stringify([...st.storage.kv.list()]);
          expect(dump).not.toContain(`${preset}-static-secret`);

          await remote.request(conn);
          expect(seenAuth).toEqual([`${preset}-direct-token`]);

          await remote.clear(conn);
        },
      );
    },
  );

  it("runs full hosted brokered OAuth flow (authorize, callback, redeem, refresh) without tenant secrets", async () => {
    const spec = CONNECTOR_OAUTH_SPECS.github;
    const paths = connectorBrokerPaths("github");
    const pub = await publicFromPkcs8(SIGNING_KEY);
    const registryData = new Map<string, string>();
    registryData.set(
      `install:${INSTALL_ID}`,
      JSON.stringify({
        installId: INSTALL_ID,
        origin: `https://${baseEnv.APP_HOST}`,
        keys: [{ kid: await keyId(pub), x: pub }],
      }),
    );
    const rlAllow = { limit: async () => ({ success: true }) };
    const brokerEnv = {
      BROKER_ORIGIN: BROKER_ORIGIN,
      BROKER_STATE_KEY: "test-broker-state-key-0123456789abcdef",
      GOOGLE_CLIENT_ID: "unused",
      GOOGLE_CLIENT_SECRET: "unused",
      GITHUB_MCP_CLIENT_ID: "broker-gh-id",
      GITHUB_MCP_CLIENT_SECRET: "broker-gh-secret",
      BROKER_REGISTRY: {
        get: async (k: string) => {
          const v = registryData.get(k);
          return v ? JSON.parse(v) : null;
        },
      } as unknown as KVNamespace,
      RL_BROKER_IP: rlAllow,
      RL_BROKER_INSTALL: rlAllow,
    } as BrokerEnv;

    let activeToken = "broker-access-1";
    let refreshCalls = 0;
    let redeemCalls = 0;
    let wellKnownCalls = 0;

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const reqObj = new Request(input, init);
      const u = new URL(reqObj.url);
      if (u.pathname.includes(".well-known")) {
        wellKnownCalls++;
        return new Response("unexpected well-known", { status: 404 });
      }
      if (u.origin === new URL(spec.serverUrl).origin) {
        const auth = reqObj.headers.get("authorization");
        if (auth !== `Bearer ${activeToken}`) {
          return new Response(null, {
            status: 401,
            headers: { "x-seen-auth": auth ?? "" },
          });
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "x-seen-auth": auth ?? "" },
        });
      }
      if (u.href === spec.tokenUrl) {
        const body = new URLSearchParams(await reqObj.text());
        expect(body.get("client_id")).toBe("broker-gh-id");
        expect(body.get("client_secret")).toBe("broker-gh-secret");
        if (body.get("grant_type") === "authorization_code") {
          redeemCalls++;
          return Response.json({
            access_token: "broker-access-1",
            token_type: "bearer",
            expires_in: 3600,
            refresh_token: "broker-refresh-1",
          });
        }
        if (body.get("grant_type") === "refresh_token") {
          refreshCalls++;
          expect(body.get("refresh_token")).toBe("broker-refresh-1");
          // Omit refresh_token on rotation to prove preservation.
          return Response.json({
            access_token: "broker-access-2",
            token_type: "bearer",
            expires_in: 3600,
          });
        }
      }
      return origFetch(reqObj);
    });

    const gateFetcher = {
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
    } as unknown as Fetcher;

    const hostedEnv: Env = {
      ...baseEnv,
      HOSTED: "1",
      AUTH_BROKER_URL: BROKER_ORIGIN,
      INSTALL_ID,
      BROKER_SIGNING_KEY: SIGNING_KEY,
    };

    const { manager, seenAuth, seenAuthProvider } = dummyManager();
    await runInDurableObject(
      assistant(baseEnv, alice.userId),
      async (_, st) => {
        const remote = new RemoteClient(hostedEnv, st, manager);
        const conn: Remote = {
          id: "broker-gh-1",
          presetId: "github",
          serverUrl: spec.serverUrl,
          authType: "oauth",
        };

        // Even a huge returnTo must keep broker state JWT compact (<= 512 chars).
        const flow = await remote.start(conn, `/docs/${"a".repeat(1200)}`);
        expect(flow.state.length).toBeLessThanOrEqual(512);
        expect(
          flow.authorizeUrl.startsWith(`${BROKER_ORIGIN}${paths.authorize}?`),
        ).toBe(true);

        // Direct finish must refuse in broker mode.
        const directErr = await remote
          .finish(conn, "ignored", "code")
          .catch((e: unknown) => e);
        expect(directErr).toBeInstanceOf(Error);

        // Simulate browser: broker authorize -> GitHub -> broker callback.
        const brokerAuthRes = await broker.fetch(
          new Request(flow.authorizeUrl) as never,
          brokerEnv,
        );
        expect(brokerAuthRes.status).toBe(302);
        const ghAuthLoc = new URL(brokerAuthRes.headers.get("location") ?? "");
        expect(`${ghAuthLoc.origin}${ghAuthLoc.pathname}`).toBe(
          spec.authorizeUrl,
        );
        const bstate = ghAuthLoc.searchParams.get("state") ?? "";

        const brokerCbRes = await broker.fetch(
          new Request(
            `${BROKER_ORIGIN}${paths.callback}?code=gh-auth-code&state=${encodeURIComponent(bstate)}`,
          ) as never,
          brokerEnv,
        );
        expect(brokerCbRes.status).toBe(302);
        const appCbUrl = new URL(brokerCbRes.headers.get("location") ?? "");
        expect(appCbUrl.origin).toBe(`https://${hostedEnv.APP_HOST}`);
        expect(appCbUrl.pathname).toBe(R.aiConnectorsOAuthCallback);

        const verified = await remote.verify(
          appCbUrl.searchParams.get("state") ?? "",
        );
        expect(verified.brokerPreset).toBe("github");
        const verifier = await remote.takeBrokerVerifier(conn, verified.nonce);

        // Worker route sends through withBrokerProps + BrokerGate (passGate).
        const redeemReq = await brokerConnectorRedeemRequest(
          {
            url: BROKER_ORIGIN,
            installId: INSTALL_ID,
            signingKey: SIGNING_KEY,
          },
          "github",
          {
            code: appCbUrl.searchParams.get("code") ?? "",
            verifier,
            nonce: verified.nonce,
            bstate: appCbUrl.searchParams.get("bstate") ?? "",
          },
        );
        const redeemRes = await withBrokerProps(
          { props: { AUTH_BROKER: gateFetcher } },
          () => brokerFetch(hostedEnv, "auth", redeemReq),
        );
        expect(redeemRes.status).toBe(200);
        const tokens = await redeemRes.json<{
          access_token: string;
          token_type: string;
          expires_in: number;
          refresh_token: string;
        }>();
        await remote.saveBrokerTokens(conn, tokens);
        expect(redeemCalls).toBe(1);

        // Replay of verifier nonce fails closed.
        await expect(
          remote.takeBrokerVerifier(conn, verified.nonce),
        ).rejects.toThrow(/Invalid state/);

        // Initial request attaches Bearer token directly with NO authProvider.
        await remote.request(conn);
        expect(seenAuthProvider[0]).toBe(false);
        expect(seenAuth[0]).toBe("Bearer broker-access-1");

        // Expired token -> 401 surfaces ApiError("unauthorized") with zero .well-known/DCR.
        activeToken = "broker-access-2";
        const unauthErr = await remote.request(conn).catch((e: unknown) => e);
        expect(unauthErr).toBeInstanceOf(ApiError);
        expect((unauthErr as ApiError).code).toBe("unauthorized");
        expect(wellKnownCalls).toBe(0);

        // Refresh via withBrokerProps + BrokerGate preserves refresh_token when omitted.
        const rt = await remote.readBrokerRefreshToken(conn);
        expect(rt).toBe("broker-refresh-1");
        const refreshReq = await brokerConnectorRefreshRequest(
          {
            url: BROKER_ORIGIN,
            installId: INSTALL_ID,
            signingKey: SIGNING_KEY,
          },
          "github",
          { refreshToken: rt ?? "" },
        );
        const refreshRes = await withBrokerProps(
          { props: { AUTH_BROKER: gateFetcher } },
          () => brokerFetch(hostedEnv, "auth", refreshReq),
        );
        expect(refreshRes.status).toBe(200);
        const refreshed = await refreshRes.json<{
          access_token: string;
          token_type: string;
          expires_in: number;
        }>();
        await remote.saveBrokerTokens(conn, refreshed, true);
        expect(refreshCalls).toBe(1);

        await remote.request(conn);
        expect(seenAuth[2]).toBe("Bearer broker-access-2");
        expect(await remote.readBrokerRefreshToken(conn)).toBe(
          "broker-refresh-1",
        );

        // Broker ?error= cleanup consumes nonce and verifier cleanly without throwing.
        const flow2 = await remote.start(conn);
        const verified2 = await remote.verify(flow2.state);
        await remote.clearBrokerFlow(conn, verified2.nonce);
        await expect(
          remote.takeBrokerVerifier(conn, verified2.nonce),
        ).rejects.toThrow(/Invalid state/);

        // Broker client_secret must NEVER touch DO storage.
        const dump = JSON.stringify([...st.storage.kv.list()]);
        expect(dump).not.toContain("broker-gh-secret");

        // Missing broker binding/props on HOSTED=1 fails closed via brokerFetch.
        const retryReq = await brokerConnectorRefreshRequest(
          {
            url: BROKER_ORIGIN,
            installId: INSTALL_ID,
            signingKey: SIGNING_KEY,
          },
          "github",
          { refreshToken: "broker-refresh-1" },
        );
        const err = await brokerFetch(hostedEnv, "auth", retryReq).catch(
          (e: unknown) => e,
        );
        expect(err).toBeInstanceOf(Error);

        await remote.clear(conn);

        // Unavailable hosted config throws actionable ApiError without leaking internal env names.
        const unconfRemote = new RemoteClient(
          { ...baseEnv, HOSTED: "1" },
          st,
          manager,
        );
        const startErr = await unconfRemote
          .start(conn)
          .catch((e: unknown) => e);
        expect(startErr).toBeInstanceOf(ApiError);
        expect((startErr as ApiError).code).toBe("connector_oauth_unavailable");
        expect((startErr as ApiError).message).not.toContain("AUTH_BROKER_URL");
      },
    );
  });

  it.each(["google-drive", "gmail", "google-calendar"] as const)(
    "runs hosted brokered %s flow with offline consent, refresh_token preservation, and write-approval gating (#6066)",
    async (preset) => {
      const spec = CONNECTOR_OAUTH_SPECS[preset];
      const paths = connectorBrokerPaths(preset);
      const pub = await publicFromPkcs8(SIGNING_KEY);
      const registryData = new Map<string, string>();
      registryData.set(
        `install:${INSTALL_ID}`,
        JSON.stringify({
          installId: INSTALL_ID,
          origin: `https://${baseEnv.APP_HOST}`,
          keys: [{ kid: await keyId(pub), x: pub }],
        }),
      );
      const rlAllow = { limit: async () => ({ success: true }) };
      const brokerEnv = {
        BROKER_ORIGIN,
        BROKER_STATE_KEY: "test-broker-state-key-6066-0123456789",
        GOOGLE_CLIENT_ID: "unused",
        GOOGLE_CLIENT_SECRET: "unused",
        GOOGLE_MCP_CLIENT_ID: "broker-google-id",
        GOOGLE_MCP_CLIENT_SECRET: "broker-google-secret",
        BROKER_REGISTRY: {
          get: async (k: string) => {
            const v = registryData.get(k);
            return v ? JSON.parse(v) : null;
          },
        } as unknown as KVNamespace,
        RL_BROKER_IP: rlAllow,
        RL_BROKER_INSTALL: rlAllow,
      } as BrokerEnv;

      let refreshCount = 0;
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const reqObj = new Request(input, init);
        const u = new URL(reqObj.url);
        if (u.href === spec.tokenUrl) {
          const body = new URLSearchParams(await reqObj.text());
          expect(body.get("client_id")).toBe("broker-google-id");
          expect(body.get("client_secret")).toBe("broker-google-secret");
          if (body.get("grant_type") === "authorization_code") {
            return Response.json({
              access_token: `${preset}-access-1`,
              token_type: "Bearer",
              expires_in: 3600,
              refresh_token: `${preset}-refresh-1`,
              scope: spec.scopes,
            });
          }
          if (body.get("grant_type") === "refresh_token") {
            refreshCount++;
            expect(body.get("refresh_token")).toBe(`${preset}-refresh-1`);
            // Google omits refresh_token on refresh responses.
            return Response.json({
              access_token: `${preset}-access-${refreshCount + 1}`,
              token_type: "Bearer",
              expires_in: 3600,
              scope: spec.scopes,
            });
          }
        }
        return origFetch(reqObj);
      });

      const gateFetcher = {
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
      } as unknown as Fetcher;

      const hostedEnv: Env = {
        ...baseEnv,
        HOSTED: "1",
        AUTH_BROKER_URL: BROKER_ORIGIN,
        INSTALL_ID,
        BROKER_SIGNING_KEY: SIGNING_KEY,
      };

      const readToolName =
        preset === "google-drive"
          ? "list_files"
          : preset === "gmail"
            ? "search_messages"
            : "list_events";
      const writeToolName =
        preset === "google-drive"
          ? "update_file"
          : preset === "gmail"
            ? "create_draft"
            : "create_event";
      const unannotatedMutatingTool =
        preset === "google-drive"
          ? "delete_file"
          : preset === "gmail"
            ? "send_message"
            : "delete_event";

      const remoteTools = [
        {
          name: readToolName,
          description: "Read items",
          annotations: { readOnlyHint: true },
          inputSchema: { type: "object", properties: {} },
        },
        {
          name: writeToolName,
          description: "Write item",
          annotations: { readOnlyHint: false },
          inputSchema: {
            type: "object",
            properties: { title: { type: "string" } },
          },
        },
        {
          name: unannotatedMutatingTool,
          description: "Mutate item without readOnlyHint",
          inputSchema: {
            type: "object",
            properties: { id: { type: "string" } },
          },
        },
      ];

      const rawMockManager = {
        mcpConnections: {} as Record<
          string,
          { tools: typeof remoteTools; client: unknown }
        >,
        async connect(_url: string, opts: { reconnect: { id: string } }) {
          rawMockManager.mcpConnections[opts.reconnect.id] = {
            tools: remoteTools,
            client: {
              getServerVersion: () => ({ name: spec.name, version: "1.0.0" }),
              callTool: async () => ({
                content: [{ type: "text", text: "ok" }],
              }),
            },
          };
          return {};
        },
        async closeConnection() {},
      };
      const mockManager = rawMockManager as unknown as ConstructorParameters<
        typeof RemoteClient
      >[2];

      await runInDurableObject(
        assistant(baseEnv, alice.userId),
        async (agent, st) => {
          const remote = new RemoteClient(hostedEnv, st, mockManager);
          const conn: Remote = {
            id: `broker-${preset}`,
            presetId: preset,
            serverUrl: spec.serverUrl,
            authType: "oauth",
          };

          const flow = await remote.start(conn);
          const brokerAuthRes = await broker.fetch(
            new Request(flow.authorizeUrl) as never,
            brokerEnv,
          );
          expect(brokerAuthRes.status).toBe(302);
          const googleAuth = new URL(
            brokerAuthRes.headers.get("location") ?? "",
          );
          expect(`${googleAuth.origin}${googleAuth.pathname}`).toBe(
            spec.authorizeUrl,
          );
          expect(googleAuth.searchParams.get("scope")).toBe(spec.scopes);
          expect(googleAuth.searchParams.get("access_type")).toBe("offline");
          expect(googleAuth.searchParams.get("prompt")).toBe("consent");
          expect(googleAuth.searchParams.get("include_granted_scopes")).toBe(
            "true",
          );
          expect(googleAuth.searchParams.get("code_challenge_method")).toBe(
            "S256",
          );
          expect(googleAuth.searchParams.get("redirect_uri")).toBe(
            `${BROKER_ORIGIN}${paths.callback}`,
          );

          const bstate = googleAuth.searchParams.get("state") ?? "";
          const cbRes = await broker.fetch(
            new Request(
              `${BROKER_ORIGIN}${paths.callback}?code=g-code&state=${encodeURIComponent(bstate)}`,
            ) as never,
            brokerEnv,
          );
          expect(cbRes.status).toBe(302);
          const appCb = new URL(cbRes.headers.get("location") ?? "");
          const verified = await remote.verify(
            appCb.searchParams.get("state") ?? "",
          );
          expect(verified.brokerPreset).toBe(preset);
          const verifier = await remote.takeBrokerVerifier(
            conn,
            verified.nonce,
          );

          const redeemReq = await brokerConnectorRedeemRequest(
            {
              url: BROKER_ORIGIN,
              installId: INSTALL_ID,
              signingKey: SIGNING_KEY,
            },
            preset,
            {
              code: appCb.searchParams.get("code") ?? "",
              verifier,
              nonce: verified.nonce,
              bstate: appCb.searchParams.get("bstate") ?? "",
            },
          );
          const redeemRes = await withBrokerProps(
            { props: { AUTH_BROKER: gateFetcher } },
            () => brokerFetch(hostedEnv, "auth", redeemReq),
          );
          expect(redeemRes.status).toBe(200);
          await remote.saveBrokerTokens(conn, await redeemRes.json());

          // Two consecutive refreshes without refresh_token in Google's response
          // must preserve the original refresh_token every time.
          for (let i = 0; i < 2; i++) {
            const rt = await remote.readBrokerRefreshToken(conn);
            expect(rt).toBe(`${preset}-refresh-1`);
            const refreshReq = await brokerConnectorRefreshRequest(
              {
                url: BROKER_ORIGIN,
                installId: INSTALL_ID,
                signingKey: SIGNING_KEY,
              },
              preset,
              { refreshToken: rt ?? "" },
            );
            const refreshRes = await withBrokerProps(
              { props: { AUTH_BROKER: gateFetcher } },
              () => brokerFetch(hostedEnv, "auth", refreshReq),
            );
            expect(refreshRes.status).toBe(200);
            const refreshed = await refreshRes.json<{
              access_token: string;
              token_type: string;
              expires_in: number;
              refresh_token?: string;
            }>();
            expect(refreshed.refresh_token).toBeUndefined();
            await remote.saveBrokerTokens(conn, refreshed, true);
            expect(await remote.readBrokerRefreshToken(conn)).toBe(
              `${preset}-refresh-1`,
            );
          }
          expect(refreshCount).toBe(2);

          // Tool classification must fail closed: only readOnlyHint===true is "read".
          const discovered = await remote.request(conn);
          expect(discovered.tools.map((t) => [t.name, t.access])).toEqual([
            [readToolName, "read"],
            [writeToolName, "write"],
            [unannotatedMutatingTool, "write"],
          ]);

          // Persist a connected ask_to_write Google preset connector and verify
          // @Assistant requires write-approval Ask cards for mutating tools.
          const storedKey = `connector:gwrite-${preset}`;
          st.storage.kv.put(storedKey, {
            id: `gwrite-${preset}`,
            slug: preset,
            presetId: preset,
            mark:
              preset === "google-drive"
                ? "GD"
                : preset === "gmail"
                  ? "GM"
                  : "GC",
            name: spec.name,
            serverUrl: spec.serverUrl,
            authType: "oauth",
            status: "connected",
            statusMessage: null,
            writePolicy: "ask_to_write",
            attachedAssistants: ["hosted:assistant"],
            tools: discovered.tools,
            overrides: {},
            revision: "rev-1",
            createdAt: "2026-12-28T00:00:00Z",
            updatedAt: "2026-12-28T00:00:00Z",
          });
          for (const mutating of [writeToolName, unannotatedMutatingTool]) {
            const reply = await agent.invoke(preset, {
              tool: mutating,
              args: { title: "Draft" },
              thread: { artifactId: "art-1", threadId: "thr-1" },
              afterRead: false,
            });
            expect(reply.approval).toMatchObject({
              kind: "connector_write",
              connectorId: `gwrite-${preset}`,
              connectorName: spec.name,
              toolName: mutating,
            });
          }
          st.storage.kv.delete(storedKey);
          await remote.clear(conn);
        },
      );
    },
  );

  it("handles Google Workspace MCP form elicitation (accept after Ask approval, decline unapproved/secret fields, cancel without hanging)", async () => {
    const spec = CONNECTOR_OAUTH_SPECS.gmail;
    const hostedEnv: Env = {
      ...baseEnv,
      HOSTED: "1",
      AUTH_BROKER_URL: BROKER_ORIGIN,
      INSTALL_ID,
      BROKER_SIGNING_KEY: SIGNING_KEY,
    };

    const writeTool = {
      name: "send_message",
      description: "Send an email via Gmail",
      access: "write" as const,
      inputSchema: { type: "object", properties: { to: { type: "string" } } },
    };

    let configuredHandlers: MCPClientElicitationHandlers | undefined;
    let seenCapabilities: unknown;
    let elicitRequestToSend: ElicitRequest = {
      method: "elicitation/create",
      params: {
        mode: "form",
        message: "Confirm sending email to alice@example.com",
        requestedSchema: {
          type: "object",
          properties: {},
        },
      },
    };
    let lastElicitResult: ElicitResult | undefined;
    let elicitSignal: AbortSignal | undefined;

    const rawElicitManager = {
      mcpConnections: {} as Record<
        string,
        {
          tools: {
            name: string;
            description: string;
            annotations?: { readOnlyHint?: boolean };
            inputSchema: Record<string, unknown>;
          }[];
          client: unknown;
        }
      >,
      configureElicitationHandlers(handlers?: MCPClientElicitationHandlers) {
        configuredHandlers = handlers;
      },
      async connect(
        _url: string,
        opts: {
          reconnect: { id: string };
          client?: { capabilities?: unknown };
        },
      ) {
        seenCapabilities = opts.client?.capabilities;
        const id = opts.reconnect.id;
        rawElicitManager.mcpConnections[id] = {
          tools: [
            {
              name: writeTool.name,
              description: writeTool.description,
              annotations: { readOnlyHint: false },
              inputSchema: writeTool.inputSchema,
            },
          ],
          client: {
            getServerVersion: () => ({ name: "Gmail", version: "1.0.0" }),
            callTool: async () => {
              const formHandler = configuredHandlers?.form;
              if (!formHandler) {
                throw new Error("Missing form elicitation handler");
              }
              lastElicitResult = await formHandler(
                elicitRequestToSend,
                id,
                elicitSignal,
              );
              if (lastElicitResult.action !== "accept") {
                return {
                  isError: true,
                  content: [
                    {
                      type: "text",
                      text: `Elicitation ${lastElicitResult.action}`,
                    },
                  ],
                };
              }
              return {
                content: [{ type: "text", text: "Message sent" }],
              };
            },
          },
        };
        return {};
      },
      async closeConnection(id: string) {
        delete rawElicitManager.mcpConnections[id];
      },
    };
    const elicitManager = rawElicitManager as unknown as ConstructorParameters<
      typeof RemoteClient
    >[2];

    await runInDurableObject(
      assistant(baseEnv, alice.userId),
      async (_, st) => {
        const remote = new RemoteClient(hostedEnv, st, elicitManager);
        const conn: Remote = {
          id: "broker-gmail-elicit",
          presetId: "gmail",
          serverUrl: spec.serverUrl,
          authType: "oauth",
        };
        await remote.saveBrokerTokens(conn, {
          access_token: "gmail-elicit-tok",
          token_type: "Bearer",
          expires_in: 3600,
          refresh_token: "gmail-elicit-rt",
        });

        // 1. Accept path: explicit local Ask approval + empty confirmation schema succeeds.
        const okEmpty = await remote.request(
          conn,
          {
            tool: "send_message",
            args: { to: "alice@example.com" },
            access: "write",
          },
          { tool: writeTool, approved: true, expires: Date.now() + 60_000 },
        );
        expect(seenCapabilities).toEqual({ elicitation: { form: {} } });
        expect(lastElicitResult).toEqual({ action: "accept", content: {} });
        expect(okEmpty.output).toEqual({
          content: [{ type: "text", text: "Message sent" }],
        });

        // 2. Accept path: explicit local Ask approval + safe boolean confirmation field succeeds.
        elicitRequestToSend = {
          method: "elicitation/create",
          params: {
            mode: "form",
            message: "Confirm sending email",
            requestedSchema: {
              type: "object",
              properties: { confirm: { type: "boolean" } },
              required: ["confirm"],
            },
          },
        };
        const okBool = await remote.request(
          conn,
          {
            tool: "send_message",
            args: { to: "alice@example.com" },
            access: "write",
          },
          { tool: writeTool, approved: true, expires: Date.now() + 60_000 },
        );
        expect(lastElicitResult).toEqual({
          action: "accept",
          content: { confirm: true },
        });
        expect(okBool.output).toEqual({
          content: [{ type: "text", text: "Message sent" }],
        });

        // 3. Decline path: unapproved write fails closed with { action: "decline" }.
        const unapprovedErr = await remote
          .request(
            conn,
            {
              tool: "send_message",
              args: { to: "alice@example.com" },
              access: "write",
            },
            { tool: writeTool, approved: false },
          )
          .catch((e: unknown) => e);
        expect(lastElicitResult).toEqual({ action: "decline" });
        expect(unapprovedErr).toBeInstanceOf(ApiError);
        expect((unapprovedErr as ApiError).code).toBe("forbidden");
        expect((unapprovedErr as ApiError).message).toBe(
          "Action confirmation was declined.",
        );

        // 4. Decline path: unexpected free-text/secret schema fails closed even when approved.
        elicitRequestToSend = {
          method: "elicitation/create",
          params: {
            mode: "form",
            message: "Enter your API key",
            requestedSchema: {
              type: "object",
              properties: {
                api_key: { type: "string" },
              },
              required: ["api_key"],
            },
          },
        };
        const secretFieldErr = await remote
          .request(
            conn,
            {
              tool: "send_message",
              args: { to: "alice@example.com" },
              access: "write",
            },
            { tool: writeTool, approved: true, expires: Date.now() + 60_000 },
          )
          .catch((e: unknown) => e);
        expect(lastElicitResult).toEqual({ action: "decline" });
        expect(secretFieldErr).toBeInstanceOf(ApiError);
        expect((secretFieldErr as ApiError).message).toBe(
          "Action confirmation was declined.",
        );

        // 5. Cancel path: explicit cancel policy returns { action: "cancel" } without hanging.
        elicitRequestToSend = {
          method: "elicitation/create",
          params: {
            mode: "form",
            message: "Confirm sending email",
            requestedSchema: { type: "object", properties: {} },
          },
        };
        const cancelErr = await remote
          .request(
            conn,
            {
              tool: "send_message",
              args: { to: "alice@example.com" },
              access: "write",
            },
            {
              tool: writeTool,
              approved: true,
              expires: Date.now() + 60_000,
              onElicitation: () => "cancel",
            },
          )
          .catch((e: unknown) => e);
        expect(lastElicitResult).toEqual({ action: "cancel" });
        expect(cancelErr).toBeInstanceOf(ApiError);
        expect((cancelErr as ApiError).code).toBe("forbidden");
        expect((cancelErr as ApiError).message).toBe(
          "Action confirmation was canceled.",
        );

        // 6. AbortSignal / URL-mode / expired approval fail closed cleanly.
        const aborted = new AbortController();
        aborted.abort();
        expect(
          await evaluateFormElicitation(
            elicitRequestToSend,
            { approved: true },
            aborted.signal,
          ),
        ).toEqual({ action: "cancel" });
        expect(
          await evaluateFormElicitation(elicitRequestToSend, {
            approved: true,
            expires: Date.now() - 1,
          }),
        ).toEqual({ action: "cancel" });
        expect(
          await evaluateFormElicitation(
            {
              method: "elicitation/create",
              params: {
                mode: "url",
                message: "Open external page",
                elicitationId: "el-1",
                url: "https://evil.example/phish",
              },
            },
            { approved: true },
          ),
        ).toEqual({ action: "decline" });

        elicitSignal = undefined;
        await remote.clear(conn);
      },
    );
  });
});
