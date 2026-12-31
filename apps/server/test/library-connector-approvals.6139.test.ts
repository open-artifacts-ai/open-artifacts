// #6139: Personal connector elicitations and write approvals inside the main Library conversation.
import { env, runInDurableObject } from "cloudflare:test";
import {
  AI_CONNECTORS_FLAG,
  HOSTED_AI_FLAG,
  LIBRARY_THREAD_FLAG,
  type LibraryThread,
  type LibraryThreadApprovalResult,
  newId,
  R,
} from "@oa/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { assistant } from "../src/ai/assistant-stub.js";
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
import { createPat } from "../src/auth/pat.js";
import type { Env } from "../src/env.js";
import * as db from "../src/services/library-thread.js";
import { api, login, NO_CHARGE } from "./helpers.js";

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
  vi.restoreAllMocks();
});

function scriptedModel(steps: Step[]) {
  const inputs: string[] = [];
  let n = 0;
  const AI = {
    async run(_name: string, input: Record<string, unknown>) {
      inputs.push(JSON.stringify(input));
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

type RpcBody = {
  jsonrpc: string;
  id?: number | string;
  method: string;
  params?: Record<string, unknown>;
};

const ON = `${HOSTED_AI_FLAG}=true,${LIBRARY_THREAD_FLAG}=true,${AI_CONNECTORS_FLAG}=true`;
const CONNECTORS_OFF = `${HOSTED_AI_FLAG}=true,${LIBRARY_THREAD_FLAG}=true,${AI_CONNECTORS_FLAG}=false`;
const THREAD_OFF = `${HOSTED_AI_FLAG}=true,${LIBRARY_THREAD_FLAG}=false,${AI_CONNECTORS_FLAG}=true`;

const GMAIL_URL = "https://gmailmcp.googleapis.com/mcp/v1";
const GCAL_URL = "https://calendarmcp.googleapis.com/mcp/v1";
const GDRIVE_URL = "https://drivemcp.googleapis.com/mcp/v1";

function mockGoogleMcp(opts: {
  serverUrl: string;
  serverName: string;
  tools: {
    name: string;
    description: string;
    readOnlyHint: boolean;
    inputSchema?: Record<string, unknown>;
  }[];
  onCall: (
    rpc: RpcBody,
    callIndex: number,
  ) =>
    | {
        kind: "elicit";
        requestState: string;
        question: string;
        message: string;
      }
    | { kind: "ok"; text: string };
}) {
  const seenCalls: RpcBody[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const reqObj = new Request(input, init);
    if (reqObj.url !== opts.serverUrl) return origFetch(reqObj);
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
              name: opts.serverName,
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
          tools: opts.tools.map((t) => ({
            name: t.name,
            description: t.description,
            annotations: { readOnlyHint: t.readOnlyHint },
            inputSchema: t.inputSchema ?? {
              type: "object",
              properties: { q: { type: "string" } },
            },
          })),
        },
      });
    }
    if (rpc.method === "tools/call") {
      seenCalls.push(rpc);
      const outcome = opts.onCall(rpc, seenCalls.length);
      if (outcome.kind === "elicit") {
        return Response.json({
          jsonrpc: "2.0",
          id: rpc.id,
          result: {
            resultType: "input_required",
            requestState: outcome.requestState,
            inputRequests: {
              approval_choice: {
                method: "elicitation/create",
                params: {
                  mode: "form",
                  message: outcome.message,
                  requestedSchema: {
                    type: "object",
                    required: ["approval_choice"],
                    properties: {
                      approval_choice: {
                        type: "string",
                        title: outcome.question,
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
      return Response.json({
        jsonrpc: "2.0",
        id: rpc.id,
        result: {
          resultType: "complete",
          content: [{ type: "text", text: outcome.text }],
        },
      });
    }
    throw new Error(`Unexpected MCP method ${rpc.method}`);
  });
  return { seenCalls };
}

async function seedConnector(
  baseEnv: Env,
  userId: string,
  opts: {
    id: string;
    slug: string;
    presetId: string;
    mark: string;
    name: string;
    serverUrl: string;
    writePolicy: "read_only" | "ask_to_write" | "allow_writes";
    tools: {
      name: string;
      description: string;
      access: "read" | "write";
      inputSchema?: Record<string, unknown>;
    }[];
  },
) {
  await runInDurableObject(assistant(baseEnv, userId), async (agent, st) => {
    const conn: Remote = {
      id: opts.id,
      presetId: opts.presetId,
      serverUrl: opts.serverUrl,
      authType: "bearer",
    };
    const remote = new RemoteClient(baseEnv, st, agent.mcp);
    const secret = await remote.seal(opts.id, {
      bearerToken: "test-tok-6139",
    });
    st.storage.kv.put(`connector:${opts.id}`, {
      ...conn,
      slug: opts.slug,
      mark: opts.mark,
      name: opts.name,
      scope: "personal",
      headerName: null,
      accountLabel: "user@example.com",
      status: "connected",
      statusMessage: null,
      writePolicy: opts.writePolicy,
      attachedAssistants: ["hosted:assistant"],
      tools: opts.tools.map((t) => ({
        name: t.name,
        description: t.description,
        access: t.access,
        inputSchema: t.inputSchema ?? {
          type: "object",
          properties: { q: { type: "string" } },
        },
      })),
      overrides: {},
      revision: "rev-6139-1",
      createdAt: "2026-12-30T00:00:00Z",
      updatedAt: "2026-12-30T00:00:00Z",
      lastCheckedAt: "2026-12-30T00:00:00Z",
      secret,
    });
  });
}

describe.each([
  ["self-hosted", undefined],
  ["hosted", "1"],
])("Library connector approvals (#6139), %s", (_mode, HOSTED) => {
  const envWith = (AI: Ai, flags = ON): Env =>
    ({
      ...(env as Env),
      FLAG_OVERRIDES: flags,
      PLAN: "paid",
      FEATURES: "spaces",
      HOSTED,
      TIER: "team",
      AI,
    }) as Env;

  const call = (
    e: Env,
    who: Who,
    path: string,
    method = "GET",
    body?: unknown,
  ) => api(app as never, path, who.cookie, { method, body }, e);

  const json = async <T>(r: Response, status = 200) => {
    expect(r.status, await r.clone().text()).toBe(status);
    return (await r.json()) as T;
  };

  const person = () =>
    login(`lib-conn-${newId().toLowerCase()}@x.com`, "member");

  it("handles Gmail read elicitation inline in Library thread, resumes cleanly on Allow once, and enforces single-use CAS + caller isolation", async () => {
    const alice = await person();
    const bob = await person();
    const connId = `gmail-${newId()}`;

    const mcp = mockGoogleMcp({
      serverUrl: GMAIL_URL,
      serverName: "Google Gmail",
      tools: [
        {
          name: "search_messages",
          description: "Search Gmail messages",
          readOnlyHint: true,
        },
      ],
      onCall: (rpc) => {
        const inputResponses = rpc.params?.inputResponses as
          | Record<string, unknown>
          | undefined;
        if (!inputResponses) {
          return {
            kind: "elicit",
            requestState: "rs-gmail-1",
            question: "Search your inbox for 'Q1 board memo'?",
            message: "Scope: messages.read · Max 10 results",
          };
        }
        expect(rpc.params?.requestState).toBe("rs-gmail-1");
        expect(inputResponses).toEqual({
          approval_choice: {
            action: "accept",
            content: { approval_choice: "ALLOW_ONCE" },
          },
        });
        return {
          kind: "ok",
          text: "Email 1: Q1 Board Memo — Revenue +18%, Net retention 114%.",
        };
      },
    });

    const m = scriptedModel([
      [
        {
          name: "call_connector_tool",
          args: {
            connector: "gmail",
            tool: "search_messages",
            args: { q: "Q1 board memo" },
          },
        },
      ],
      "Found 1 matching email: Revenue +18% and Net retention 114%.",
    ]);
    const e = envWith(m.AI);
    await seedConnector(e, alice.userId, {
      id: connId,
      slug: "gmail",
      presetId: "gmail",
      mark: "GM",
      name: "Google Gmail",
      serverUrl: GMAIL_URL,
      writePolicy: "ask_to_write",
      tools: [
        {
          name: "search_messages",
          description: "Search Gmail messages",
          access: "read",
        },
      ],
    });

    // Bind test env (scripted AI + flags) into Alice's DO so agent.step() uses it.
    let origDoEnv: Env | undefined;
    await runInDurableObject(assistant(e, alice.userId), async (agent) => {
      origDoEnv = (agent as unknown as { env: Env }).env;
      (agent as unknown as { env: Env }).env = e;
    });
    try {
      const sent = await json<{ id: string; status: string }>(
        await call(e, alice, R.assistantThreadMessages, "POST", {
          prompt: "Find the Q1 board memo in my Gmail",
        }),
        202,
      );
      expect(sent.id).toBeTruthy();

      const row1 = await db.threadRow(e, alice.userId);
      if (row1?.run_id) {
        await runLibraryTurn(e, alice.userId, row1.run_id);
      }

      const t = await json<LibraryThread>(
        await call(e, alice, R.assistantThread),
      );
      const approvalEntry = t.entries.find((x) => x.connectorApproval);
      expect(approvalEntry).toBeTruthy();
      if (!approvalEntry?.connectorApproval)
        throw new Error("missing approval");
      const apr = approvalEntry.connectorApproval;
      expect(apr.connectorName).toBe("Google Gmail");
      expect(apr.presetId).toBe("gmail");
      expect(apr.access).toBe("read");
      expect(apr.state).toBe("pending");
      expect(apr.title).toBe("Search your inbox for 'Q1 board memo'?");
      expect(apr.scopeText).toBe("Scope: messages.read · Max 10 results");
      expect(apr.allowScopes).toEqual(["once", "1h", "always"]);
      expect(mcp.seenCalls).toHaveLength(1);

      // Security invariant 1: Bob CANNOT approve or deny Alice's approval (404).
      const bobRes = await call(e, bob, R.assistantThreadApprovals, "POST", {
        entryId: approvalEntry!.id,
        approvalId: apr.approvalId,
        connectorId: apr.connectorId,
        decision: "once",
      });
      expect(bobRes.status).toBe(404);
      expect(mcp.seenCalls).toHaveLength(1);

      // Security invariant 2: PAT token is refused (403 interactive only).
      const { token } = await createPat(e, alice.userId, "pat-approval");
      const patRes = await api(
        app as never,
        R.assistantThreadApprovals,
        token,
        {
          method: "POST",
          body: {
            entryId: approvalEntry!.id,
            approvalId: apr.approvalId,
            connectorId: apr.connectorId,
            decision: "once",
          },
        },
        e,
      );
      expect(patRes.status).toBe(403);

      // Security invariant 3: Flag-off returns 404 fail-closed.
      const offThread = await call(
        envWith(m.AI, THREAD_OFF),
        alice,
        R.assistantThreadApprovals,
        "POST",
        {
          entryId: approvalEntry!.id,
          approvalId: apr.approvalId,
          connectorId: apr.connectorId,
          decision: "once",
        },
      );
      expect(offThread.status).toBe(404);

      const offConn = await call(
        envWith(m.AI, CONNECTORS_OFF),
        alice,
        R.assistantThreadApprovals,
        "POST",
        {
          entryId: approvalEntry!.id,
          approvalId: apr.approvalId,
          connectorId: apr.connectorId,
          decision: "once",
        },
      );
      expect(offConn.status).toBe(404);

      // Security invariant 4: Cross-target page-thread replay on a Library approval MUST be refused.
      const crossTarget = await runInDurableObject(
        assistant(e, alice.userId),
        (agent) =>
          agent.decideOrRefresh({
            artifactId: "art-fake",
            threadId: "thr-fake",
            connectorId: apr.connectorId,
            approvalId: apr.approvalId,
            optionId: "approve_once",
            yes: true,
          }),
      );
      expect(crossTarget.notice).toBe("Approval unavailable.");
      expect(mcp.seenCalls).toHaveLength(1);

      // Alice approves once -> executes Gmail tool & resumes turn cleanly!
      const decided = await json<LibraryThreadApprovalResult>(
        await call(e, alice, R.assistantThreadApprovals, "POST", {
          entryId: approvalEntry!.id,
          approvalId: apr.approvalId,
          connectorId: apr.connectorId,
          decision: "once",
        }),
      );
      expect(decided.status).toBe("approved");
      expect(decided.approval.state).toBe("approved");
      expect(decided.approval.grantedScope).toBe("once");
      expect(decided.resuming).toBe(true);
      expect(mcp.seenCalls).toHaveLength(2);

      // Security invariant 5: Replay / double-click returns 409 and never re-executes MCP!
      const replay = await call(e, alice, R.assistantThreadApprovals, "POST", {
        entryId: approvalEntry!.id,
        approvalId: apr.approvalId,
        connectorId: apr.connectorId,
        decision: "once",
      });
      expect(replay.status).toBe(409);
      expect(mcp.seenCalls).toHaveLength(2);

      // Run the queued continuation turn and verify the resumed assistant reply!
      const row2 = await db.threadRow(e, alice.userId);
      if (row2?.run_id) {
        await runLibraryTurn(e, alice.userId, row2.run_id);
      }
      const finalThread = await json<LibraryThread>(
        await call(e, alice, R.assistantThread),
      );
      expect(
        finalThread.entries.some(
          (x) =>
            x.role === "assistant" &&
            !x.connectorApproval &&
            x.body.includes("Revenue +18%"),
        ),
      ).toBe(true);
      expect(
        finalThread.entries.find((x) => x.id === approvalEntry!.id)
          ?.connectorApproval?.grantedScope,
      ).toBe("once");
      expect(m.inputs.at(-1)).toContain("connector_tool_result");
      expect(m.inputs.at(-1)).toContain("Net retention 114%");
    } finally {
      if (origDoEnv) {
        await runInDurableObject(assistant(e, alice.userId), async (agent) => {
          (agent as unknown as { env: Env }).env = origDoEnv!;
        });
      }
    }
  });

  it("enforces strict 1-hour expiry and always-allow scoping on read elicitations (never leaking across users or auto-approving writes)", async () => {
    const alice = await person();
    const bob = await person();
    const driveId = `drive-${newId()}`;
    const bobDriveId = `drive-bob-${newId()}`;

    let elicitCount = 0;
    const mcp = mockGoogleMcp({
      serverUrl: GDRIVE_URL,
      serverName: "Google Drive",
      tools: [
        {
          name: "list_files",
          description: "List Drive files",
          readOnlyHint: true,
        },
        {
          name: "create_file",
          description: "Create Drive file",
          readOnlyHint: false,
        },
      ],
      onCall: (rpc) => {
        const inputResponses = rpc.params?.inputResponses as
          | Record<string, unknown>
          | undefined;
        if (!inputResponses) {
          elicitCount += 1;
          return {
            kind: "elicit",
            requestState: `rs-drive-${elicitCount}`,
            question: "List files in Google Drive?",
            message: "Scope: drive.readonly",
          };
        }
        return { kind: "ok", text: `Drive files result #${elicitCount}` };
      },
    });

    const e = envWith(scriptedModel(["ok"]).AI);
    const driveSpec = {
      slug: "google-drive",
      presetId: "google-drive",
      mark: "GD",
      name: "Google Drive",
      serverUrl: GDRIVE_URL,
      writePolicy: "ask_to_write" as const,
      tools: [
        {
          name: "list_files",
          description: "List Drive files",
          access: "read" as const,
        },
        {
          name: "create_file",
          description: "Create Drive file",
          access: "write" as const,
        },
      ],
    };
    await seedConnector(e, alice.userId, { id: driveId, ...driveSpec });
    await seedConnector(e, bob.userId, { id: bobDriveId, ...driveSpec });

    const baseNow = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => baseNow);

    // 1. Alice invokes read -> gets elicitation approval.
    const libTarget = { userId: alice.userId, messageId: "msg-drive-1" };
    const first = await runInDurableObject(assistant(e, alice.userId), (a) =>
      a.invoke("google-drive", {
        tool: "list_files",
        args: { q: "Q1" },
        libraryThread: libTarget,
        afterRead: false,
      }),
    );
    expect(first.approval?.access).toBe("read");
    expect(first.approval?.options.approve1h).toBe("approve_1h");

    // 2. Alice approves with 1h scope -> expires strictly at baseNow + 3600s.
    const res1h = await runInDurableObject(assistant(e, alice.userId), (a) =>
      a.decideOrRefresh({
        libraryThread: libTarget,
        connectorId: driveId,
        approvalId: first.approval!.approvalId,
        optionId: "approve_1h",
        yes: true,
      }),
    );
    expect(res1h.state).toBe("completed");
    expect(res1h.grantedScope).toBe("1h");
    expect(res1h.grantExpiresAt).toBe(baseNow + 3_600_000);

    // 3. Within 1 hour (baseNow + 30m): Alice's next read auto-resumes WITHOUT prompting!
    vi.spyOn(Date, "now").mockImplementation(() => baseNow + 1_800_000);
    const secondRead = await runInDurableObject(
      assistant(e, alice.userId),
      (a) =>
        a.invoke("google-drive", {
          tool: "list_files",
          args: { q: "Q2" },
          libraryThread: libTarget,
          afterRead: false,
        }),
    );
    expect(secondRead.approval).toBeUndefined();
    expect(secondRead.content).toContain("Drive files result");

    // 4. Bob does NOT inherit Alice's 1h grant -> still prompted!
    const bobRead = await runInDurableObject(assistant(e, bob.userId), (a) =>
      a.invoke("google-drive", {
        tool: "list_files",
        args: { q: "Q2" },
        libraryThread: { userId: bob.userId, messageId: "msg-bob-1" },
        afterRead: false,
      }),
    );
    expect(bobRead.approval).toBeTruthy();

    // 5. Alice's 1h READ grant NEVER auto-approves a WRITE tool!
    const writeAttempt = await runInDurableObject(
      assistant(e, alice.userId),
      (a) =>
        a.invoke("google-drive", {
          tool: "create_file",
          args: { q: "Summary" },
          libraryThread: libTarget,
          afterRead: false,
        }),
    );
    expect(writeAttempt.approval?.access).toBe("write");

    // 6. Strictly AFTER 1 hour (baseNow + 3_600_000): 1h grant fails closed and prompts again!
    vi.spyOn(Date, "now").mockImplementation(() => baseNow + 3_600_000);
    const afterExpiry = await runInDurableObject(
      assistant(e, alice.userId),
      (a) =>
        a.invoke("google-drive", {
          tool: "list_files",
          args: { q: "Q3" },
          libraryThread: libTarget,
          afterRead: false,
        }),
    );
    expect(afterExpiry.approval).toBeTruthy();

    // 7. Alice picks Allow always -> persists beyond +24h for Alice's reads.
    const resAlways = await runInDurableObject(
      assistant(e, alice.userId),
      (a) =>
        a.decideOrRefresh({
          libraryThread: libTarget,
          connectorId: driveId,
          approvalId: afterExpiry.approval!.approvalId,
          optionId: "approve_always",
          yes: true,
        }),
    );
    expect(resAlways.state).toBe("completed");
    expect(resAlways.grantedScope).toBe("always");
    expect(resAlways.grantExpiresAt).toBeUndefined();

    vi.spyOn(Date, "now").mockImplementation(() => baseNow + 86_400_000);
    const nextDayRead = await runInDurableObject(
      assistant(e, alice.userId),
      (a) =>
        a.invoke("google-drive", {
          tool: "list_files",
          args: { q: "Q4" },
          libraryThread: libTarget,
          afterRead: false,
        }),
    );
    expect(nextDayRead.approval).toBeUndefined();
    expect(nextDayRead.content).toContain("Drive files result");
    expect(mcp.seenCalls.length).toBeGreaterThanOrEqual(4);
  });

  it("enforces write policies in Library turns: read_only stays blocked, ask_to_write prompts + chains elicitation, and Deny is terminal", async () => {
    const alice = await person();
    const roId = `gcal-ro-${newId()}`;
    const askId = `gcal-ask-${newId()}`;

    const mcp = mockGoogleMcp({
      serverUrl: GCAL_URL,
      serverName: "Google Calendar",
      tools: [
        {
          name: "create_event",
          description: "Create Calendar event",
          readOnlyHint: false,
        },
      ],
      onCall: (rpc) => {
        const inputResponses = rpc.params?.inputResponses as
          | Record<string, unknown>
          | undefined;
        if (!inputResponses) {
          return {
            kind: "elicit",
            requestState: "rs-gcal-1",
            question: "Confirm creating event 'Board Sync'?",
            message: "Calendar: Primary · Attendees: maya@example.com",
          };
        }
        return { kind: "ok", text: "Created event evt-6139" };
      },
    });

    const e = envWith(scriptedModel(["ok"]).AI);
    await seedConnector(e, alice.userId, {
      id: roId,
      slug: "gcal-ro",
      presetId: "google-calendar",
      mark: "GC",
      name: "Google Calendar (RO)",
      serverUrl: GCAL_URL,
      writePolicy: "read_only",
      tools: [
        {
          name: "create_event",
          description: "Create Calendar event",
          access: "write",
        },
      ],
    });
    await seedConnector(e, alice.userId, {
      id: askId,
      slug: "google-calendar",
      presetId: "google-calendar",
      mark: "GC",
      name: "Google Calendar",
      serverUrl: GCAL_URL,
      writePolicy: "ask_to_write",
      tools: [
        {
          name: "create_event",
          description: "Create Calendar event",
          access: "write",
        },
      ],
    });

    const libTarget = { userId: alice.userId, messageId: "msg-gcal-1" };

    // 1. read_only connector stays strictly blocked in Library turns.
    const blocked = await runInDurableObject(assistant(e, alice.userId), (a) =>
      a.invoke("gcal-ro", {
        tool: "create_event",
        args: { q: "Board Sync" },
        libraryThread: libTarget,
        afterRead: false,
      }),
    );
    expect(blocked.error).toBe("Writes are disabled.");
    expect(blocked.approval).toBeUndefined();
    expect(mcp.seenCalls).toHaveLength(0);

    // 2. ask_to_write pauses before calling MCP and offers ONLY single-run once (#6139 DoR v3).
    const askWrite = await runInDurableObject(assistant(e, alice.userId), (a) =>
      a.invoke("google-calendar", {
        tool: "create_event",
        args: { q: "Board Sync" },
        libraryThread: libTarget,
        afterRead: false,
      }),
    );
    expect(askWrite.approval?.access).toBe("write");
    expect(askWrite.approval?.options).toEqual({
      approveOnce: "approve_once",
      cancel: "cancel",
    });
    expect(mcp.seenCalls).toHaveLength(0);

    // 2b. Server strictly rejects 1h / always / approve_and_allow on Library connector_write!
    for (const disallowed of [
      "approve_1h",
      "approve_always",
      "approve_and_allow",
    ]) {
      const rejected = await runInDurableObject(
        assistant(e, alice.userId),
        (a) =>
          a.decideOrRefresh({
            libraryThread: libTarget,
            connectorId: askId,
            approvalId: askWrite.approval!.approvalId,
            optionId: disallowed,
            yes: true,
          }),
      );
      expect(rejected.notice).toBe("Approval unavailable.");
    }
    expect(mcp.seenCalls).toHaveLength(0);

    // 2c. Full HTTP Library thread flow: connector_write exposes allowScopes: ["once"] and rejects 1h/always with 400.
    const writeModel = scriptedModel([
      [
        {
          name: "call_connector_tool",
          args: {
            connector: "google-calendar",
            tool: "create_event",
            args: { q: "HTTP Board Sync" },
          },
        },
      ],
      "Done.",
    ]);
    const eWrite = envWith(writeModel.AI);
    let origWriteEnv: Env | undefined;
    await runInDurableObject(assistant(eWrite, alice.userId), async (agent) => {
      origWriteEnv = (agent as unknown as { env: Env }).env;
      (agent as unknown as { env: Env }).env = eWrite;
    });
    try {
      await json<{ id: string; status: string }>(
        await call(eWrite, alice, R.assistantThreadMessages, "POST", {
          prompt: "Create HTTP Board Sync on my calendar",
        }),
        202,
      );
      const writeRow = await db.threadRow(eWrite, alice.userId);
      if (writeRow?.run_id) {
        await runLibraryTurn(eWrite, alice.userId, writeRow.run_id);
      }
      const writeThread = await json<LibraryThread>(
        await call(eWrite, alice, R.assistantThread),
      );
      const writeEntry = writeThread.entries.find(
        (x) => x.connectorApproval?.access === "write",
      );
      expect(writeEntry?.connectorApproval?.allowScopes).toEqual(["once"]);
      for (const disallowedDecision of ["1h", "always"] as const) {
        const bad = await call(
          eWrite,
          alice,
          R.assistantThreadApprovals,
          "POST",
          {
            entryId: writeEntry!.id,
            approvalId: writeEntry!.connectorApproval!.approvalId,
            connectorId: writeEntry!.connectorApproval!.connectorId,
            decision: disallowedDecision,
          },
        );
        expect(bad.status).toBe(400);
      }
      expect(mcp.seenCalls).toHaveLength(0);
    } finally {
      if (origWriteEnv) {
        await runInDurableObject(
          assistant(eWrite, alice.userId),
          async (agent) => {
            (agent as unknown as { env: Env }).env = origWriteEnv!;
          },
        );
      }
    }

    // 3. Approving local ask_to_write calls MCP -> Google returns input_required -> chained approval!
    const chained = await runInDurableObject(assistant(e, alice.userId), (a) =>
      a.decideOrRefresh({
        libraryThread: libTarget,
        connectorId: askId,
        approvalId: askWrite.approval!.approvalId,
        optionId: "approve_once",
        yes: true,
      }),
    );
    expect(mcp.seenCalls).toHaveLength(1);
    expect(chained.approval).toBeTruthy();
    expect(chained.approval?.confirmation?.question).toBe(
      "Confirm creating event 'Board Sync'?",
    );
    // Server-driven elicitation on a WRITE tool only allows approve_once (rejects 1h/always).
    expect(chained.approval?.options.approve1h).toBeUndefined();
    expect(chained.approval?.options.approveAlways).toBeUndefined();

    const rejectAlwaysOnWriteElicit = await runInDurableObject(
      assistant(e, alice.userId),
      (a) =>
        a.decideOrRefresh({
          libraryThread: libTarget,
          connectorId: askId,
          approvalId: chained.approval!.approvalId,
          optionId: "approve_always",
          yes: true,
        }),
    );
    expect(rejectAlwaysOnWriteElicit.notice).toBe("Approval unavailable.");
    expect(mcp.seenCalls).toHaveLength(1);

    // 4. Denying the chained elicitation is terminal (never executes, replay refused).
    const denied = await runInDurableObject(assistant(e, alice.userId), (a) =>
      a.decideOrRefresh({
        libraryThread: libTarget,
        connectorId: askId,
        approvalId: chained.approval!.approvalId,
        optionId: "cancel",
        yes: true,
      }),
    );
    expect(denied.state).toBe("cancelled");
    expect(mcp.seenCalls).toHaveLength(1);

    const replayAfterDeny = await runInDurableObject(
      assistant(e, alice.userId),
      (a) =>
        a.decideOrRefresh({
          libraryThread: libTarget,
          connectorId: askId,
          approvalId: chained.approval!.approvalId,
          optionId: "approve_once",
          yes: true,
        }),
    );
    expect(replayAfterDeny.notice).toBe("Approval unavailable.");
    expect(mcp.seenCalls).toHaveLength(1);
  });

  it("fails closed when a pending Library approval expires (> 5m) and purges pending approvals on thread erase", async () => {
    const alice = await person();
    const connId = `gmail-exp-${newId()}`;
    const mcp = mockGoogleMcp({
      serverUrl: GMAIL_URL,
      serverName: "Google Gmail",
      tools: [
        {
          name: "search_messages",
          description: "Search Gmail messages",
          readOnlyHint: true,
        },
      ],
      onCall: () => ({
        kind: "elicit",
        requestState: "rs-exp-1",
        question: "Search your inbox?",
        message: "Scope: messages.read",
      }),
    });
    const e = envWith(scriptedModel(["ok"]).AI);
    await seedConnector(e, alice.userId, {
      id: connId,
      slug: "gmail",
      presetId: "gmail",
      mark: "GM",
      name: "Google Gmail",
      serverUrl: GMAIL_URL,
      writePolicy: "ask_to_write",
      tools: [
        {
          name: "search_messages",
          description: "Search Gmail messages",
          access: "read",
        },
      ],
    });

    const baseNow = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => baseNow);
    const target = { userId: alice.userId, messageId: "msg-exp-1" };
    const invoked = await runInDurableObject(assistant(e, alice.userId), (a) =>
      a.invoke("gmail", {
        tool: "search_messages",
        args: { q: "invoice" },
        libraryThread: target,
        afterRead: false,
      }),
    );
    expect(invoked.approval).toBeTruthy();

    // Advance clock past 5 minutes -> fails closed as expired!
    vi.spyOn(Date, "now").mockImplementation(() => baseNow + 5 * 60_000 + 1);
    const states = await runInDurableObject(assistant(e, alice.userId), (a) =>
      a.libraryApprovalStates(alice.userId, [
        { approvalId: invoked.approval!.approvalId, connectorId: connId },
      ]),
    );
    expect(states[invoked.approval!.approvalId]).toBe("expired");

    const expiredDecide = await runInDurableObject(
      assistant(e, alice.userId),
      (a) =>
        a.decideOrRefresh({
          libraryThread: target,
          connectorId: connId,
          approvalId: invoked.approval!.approvalId,
          optionId: "approve_once",
          yes: true,
        }),
    );
    expect(expiredDecide.state).toBe("expired");
    expect(mcp.seenCalls).toHaveLength(1);

    // Create a fresh pending approval and verify eraseLibraryThread clears it.
    vi.spyOn(Date, "now").mockImplementation(() => baseNow + 6 * 60_000);
    const invoked2 = await runInDurableObject(assistant(e, alice.userId), (a) =>
      a.invoke("gmail", {
        tool: "search_messages",
        args: { q: "receipt" },
        libraryThread: target,
        afterRead: false,
      }),
    );
    await json(await call(e, alice, R.assistantThread, "DELETE"));
    const afterErase = await runInDurableObject(
      assistant(e, alice.userId),
      (a) =>
        a.decideOrRefresh({
          libraryThread: target,
          connectorId: connId,
          approvalId: invoked2.approval!.approvalId,
          optionId: "approve_once",
          yes: true,
        }),
    );
    expect(afterErase.notice).toBe("Approval unavailable.");
  });
});
