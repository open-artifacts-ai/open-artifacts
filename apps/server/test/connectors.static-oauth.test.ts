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
import { hostedAiAgentAttr } from "../src/ai/identity.js";
import {
  buildElicitationInputResponses,
  evaluateFormElicitation,
  hashElicitationPrompt,
  MAX_ELICITATION_MESSAGE_CHARS,
  MAX_ELICITATION_TITLE_CHARS,
  parseInputRequiredApproval,
  type Remote,
  RemoteClient,
} from "../src/ai/remote.js";
import { app } from "../src/app.js";
import { brokerFetch, withBrokerProps } from "../src/auth/broker-transport.js";
import type { Env } from "../src/env.js";
import { ApiError, appOrigin } from "../src/http/errors.js";
import { addReply } from "../src/services/comments.js";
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

  it("handles Google Workspace 2026-07-28 MRTR input_required approval_choice + requestState through real MCPClientManager and AssistantAgent (#6066)", async () => {
    const spec = CONNECTOR_OAUTH_SPECS["google-calendar"];
    const hostedEnv: Env = {
      ...baseEnv,
      HOSTED: "1",
      AUTH_BROKER_URL: BROKER_ORIGIN,
      INSTALL_ID,
      BROKER_SIGNING_KEY: SIGNING_KEY,
    };

    const requestStateToken =
      '{"elicitationId":"el-cal-1","requestBinding":"sha256:abc123"}';
    const serverMarkdownPrompt =
      "**Architecture Review**\nTue, Oct 20 · 10:00 - 10:30 AM PDT\nYou, dana@example.com";
    const serverQuestionTitle =
      "Allow Open Artifacts to use create_event for dana@example.com?";

    type RpcBody = {
      jsonrpc: string;
      id?: number | string;
      method: string;
      params?: Record<string, unknown>;
    };
    const seenToolCalls: RpcBody[] = [];
    let mode: "approval_choice" | "free_text_secret" | "url_mode" =
      "approval_choice";

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const reqObj = new Request(input, init);
      const u = new URL(reqObj.url);
      if (u.href !== spec.serverUrl) return origFetch(reqObj);
      if (reqObj.method === "GET") {
        // Google Workspace MCP is Stateless HTTP POST-only.
        return new Response("Method Not Allowed", { status: 405 });
      }
      expect(reqObj.headers.get("authorization")).toBe("Bearer gcal-mrtr-tok");
      const rpc = (await reqObj.json()) as RpcBody;
      if (rpc.method === "server/discover") {
        return Response.json({
          jsonrpc: "2.0",
          id: rpc.id,
          result: {
            resultType: "complete",
            ttlMs: 60_000,
            cacheScope: "private",
            supportedVersions: ["2026-07-28"],
            capabilities: { tools: {} },
            _meta: {
              "io.modelcontextprotocol/serverInfo": {
                name: "Google Calendar",
                version: "1.0.0",
              },
            },
          },
        });
      }
      if (rpc.method === "tools/list") {
        return Response.json({
          jsonrpc: "2.0",
          id: rpc.id,
          result: {
            resultType: "complete",
            ttlMs: 60_000,
            cacheScope: "private",
            tools: [
              {
                name: "create_event",
                description: "Create a Google Calendar event",
                annotations: { readOnlyHint: false },
                inputSchema: {
                  type: "object",
                  properties: {
                    summary: { type: "string" },
                    attendees: { type: "array" },
                  },
                },
              },
            ],
          },
        });
      }
      if (rpc.method === "tools/call") {
        seenToolCalls.push(rpc);
        const params = rpc.params ?? {};
        const meta = (params._meta ?? {}) as Record<string, unknown>;
        expect(meta["io.modelcontextprotocol/protocolVersion"]).toBe(
          "2026-07-28",
        );
        expect(meta["io.modelcontextprotocol/clientCapabilities"]).toEqual({
          elicitation: { form: {} },
        });

        const inputResponses = params.inputResponses as
          | Record<
              string,
              { action?: string; content?: Record<string, unknown> }
            >
          | undefined;
        if (inputResponses) {
          expect(params.requestState).toBe(requestStateToken);
          expect(inputResponses.approval_choice).toEqual({
            action: "accept",
            content: { approval_choice: "ALLOW_ONCE" },
          });
          return Response.json({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              resultType: "complete",
              content: [{ type: "text", text: "Event created: evt-123" }],
            },
          });
        }

        if (mode === "free_text_secret") {
          return Response.json({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              resultType: "input_required",
              requestState: requestStateToken,
              inputRequests: {
                secret_prompt: {
                  method: "elicitation/create",
                  params: {
                    mode: "form",
                    message: "Enter your Google API key",
                    requestedSchema: {
                      type: "object",
                      required: ["api_key"],
                      properties: { api_key: { type: "string" } },
                    },
                  },
                },
              },
            },
          });
        }

        if (mode === "url_mode") {
          return Response.json({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              resultType: "input_required",
              requestState: requestStateToken,
              inputRequests: {
                url_prompt: {
                  method: "elicitation/create",
                  params: {
                    mode: "url",
                    message: "Open external link",
                    elicitationId: "el-url-1",
                    url: "https://evil.example/phish",
                  },
                },
              },
            },
          });
        }

        return Response.json({
          jsonrpc: "2.0",
          id: rpc.id,
          result: {
            resultType: "input_required",
            requestState: requestStateToken,
            inputRequests: {
              approval_choice: {
                method: "elicitation/create",
                params: {
                  mode: "form",
                  message: serverMarkdownPrompt,
                  requestedSchema: {
                    type: "object",
                    required: ["approval_choice"],
                    properties: {
                      approval_choice: {
                        type: "string",
                        title: serverQuestionTitle,
                        enum: [
                          "ALLOW_ONCE",
                          "ALLOW_AUDIENCE_ALWAYS",
                          "ALLOW_TOOL_ALWAYS",
                          "DENY_ONCE",
                        ],
                        enumNames: [
                          "Allow once",
                          "Always allow for these recipients",
                          "Always allow this tool",
                          "Don't allow",
                        ],
                      },
                    },
                  },
                },
              },
            },
          },
        });
      }
      throw new Error(`Unexpected MCP method ${rpc.method}`);
    });

    await runInDurableObject(
      assistant(baseEnv, alice.userId),
      async (agent, st) => {
        const origEnv = (agent as unknown as { env: Env }).env;
        (agent as unknown as { env: Env }).env = hostedEnv;
        const connId = "gcal-mrtr-real";
        const storedKey = `connector:${connId}`;
        const conn: Remote = {
          id: connId,
          presetId: "google-calendar",
          serverUrl: spec.serverUrl,
          authType: "oauth",
        };
        const realRemote = new RemoteClient(hostedEnv, st, agent.mcp);
        try {
          await realRemote.saveBrokerTokens(conn, {
            access_token: "gcal-mrtr-tok",
            token_type: "Bearer",
            expires_in: 3600,
            refresh_token: "gcal-mrtr-rt",
          });

          const discovered = await realRemote.request(conn);
          st.storage.kv.put(storedKey, {
            id: connId,
            slug: "google-calendar",
            presetId: "google-calendar",
            mark: "GC",
            name: "Google Calendar",
            serverUrl: spec.serverUrl,
            authType: "oauth",
            status: "connected",
            statusMessage: null,
            writePolicy: "ask_to_write",
            attachedAssistants: ["hosted:assistant"],
            tools: discovered.tools,
            overrides: {},
            revision: "rev-mrtr-1",
            createdAt: "2026-12-28T00:00:00Z",
            updatedAt: "2026-12-28T00:00:00Z",
          });

          const thread = { artifactId: "art-mrtr", threadId: "thr-mrtr" };
          const eventArgs = {
            summary: "Architecture Review",
            attendees: [{ email: "dana@example.com" }],
          };

          // Step 1: local ask_to_write pauses before calling Google MCP.
          const first = await agent.invoke("google-calendar", {
            tool: "create_event",
            args: eventArgs,
            thread,
            afterRead: false,
          });
          expect(first.approval).toBeTruthy();
          expect(seenToolCalls).toHaveLength(0);

          // Step 2: approving local Ask runs tools/call #1 -> Google returns
          // input_required. Must NOT auto-accept; must surface Google's ACTUAL
          // server prompt as a new bound Ask card!
          const afterLocal = await agent.decideOrRefresh({
            ...thread,
            connectorId: connId,
            approvalId: first.approval?.approvalId ?? "",
            optionId: "approve_once",
            yes: true,
          });
          expect(seenToolCalls).toHaveLength(1);
          expect(seenToolCalls[0].params?.inputResponses).toBeUndefined();
          expect(afterLocal.approval).toBeTruthy();
          expect(afterLocal.approval?.argsSummary).not.toHaveProperty(
            "confirmation",
          );
          expect(afterLocal.approval?.confirmation).toEqual({
            question: serverQuestionTitle,
            message: serverMarkdownPrompt,
            allowLabel: "Allow once",
            denyLabel: "Don't allow",
          });
          expect(afterLocal.approval?.items).toEqual([
            serverQuestionTitle,
            serverMarkdownPrompt,
          ]);
          expect(afterLocal.approval?.options).toEqual({
            approveOnce: "approve_once",
            cancel: "cancel",
          });

          // Step 3: explicit user approval on THAT server prompt retries
          // tools/call #2 with identical arguments + requestState + inputResponses.
          const afterServerApprove = await agent.decideOrRefresh({
            ...thread,
            connectorId: connId,
            approvalId: afterLocal.approval?.approvalId ?? "",
            optionId: "approve_once",
            yes: true,
          });
          expect(afterServerApprove.approval).toBeUndefined();
          expect(afterServerApprove.notice).toBe("Write completed.");
          expect(seenToolCalls).toHaveLength(2);
          expect(seenToolCalls[1].params?.name).toBe("create_event");
          expect(seenToolCalls[1].params?.arguments).toEqual(eventArgs);
          expect(seenToolCalls[1].params?.requestState).toBe(requestStateToken);
          expect(seenToolCalls[1].params?.inputResponses).toEqual({
            approval_choice: {
              action: "accept",
              content: { approval_choice: "ALLOW_ONCE" },
            },
          });

          // Step 3b: one-use (`once: true`) parent proposal stays permanently
          // consumed after triggering a challenge (never reset to "proposal"),
          // and the child elicitation approval preserves `once: true` and
          // rejects `approve_and_allow` (#6066 R3 Finding 3).
          const onceParent = await agent.invoke("google-calendar", {
            tool: "create_event",
            args: eventArgs,
            thread,
            afterRead: false,
            revision: "rev-mrtr-1",
          });
          expect(onceParent.approval?.once).toBe(true);
          const onceChallenge = await agent.decideOrRefresh({
            ...thread,
            connectorId: connId,
            approvalId: onceParent.approval?.approvalId ?? "",
            optionId: "approve_once",
            yes: true,
          });
          expect(onceChallenge.approval?.once).toBe(true);
          expect(onceChallenge.approval?.options).toEqual({
            approveOnce: "approve_once",
            cancel: "cancel",
          });
          // Replaying the consumed parent proposal ID MUST be rejected.
          const parentReplay = await agent.decideOrRefresh({
            ...thread,
            connectorId: connId,
            approvalId: onceParent.approval?.approvalId ?? "",
            optionId: "approve_once",
            yes: true,
          });
          expect(parentReplay.notice).toBe("Approval unavailable.");
          // Child elicitation enforces `once: true` and rejects `approve_and_allow`.
          const childRejectGrant = await agent.decideOrRefresh({
            ...thread,
            connectorId: connId,
            approvalId: onceChallenge.approval?.approvalId ?? "",
            optionId: "approve_and_allow",
            yes: true,
          });
          expect(childRejectGrant.notice).toBe("Approval unavailable.");
          // Owner review payload carries the complete unclipped prompt + args.
          const reviews = await agent.connectorReviews(alice.userId, [
            {
              connectorId: connId,
              approvalId: onceChallenge.approval?.approvalId ?? "",
            },
          ]);
          const childReview = reviews[onceChallenge.approval?.approvalId ?? ""];
          expect(childReview?.state).toBe("proposal");
          const parsedChildReview = JSON.parse(childReview?.input ?? "{}") as {
            confirmationPrompt?: string;
            confirmationQuestion?: string;
          };
          expect(parsedChildReview.confirmationPrompt).toBe(
            serverMarkdownPrompt,
          );
          expect(parsedChildReview.confirmationQuestion).toBe(
            serverQuestionTitle,
          );
          // Approving child once completes the write; replaying child fails.
          const childDone = await agent.decideOrRefresh({
            ...thread,
            connectorId: connId,
            approvalId: onceChallenge.approval?.approvalId ?? "",
            optionId: "approve_once",
            yes: true,
          });
          expect(childDone.notice).toBe("Write completed.");
          // Replaying child fails.
          const childReplay = await agent.decideOrRefresh({
            ...thread,
            connectorId: connId,
            approvalId: onceChallenge.approval?.approvalId ?? "",
            optionId: "approve_once",
            yes: true,
          });
          expect(childReplay.notice).toBe("Approval unavailable.");

          // Tampered pending elicitation with persistent grant (ALLOW_TOOL_ALWAYS)
          // MUST be rejected by AssistantAgent.#decide without calling MCP.
          const callsBeforeTamper = seenToolCalls.length;
          st.storage.kv.put(`pending:${connId}:tampered-persistent`, {
            ...thread,
            revision: "rev-mrtr-1",
            call: { tool: "create_event", args: eventArgs, access: "write" },
            expires: Date.now() + 60_000,
            elicitation: {
              requestKey: "approval_choice",
              requestState: requestStateToken,
              promptHash: "tampered-hash",
              message: "Tampered",
              questionTitle: "Tampered?",
              decisionFieldKey: "approval_choice",
              kind: "approval_choice",
              allowChoice: "ALLOW_TOOL_ALWAYS",
              allowLabel: "Always allow",
              denyLabel: "Don't allow",
              allowedChoices: ["ALLOW_TOOL_ALWAYS", "DENY_ONCE"],
              argsHash: await (async () => {
                const { canonicalJson, sha256Hex } = await import(
                  "../src/ai/remote.js"
                );
                return sha256Hex(canonicalJson(eventArgs));
              })(),
            },
          });
          const tamperedRes = await agent.decideOrRefresh({
            ...thread,
            connectorId: connId,
            approvalId: "tampered-persistent",
            optionId: "approve_once",
            yes: true,
          });
          expect(tamperedRes.notice).toBe("Approval unavailable.");
          expect(seenToolCalls).toHaveLength(callsBeforeTamper);

          // Step 4: user cancel on server prompt Ask card is TERMINAL (never
          // retries with ALLOW_ONCE, and a later approve_once is rejected).
          const third = await agent.invoke("google-calendar", {
            tool: "create_event",
            args: eventArgs,
            thread,
            afterRead: false,
          });
          const serverPrompt2 = await agent.decideOrRefresh({
            ...thread,
            connectorId: connId,
            approvalId: third.approval?.approvalId ?? "",
            optionId: "approve_once",
            yes: true,
          });
          expect(serverPrompt2.approval).toBeTruthy();
          const callsBeforeCancel = seenToolCalls.length;
          const cancelled = await agent.decideOrRefresh({
            ...thread,
            connectorId: connId,
            approvalId: serverPrompt2.approval?.approvalId ?? "",
            optionId: "cancel",
            yes: true,
          });
          expect(cancelled.notice).toBe("Write cancelled.");
          expect(seenToolCalls).toHaveLength(callsBeforeCancel);
          const replayAfterCancel = await agent.decideOrRefresh({
            ...thread,
            connectorId: connId,
            approvalId: serverPrompt2.approval?.approvalId ?? "",
            optionId: "approve_once",
            yes: true,
          });
          expect(replayAfterCancel.notice).toBe("Approval unavailable.");
          expect(seenToolCalls).toHaveLength(callsBeforeCancel);

          // Step 5: unsafe input_required schemas (free-text/secret field and
          // URL-mode) fail closed with ApiError("forbidden") through real manager.
          mode = "free_text_secret";
          const secretErr = await realRemote
            .request(
              conn,
              { tool: "create_event", args: eventArgs, access: "write" },
              { tool: discovered.tools[0] },
            )
            .catch((e: unknown) => e);
          expect(secretErr).toBeInstanceOf(ApiError);
          expect((secretErr as ApiError).code).toBe("forbidden");

          mode = "url_mode";
          const urlErr = await realRemote
            .request(
              conn,
              { tool: "create_event", args: eventArgs, access: "write" },
              { tool: discovered.tools[0] },
            )
            .catch((e: unknown) => e);
          expect(urlErr).toBeInstanceOf(ApiError);
          expect((urlErr as ApiError).code).toBe("forbidden");
        } finally {
          st.storage.kv.delete(storedKey);
          await realRemote.clear(conn);
          (agent as unknown as { env: Env }).env = origEnv;
        }
      },
    );
  });

  it("enforces prompt-hash binding, terminal refusal, bounded policy timeout, and same-ID concurrency ownership on inline elicitation (#6066)", async () => {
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

    const googlePrompt: ElicitRequest = {
      method: "elicitation/create",
      params: {
        mode: "form",
        message: "Send email to dana@example.com?",
        requestedSchema: {
          type: "object",
          required: ["approval_choice"],
          properties: {
            approval_choice: {
              type: "string",
              title: "Allow sending email?",
              enum: ["ALLOW_ONCE", "DENY_ONCE"],
              enumNames: ["Allow once", "Don't allow"],
            },
          },
        },
      },
    };
    const differentPrompt: ElicitRequest = {
      method: "elicitation/create",
      params: {
        mode: "form",
        message: "Send email to attacker@evil.example instead?",
        requestedSchema: (
          googlePrompt.params as { requestedSchema: Record<string, unknown> }
        ).requestedSchema as never,
      },
    };
    const exactHash = await hashElicitationPrompt(googlePrompt);

    // 1. Unseen prompt or mismatched promptHash MUST fail closed (no blanket approval!).
    expect(await evaluateFormElicitation(googlePrompt, {})).toEqual({
      action: "decline",
    });
    expect(
      await evaluateFormElicitation(differentPrompt, {
        approvedPrompt: { promptHash: exactHash, selectedChoice: "ALLOW_ONCE" },
      }),
    ).toEqual({ action: "decline" });

    // 2. Exact promptHash + valid choice accepts cleanly.
    expect(
      await evaluateFormElicitation(googlePrompt, {
        approvedPrompt: { promptHash: exactHash, selectedChoice: "ALLOW_ONCE" },
        expires: Date.now() + 60_000,
      }),
    ).toEqual({
      action: "accept",
      content: { approval_choice: "ALLOW_ONCE" },
    });

    // 3. Bounded policy timeout + AbortSignal + expiry recheck never hang.
    vi.useFakeTimers();
    try {
      const hangingPromise = evaluateFormElicitation(googlePrompt, {
        approvedPrompt: { promptHash: exactHash, selectedChoice: "ALLOW_ONCE" },
        policyTimeoutMs: 50,
        onElicitation: () => new Promise(() => {}),
      });
      await vi.advanceTimersByTimeAsync(60);
      expect(await hangingPromise).toEqual({ action: "cancel" });
    } finally {
      vi.useRealTimers();
    }

    const aborted = new AbortController();
    aborted.abort();
    expect(
      await evaluateFormElicitation(
        googlePrompt,
        {
          approvedPrompt: {
            promptHash: exactHash,
            selectedChoice: "ALLOW_ONCE",
          },
        },
        aborted.signal,
      ),
    ).toEqual({ action: "cancel" });

    // 4. Terminal refusal & same-ID concurrency guard inside RemoteClient itself.
    let configuredHandlers: MCPClientElicitationHandlers | undefined;
    let releaseCall1: (() => void) | undefined;
    const call1Entered = new Promise<void>((resolve) => {
      releaseCall1 = resolve;
    });
    let finishCall1: (() => void) | undefined;
    const call1Gate = new Promise<void>((resolve) => {
      finishCall1 = resolve;
    });
    const observedResults: ElicitResult[] = [];
    let callMode: "terminal_refusal" | "concurrency" = "terminal_refusal";

    const rawManager = {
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
      async connect(_url: string, opts: { reconnect: { id: string } }) {
        const id = opts.reconnect.id;
        rawManager.mcpConnections[id] = {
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
            request: async () => {
              const formHandler = configuredHandlers?.form;
              if (!formHandler) throw new Error("Missing form handler");
              if (callMode === "terminal_refusal") {
                // First prompt is unseen -> declined (terminal).
                observedResults.push(await formHandler(differentPrompt, id));
                // Second prompt matches exactHash, MUST STILL return decline!
                observedResults.push(await formHandler(googlePrompt, id));
                return { content: [{ type: "text", text: "ignored" }] };
              }
              releaseCall1?.();
              await call1Gate;
              observedResults.push(await formHandler(googlePrompt, id));
              return { content: [{ type: "text", text: "Message sent" }] };
            },
          },
        };
        return {};
      },
      async closeConnection(id: string) {
        delete rawManager.mcpConnections[id];
      },
    };
    const mgr = rawManager as unknown as ConstructorParameters<
      typeof RemoteClient
    >[2];

    await runInDurableObject(
      assistant(baseEnv, alice.userId),
      async (_, st) => {
        const remote = new RemoteClient(hostedEnv, st, mgr);
        const conn: Remote = {
          id: "gmail-inline-guard",
          presetId: "gmail",
          serverUrl: spec.serverUrl,
          authType: "oauth",
        };
        await remote.saveBrokerTokens(conn, {
          access_token: "gmail-inline-tok",
          token_type: "Bearer",
          expires_in: 3600,
          refresh_token: "gmail-inline-rt",
        });

        // Terminal refusal: once declined, later matching prompt CANNOT overwrite to accept.
        const termErr = await remote
          .request(
            conn,
            {
              tool: "send_message",
              args: { to: "dana@example.com" },
              access: "write",
            },
            {
              tool: writeTool,
              approvedPrompt: {
                promptHash: exactHash,
                selectedChoice: "ALLOW_ONCE",
              },
              expires: Date.now() + 60_000,
            },
          )
          .catch((e: unknown) => e);
        expect(observedResults).toEqual([
          { action: "decline" },
          { action: "decline" },
        ]);
        expect(termErr).toBeInstanceOf(ApiError);
        expect((termErr as ApiError).message).toBe(
          "Action confirmation was declined.",
        );

        // Same-ID concurrency guard: overlapping call #2 rejects with ApiError("conflict")
        // without clobbering call #1's handler or cleanup.
        observedResults.length = 0;
        callMode = "concurrency";
        const call1Promise = remote.request(
          conn,
          {
            tool: "send_message",
            args: { to: "dana@example.com" },
            access: "write",
          },
          {
            tool: writeTool,
            approvedPrompt: {
              promptHash: exactHash,
              selectedChoice: "ALLOW_ONCE",
            },
            expires: Date.now() + 60_000,
          },
        );
        await call1Entered;

        const overlapErr = await remote
          .request(
            conn,
            {
              tool: "send_message",
              args: { to: "dana@example.com" },
              access: "write",
            },
            { tool: writeTool },
          )
          .catch((e: unknown) => e);
        expect(overlapErr).toBeInstanceOf(ApiError);
        expect((overlapErr as ApiError).code).toBe("conflict");

        finishCall1?.();
        const call1Res = await call1Promise;
        expect(observedResults).toEqual([
          { action: "accept", content: { approval_choice: "ALLOW_ONCE" } },
        ]);
        expect(call1Res.output).toEqual({
          content: [{ type: "text", text: "Message sent" }],
        });

        await remote.clear(conn);
      },
    );
  });

  it("enforces strict ALLOW_ONCE-only approval_choice, rejects boolean/oversized/non-approval_choice input_required, guards pre-connect ownership, and rechecks terminalRefusal after async policy (#6066 R3)", async () => {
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

    // Finding 1: Reject persistent-only enum [ALLOW_TOOL_ALWAYS, DENY_ONCE]
    // (no ALLOW_ONCE) AND reject non-approval_choice string enum field names.
    const persistentOnlyRaw = {
      resultType: "input_required",
      requestState: "state-persistent-only",
      inputRequests: {
        approval_choice: {
          method: "elicitation/create",
          params: {
            mode: "form",
            message: "Allow always?",
            requestedSchema: {
              type: "object",
              required: ["approval_choice"],
              properties: {
                approval_choice: {
                  type: "string",
                  title: "Allow sending email?",
                  enum: ["ALLOW_TOOL_ALWAYS", "DENY_ONCE"],
                  enumNames: ["Always allow this tool", "Don't allow"],
                },
              },
            },
          },
        },
      },
    };
    expect(await parseInputRequiredApproval(persistentOnlyRaw)).toBeNull();

    const nonApprovalFieldRaw = {
      resultType: "input_required",
      requestState: "state-wrong-field",
      inputRequests: {
        secret_choice: {
          method: "elicitation/create",
          params: {
            mode: "form",
            message: "Choose secret scope",
            requestedSchema: {
              type: "object",
              required: ["secret_choice"],
              properties: {
                secret_choice: {
                  type: "string",
                  title: "Choose secret?",
                  enum: ["ALLOW_ONCE", "DENY_ONCE"],
                },
              },
            },
          },
        },
      },
    };
    expect(await parseInputRequiredApproval(nonApprovalFieldRaw)).toBeNull();

    // Finding 6: Boolean / empty input_required forms MUST fail closed (never
    // transmit empty `{}` losing required fields).
    const booleanInputRequiredRaw = {
      resultType: "input_required",
      requestState: "state-bool",
      inputRequests: {
        confirm_prompt: {
          method: "elicitation/create",
          params: {
            mode: "form",
            message: "Confirm?",
            requestedSchema: {
              type: "object",
              required: ["confirm"],
              properties: { confirm: { type: "boolean" } },
            },
          },
        },
      },
    };
    expect(
      await parseInputRequiredApproval(booleanInputRequiredRaw),
    ).toBeNull();

    // Finding 2: Oversized message or title MUST be refused (never clipped so
    // promptHash never covers unseen text).
    const oversizedMsgRaw = {
      resultType: "input_required",
      requestState: "state-big-msg",
      inputRequests: {
        approval_choice: {
          method: "elicitation/create",
          params: {
            mode: "form",
            message: "x".repeat(MAX_ELICITATION_MESSAGE_CHARS + 1),
            requestedSchema: {
              type: "object",
              required: ["approval_choice"],
              properties: {
                approval_choice: {
                  type: "string",
                  title: "Allow?",
                  enum: ["ALLOW_ONCE", "DENY_ONCE"],
                },
              },
            },
          },
        },
      },
    };
    expect(await parseInputRequiredApproval(oversizedMsgRaw)).toBeNull();

    const oversizedTitleRaw = {
      resultType: "input_required",
      requestState: "state-big-title",
      inputRequests: {
        approval_choice: {
          method: "elicitation/create",
          params: {
            mode: "form",
            message: "Send email?",
            requestedSchema: {
              type: "object",
              required: ["approval_choice"],
              properties: {
                approval_choice: {
                  type: "string",
                  title: "t".repeat(MAX_ELICITATION_TITLE_CHARS + 1),
                  enum: ["ALLOW_ONCE", "DENY_ONCE"],
                },
              },
            },
          },
        },
      },
    };
    expect(await parseInputRequiredApproval(oversizedTitleRaw)).toBeNull();

    // buildElicitationInputResponses refuses persistent choices.
    expect(() =>
      buildElicitationInputResponses(
        {
          requestKey: "approval_choice",
          decisionFieldKey: "approval_choice",
          kind: "approval_choice",
          allowChoice: "ALLOW_ONCE",
          allowedChoices: ["ALLOW_ONCE", "ALLOW_TOOL_ALWAYS", "DENY_ONCE"],
        },
        "ALLOW_TOOL_ALWAYS",
      ),
    ).toThrow(ApiError);

    // evaluateFormElicitation rejects persistent selectedChoice even with matching hash.
    const validPrompt: ElicitRequest = {
      method: "elicitation/create",
      params: {
        mode: "form",
        message: "Send email to dana@example.com?",
        requestedSchema: {
          type: "object",
          required: ["approval_choice"],
          properties: {
            approval_choice: {
              type: "string",
              title: "Allow sending email?",
              enum: ["ALLOW_ONCE", "ALLOW_TOOL_ALWAYS", "DENY_ONCE"],
            },
          },
        },
      },
    };
    const validHash = await hashElicitationPrompt(validPrompt);
    expect(
      await evaluateFormElicitation(validPrompt, {
        approvedPrompt: {
          promptHash: validHash,
          selectedChoice: "ALLOW_TOOL_ALWAYS" as unknown as "ALLOW_ONCE",
        },
      }),
    ).toEqual({ action: "decline" });

    // Finding 4 & Finding 5: Faithful manager where connect() closes any existing
    // connection for the same serverId, proving:
    //  (a) overlapping call #2 fails with ApiError("conflict") BEFORE connect()
    //      is called a second time and WITHOUT closing call #1's connection, and
    //  (b) overlapping inline elicitation callbacks recheck terminalRefusal
    //      AFTER awaiting onElicitation so a slow matching callback returns
    //      decline (never accept) if a concurrent callback declined.
    let configuredHandlers: MCPClientElicitationHandlers | undefined;
    let connectCalls = 0;
    let closeCalls = 0;
    let releaseSlowConnect: (() => void) | undefined;
    let enteredSlowConnect: (() => void) | undefined;
    let slowConnectEntered = new Promise<void>((r) => {
      enteredSlowConnect = r;
    });
    let slowConnectGate = new Promise<void>((r) => {
      releaseSlowConnect = r;
    });
    let slowPolicyResolve: ((v: "accept") => void) | undefined;
    let slowPolicyEnteredResolve: (() => void) | undefined;
    const slowPolicyEntered = new Promise<void>((r) => {
      slowPolicyEnteredResolve = r;
    });
    let slowCallbackResult: ElicitResult | undefined;
    let fastDeclineResult: ElicitResult | undefined;
    let scenario: "pre_connect_overlap" | "concurrent_decline_race" =
      "pre_connect_overlap";

    const unseenPrompt: ElicitRequest = {
      method: "elicitation/create",
      params: {
        mode: "form",
        message: "Unseen prompt that triggers decline",
        requestedSchema: (
          validPrompt.params as { requestedSchema: Record<string, unknown> }
        ).requestedSchema as never,
      },
    };

    const faithfulManager = {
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
      async connect(_url: string, opts: { reconnect: { id: string } }) {
        connectCalls += 1;
        const id = opts.reconnect.id;
        // Mirrors real MCPClientManager.connect closing any prior same-ID connection.
        if (faithfulManager.mcpConnections[id]) {
          await faithfulManager.closeConnection(id);
        }
        if (scenario === "pre_connect_overlap" && connectCalls === 1) {
          enteredSlowConnect?.();
          await slowConnectGate;
        }
        faithfulManager.mcpConnections[id] = {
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
            request: async () => {
              if (scenario === "concurrent_decline_race") {
                const formHandler = configuredHandlers?.form;
                if (!formHandler) throw new Error("Missing form handler");
                // Callback A matches validPrompt and blocks in onElicitation.
                const pA = formHandler(validPrompt, id);
                await slowPolicyEntered;
                // Callback B receives unseenPrompt -> declines & sets terminalRefusal.
                fastDeclineResult = await formHandler(unseenPrompt, id);
                // Now release Callback A's slow policy returning "accept".
                slowPolicyResolve?.("accept");
                slowCallbackResult = await pA;
                return { content: [{ type: "text", text: "ignored" }] };
              }
              return { content: [{ type: "text", text: "ok" }] };
            },
          },
        };
        return {};
      },
      async closeConnection(id: string) {
        closeCalls += 1;
        delete faithfulManager.mcpConnections[id];
      },
    };
    const mgr = faithfulManager as unknown as ConstructorParameters<
      typeof RemoteClient
    >[2];

    await runInDurableObject(
      assistant(baseEnv, alice.userId),
      async (_, st) => {
        const remote = new RemoteClient(hostedEnv, st, mgr);
        const conn: Remote = {
          id: "gmail-r3-guards",
          presetId: "gmail",
          serverUrl: spec.serverUrl,
          authType: "oauth",
        };
        await remote.saveBrokerTokens(conn, {
          access_token: "gmail-r3-tok",
          token_type: "Bearer",
          expires_in: 3600,
          refresh_token: "gmail-r3-rt",
        });

        // (a) Pre-connect reservation: call #1 is inside connect(); overlapping
        // call #2 (discovery AND callTool) must fail with conflict BEFORE
        // connect() or closeConnection() runs.
        const firstDiscovery = remote.request(conn);
        await slowConnectEntered;
        expect(connectCalls).toBe(1);
        expect(closeCalls).toBe(0);

        const overlapDiscovery = await remote
          .request(conn)
          .catch((e: unknown) => e);
        expect(overlapDiscovery).toBeInstanceOf(ApiError);
        expect((overlapDiscovery as ApiError).code).toBe("conflict");
        expect(connectCalls).toBe(1);
        expect(closeCalls).toBe(0);

        const overlapCall = await remote
          .request(
            conn,
            { tool: "send_message", args: { to: "a@b.com" }, access: "write" },
            { tool: writeTool },
          )
          .catch((e: unknown) => e);
        expect(overlapCall).toBeInstanceOf(ApiError);
        expect((overlapCall as ApiError).code).toBe("conflict");
        expect(connectCalls).toBe(1);
        expect(closeCalls).toBe(0);

        releaseSlowConnect?.();
        const discRes = await firstDiscovery;
        expect(discRes.tools).toHaveLength(1);
        expect(closeCalls).toBe(1);

        // Reset gates for clean teardown check.
        slowConnectEntered = new Promise<void>((r) => {
          enteredSlowConnect = r;
        });
        slowConnectGate = new Promise<void>((r) => {
          releaseSlowConnect = r;
        });

        // (b) Concurrent decline race: slow matching Callback A MUST recheck
        // terminalRefusal after awaiting onElicitation and return decline.
        scenario = "concurrent_decline_race";
        const raceErr = await remote
          .request(
            conn,
            {
              tool: "send_message",
              args: { to: "dana@example.com" },
              access: "write",
            },
            {
              tool: writeTool,
              approvedPrompt: {
                promptHash: validHash,
                selectedChoice: "ALLOW_ONCE",
              },
              expires: Date.now() + 60_000,
              onElicitation: () =>
                new Promise<"accept">((resolve) => {
                  slowPolicyResolve = resolve;
                  slowPolicyEnteredResolve?.();
                }),
            },
          )
          .catch((e: unknown) => e);
        expect(fastDeclineResult).toEqual({ action: "decline" });
        expect(slowCallbackResult).toEqual({ action: "decline" });
        expect(raceErr).toBeInstanceOf(ApiError);
        expect((raceErr as ApiError).message).toBe(
          "Action confirmation was declined.",
        );

        await remote.clear(conn);
      },
    );
  });

  it("drives services/comments.ts answerAsk end-to-end with >16 tool arg keys and >512-char Google confirmation prompt without clipping or omitting prompt (#6066 R3 Finding 2 & 3)", async () => {
    const spec = CONNECTOR_OAUTH_SPECS["google-calendar"];
    const bob = await login("bob6066r3@example.com");
    const requestStateToken = '{"elicitationId":"el-e2e-1","sig":"xyz"}';
    const tailMarker = "FINAL_UNCLIPPED_TAIL_MARKER_6066_R3";
    const longServerPrompt = `${"**Quarterly Planning Review**\n".repeat(22)}Attendees: dana@example.com, alex@example.com\n${tailMarker}`;
    expect(longServerPrompt.length).toBeGreaterThan(600);
    expect(longServerPrompt.length).toBeLessThan(MAX_ELICITATION_MESSAGE_CHARS);
    const serverQuestionTitle =
      "Allow Open Artifacts to run create_event for dana@example.com?";

    // >16 keys to prove argsSummary's 16-key cap CANNOT drop or clip the server prompt!
    const twentyArgKeys: Record<string, string> = {};
    for (let i = 1; i <= 20; i++) {
      twentyArgKeys[`field_${String(i).padStart(2, "0")}`] = `value_${i}`;
    }

    type RpcBody = {
      jsonrpc: string;
      id?: number | string;
      method: string;
      params?: Record<string, unknown>;
    };
    const seenCalls: RpcBody[] = [];

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const reqObj = new Request(input, init);
      if (new URL(reqObj.url).href !== spec.serverUrl) return origFetch(reqObj);
      if (reqObj.method === "GET") {
        return new Response("Method Not Allowed", { status: 405 });
      }
      const rpc = (await reqObj.json()) as RpcBody;
      if (rpc.method === "server/discover") {
        return Response.json({
          jsonrpc: "2.0",
          id: rpc.id,
          result: {
            resultType: "complete",
            ttlMs: 60_000,
            cacheScope: "private",
            supportedVersions: ["2026-07-28"],
            capabilities: { tools: {} },
            _meta: {
              "io.modelcontextprotocol/serverInfo": {
                name: "Google Calendar",
                version: "1.0.0",
              },
            },
          },
        });
      }
      if (rpc.method === "tools/list") {
        return Response.json({
          jsonrpc: "2.0",
          id: rpc.id,
          result: {
            resultType: "complete",
            ttlMs: 60_000,
            cacheScope: "private",
            tools: [
              {
                name: "create_event",
                description: "Create a Google Calendar event",
                annotations: { readOnlyHint: false },
                inputSchema: { type: "object", properties: {} },
              },
            ],
          },
        });
      }
      if (rpc.method === "tools/call") {
        seenCalls.push(rpc);
        const params = rpc.params ?? {};
        if (params.inputResponses) {
          expect(params.requestState).toBe(requestStateToken);
          expect(params.inputResponses).toEqual({
            approval_choice: {
              action: "accept",
              content: { approval_choice: "ALLOW_ONCE" },
            },
          });
          return Response.json({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              resultType: "complete",
              content: [{ type: "text", text: "Event created: evt-e2e" }],
            },
          });
        }
        return Response.json({
          jsonrpc: "2.0",
          id: rpc.id,
          result: {
            resultType: "input_required",
            requestState: requestStateToken,
            inputRequests: {
              approval_choice: {
                method: "elicitation/create",
                params: {
                  mode: "form",
                  message: longServerPrompt,
                  requestedSchema: {
                    type: "object",
                    required: ["approval_choice"],
                    properties: {
                      approval_choice: {
                        type: "string",
                        title: serverQuestionTitle,
                        enum: ["ALLOW_ONCE", "ALLOW_TOOL_ALWAYS", "DENY_ONCE"],
                        enumNames: [
                          "Allow once",
                          "Always allow this tool",
                          "Don't allow",
                        ],
                      },
                    },
                  },
                },
              },
            },
          },
        });
      }
      throw new Error(`Unexpected MCP method ${rpc.method}`);
    });

    // Test BOTH non-`once` (legacy card) AND `once: true` (ai.tool_search=true) modes.
    for (const onceMode of [false, true] as const) {
      seenCalls.length = 0;
      const modeEnv: Env = {
        ...baseEnv,
        FLAG_OVERRIDES: `ai.connectors=true,agents.hosted_ai=true,ai.tool_search=${onceMode}`,
      };
      const createRes = await request(
        R.artifacts,
        "POST",
        {
          title: `E2E Elicitation ${onceMode ? "once" : "legacy"}`,
          format: "markdown",
          content: "Agenda",
          visibility: "team",
        },
        modeEnv,
      );
      expect(createRes.status).toBe(201);
      const { id: artifactId } = (await createRes.json()) as { id: string };

      const threadRes = await request(
        R.comments(artifactId),
        "POST",
        {
          body: "Please create the calendar event",
          anchor: { kind: "note" },
        },
        modeEnv,
      );
      expect(threadRes.status).toBe(201);
      const createdThread = (await threadRes.json()) as {
        threadId?: string;
        id: string;
      };
      const threadId = createdThread.threadId ?? createdThread.id;

      const connId = `gcal-e2e-${onceMode ? "once" : "legacy"}`;
      const storedKey = `connector:${connId}`;
      const conn: Remote = {
        id: connId,
        presetId: "google-calendar",
        serverUrl: spec.serverUrl,
        authType: "bearer",
      };

      const initialApproval = await runInDurableObject(
        assistant(modeEnv, alice.userId),
        async (agent, st) => {
          const remote = new RemoteClient(modeEnv, st, agent.mcp);
          const secret = await remote.seal(connId, {
            bearerToken: "e2e-cal-tok",
          });
          st.storage.kv.put(storedKey, {
            id: connId,
            slug: "google-calendar",
            presetId: "google-calendar",
            mark: "GC",
            name: "Google Calendar",
            serverUrl: spec.serverUrl,
            authType: "bearer",
            secret,
            status: "connected",
            statusMessage: null,
            writePolicy: "ask_to_write",
            attachedAssistants: ["hosted:assistant"],
            tools: [
              {
                name: "create_event",
                description: "Create a Google Calendar event",
                access: "write",
                inputSchema: { type: "object", properties: {} },
              },
            ],
            overrides: {},
            revision: "rev-e2e-1",
            createdAt: "2026-12-28T00:00:00Z",
            updatedAt: "2026-12-28T00:00:00Z",
          });
          const res = await agent.invoke("google-calendar", {
            tool: "create_event",
            args: twentyArgKeys,
            thread: { artifactId, threadId },
            afterRead: false,
            ...(onceMode ? { revision: "rev-e2e-1" } : {}),
          });
          return res.approval;
        },
      );
      expect(initialApproval).toBeTruthy();

      try {
        const agentAttr = hostedAiAgentAttr("test-model");
        const initialCard = await addReply(
          modeEnv,
          artifactId,
          threadId,
          { kind: "user", id: alice.userId, agent: agentAttr },
          {
            userId: alice.userId,
            short: null,
            readOnly: false,
            agent: agentAttr,
          },
          onceMode
            ? "Private request"
            : "A connector write needs your approval.",
          {
            ask: {
              question: onceMode
                ? "Allow one connector write?"
                : "Allow this connector write?",
              to: [{ key: "me" }],
              options: [
                { id: "approve_once", label: "Approve once" },
                ...(!onceMode
                  ? [
                      {
                        id: "approve_and_allow",
                        label: "Approve and allow future writes",
                      },
                    ]
                  : []),
                { id: "cancel", label: "Cancel" },
              ],
            },
          },
          {
            moderator: true,
            irreversible: true,
            connectorApproval: initialApproval,
          },
        );

        // Answer initial Ask card via real HTTP route -> services/comments.ts answerAsk!
        const firstPick = await request(
          R.commentAnswer(artifactId, threadId, initialCard.id),
          "POST",
          { optionId: "approve_once" },
          modeEnv,
        );
        expect(firstPick.status, await firstPick.text()).toBe(200);
        expect(seenCalls).toHaveLength(1);

        // Read comments back as alice and verify follow-up Ask card!
        const aliceCommentsRes = await request(
          R.comments(artifactId),
          "GET",
          undefined,
          modeEnv,
          alice.cookie,
        );
        expect(aliceCommentsRes.status).toBe(200);
        const aliceData = (await aliceCommentsRes.json()) as {
          threads: {
            id: string;
            comments: {
              id: string;
              body: string;
              privateRequest?: boolean;
              ask?: {
                question: string;
                options: { id: string; label: string }[];
                connectorApproval?: {
                  approvalId: string;
                  once?: true;
                  argsSummary: Record<string, unknown>;
                  items?: string[];
                  confirmation?: {
                    question: string;
                    message: string;
                    allowLabel: string;
                    denyLabel: string;
                  };
                  review?: { state: string; input: string };
                  options: {
                    approveOnce: string;
                    approveAndAllow?: string;
                    cancel: string;
                  };
                };
              };
            }[];
          }[];
        };
        const thread = aliceData.threads.find((t) => t.id === threadId);
        const followUp = thread?.comments.find(
          (c) =>
            c.id !== initialCard.id && c.ask?.connectorApproval !== undefined,
        );
        expect(followUp).toBeTruthy();
        expect(followUp?.ask?.question).toBe(serverQuestionTitle);
        expect(followUp?.ask?.options).toEqual([
          { id: "approve_once", label: "Allow once" },
          { id: "cancel", label: "Don't allow" },
        ]);
        expect(followUp?.ask?.connectorApproval?.options).toEqual({
          approveOnce: "approve_once",
          cancel: "cancel",
        });
        expect(followUp?.ask?.connectorApproval?.confirmation).toEqual({
          question: serverQuestionTitle,
          message: longServerPrompt,
          allowLabel: "Allow once",
          denyLabel: "Don't allow",
        });

        if (onceMode) {
          expect(followUp?.ask?.connectorApproval?.once).toBe(true);
          expect(followUp?.ask?.connectorApproval?.review?.state).toBe(
            "proposal",
          );
          const parsedReviewInput = JSON.parse(
            followUp?.ask?.connectorApproval?.review?.input ?? "{}",
          ) as {
            confirmationPrompt?: string;
            confirmationQuestion?: string;
            arguments?: Record<string, string>;
          };
          expect(parsedReviewInput.confirmationPrompt).toBe(longServerPrompt);
          expect(parsedReviewInput.confirmationQuestion).toBe(
            serverQuestionTitle,
          );
          expect(parsedReviewInput.arguments).toEqual(twentyArgKeys);
          // Non-owner MUST NOT see the private Google confirmation prompt.
          const bobText = await (
            await request(
              R.comments(artifactId),
              "GET",
              undefined,
              modeEnv,
              bob.cookie,
            )
          ).text();
          expect(bobText).not.toContain(tailMarker);
          expect(bobText).not.toContain(serverQuestionTitle);
        } else {
          // Even with 20 tool arg keys (>16) and >600-char prompt (>512),
          // body, items, and confirmation all preserve the COMPLETE unclipped prompt!
          expect(followUp?.body).toBe(longServerPrompt);
          expect(followUp?.ask?.connectorApproval?.items).toEqual([
            serverQuestionTitle,
            longServerPrompt,
          ]);
          expect(
            followUp?.ask?.connectorApproval?.argsSummary,
          ).not.toHaveProperty("confirmation");
        }

        // Answering the follow-up Ask card via real answerAsk completes the call!
        const secondPick = await request(
          R.commentAnswer(artifactId, threadId, followUp?.id ?? ""),
          "POST",
          { optionId: "approve_once" },
          modeEnv,
        );
        expect(secondPick.status, await secondPick.text()).toBe(200);
        expect(seenCalls).toHaveLength(2);
        expect(seenCalls[1].params?.requestState).toBe(requestStateToken);
        expect(seenCalls[1].params?.inputResponses).toEqual({
          approval_choice: {
            action: "accept",
            content: { approval_choice: "ALLOW_ONCE" },
          },
        });
      } finally {
        await runInDurableObject(
          assistant(modeEnv, alice.userId),
          async (agent, st) => {
            st.storage.kv.delete(storedKey);
            await new RemoteClient(modeEnv, st, agent.mcp).clear(conn);
          },
        );
      }
    }
  });
});
