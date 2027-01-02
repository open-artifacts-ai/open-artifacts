// #6217: Surface inline connector reconnect prompt on Library turns, stateless Library asks,
// and page-thread turns on unconnected, already needs_reconnect, and first refresh failure.
import { env, runInDurableObject } from "cloudflare:test";
import { keyId, publicFromPkcs8 } from "@oa/auth-core";
import { passGate } from "@oa/broker-core/gate";
import {
  AI_CONNECTORS_FLAG,
  AI_TOOL_SEARCH_FLAG,
  HOSTED_AI_FLAG,
  type HostedAiAskResult,
  LIBRARY_THREAD_FLAG,
  type LibraryAskResult,
  type LibraryThread,
  newId,
  R,
} from "@oa/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import broker, { type Env as BrokerEnv } from "../../auth-broker/src/index.js";
import { clearRegistryCache } from "../../auth-broker/src/registry.js";
import { AssistantAgent } from "../src/ai/assistant-agent.js";
import { assistant } from "../src/ai/assistant-stub.js";
import { clearConnectorAvailabilityCache } from "../src/ai/connector-availability.js";
import { TRANSIENT_BROKER_REFRESH_MESSAGE } from "../src/ai/connector-broker.js";
import { setHostedAiTaskObserver } from "../src/ai/dispatch.js";
import {
  runLibraryTurn,
  setLibraryThreadTimeouts,
} from "../src/ai/library-thread.js";
import {
  type HostedAiMeter,
  registerHostedAiMeter,
} from "../src/ai/meter-types.js";
import { type Remote, RemoteClient } from "../src/ai/remote.js";
import { app } from "../src/app.js";
import { withBrokerProps } from "../src/auth/broker-transport.js";
import type { Env } from "../src/env.js";
import * as db from "../src/services/library-thread.js";
import { api, login, NO_CHARGE } from "./helpers.js";

const BROKER_ORIGIN = "https://auth.open-artifacts.app";
const INSTALL_ID = "i6217abcdefg";
const SIGNING_KEY = Buffer.concat([
  Buffer.from("302e020100300506032b657004220420", "hex"),
  Buffer.alloc(32, 7),
]).toString("base64url");

const GMAIL_URL = "https://gmailmcp.googleapis.com/mcp/v1";

const meter: HostedAiMeter = {
  reserveTurn: async () => ({ allowed: true, reservationId: newId() }),
  settleTurn: async () => NO_CHARGE,
  releaseTurn: async () => {},
};

type Who = { cookie: string; userId: string };
type Step = string | { name: string; args: Record<string, unknown> }[];

const tasks: Promise<unknown>[] = [];
const settle = async () => {
  for (let i = 0; i < tasks.length; i++) await tasks[i];
};

const origFetch = globalThis.fetch;

beforeEach(() => {
  setHostedAiTaskObserver((task) => tasks.push(task));
  registerHostedAiMeter(meter);
});

afterEach(async () => {
  await settle();
  tasks.length = 0;
  setHostedAiTaskObserver(null);
  registerHostedAiMeter(null);
  setLibraryThreadTimeouts();
  clearRegistryCache();
  clearConnectorAvailabilityCache();
  vi.restoreAllMocks();
});

function scriptedModel(steps: Step[]) {
  const inputs: Array<{
    messages?: Array<{ role: string; content?: string; name?: string }>;
  }> = [];
  let n = 0;
  const AI = {
    async run(_name: string, input: Record<string, unknown>) {
      inputs.push(
        JSON.parse(JSON.stringify(input)) as {
          messages?: Array<{ role: string; content?: string; name?: string }>;
        },
      );
      const step = steps[Math.min(n++, steps.length - 1)];
      return {
        choices: [
          {
            message:
              typeof step === "string"
                ? { content: step }
                : {
                    content: null,
                    tool_calls: step.map((c, i) => ({
                      id: `t${n}_${i}`,
                      type: "function",
                      function: {
                        name: c.name,
                        arguments: JSON.stringify(c.args),
                      },
                    })),
                  },
            finish_reason: typeof step === "string" ? "stop" : "tool_calls",
          },
        ],
        usage: { prompt_tokens: 100, completion_tokens: 20 },
      };
    },
  } as unknown as Ai;
  return { AI, inputs };
}

function toolMessagesFrom(
  inputs: Array<{
    messages?: Array<{ role: string; content?: string; name?: string }>;
  }>,
): string[] {
  const last = inputs.at(-1)?.messages ?? [];
  return last.filter((m) => m.role === "tool").map((m) => m.content ?? "");
}

async function makeBrokerEnv(
  baseEnv: Env,
  hosted: boolean,
): Promise<{
  env: Env;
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
    BROKER_STATE_KEY: "test-broker-state-key-6217-0123456789",
    GOOGLE_CLIENT_ID: "unused",
    GOOGLE_CLIENT_SECRET: "unused",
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

  return {
    brokerGate,
    env: {
      ...baseEnv,
      ...(hosted ? { HOSTED: "1" } : {}),
      AUTH_BROKER_URL: BROKER_ORIGIN,
      INSTALL_ID,
      BROKER_SIGNING_KEY: SIGNING_KEY,
      BROKER: brokerGate as unknown as Fetcher,
    } as Env,
  };
}

async function seedGmailConnector(
  baseEnv: Env,
  userId: string,
  opts: {
    id: string;
    status: "connected" | "needs_reconnect";
    authType?: "oauth" | "bearer";
    withBrokerTokens?: boolean;
  },
) {
  await runInDurableObject(assistant(baseEnv, userId), async (agent, st) => {
    const authType = opts.authType ?? "oauth";
    const conn: Remote = {
      id: opts.id,
      presetId: "gmail",
      serverUrl: GMAIL_URL,
      authType,
    };
    const remote = new RemoteClient(baseEnv, st, agent.mcp);
    const secret =
      authType === "bearer"
        ? await remote.seal(opts.id, { bearerToken: "test-tok-6217" })
        : undefined;
    st.storage.kv.put(`connector:${opts.id}`, {
      ...conn,
      slug: "gmail",
      mark: "GM",
      name: "Gmail",
      scope: "personal",
      headerName: null,
      accountLabel: "user@example.com",
      status: opts.status,
      statusMessage:
        opts.status === "needs_reconnect" ? "Reconnect this account." : null,
      writePolicy: "allow_writes",
      attachedAssistants: ["hosted:assistant"],
      tools: [
        {
          name: "search_messages",
          description: "Search Gmail messages",
          access: "read",
          inputSchema: {
            type: "object",
            properties: { q: { type: "string" } },
          },
        },
      ],
      overrides: {},
      revision: "rev-6217-1",
      createdAt: "2026-12-30T00:00:00Z",
      updatedAt: "2026-12-30T00:00:00Z",
      lastCheckedAt: "2026-12-30T00:00:00Z",
      ...(secret ? { secret } : {}),
    });
    if (opts.withBrokerTokens) {
      await remote.saveBrokerTokens(
        conn,
        {
          access_token: "expired-gmail-access",
          token_type: "bearer",
          refresh_token: "revoked-gmail-refresh",
          expires_in: 3600,
        },
        true,
      );
    }
  });
}

async function withDoEnv<T>(
  turnEnv: Env,
  userId: string,
  fn: () => Promise<T>,
): Promise<T> {
  let origDoEnv: Env | undefined;
  await runInDurableObject(assistant(turnEnv, userId), async (agent) => {
    origDoEnv = (agent as unknown as { env: Env }).env;
    (agent as unknown as { env: Env }).env = turnEnv;
  });
  try {
    return await fn();
  } finally {
    if (origDoEnv) {
      await runInDurableObject(assistant(turnEnv, userId), async (agent) => {
        (agent as unknown as { env: Env }).env = origDoEnv as Env;
      });
    }
  }
}

async function runQueuedLibraryMessage(
  turnEnv: Env,
  user: Who,
  prompt: string,
): Promise<LibraryThread> {
  return withDoEnv(turnEnv, user.userId, async () => {
    const sendRes = await api(
      app as never,
      R.assistantThreadMessages,
      user.cookie,
      { method: "POST", body: { prompt } },
      turnEnv,
    );
    expect(sendRes.status, await sendRes.clone().text()).toBe(202);
    const row = await db.threadRow(turnEnv, user.userId);
    if (row?.run_id) {
      await runLibraryTurn(turnEnv, user.userId, row.run_id);
    }
    const readRes = await api(
      app as never,
      R.assistantThread,
      user.cookie,
      { method: "GET" },
      turnEnv,
    );
    expect(readRes.status, await readRes.clone().text()).toBe(200);
    return (await readRes.json()) as LibraryThread;
  });
}

const ON = `${HOSTED_AI_FLAG}=true,${LIBRARY_THREAD_FLAG}=true,${AI_CONNECTORS_FLAG}=true`;
const ON_TOOL_SEARCH = `${ON},${AI_TOOL_SEARCH_FLAG}=true`;
const THREAD_OFF = `${HOSTED_AI_FLAG}=true,${LIBRARY_THREAD_FLAG}=false,${AI_CONNECTORS_FLAG}=true`;
const CONNECTORS_OFF = `${HOSTED_AI_FLAG}=true,${LIBRARY_THREAD_FLAG}=true,${AI_CONNECTORS_FLAG}=false`;

describe.each([
  ["self-hosted", false],
  ["hosted", true],
])("Inline connector reconnect prompt (#6217), %s", (_mode, hosted) => {
  const envWith = (AI: Ai, flags = ON): Env =>
    ({
      ...(env as Env),
      FLAG_OVERRIDES: flags,
      PLAN: "paid",
      FEATURES: "spaces",
      ...(hosted ? { HOSTED: "1" } : {}),
      TIER: "team",
      AI,
    }) as Env;

  const person = () =>
    login(`conn6217-${newId().toLowerCase()}@x.com`, "member");

  async function createPage(e: Env, who: Who): Promise<string> {
    const res = await api(
      app as never,
      R.artifacts,
      who.cookie,
      {
        method: "POST",
        body: {
          title: "Connector Reconnect Page",
          format: "markdown",
          content: "Test body",
          visibility: "private",
        },
      },
      e,
    );
    expect(res.status, await res.clone().text()).toBe(201);
    return ((await res.json()) as { id: string }).id;
  }

  it("persists and returns connectorPrompt on Library thread turns for unconnected connectors and gives clear model feedback", async () => {
    const alice = await person();
    const { AI, inputs } = scriptedModel([
      [
        {
          name: "call_connector_tool",
          args: {
            connector: "sentry",
            tool: "list_issues",
            args: { q: "timeout" },
          },
        },
      ],
      "Sentry isn't connected yet. Use the Connect Sentry button below to connect it.",
    ]);
    const turnEnv = envWith(AI);

    const thread = await runQueuedLibraryMessage(
      turnEnv,
      alice,
      "Check Sentry for recent timeout errors",
    );
    const reply = thread.entries.find((e) => e.role === "assistant");
    expect(reply?.connectorPrompt).toEqual({
      kind: "unconnected",
      connectorName: "Sentry",
      presetId: "sentry",
    });

    const toolMsgs = toolMessagesFrom(inputs);
    expect(toolMsgs).toHaveLength(1);
    expect(toolMsgs[0]).toContain("unconnected");
    expect(toolMsgs[0]).toContain("Connect Sentry");
    expect(toolMsgs[0]).not.toBe("Connector unavailable.");
  });

  it("excludes unavailable/unconfigured presets (Figma and unconfigured Gmail) from recovery tools", async () => {
    const alice = await person();
    const { AI, inputs } = scriptedModel([
      "No unavailable presets advertised.",
    ]);
    const turnEnv = envWith(AI);

    await runQueuedLibraryMessage(turnEnv, alice, "Check Figma and Gmail");
    const firstCall = JSON.stringify(inputs[0]);
    expect(firstCall).not.toContain('"figma"');
    expect(firstCall).not.toContain('"gmail"');
    // DCR presets like Sentry remain available.
    expect(firstCall).toContain('"sentry"');
  });

  it("persists and returns connectorPrompt on Library thread turns when a connector is already needs_reconnect", async () => {
    const alice = await person();
    const connId = `gmail-${newId()}`;
    const { AI, inputs } = scriptedModel([
      [
        {
          name: "call_connector_tool",
          args: {
            connector: "gmail",
            tool: "search_messages",
            args: { q: "board" },
          },
        },
      ],
      "Your Gmail connection expired. Click Reconnect Gmail below.",
    ]);
    const turnEnv = envWith(AI);
    await seedGmailConnector(turnEnv, alice.userId, {
      id: connId,
      status: "needs_reconnect",
    });

    const thread = await runQueuedLibraryMessage(
      turnEnv,
      alice,
      "Find board emails in Gmail",
    );
    const reply = thread.entries.find((e) => e.role === "assistant");
    expect(reply?.connectorPrompt).toEqual({
      kind: "expired",
      connectorName: "Gmail",
      connectorId: connId,
      presetId: "gmail",
    });

    const toolMsgs = toolMessagesFrom(inputs);
    expect(toolMsgs).toHaveLength(1);
    expect(toolMsgs[0]).toContain("needs_reconnect");
    expect(toolMsgs[0]).toContain("Reconnect Gmail");
    expect(toolMsgs[0]).not.toBe("Connector unavailable.");
  });

  it("attaches connectorPrompt on the FIRST genuine OAuth refresh-failure turn in Library thread AND marks needs_reconnect", async () => {
    const alice = await person();
    const connId = `gmail-${newId()}`;
    const { AI, inputs } = scriptedModel([
      [
        {
          name: "call_connector_tool",
          args: {
            connector: "gmail",
            tool: "search_messages",
            args: { q: "Q1" },
          },
        },
      ],
      "Gmail needs to be reconnected. Use the Reconnect Gmail button below.",
    ]);
    const { env: turnEnv, brokerGate } = await makeBrokerEnv(
      envWith(AI),
      hosted,
    );
    await seedGmailConnector(turnEnv, alice.userId, {
      id: connId,
      status: "connected",
      withBrokerTokens: true,
    });

    let googleTokenRefreshCalls = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const req = new Request(input, init);
      if (req.url === GMAIL_URL) {
        return new Response("Unauthorized", { status: 401 });
      }
      if (req.url === "https://oauth2.googleapis.com/token") {
        googleTokenRefreshCalls += 1;
        return Response.json(
          { error: "invalid_grant", error_description: "Token revoked" },
          { status: 400 },
        );
      }
      if (req.url.startsWith(BROKER_ORIGIN)) {
        return brokerGate.fetch(req);
      }
      return origFetch(req);
    });

    const thread = await withBrokerProps(
      { props: { AUTH_BROKER: brokerGate } },
      () =>
        runQueuedLibraryMessage(turnEnv, alice, "Search my Gmail for Q1 memo"),
    );

    expect(googleTokenRefreshCalls).toBeGreaterThanOrEqual(1);
    const reply = thread.entries.find((e) => e.role === "assistant");
    expect(reply?.connectorPrompt).toEqual({
      kind: "expired",
      connectorName: "Gmail",
      connectorId: connId,
      presetId: "gmail",
    });

    const toolMsgs = toolMessagesFrom(inputs);
    expect(toolMsgs).toHaveLength(1);
    expect(toolMsgs[0]).toContain("needs_reconnect");
    expect(toolMsgs[0]).toContain("Reconnect Gmail");

    // Verify connector status transitioned to needs_reconnect in the DO.
    const listed = await assistant(turnEnv, alice.userId).manage({
      op: "list",
    });
    const gmail =
      listed.data && "connectors" in listed.data
        ? listed.data.connectors?.find((c) => c.id === connId)
        : undefined;
    expect(gmail?.status).toBe("needs_reconnect");
  });

  it("keeps connector connected and omits connectorPrompt when Google token endpoint returns 503 temporarily_unavailable through real auth-broker", async () => {
    for (const directBinding of [true, false]) {
      const alice = await person();
      const connId = `gmail-${newId()}`;
      const { AI, inputs } = scriptedModel([
        [
          {
            name: "call_connector_tool",
            args: {
              connector: "gmail",
              tool: "search_messages",
              args: { q: "Q1" },
            },
          },
        ],
        "Google auth is temporarily unavailable. Please try again shortly.",
      ]);
      const { env: baseBrokerEnv, brokerGate } = await makeBrokerEnv(
        envWith(AI),
        hosted,
      );
      const turnEnv: Env = {
        ...baseBrokerEnv,
        BROKER: directBinding ? baseBrokerEnv.BROKER : undefined,
      };
      await seedGmailConnector(turnEnv, alice.userId, {
        id: connId,
        status: "connected",
        withBrokerTokens: true,
      });

      let googleTokenCalls = 0;
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const req = new Request(input, init);
        if (req.url === GMAIL_URL) {
          return new Response("Unauthorized", { status: 401 });
        }
        if (req.url === "https://oauth2.googleapis.com/token") {
          googleTokenCalls += 1;
          return Response.json(
            {
              error: "temporarily_unavailable",
              error_description: "Upstream OAuth outage",
            },
            { status: 503 },
          );
        }
        if (req.url.startsWith(BROKER_ORIGIN)) {
          return brokerGate.fetch(req);
        }
        return origFetch(req);
      });

      const thread = await withBrokerProps(
        { props: { AUTH_BROKER: brokerGate } },
        () =>
          runQueuedLibraryMessage(turnEnv, alice, "Check Gmail during outage"),
      );

      expect(googleTokenCalls).toBeGreaterThanOrEqual(1);
      const reply = thread.entries.find((e) => e.role === "assistant");
      expect(reply?.connectorPrompt).toBeUndefined();
      const toolMsgs = toolMessagesFrom(inputs);
      expect(toolMsgs).toHaveLength(1);
      expect(toolMsgs[0]).toContain(TRANSIENT_BROKER_REFRESH_MESSAGE);
      expect(toolMsgs[0]).not.toContain("needs_reconnect");

      const listed = await assistant(turnEnv, alice.userId).manage({
        op: "list",
      });
      const gmail =
        listed.data && "connectors" in listed.data
          ? listed.data.connectors?.find((c) => c.id === connId)
          : undefined;
      expect(gmail?.status).toBe("connected");
    }
  });

  it("keeps connector connected and omits connectorPrompt on transient broker refresh 503 or network error", async () => {
    for (const failureKind of ["503", "network"] as const) {
      const alice = await person();
      const connId = `gmail-${newId()}`;
      const { AI, inputs } = scriptedModel([
        [
          {
            name: "call_connector_tool",
            args: {
              connector: "gmail",
              tool: "search_messages",
              args: { q: "Q1" },
            },
          },
        ],
        "Gmail authentication is temporarily unavailable. Try again shortly.",
      ]);
      const { env: baseBrokerEnv } = await makeBrokerEnv(envWith(AI), hosted);
      const transientGate = {
        fetch: async (req: Request) => {
          if (req.url.includes("/refresh")) {
            return new Response(JSON.stringify({ error: "not_configured" }), {
              status: 503,
              headers: { "content-type": "application/json" },
            });
          }
          return new Response(JSON.stringify({ configured: true }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        },
      };
      const turnEnv: Env = {
        ...baseBrokerEnv,
        BROKER:
          failureKind === "503"
            ? (transientGate as unknown as Fetcher)
            : undefined,
      };
      await seedGmailConnector(turnEnv, alice.userId, {
        id: connId,
        status: "connected",
        withBrokerTokens: true,
      });

      vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const req = new Request(input, init);
        if (req.url === GMAIL_URL) {
          return new Response("Unauthorized", { status: 401 });
        }
        if (req.url.startsWith(BROKER_ORIGIN)) {
          if (failureKind === "network" && req.url.includes("/refresh")) {
            throw new TypeError("broker network down");
          }
          return transientGate.fetch(req);
        }
        return origFetch(req);
      });

      const thread =
        failureKind === "503"
          ? await withBrokerProps(
              { props: { AUTH_BROKER: transientGate } },
              () => runQueuedLibraryMessage(turnEnv, alice, "Check Gmail now"),
            )
          : await runQueuedLibraryMessage(turnEnv, alice, "Check Gmail now");

      const reply = thread.entries.find((e) => e.role === "assistant");
      expect(reply?.connectorPrompt).toBeUndefined();
      const toolMsgs = toolMessagesFrom(inputs);
      expect(toolMsgs).toHaveLength(1);
      expect(toolMsgs[0]).toContain(TRANSIENT_BROKER_REFRESH_MESSAGE);
      expect(toolMsgs[0]).not.toContain("needs_reconnect");

      // Connector must remain connected (never falsely marked needs_reconnect).
      const listed = await assistant(turnEnv, alice.userId).manage({
        op: "list",
      });
      const gmail =
        listed.data && "connectors" in listed.data
          ? listed.data.connectors?.find((c) => c.id === connId)
          : undefined;
      expect(gmail?.status).toBe("connected");
    }
  });

  it("omits connectorPrompt and keeps transient tool error distinct on upstream 500", async () => {
    const alice = await person();
    const connId = `gmail-${newId()}`;
    const { AI, inputs } = scriptedModel([
      [
        {
          name: "call_connector_tool",
          args: {
            connector: "gmail",
            tool: "search_messages",
            args: { q: "status" },
          },
        },
      ],
      "Gmail had a temporary error. Please try again shortly.",
    ]);
    const turnEnv = envWith(AI);
    await seedGmailConnector(turnEnv, alice.userId, {
      id: connId,
      status: "connected",
      authType: "bearer",
    });

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const req = new Request(input, init);
      if (req.url === GMAIL_URL) {
        return new Response("Internal Server Error", { status: 500 });
      }
      return origFetch(req);
    });

    const thread = await runQueuedLibraryMessage(
      turnEnv,
      alice,
      "Check Gmail status",
    );
    const reply = thread.entries.find((e) => e.role === "assistant");
    expect(reply?.connectorPrompt).toBeUndefined();

    const toolMsgs = toolMessagesFrom(inputs);
    expect(toolMsgs).toHaveLength(1);
    expect(toolMsgs[0]).not.toContain("needs_reconnect");
    expect(toolMsgs[0]).not.toContain("unconnected");
    expect(toolMsgs[0]).not.toContain("inline");
  });

  it("returns connectorPrompt on stateless POST /api/v1/ai/library turns", async () => {
    const alice = await person();
    const connId = `gmail-${newId()}`;
    const { AI } = scriptedModel([
      [
        {
          name: "call_connector_tool",
          args: {
            connector: "gmail",
            tool: "search_messages",
            args: { q: "invoice" },
          },
        },
      ],
      "Please reconnect Gmail below.",
    ]);
    const turnEnv = envWith(AI, THREAD_OFF);
    await seedGmailConnector(turnEnv, alice.userId, {
      id: connId,
      status: "needs_reconnect",
    });

    const res = await withDoEnv(turnEnv, alice.userId, () =>
      api(
        app as never,
        R.aiLibrary,
        alice.cookie,
        { method: "POST", body: { prompt: "Find invoices in Gmail" } },
        turnEnv,
      ),
    );
    expect(res.status, await res.clone().text()).toBe(200);
    const body = (await res.json()) as LibraryAskResult;
    expect(body.connectorPrompt).toEqual({
      kind: "expired",
      connectorName: "Gmail",
      connectorId: connId,
      presetId: "gmail",
    });
  });

  it("surfaces connectorPrompt on page-thread turns for unconnected, already needs_reconnect, and first refresh failure", async () => {
    const alice = await person();

    // 1. Unconnected (available DCR preset Sentry)
    {
      const { AI, inputs } = scriptedModel([
        [
          {
            name: "call_connector_tool",
            args: {
              connector: "sentry",
              tool: "list_issues",
              args: { q: "contract" },
            },
          },
        ],
        "Connect Sentry using the button below.",
      ]);
      const turnEnv = envWith(AI);
      const pageId = await createPage(turnEnv, alice);
      const res = await withDoEnv(turnEnv, alice.userId, () =>
        api(
          app as never,
          `/api/v1/artifacts/${pageId}/ai/ask`,
          alice.cookie,
          { method: "POST", body: { prompt: "Find errors in Sentry" } },
          turnEnv,
        ),
      );
      expect(res.status, await res.clone().text()).toBe(200);
      const data = (await res.json()) as HostedAiAskResult;
      expect(data.connectorPrompt).toEqual({
        kind: "unconnected",
        connectorName: "Sentry",
        presetId: "sentry",
      });
      expect(toolMessagesFrom(inputs)[0]).toContain("unconnected");
    }

    // 2. Already needs_reconnect
    {
      const connId = `gmail-${newId()}`;
      const { AI, inputs } = scriptedModel([
        [
          {
            name: "call_connector_tool",
            args: {
              connector: "gmail",
              tool: "search_messages",
              args: { q: "contract" },
            },
          },
        ],
        "Reconnect Gmail using the button below.",
      ]);
      const turnEnv = envWith(AI);
      await seedGmailConnector(turnEnv, alice.userId, {
        id: connId,
        status: "needs_reconnect",
      });
      const pageId = await createPage(turnEnv, alice);
      const res = await withDoEnv(turnEnv, alice.userId, () =>
        api(
          app as never,
          `/api/v1/artifacts/${pageId}/ai/ask`,
          alice.cookie,
          { method: "POST", body: { prompt: "Check Gmail again" } },
          turnEnv,
        ),
      );
      expect(res.status, await res.clone().text()).toBe(200);
      const data = (await res.json()) as HostedAiAskResult;
      expect(data.connectorPrompt).toEqual({
        kind: "expired",
        connectorName: "Gmail",
        connectorId: connId,
        presetId: "gmail",
      });
      expect(toolMessagesFrom(inputs)[0]).toContain("needs_reconnect");
    }

    // 3. First genuine broker refresh failure mid-turn
    {
      const alice2 = await person();
      const connId = `gmail-${newId()}`;
      const { AI, inputs } = scriptedModel([
        [
          {
            name: "call_connector_tool",
            args: {
              connector: "gmail",
              tool: "search_messages",
              args: { q: "contract" },
            },
          },
        ],
        "Your Gmail session expired. Reconnect it inline below.",
      ]);
      const { env: turnEnv, brokerGate } = await makeBrokerEnv(
        envWith(AI),
        hosted,
      );
      await seedGmailConnector(turnEnv, alice2.userId, {
        id: connId,
        status: "connected",
        withBrokerTokens: true,
      });
      const pageId = await createPage(turnEnv, alice2);

      vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const req = new Request(input, init);
        if (req.url === GMAIL_URL) {
          return new Response("Unauthorized", { status: 401 });
        }
        if (req.url === "https://oauth2.googleapis.com/token") {
          return Response.json({ error: "invalid_grant" }, { status: 400 });
        }
        if (req.url.startsWith(BROKER_ORIGIN)) {
          return brokerGate.fetch(req);
        }
        return origFetch(req);
      });

      const res = await withBrokerProps(
        { props: { AUTH_BROKER: brokerGate } },
        () =>
          withDoEnv(turnEnv, alice2.userId, () =>
            api(
              app as never,
              `/api/v1/artifacts/${pageId}/ai/ask`,
              alice2.cookie,
              { method: "POST", body: { prompt: "Read latest Gmail thread" } },
              turnEnv,
            ),
          ),
      );
      expect(res.status, await res.clone().text()).toBe(200);
      const data = (await res.json()) as HostedAiAskResult;
      expect(data.connectorPrompt).toEqual({
        kind: "expired",
        connectorName: "Gmail",
        connectorId: connId,
        presetId: "gmail",
      });
      expect(toolMessagesFrom(inputs)[0]).toContain("needs_reconnect");
      expect(toolMessagesFrom(inputs)[0]).toContain("Reconnect Gmail");
    }
  });

  it("surfaces connectorPrompt on page-thread turns when ai.tool_search=true for unconnected, already needs_reconnect, and first refresh failure", async () => {
    const alice = await person();

    // 1. Unconnected via call_tool(source: "sentry")
    {
      const { AI, inputs } = scriptedModel([
        [
          {
            name: "call_tool",
            args: {
              source: "sentry",
              name: "list_issues",
              args: { q: "500" },
            },
          },
        ],
        "Connect Sentry below to inspect recent errors.",
      ]);
      const turnEnv = envWith(AI, ON_TOOL_SEARCH);
      const pageId = await createPage(turnEnv, alice);
      const res = await withDoEnv(turnEnv, alice.userId, () =>
        api(
          app as never,
          `/api/v1/artifacts/${pageId}/ai/ask`,
          alice.cookie,
          { method: "POST", body: { prompt: "Check Sentry for 500s" } },
          turnEnv,
        ),
      );
      expect(res.status, await res.clone().text()).toBe(200);
      const data = (await res.json()) as HostedAiAskResult;
      expect(data.connectorPrompt).toEqual({
        kind: "unconnected",
        connectorName: "Sentry",
        presetId: "sentry",
      });
      expect(toolMessagesFrom(inputs)[0]).toContain("unconnected");
    }

    // 2. Already needs_reconnect via call_tool(source: "gmail")
    {
      const connId = `gmail-${newId()}`;
      const { AI, inputs } = scriptedModel([
        [
          {
            name: "call_tool",
            args: {
              source: "gmail",
              name: "search_messages",
              args: { q: "Q1" },
            },
          },
        ],
        "Reconnect Gmail below to check messages.",
      ]);
      const turnEnv = envWith(AI, ON_TOOL_SEARCH);
      await seedGmailConnector(turnEnv, alice.userId, {
        id: connId,
        status: "needs_reconnect",
      });
      const pageId = await createPage(turnEnv, alice);
      const res = await withDoEnv(turnEnv, alice.userId, () =>
        api(
          app as never,
          `/api/v1/artifacts/${pageId}/ai/ask`,
          alice.cookie,
          { method: "POST", body: { prompt: "Check Gmail messages" } },
          turnEnv,
        ),
      );
      expect(res.status, await res.clone().text()).toBe(200);
      const data = (await res.json()) as HostedAiAskResult;
      expect(data.connectorPrompt).toEqual({
        kind: "expired",
        connectorName: "Gmail",
        connectorId: connId,
        presetId: "gmail",
      });
      expect(toolMessagesFrom(inputs)[0]).toContain("needs_reconnect");
    }

    // 3. First refresh failure mid-turn via call_tool(source: "gmail")
    {
      const alice2 = await person();
      const connId = `gmail-${newId()}`;
      const { AI, inputs } = scriptedModel([
        [
          {
            name: "call_tool",
            args: {
              source: "gmail",
              name: "search_messages",
              args: { q: "Q1" },
            },
          },
        ],
        "Gmail expired. Click Reconnect Gmail below.",
      ]);
      const { env: turnEnv, brokerGate } = await makeBrokerEnv(
        envWith(AI, ON_TOOL_SEARCH),
        hosted,
      );
      await seedGmailConnector(turnEnv, alice2.userId, {
        id: connId,
        status: "connected",
        withBrokerTokens: true,
      });
      const pageId = await createPage(turnEnv, alice2);

      vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const req = new Request(input, init);
        if (req.url === GMAIL_URL) {
          return new Response("Unauthorized", { status: 401 });
        }
        if (req.url === "https://oauth2.googleapis.com/token") {
          return Response.json({ error: "invalid_grant" }, { status: 400 });
        }
        if (req.url.startsWith(BROKER_ORIGIN)) {
          return brokerGate.fetch(req);
        }
        return origFetch(req);
      });

      const res = await withBrokerProps(
        { props: { AUTH_BROKER: brokerGate } },
        () =>
          withDoEnv(turnEnv, alice2.userId, () =>
            api(
              app as never,
              `/api/v1/artifacts/${pageId}/ai/ask`,
              alice2.cookie,
              { method: "POST", body: { prompt: "Read Q1 email" } },
              turnEnv,
            ),
          ),
      );
      expect(res.status, await res.clone().text()).toBe(200);
      const data = (await res.json()) as HostedAiAskResult;
      expect(data.connectorPrompt).toEqual({
        kind: "expired",
        connectorName: "Gmail",
        connectorId: connId,
        presetId: "gmail",
      });
      expect(toolMessagesFrom(inputs)[0]).toContain("needs_reconnect");
    }
  });

  it("constructs connectorPrompt in loop.ts on mark_needs_reconnect even when first invoke omits prompt", async () => {
    const alice = await person();
    const connId = `gmail-${newId()}`;
    const { AI, inputs } = scriptedModel([
      [
        {
          name: "call_connector_tool",
          args: {
            connector: "gmail",
            tool: "search_messages",
            args: { q: "Q2" },
          },
        },
      ],
      "Please reconnect Gmail below.",
    ]);
    const { env: turnEnv, brokerGate } = await makeBrokerEnv(
      envWith(AI),
      hosted,
    );
    await seedGmailConnector(turnEnv, alice.userId, {
      id: connId,
      status: "connected",
      withBrokerTokens: true,
    });

    vi.spyOn(AssistantAgent.prototype, "invoke").mockResolvedValueOnce({
      error: "Reconnect this account.",
      brokerRefresh: { connectorId: connId, presetId: "gmail" },
    });
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const req = new Request(input, init);
      if (req.url === "https://oauth2.googleapis.com/token") {
        return Response.json({ error: "invalid_grant" }, { status: 400 });
      }
      if (req.url.startsWith(BROKER_ORIGIN)) {
        return brokerGate.fetch(req);
      }
      return origFetch(req);
    });

    const thread = await withBrokerProps(
      { props: { AUTH_BROKER: brokerGate } },
      () => runQueuedLibraryMessage(turnEnv, alice, "Check Gmail for Q2 plan"),
    );
    const reply = thread.entries.find((e) => e.role === "assistant");
    expect(reply?.connectorPrompt).toEqual({
      kind: "expired",
      connectorName: "Gmail",
      connectorId: connId,
      presetId: "gmail",
    });
    expect(toolMessagesFrom(inputs)[0]).toContain("needs_reconnect");
    expect(toolMessagesFrom(inputs)[0]).toContain("Reconnect Gmail");
  });

  it("strips persisted connectorPrompt from GET /api/v1/assistant/thread when ai.connectors is turned OFF", async () => {
    const alice = await person();
    const connId = `gmail-${newId()}`;
    const { AI } = scriptedModel([
      [
        {
          name: "call_connector_tool",
          args: {
            connector: "gmail",
            tool: "search_messages",
            args: { q: "invoice" },
          },
        },
      ],
      "Reconnect Gmail below.",
    ]);
    const onEnv = envWith(AI, ON);
    await seedGmailConnector(onEnv, alice.userId, {
      id: connId,
      status: "needs_reconnect",
    });

    const threadOn = await runQueuedLibraryMessage(
      onEnv,
      alice,
      "Check Gmail for invoice",
    );
    expect(
      threadOn.entries.find((e) => e.role === "assistant")?.connectorPrompt,
    ).toEqual({
      kind: "expired",
      connectorName: "Gmail",
      connectorId: connId,
      presetId: "gmail",
    });

    // Turn ai.connectors OFF and re-read the thread: connectorPrompt must be stripped completely.
    const offEnv = envWith(AI, CONNECTORS_OFF);
    const resOff = await api(
      app as never,
      R.assistantThread,
      alice.cookie,
      { method: "GET" },
      offEnv,
    );
    expect(resOff.status, await resOff.clone().text()).toBe(200);
    const threadOff = (await resOff.json()) as LibraryThread;
    const replyOff = threadOff.entries.find((e) => e.role === "assistant");
    expect(replyOff?.connectorPrompt).toBeUndefined();
    expect(JSON.stringify(threadOff)).not.toContain(connId);
  });

  it("fails closed when ai.connectors flag is OFF (no connectorPrompt emitted)", async () => {
    const alice = await person();
    const { AI, inputs } = scriptedModel([
      [
        {
          name: "call_connector_tool",
          args: {
            connector: "gmail",
            tool: "search_messages",
            args: { q: "invoice" },
          },
        },
      ],
      "Connectors are unavailable.",
    ]);
    const turnEnv = envWith(AI, CONNECTORS_OFF);
    const thread = await runQueuedLibraryMessage(turnEnv, alice, "Check Gmail");
    const reply = thread.entries.find((e) => e.role === "assistant");
    expect(reply?.connectorPrompt).toBeUndefined();
    expect(toolMessagesFrom(inputs)[0]).toBe("Connectors are disabled.");
  });
});
