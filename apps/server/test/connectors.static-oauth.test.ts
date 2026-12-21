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
import { R } from "@oa/shared";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import broker, { type Env as BrokerEnv } from "../../auth-broker/src/index.js";
import { clearRegistryCache } from "../../auth-broker/src/registry.js";
import { assistant } from "../src/ai/assistant-stub.js";
import { type Remote, RemoteClient } from "../src/ai/remote.js";
import { app } from "../src/app.js";
import { brokerFetch } from "../src/auth/broker-transport.js";
import type { Env } from "../src/env.js";
import { ApiError, appOrigin } from "../src/http/errors.js";
import { api, login } from "./helpers.js";

const BROKER_ORIGIN = "https://auth.open-artifacts.app";
const INSTALL_ID = "inst-5474";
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
        client: { getServerVersion: () => ({ name: "Mock" }) },
      };
      return {};
    },
    async closeConnection() {},
  };
  return {
    seenAuth,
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

  it.each(["github", "slack"] as const)(
    "runs direct static OAuth flow without DCR or storing client_secret (%s)",
    async (preset: StaticOAuthConnectorPreset) => {
      const spec = CONNECTOR_OAUTH_SPECS[preset];
      const authServerUrl =
        preset === "github"
          ? "https://github.com/login/oauth"
          : "https://mcp.slack.com";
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

    let refreshCalls = 0;
    let redeemCalls = 0;

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const reqObj = new Request(input, init);
      const u = new URL(reqObj.url);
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

    const hostedEnv: Env = {
      ...baseEnv,
      HOSTED: "1",
      AUTH_BROKER_URL: BROKER_ORIGIN,
      INSTALL_ID,
      BROKER_SIGNING_KEY: SIGNING_KEY,
      BROKER: {
        fetch: (r: Request) => broker.fetch(r as never, brokerEnv),
      } as unknown as Fetcher,
    };

    const { manager, seenAuth } = dummyManager();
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

        const flow = await remote.start(conn);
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

        // Worker route calls brokerFetch(hostedEnv, "auth", signedReq).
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
        const redeemRes = await brokerFetch(hostedEnv, "auth", redeemReq);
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

        // Initial request uses redeemed access token.
        await remote.request(conn);
        expect(seenAuth[0]).toBe("broker-access-1");

        // Refresh via broker preserves refresh_token when upstream omits it.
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
        const refreshRes = await brokerFetch(hostedEnv, "auth", refreshReq);
        expect(refreshRes.status).toBe(200);
        const refreshed = await refreshRes.json<{
          access_token: string;
          token_type: string;
          expires_in: number;
        }>();
        await remote.saveBrokerTokens(conn, refreshed, true);
        expect(refreshCalls).toBe(1);

        await remote.request(conn);
        expect(seenAuth[1]).toBe("broker-access-2");
        expect(await remote.readBrokerRefreshToken(conn)).toBe(
          "broker-refresh-1",
        );

        // Broker client_secret must NEVER touch DO storage.
        const dump = JSON.stringify([...st.storage.kv.list()]);
        expect(dump).not.toContain("broker-gh-secret");

        // Missing broker binding/props on HOSTED=1 fails closed via brokerFetch.
        const noBrokerEnv: Env = { ...hostedEnv, BROKER: undefined };
        const retryReq = await brokerConnectorRefreshRequest(
          {
            url: BROKER_ORIGIN,
            installId: INSTALL_ID,
            signingKey: SIGNING_KEY,
          },
          "github",
          { refreshToken: "broker-refresh-1" },
        );
        const err = await brokerFetch(noBrokerEnv, "auth", retryReq).catch(
          (e: unknown) => e,
        );
        expect(err).toBeInstanceOf(Error);

        await remote.clear(conn);

        // Unavailable hosted config throws actionable ApiError.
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
      },
    );
  });
});
