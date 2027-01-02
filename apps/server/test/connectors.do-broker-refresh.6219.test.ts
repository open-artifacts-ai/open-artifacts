// #6219: Regression tests for HOSTED=1 Google connector broker refresh inside
// AssistantAgent DO alarms (per-tenant wrapped env.BROKER with x-oa-gate-install,
// HTTP props precedence, structured error classification, and grant preservation).
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import {
  CONNECTOR_OAUTH_SPECS,
  connectorBrokerPaths,
  keyId,
  publicFromPkcs8,
} from "@oa/auth-core";
import { rateKeyOf } from "@oa/broker-core";
import { passGate } from "@oa/broker-core/gate";
import { GATE_INSTALL_HEADER } from "@oa/broker-core/gate-header";
import { AI_CONNECTORS_FLAG, HOSTED_AI_FLAG, newId, R } from "@oa/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import broker, { type Env as BrokerEnv } from "../../auth-broker/src/index.js";
import { clearRegistryCache } from "../../auth-broker/src/registry.js";
import { assistant } from "../src/ai/assistant-stub.js";
import { clearConnectorAvailabilityCache } from "../src/ai/connector-availability.js";
import {
  refreshBrokerConnectorTokens,
  TRANSIENT_BROKER_REFRESH_MESSAGE,
} from "../src/ai/connector-broker.js";
import { CALL } from "../src/ai/connector-tools.js";
import { runHostedAiTurn } from "../src/ai/loop.js";
import {
  type HostedAiMeter,
  registerHostedAiMeter,
} from "../src/ai/meter-types.js";
import { app } from "../src/app.js";
import {
  brokerFetch,
  brokerTransportKind,
  tenantBrokerBinding,
  withBrokerProps,
  withoutBrokerProps,
} from "../src/auth/broker-transport.js";
import type { Env } from "../src/env.js";
import { mintHostedAiJobCaller } from "../src/page-reads/index.js";
import { fetchAndWait, login, NO_CHARGE } from "./helpers.js";

const BROKER_ORIGIN = "https://auth.open-artifacts.app";
const INSTALL_ID = "i6219abcdefg";
const SIGNING_KEY = Buffer.concat([
  Buffer.from("302e020100300506032b657004220420", "hex"),
  Buffer.alloc(32, 7),
]).toString("base64url");

const baseEnv: Env = {
  ...env,
  FLAG_OVERRIDES: `${HOSTED_AI_FLAG}=true,${AI_CONNECTORS_FLAG}=true`,
};

const trackingMeter: HostedAiMeter = {
  reserveTurn: async () => ({ allowed: true, reservationId: newId() }),
  settleTurn: async () => NO_CHARGE,
  releaseTurn: async () => {},
};

let seq = 0;
let alice: Awaited<ReturnType<typeof login>>;

beforeEach(async () => {
  registerHostedAiMeter(trackingMeter);
  alice = await login(`alice6219-${++seq}@example.com`, "owner");
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  registerHostedAiMeter(null);
  clearRegistryCache();
  clearConnectorAvailabilityCache();
});

const req = (
  path: string,
  method = "GET",
  body?: unknown,
  e: Env = baseEnv,
  props?: Record<string, unknown>,
  cookie = alice.cookie,
) => {
  const headers: Record<string, string> = {
    "x-oa-request": "1",
    cookie,
  };
  if (body !== undefined) headers["content-type"] = "application/json";
  return fetchAndWait(
    app as never,
    new Request(`http://app.localhost${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    e,
    props,
  );
};

function mcpSseResponse(id: number | undefined, result: unknown): Response {
  const payload = `event: message\ndata: ${JSON.stringify({
    jsonrpc: "2.0",
    id,
    result,
  })}\n\n`;
  return new Response(payload, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

function scriptedAi(
  steps: Array<string | Array<{ name: string; args: Record<string, unknown> }>>,
): Ai {
  let i = 0;
  return {
    run: async () => {
      const next = steps[Math.min(i++, steps.length - 1)] ?? "Done.";
      if (typeof next === "string") {
        return {
          choices: [{ message: { content: next } }],
          usage: { prompt_tokens: 10, completion_tokens: 10 },
        };
      }
      return {
        choices: [
          {
            message: {
              content: "",
              tool_calls: next.map((tc, idx) => ({
                id: `tc_${i}_${idx}`,
                type: "function",
                function: {
                  name: tc.name,
                  arguments: JSON.stringify(tc.args),
                },
              })),
            },
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 10 },
      };
    },
  } as unknown as Ai;
}

async function makeBrokerFixture(options?: {
  onBrokerFetch?: (req: Request) => Promise<Response> | Response;
}): Promise<{
  brokerEnv: BrokerEnv;
  hostedEnv: Env;
  brokerGate: { fetch: (r: Request) => Promise<Response> };
  rateLimitKeys: string[];
  rawBrokerCalls: Array<{ path: string; gateInstall: string | null }>;
  gateCalls: Array<{ path: string }>;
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
  const rateLimitKeys: string[] = [];
  const rawBrokerCalls: Array<{ path: string; gateInstall: string | null }> =
    [];
  const gateCalls: Array<{ path: string }> = [];

  const brokerEnv = {
    BROKER_ORIGIN,
    BROKER_STATE_KEY: "test-broker-state-key-6219-0123456789",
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
    RL_BROKER_IP: {
      limit: async ({ key }: { key: string }) => {
        rateLimitKeys.push(key);
        return { success: true };
      },
    },
    RL_BROKER_INSTALL: { limit: async () => ({ success: true }) },
  } as unknown as BrokerEnv;

  const rawBroker: Fetcher = {
    fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
      const r = new Request(input, init);
      rawBrokerCalls.push({
        path: new URL(r.url).pathname,
        gateInstall: r.headers.get(GATE_INSTALL_HEADER),
      });
      if (options?.onBrokerFetch) return options.onBrokerFetch(r);
      return broker.fetch(
        r as never,
        brokerEnv,
      ) as unknown as Promise<Response>;
    },
  } as unknown as Fetcher;

  const brokerGate = {
    fetch: (r: Request) => {
      gateCalls.push({ path: new URL(r.url).pathname });
      return passGate(
        r,
        { installId: INSTALL_ID, kind: "auth" },
        {
          AUTH_BROKER: rawBroker,
          DIRECTORY_BROKER: {} as Fetcher,
          AUTH_BROKER_ORIGIN: BROKER_ORIGIN,
          DIRECTORY_BROKER_ORIGIN: "https://directory.open-artifacts.app",
        },
      );
    },
  };

  const hostedEnv: Env = {
    ...baseEnv,
    HOSTED: "1",
    INSTALL_ID,
    AUTH_BROKER_URL: BROKER_ORIGIN,
    BROKER_SIGNING_KEY: SIGNING_KEY,
    CONNECTOR_ENCRYPTION_KEY: "test-connector-key-6219-0123456789abcdef",
    ...tenantBrokerBinding({ BROKER: rawBroker }, INSTALL_ID),
  };

  return {
    brokerEnv,
    hostedEnv,
    brokerGate,
    rateLimitKeys,
    rawBrokerCalls,
    gateCalls,
  };
}

/** Connects a Gmail preset connector through the real broker OAuth flow and saves an "always" read grant. */
async function connectGmailWithAlwaysGrant(
  hostedEnv: Env,
  brokerEnv: BrokerEnv,
  brokerGate: { fetch: (r: Request) => Promise<Response> },
  doEnv: Env,
): Promise<string> {
  await runInDurableObject(
    assistant(hostedEnv, alice.userId),
    async (instance) => {
      (instance as unknown as { env: Env }).env = doEnv;
    },
  );
  const paths = connectorBrokerPaths("gmail");
  const props = { AUTH_BROKER: brokerGate };
  const startRes = await req(
    R.aiConnectorsOAuthStart,
    "POST",
    { presetId: "gmail" },
    hostedEnv,
    props,
  );
  expect(startRes.status).toBe(200);
  const { authorizeUrl, connectorId } = (await startRes.json()) as {
    authorizeUrl: string;
    connectorId: string;
  };
  const authRes = await broker.fetch(
    new Request(authorizeUrl) as never,
    brokerEnv,
  );
  expect(authRes.status).toBe(302);
  const brokerState =
    new URL(authRes.headers.get("location") ?? "").searchParams.get("state") ??
    "";
  const brokerCb = await broker.fetch(
    new Request(
      `${BROKER_ORIGIN}${paths.callback}?code=google-code&state=${encodeURIComponent(brokerState)}`,
    ) as never,
    brokerEnv,
  );
  expect(brokerCb.status).toBe(302);
  const installCbUrl = new URL(brokerCb.headers.get("location") ?? "");
  const cbRes = await req(
    `${installCbUrl.pathname}${installCbUrl.search}`,
    "GET",
    undefined,
    hostedEnv,
    props,
  );
  expect(cbRes.status).toBe(302);
  expect(cbRes.headers.get("location")).toBe(
    "/settings/connectors?connected=gmail",
  );

  // Seed a persistent "Allow always" read grant for this connector.
  await runInDurableObject(
    assistant(hostedEnv, alice.userId),
    async (_instance, state) => {
      state.storage.kv.put(`grant:read:${connectorId}`, {
        scope: "always",
        grantedAt: Date.now(),
        expiresAt: null,
      });
    },
  );
  return connectorId;
}

async function readGrant(e: Env, connectorId: string) {
  return await runInDurableObject(
    assistant(e, alice.userId),
    async (_instance, state) =>
      state.storage.kv.get(`grant:read:${connectorId}`),
  );
}

async function connectorStatus(e: Env, connectorId: string) {
  const listed = await assistant(e, alice.userId).manage({ op: "list" });
  const items =
    listed.data && "connectors" in listed.data
      ? (listed.data.connectors ?? [])
      : [];
  return items.find((c) => c.id === connectorId);
}

function stubGmailUpstream(opts: {
  getValidToken: () => string;
  onRefreshToken?: (refreshToken: string) => Response | Promise<Response>;
}) {
  const spec = CONNECTOR_OAUTH_SPECS.gmail;
  vi.stubGlobal(
    "fetch",
    async (input: URL | Request | string, init?: RequestInit) => {
      const r = new Request(input, init);
      const u = new URL(r.url);
      if (u.href === spec.tokenUrl) {
        const form = new URLSearchParams(await r.text());
        if (form.get("grant_type") === "refresh_token") {
          const rt = form.get("refresh_token") ?? "";
          if (opts.onRefreshToken) return opts.onRefreshToken(rt);
          return Response.json({
            access_token: "google-access-v2",
            token_type: "bearer",
            expires_in: 3600,
          });
        }
        return Response.json({
          access_token: "google-access-v1",
          token_type: "bearer",
          refresh_token: "google-refresh-secret-v1",
          expires_in: 3600,
        });
      }
      if (u.href === spec.serverUrl) {
        if (
          r.headers.get("authorization") !== `Bearer ${opts.getValidToken()}`
        ) {
          return new Response(null, { status: 401 });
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
            serverInfo: { name: "Gmail MCP", version: "1" },
            capabilities: { tools: {} },
          });
        }
        if (rpc.method === "tools/list") {
          return mcpSseResponse(rpc.id, {
            tools: [
              {
                name: "list_messages",
                annotations: { readOnlyHint: true },
                inputSchema: { type: "object" },
              },
            ],
          });
        }
        if (rpc.method === "tools/call") {
          return mcpSseResponse(rpc.id, {
            content: [{ type: "text", text: "gmail-inbox-ok" }],
          });
        }
        return mcpSseResponse(rpc.id, {});
      }
      throw new Error(`unexpected fetch ${u.href}`);
    },
  );
}

describe("HOSTED=1 DO-alarm broker token refresh (#6219)", () => {
  it("refreshes an expired Google connector token inside a DO alarm via per-tenant wrapped env.BROKER while HTTP props still take precedence", async () => {
    const {
      brokerEnv,
      hostedEnv,
      brokerGate,
      rateLimitKeys,
      rawBrokerCalls,
      gateCalls,
    } = await makeBrokerFixture();
    let validToken = "google-access-v1";
    let refreshCount = 0;

    stubGmailUpstream({
      getValidToken: () => validToken,
      onRefreshToken: (rt) => {
        refreshCount++;
        expect(rt).toBe("google-refresh-secret-v1");
        validToken = "google-access-v2";
        return Response.json({
          access_token: "google-access-v2",
          token_type: "bearer",
          expires_in: 3600,
        });
      },
    });

    const connectorId = await connectGmailWithAlwaysGrant(
      hostedEnv,
      brokerEnv,
      brokerGate,
      hostedEnv,
    );

    // During connect (HTTP invocation with props), BrokerGate (props) took precedence over env.BROKER.
    expect(gateCalls.map((c) => c.path)).toContain("/connectors/gmail/redeem");
    expect(gateCalls.length).toBe(rawBrokerCalls.length);
    await withBrokerProps({ props: { AUTH_BROKER: brokerGate } }, async () => {
      expect(brokerTransportKind(hostedEnv, "auth")).toBe("props");
    });

    // Verify per-tenant wrapped env.BROKER stamps x-oa-gate-install so broker rateKeyOf isolates this tenant.
    const stampedProbe = new Request(
      `${BROKER_ORIGIN}/connectors/gmail/refresh`,
      {
        method: "POST",
        headers: { [GATE_INSTALL_HEADER]: INSTALL_ID },
        body: "{}",
      },
    );
    expect(rateKeyOf(stampedProbe)).toBe(`gate:${INSTALL_ID}`);

    // Expire the access token on upstream Gmail MCP; simulate a DO alarm turn (no ctx.props!).
    validToken = "google-access-v2";
    const gateCallsBeforeAlarm = gateCalls.length;
    const rawCallsBeforeAlarm = rawBrokerCalls.length;
    rateLimitKeys.length = 0;

    const turnEnv: Env = {
      ...hostedEnv,
      AI: scriptedAi([
        [
          {
            name: CALL,
            args: { connector: "gmail", tool: "list_messages", args: {} },
          },
        ],
        "You have new mail.",
      ]),
    };
    await runInDurableObject(
      assistant(turnEnv, alice.userId),
      async (instance) => {
        (instance as unknown as { env: Env }).env = turnEnv;
      },
    );
    const caller = await mintHostedAiJobCaller(turnEnv, alice.userId);
    if (!caller) throw new Error("expected job caller");

    const turn = await withoutBrokerProps(() => {
      expect(brokerTransportKind(turnEnv, "auth")).toBe("binding");
      return runHostedAiTurn({
        env: turnEnv,
        user: caller.user,
        caller: caller.caller,
        prompt: "Check my Gmail inbox",
        entryPoint: "library",
      });
    });

    expect(turn.reply).toContain("You have new mail.");
    expect(refreshCount).toBe(1);
    // Alarm bypassed BrokerGate (no props) and went over per-tenant env.BROKER with x-oa-gate-install.
    expect(gateCalls.length).toBe(gateCallsBeforeAlarm);
    expect(rawBrokerCalls.slice(rawCallsBeforeAlarm)).toEqual([
      { path: "/connectors/gmail/refresh", gateInstall: INSTALL_ID },
    ]);
    expect(rateLimitKeys).toEqual([`gate:${INSTALL_ID}`]);
    // Connector stays connected and the user's "Allow always" read grant is preserved.
    expect((await connectorStatus(hostedEnv, connectorId))?.status).toBe(
      "connected",
    );
    expect(await readGrant(hostedEnv, connectorId)).toMatchObject({
      scope: "always",
    });
  });

  it("never marks needs_reconnect or clears grants on BrokerUnavailableError, 5xx, 429, or network failures, and logs structured privacy-safe reasons", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { brokerEnv, hostedEnv, brokerGate } = await makeBrokerFixture();
    let validToken = "google-access-v1";
    stubGmailUpstream({ getValidToken: () => validToken });

    // DO has NO BROKER binding so invoke returns brokerRefresh to loop.ts.
    const noBrokerEnv: Env = { ...hostedEnv, BROKER: undefined };
    const connectorId = await connectGmailWithAlwaysGrant(
      hostedEnv,
      brokerEnv,
      brokerGate,
      noBrokerEnv,
    );

    // Expire access token so upstream returns 401.
    validToken = "google-access-v2";

    // (a) BrokerUnavailableError (HOSTED=1 DO alarm with neither props nor BROKER binding).
    const unavail = await withoutBrokerProps(() =>
      refreshBrokerConnectorTokens(
        noBrokerEnv,
        alice.userId,
        connectorId,
        "gmail",
      ),
    );
    expect(unavail).toEqual({
      ok: false,
      kind: "transient",
      reason: "broker_unavailable",
    });

    // Run full loop.ts turn under withoutBrokerProps with no BROKER binding: must NOT mark needs_reconnect or wipe grants!
    const seenToolContents: string[] = [];
    const loopAi: Ai = {
      run: async (
        _model: string,
        input: { messages?: Array<{ role: string; content: string }> },
      ) => {
        const toolMsg = input.messages?.find((m) => m.role === "tool");
        if (!toolMsg) {
          return {
            choices: [
              {
                message: {
                  content: "",
                  tool_calls: [
                    {
                      id: "tc_1",
                      type: "function",
                      function: {
                        name: CALL,
                        arguments: JSON.stringify({
                          connector: "gmail",
                          tool: "list_messages",
                          args: {},
                        }),
                      },
                    },
                  ],
                },
              },
            ],
            usage: { prompt_tokens: 10, completion_tokens: 10 },
          };
        }
        seenToolContents.push(String(toolMsg.content));
        return {
          choices: [
            { message: { content: "Temporary hiccup, please retry." } },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 10 },
        };
      },
    } as unknown as Ai;

    const caller = await mintHostedAiJobCaller(noBrokerEnv, alice.userId);
    if (!caller) throw new Error("expected job caller");
    const loopEnv: Env = { ...noBrokerEnv, AI: loopAi };
    await runInDurableObject(
      assistant(loopEnv, alice.userId),
      async (instance) => {
        (instance as unknown as { env: Env }).env = loopEnv;
      },
    );
    const turn = await withoutBrokerProps(() =>
      runHostedAiTurn({
        env: loopEnv,
        user: caller.user,
        caller: caller.caller,
        prompt: "Check Gmail",
        entryPoint: "library",
      }),
    );
    expect(turn.connectorPrompt).toBeUndefined();
    expect(seenToolContents[0]).toContain(TRANSIENT_BROKER_REFRESH_MESSAGE);
    expect((await connectorStatus(noBrokerEnv, connectorId))?.status).toBe(
      "connected",
    );
    expect(await readGrant(noBrokerEnv, connectorId)).toMatchObject({
      scope: "always",
    });

    // (b) 503 upstream failure on broker.
    const env503: Env = {
      ...noBrokerEnv,
      BROKER: {
        fetch: async () =>
          Response.json({ error: "not_configured" }, { status: 503 }),
      } as unknown as Fetcher,
    };
    expect(
      await withoutBrokerProps(() =>
        refreshBrokerConnectorTokens(
          env503,
          alice.userId,
          connectorId,
          "gmail",
        ),
      ),
    ).toEqual({
      ok: false,
      kind: "transient",
      reason: "upstream_5xx",
      status: 503,
    });

    // (c) 429 rate_limited on broker.
    const env429: Env = {
      ...noBrokerEnv,
      BROKER: {
        fetch: async () =>
          Response.json({ error: "rate_limited" }, { status: 429 }),
      } as unknown as Fetcher,
    };
    expect(
      await withoutBrokerProps(() =>
        refreshBrokerConnectorTokens(
          env429,
          alice.userId,
          connectorId,
          "gmail",
        ),
      ),
    ).toEqual({
      ok: false,
      kind: "transient",
      reason: "rate_limited",
      status: 429,
    });

    // (d) Network error thrown by broker fetch, plus generic 400 exchange_failed
    // (older broker during rolling deploy) and 401 unauthorized (install auth error).
    const envNetErr: Env = {
      ...noBrokerEnv,
      BROKER: {
        fetch: async () => {
          throw new TypeError("fetch failed");
        },
      } as unknown as Fetcher,
    };
    expect(
      await withoutBrokerProps(() =>
        refreshBrokerConnectorTokens(
          envNetErr,
          alice.userId,
          connectorId,
          "gmail",
        ),
      ),
    ).toEqual({
      ok: false,
      kind: "transient",
      reason: "network_error",
    });

    const envOldBroker400: Env = {
      ...noBrokerEnv,
      BROKER: {
        fetch: async () =>
          Response.json({ error: "exchange_failed" }, { status: 400 }),
      } as unknown as Fetcher,
    };
    expect(
      await withoutBrokerProps(() =>
        refreshBrokerConnectorTokens(
          envOldBroker400,
          alice.userId,
          connectorId,
          "gmail",
        ),
      ),
    ).toEqual({
      ok: false,
      kind: "transient",
      reason: "exchange_failed",
      status: 400,
    });

    const envBroker401: Env = {
      ...noBrokerEnv,
      BROKER: {
        fetch: async () =>
          Response.json({ error: "unauthorized" }, { status: 401 }),
      } as unknown as Fetcher,
    };
    expect(
      await withoutBrokerProps(() =>
        refreshBrokerConnectorTokens(
          envBroker401,
          alice.userId,
          connectorId,
          "gmail",
        ),
      ),
    ).toEqual({
      ok: false,
      kind: "transient",
      reason: "broker_unauthorized",
      status: 401,
    });

    // (e) Direct DO refresh path with env.BROKER returning 503 must ALSO preserve connected status & grants.
    await runInDurableObject(
      assistant(env503, alice.userId),
      async (instance) => {
        (instance as unknown as { env: Env }).env = env503;
      },
    );
    const directInvoke = await withoutBrokerProps(() =>
      assistant(env503, alice.userId).invoke("gmail", {
        tool: "list_messages",
        args: {},
        afterRead: false,
        allowBrokerRefresh: true,
      }),
    );
    expect(directInvoke.error).toBe(TRANSIENT_BROKER_REFRESH_MESSAGE);
    expect(directInvoke.prompt).toBeUndefined();
    expect(directInvoke.brokerRefresh).toBeUndefined();
    expect((await connectorStatus(env503, connectorId))?.status).toBe(
      "connected",
    );
    expect(await readGrant(env503, connectorId)).toMatchObject({
      scope: "always",
    });

    // Verify structured privacy-safe warning logs were emitted with zero secret/token leakage.
    const warnings = warnSpy.mock.calls.map((c) => String(c[0]));
    expect(warnings.length).toBeGreaterThanOrEqual(5);
    const parsed = warnings
      .map((line) => {
        try {
          return JSON.parse(line) as Record<string, unknown>;
        } catch {
          return null;
        }
      })
      .filter((x): x is Record<string, unknown> => x !== null);
    expect(
      parsed.some(
        (w) =>
          w.evt === "connector_broker_refresh_failed" &&
          w.kind === "transient" &&
          w.reason === "broker_unavailable",
      ),
    ).toBe(true);
    expect(
      parsed.some(
        (w) =>
          w.evt === "connector_broker_refresh_failed" &&
          w.kind === "transient" &&
          w.reason === "upstream_5xx" &&
          w.status === 503,
      ),
    ).toBe(true);
    expect(
      parsed.some(
        (w) =>
          w.evt === "connector_broker_refresh_failed" &&
          w.kind === "transient" &&
          w.reason === "network_error",
      ),
    ).toBe(true);
    const joinedLogs = warnings.join("\n");
    expect(joinedLogs).not.toContain("google-refresh-secret-v1");
    expect(joinedLogs).not.toContain("google-access-v1");
  });

  it("preserves provider network errors, 429, 503, and unauthorized_client as transient end-to-end through real auth-broker without disconnecting or clearing grants", async () => {
    const { brokerEnv, hostedEnv, brokerGate } = await makeBrokerFixture();
    let validToken = "google-access-v1";
    let providerMode: "network" | "429" | "503" | "unauthorized_client" =
      "network";

    stubGmailUpstream({
      getValidToken: () => validToken,
      onRefreshToken: () => {
        if (providerMode === "network") {
          throw new TypeError("provider connection reset");
        }
        if (providerMode === "429") {
          return Response.json({ error: "rate_limit" }, { status: 429 });
        }
        if (providerMode === "unauthorized_client") {
          return Response.json(
            { error: "unauthorized_client" },
            { status: 400 },
          );
        }
        return new Response("upstream 503", { status: 503 });
      },
    });

    const connectorId = await connectGmailWithAlwaysGrant(
      hostedEnv,
      brokerEnv,
      brokerGate,
      hostedEnv,
    );
    validToken = "google-access-v2";

    for (const [mode, expected] of [
      [
        "network",
        { ok: false, kind: "transient", reason: "upstream_5xx", status: 503 },
      ],
      [
        "429",
        { ok: false, kind: "transient", reason: "rate_limited", status: 429 },
      ],
      [
        "503",
        { ok: false, kind: "transient", reason: "upstream_5xx", status: 503 },
      ],
      [
        "unauthorized_client",
        { ok: false, kind: "transient", reason: "upstream_5xx", status: 503 },
      ],
    ] as const) {
      providerMode = mode;
      expect(
        await withoutBrokerProps(() =>
          refreshBrokerConnectorTokens(
            hostedEnv,
            alice.userId,
            connectorId,
            "gmail",
          ),
        ),
      ).toEqual(expected);

      // Direct DO invoke through real auth-broker also keeps status connected and grant intact.
      const reply = await withoutBrokerProps(() =>
        assistant(hostedEnv, alice.userId).invoke("gmail", {
          tool: "list_messages",
          args: {},
          afterRead: false,
          allowBrokerRefresh: true,
        }),
      );
      expect(reply.error).toBe(TRANSIENT_BROKER_REFRESH_MESSAGE);
      expect(reply.prompt).toBeUndefined();
      expect((await connectorStatus(hostedEnv, connectorId))?.status).toBe(
        "connected",
      );
      expect(await readGrant(hostedEnv, connectorId)).toMatchObject({
        scope: "always",
      });
    }
  });

  it("still marks needs_reconnect and clears grants on genuine invalid_grant (400 and 401)", async () => {
    for (const status of [400, 401] as const) {
      const { brokerEnv, hostedEnv, brokerGate } = await makeBrokerFixture();
      let validToken = "google-access-v1";
      stubGmailUpstream({ getValidToken: () => validToken });

      // Configure DO without BROKER so loop.ts executes refreshBrokerConnectorTokens -> mark_needs_reconnect.
      const noBrokerDoEnv: Env = { ...hostedEnv, BROKER: undefined };
      const connectorId = await connectGmailWithAlwaysGrant(
        hostedEnv,
        brokerEnv,
        brokerGate,
        noBrokerDoEnv,
      );
      expect(await readGrant(hostedEnv, connectorId)).toMatchObject({
        scope: "always",
      });

      validToken = "google-access-v2";
      const revokedEnv: Env = {
        ...noBrokerDoEnv,
        BROKER: {
          fetch: async () =>
            Response.json({ error: "invalid_grant" }, { status }),
        } as unknown as Fetcher,
        AI: scriptedAi([
          [
            {
              name: CALL,
              args: { connector: "gmail", tool: "list_messages", args: {} },
            },
          ],
          "Please reconnect Gmail.",
        ]),
      };

      const directCheck = await withoutBrokerProps(() =>
        refreshBrokerConnectorTokens(
          revokedEnv,
          alice.userId,
          connectorId,
          "gmail",
        ),
      );
      expect(directCheck).toEqual({
        ok: false,
        kind: "needs_reconnect",
        reason: "revoked",
        status,
      });

      // Full loop.ts turn: must mark needs_reconnect and wipe #clearConnectorGrants.
      await runInDurableObject(
        assistant(revokedEnv, alice.userId),
        async (instance) => {
          (instance as unknown as { env: Env }).env = {
            ...noBrokerDoEnv,
            AI: revokedEnv.AI,
          };
        },
      );
      const caller = await mintHostedAiJobCaller(revokedEnv, alice.userId);
      if (!caller) throw new Error("expected job caller");
      const turn = await withoutBrokerProps(() =>
        runHostedAiTurn({
          env: revokedEnv,
          user: caller.user,
          caller: caller.caller,
          prompt: "Check Gmail",
          entryPoint: "library",
        }),
      );
      expect(turn.connectorPrompt?.kind).toBe("expired");
      expect((await connectorStatus(revokedEnv, connectorId))?.status).toBe(
        "needs_reconnect",
      );
      expect(await readGrant(revokedEnv, connectorId)).toBeUndefined();
    }
  });

  it("also marks needs_reconnect and clears grants when direct DO refresh receives 400 invalid_grant from real auth-broker", async () => {
    const { brokerEnv, hostedEnv, brokerGate } = await makeBrokerFixture();
    let validToken = "google-access-v1";
    stubGmailUpstream({
      getValidToken: () => validToken,
      onRefreshToken: () =>
        Response.json({ error: "invalid_grant" }, { status: 400 }),
    });

    const connectorId = await connectGmailWithAlwaysGrant(
      hostedEnv,
      brokerEnv,
      brokerGate,
      hostedEnv,
    );
    expect(await readGrant(hostedEnv, connectorId)).toMatchObject({
      scope: "always",
    });

    validToken = "google-access-v2";
    const reply = await withoutBrokerProps(() =>
      assistant(hostedEnv, alice.userId).invoke("gmail", {
        tool: "list_messages",
        args: {},
        afterRead: false,
        allowBrokerRefresh: true,
      }),
    );
    expect(reply.error).toBe("Reconnect this account.");
    expect(reply.prompt?.kind).toBe("expired");
    expect((await connectorStatus(hostedEnv, connectorId))?.status).toBe(
      "needs_reconnect",
    );
    expect(await readGrant(hostedEnv, connectorId)).toBeUndefined();
  });

  it("POST /api/v1/ai/connectors/:id/refresh preserves connected status and grants on transient broker failure, and marks needs_reconnect on invalid_grant", async () => {
    for (const doHasBroker of [false, true] as const) {
      const { brokerEnv, hostedEnv, brokerGate } = await makeBrokerFixture();
      let validToken = "google-access-v1";
      let refreshMode: "503" | "invalid_grant" = "503";

      stubGmailUpstream({
        getValidToken: () => validToken,
        onRefreshToken: () =>
          refreshMode === "503"
            ? new Response("temporarily down", { status: 503 })
            : Response.json({ error: "invalid_grant" }, { status: 400 }),
      });

      const doEnv: Env = doHasBroker
        ? hostedEnv
        : { ...hostedEnv, BROKER: undefined };
      const routeEnv: Env = doHasBroker
        ? hostedEnv
        : { ...hostedEnv, BROKER: undefined };
      const connectorId = await connectGmailWithAlwaysGrant(
        hostedEnv,
        brokerEnv,
        brokerGate,
        doEnv,
      );
      validToken = "google-access-v2";

      // 1. Transient provider 503 -> manual refresh returns retryable error without marking needs_reconnect or wiping grants.
      refreshMode = "503";
      const transientRes = await req(
        R.aiConnectorRefresh(connectorId),
        "POST",
        {},
        routeEnv,
        { AUTH_BROKER: brokerGate },
      );
      expect(transientRes.status).toBe(200);
      const transientBody = (await transientRes.json()) as {
        ok: boolean;
        connector?: { status: string };
        error?: string;
        brokerRefresh?: unknown;
      };
      expect(transientBody.ok).toBe(false);
      expect(transientBody.error).toBe(TRANSIENT_BROKER_REFRESH_MESSAGE);
      expect(transientBody.connector?.status).toBe("connected");
      expect(transientBody.brokerRefresh).toBeUndefined();
      expect((await connectorStatus(hostedEnv, connectorId))?.status).toBe(
        "connected",
      );
      expect(await readGrant(hostedEnv, connectorId)).toMatchObject({
        scope: "always",
      });

      // 2. Genuine invalid_grant -> manual refresh marks needs_reconnect and clears grants.
      refreshMode = "invalid_grant";
      const revokedRes = await req(
        R.aiConnectorRefresh(connectorId),
        "POST",
        {},
        routeEnv,
        { AUTH_BROKER: brokerGate },
      );
      expect(revokedRes.status).toBe(200);
      const revokedBody = (await revokedRes.json()) as {
        ok: boolean;
        connector?: { status: string };
        error?: string;
      };
      expect(revokedBody.ok).toBe(false);
      expect(revokedBody.error).toBe("Reconnect this account.");
      expect(revokedBody.connector?.status).toBe("needs_reconnect");
      expect((await connectorStatus(hostedEnv, connectorId))?.status).toBe(
        "needs_reconnect",
      );
      expect(await readGrant(hostedEnv, connectorId)).toBeUndefined();
    }
  });

  it("maps Slack 200 { ok: false, error: invalid_refresh_token } through real auth-broker to needs_reconnect and clears grants", async () => {
    const { brokerEnv, hostedEnv, brokerGate } = await makeBrokerFixture();
    const spec = CONNECTOR_OAUTH_SPECS.slack;
    const paths = connectorBrokerPaths("slack");
    let validToken = "slack-access-v1";

    vi.stubGlobal(
      "fetch",
      async (input: URL | Request | string, init?: RequestInit) => {
        const r = new Request(input, init);
        const u = new URL(r.url);
        if (u.href === spec.tokenUrl) {
          const form = new URLSearchParams(await r.text());
          if (form.get("grant_type") === "refresh_token") {
            return Response.json({
              ok: false,
              error: "invalid_refresh_token",
            });
          }
          return Response.json({
            access_token: "slack-access-v1",
            token_type: "bearer",
            refresh_token: "slack-refresh-v1",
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
            params?: { protocolVersion?: string };
          };
          if (rpc.method === "initialize") {
            return mcpSseResponse(rpc.id, {
              protocolVersion: rpc.params?.protocolVersion ?? "2025-03-26",
              serverInfo: { name: "Slack MCP", version: "1" },
              capabilities: { tools: {} },
            });
          }
          if (rpc.method === "tools/list") {
            return mcpSseResponse(rpc.id, {
              tools: [
                {
                  name: "list_channels",
                  annotations: { readOnlyHint: true },
                  inputSchema: { type: "object" },
                },
              ],
            });
          }
          return mcpSseResponse(rpc.id, {});
        }
        throw new Error(`unexpected fetch ${u.href}`);
      },
    );

    await runInDurableObject(
      assistant(hostedEnv, alice.userId),
      async (instance) => {
        (instance as unknown as { env: Env }).env = hostedEnv;
      },
    );
    const props = { AUTH_BROKER: brokerGate };
    const startRes = await req(
      R.aiConnectorsOAuthStart,
      "POST",
      { presetId: "slack" },
      hostedEnv,
      props,
    );
    expect(startRes.status).toBe(200);
    const { authorizeUrl, connectorId } = (await startRes.json()) as {
      authorizeUrl: string;
      connectorId: string;
    };
    const authRes = await broker.fetch(
      new Request(authorizeUrl) as never,
      brokerEnv,
    );
    const brokerState =
      new URL(authRes.headers.get("location") ?? "").searchParams.get(
        "state",
      ) ?? "";
    const brokerCb = await broker.fetch(
      new Request(
        `${BROKER_ORIGIN}${paths.callback}?code=slack-code&state=${encodeURIComponent(brokerState)}`,
      ) as never,
      brokerEnv,
    );
    const installCbUrl = new URL(brokerCb.headers.get("location") ?? "");
    const cbRes = await req(
      `${installCbUrl.pathname}${installCbUrl.search}`,
      "GET",
      undefined,
      hostedEnv,
      props,
    );
    expect(cbRes.status).toBe(302);
    await runInDurableObject(
      assistant(hostedEnv, alice.userId),
      async (_instance, state) => {
        state.storage.kv.put(`grant:read:${connectorId}`, {
          scope: "always",
          grantedAt: Date.now(),
          expiresAt: null,
        });
      },
    );

    validToken = "slack-access-v2";
    expect(
      await withoutBrokerProps(() =>
        refreshBrokerConnectorTokens(
          hostedEnv,
          alice.userId,
          connectorId,
          "slack",
        ),
      ),
    ).toEqual({
      ok: false,
      kind: "needs_reconnect",
      reason: "revoked",
      status: 400,
    });

    const reply = await withoutBrokerProps(() =>
      assistant(hostedEnv, alice.userId).invoke("slack", {
        tool: "list_channels",
        args: {},
        afterRead: false,
        allowBrokerRefresh: true,
      }),
    );
    expect(reply.error).toBe("Reconnect this account.");
    expect(reply.prompt?.kind).toBe("expired");
    expect((await connectorStatus(hostedEnv, connectorId))?.status).toBe(
      "needs_reconnect",
    );
    expect(await readGrant(hostedEnv, connectorId)).toBeUndefined();
  });

  it("verifies brokerFetch uses props before binding on HOSTED=1 even when both are present", async () => {
    const { hostedEnv, brokerGate, gateCalls, rawBrokerCalls } =
      await makeBrokerFixture({
        onBrokerFetch: () => Response.json({ ok: true }),
      });
    const probeReq = () =>
      new Request(`${BROKER_ORIGIN}/connectors/gmail/status`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ install: INSTALL_ID }),
      });
    await withBrokerProps({ props: { AUTH_BROKER: brokerGate } }, async () => {
      const res = await brokerFetch(hostedEnv, "auth", probeReq());
      expect(res.status).toBe(200);
    });
    expect(gateCalls).toEqual([{ path: "/connectors/gmail/status" }]);
    expect(rawBrokerCalls).toEqual([
      { path: "/connectors/gmail/status", gateInstall: INSTALL_ID },
    ]);
  });
});
