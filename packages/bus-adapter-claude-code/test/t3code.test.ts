import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { DaemonClient, Hello } from "@oa/bus-ipc";
import { describe, expect, it, vi } from "vitest";
import {
  AGY_META_CONVERSATION,
  AGY_META_ROOT_CONVERSATION,
  AGY_NOT_JOINED,
  AGY_SUBAGENT_REFUSAL,
  AGY_UNATTRIBUTED,
  antigravityServer,
  NOT_UNDER_AGY,
  writeAgyConversation,
} from "../src/antigravity.ts";
import {
  codexServer,
  detectT3CodeThread,
  freehandServer,
  parseT3CodeAgentRef,
  parseT3CodeThreadId,
  resolveArtifactsLinkSession,
  resolveT3CodeHome,
  SUBAGENT_REFUSAL,
  TURN_META,
  t3codeAgentRef,
  t3codeHello,
  t3codeServer,
} from "../src/index.ts";

function fakeClient(busName = "t3-thread"): DaemonClient {
  return {
    welcome: {
      v: 1,
      id: "hello",
      type: "welcome",
      agent_ref: "t3code:thr-123",
      bus_name: busName,
      namespace: "github.com/acme/app",
      global: false,
      caps: ["link", "link_origin"],
    },
    request: vi.fn(async (frame: { type: string }) => {
      if (frame.type === "self") {
        return {
          v: 1,
          id: "1",
          type: "agent",
          agent: {
            name: busName,
            namespace: "github.com/acme/app",
            kind: "t3code",
            live: true,
            global: false,
          },
        };
      }
      return { v: 1, id: "1", type: "roster", agents: [] };
    }),
    close: vi.fn(),
  } as unknown as DaemonClient;
}

async function callMcpTool(
  server: ReturnType<typeof t3codeServer>,
  name: string,
  args: Record<string, unknown> = {},
  meta?: Record<string, unknown>,
) {
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(clientTransport);
  try {
    return await client.callTool({
      name,
      arguments: args,
      ...(meta ? { _meta: meta } : {}),
    });
  } finally {
    await client.close();
    await server.close();
  }
}

describe("T3 Code thread detection & identity", () => {
  it("resolves T3CODE_HOME with ~ expansion and defaults to ~/.t3", () => {
    expect(resolveT3CodeHome({}, "/Users/leo")).toBe("/Users/leo/.t3");
    expect(resolveT3CodeHome({ T3CODE_HOME: "~" }, "/Users/leo")).toBe(
      "/Users/leo",
    );
    expect(
      resolveT3CodeHome({ T3CODE_HOME: "~/custom-t3" }, "/Users/leo"),
    ).toBe("/Users/leo/custom-t3");
    expect(
      resolveT3CodeHome({ T3CODE_HOME: "/opt/t3code" }, "/Users/leo"),
    ).toBe("/opt/t3code");
  });

  it("validates thread IDs and rejects traversal, colons, slashes, and oversized refs", () => {
    expect(parseT3CodeThreadId("thr_01abc-DEF.2")).toBe("thr_01abc-DEF.2");
    expect(t3codeAgentRef("thr_01abc")).toBe("t3code:thr_01abc");
    expect(parseT3CodeAgentRef("t3code:thr_01abc")).toBe("thr_01abc");

    for (const bad of [
      "",
      "   ",
      ".",
      "..",
      "../escape",
      "a/b",
      "a\\b",
      "a:b",
      "has space",
      "a\nb",
      "x".repeat(122),
    ]) {
      expect(parseT3CodeThreadId(bad)).toBeNull();
    }
    expect(parseT3CodeAgentRef("codex:thr_1")).toBeNull();
    expect(parseT3CodeAgentRef("t3code:../evil")).toBeNull();
  });

  it("detects T3CODE_THREAD_ID from environment and builds hello frame", () => {
    expect(detectT3CodeThread({})).toBeNull();
    expect(detectT3CodeThread({ T3CODE_THREAD_ID: "../bad" })).toBeNull();
    expect(detectT3CodeThread({ T3CODE_THREAD_ID: "  thr-42  " })).toEqual({
      threadId: "thr-42",
      agentRef: "t3code:thr-42",
    });

    const hello = t3codeHello({
      threadId: "thr-42",
      pid: 9999,
      cwd: "/repo/wt",
      provider: "claude-code",
      title: "Fix Billing",
    });
    expect(hello).toMatchObject({
      type: "hello",
      kind: "t3code",
      agent_ref: "t3code:thr-42",
      pid: 9999,
      cwd: "/repo/wt",
      proposed_name: "Fix Billing",
      attest: { session_id: "thr-42" },
      t3code: { thread_id: "thr-42", provider: "claude-code" },
    });
  });

  it("t3codeServer connects with t3code:<threadId> and fails cleanly without T3CODE_THREAD_ID", async () => {
    const hellos: Hello[] = [];
    const server = t3codeServer({
      env: () => ({ T3CODE_THREAD_ID: "thr-server-1" }),
      pid: () => 4321,
      cwd: () => "/work/repo",
      connect: async (h) => {
        hellos.push(h);
        return fakeClient("billing-fix");
      },
    });
    const res = await callMcpTool(server, "self");
    expect(res.isError).not.toBe(true);
    expect(hellos).toHaveLength(1);
    expect(hellos[0]).toMatchObject({
      kind: "t3code",
      agent_ref: "t3code:thr-server-1",
      pid: 4321,
      cwd: "/work/repo",
      t3code: { thread_id: "thr-server-1" },
    });

    const missing = t3codeServer({
      env: () => ({}),
      connect: async () => fakeClient(),
    });
    const err = await callMcpTool(missing, "self");
    expect(err.isError).toBe(true);
    expect(JSON.stringify(err.content)).toContain("T3CODE_THREAD_ID");
  });

  it("codexServer preserves full identity, thread pinning, and subagent checks under T3CODE_THREAD_ID", async () => {
    const codexHellos: Hello[] = [];
    const codex = codexServer({
      env: () => ({ T3CODE_THREAD_ID: "thr-codex-1" }),
      cwd: () => "/work/codex",
      pid: 1111,
      ppid: 1110,
      connect: async (h) => {
        codexHellos.push(h);
        return fakeClient();
      },
    });

    // Missing Codex identity metadata is refused even when T3CODE_THREAD_ID is set.
    const missingMetaRes = await callMcpTool(codex, "self");
    expect(missingMetaRes.isError).toBe(true);
    expect(codexHellos).toHaveLength(0);

    // Inconsistent threadId vs turn metadata thread_id is refused.
    const mismatchedRes = await callMcpTool(
      codex,
      "self",
      {},
      {
        threadId: "cx-1",
        callId: "call_12345678",
        [TURN_META]: {
          thread_id: "cx-other",
        },
      },
    );
    expect(mismatchedRes.isError).toBe(true);
    expect(codexHellos).toHaveLength(0);

    // Codex subagents running inside a T3 Code thread are refused.
    const subRes = await callMcpTool(
      codex,
      "self",
      {},
      {
        threadId: "sub-1",
        callId: "call_12345678",
        [TURN_META]: {
          thread_id: "sub-1",
          thread_source: "subagent",
        },
      },
    );
    expect(subRes.isError).toBe(true);
    expect(JSON.stringify(subRes.content)).toContain(SUBAGENT_REFUSAL);
    expect(codexHellos).toHaveLength(0);

    // Valid main Codex call carries both t3code and full codex metadata for daemon subagent attestation.
    const codexRes = await callMcpTool(
      codex,
      "self",
      {},
      {
        threadId: "cx-main-1",
        callId: "call_main_01",
        [TURN_META]: {
          thread_id: "cx-main-1",
          cwd: "/work/codex",
        },
      },
    );
    expect(codexRes.isError).not.toBe(true);
    expect(codexHellos).toHaveLength(1);
    expect(codexHellos[0]).toMatchObject({
      kind: "t3code",
      agent_ref: "t3code:thr-codex-1",
      cwd: "/work/codex",
      codex: {
        thread_id: "cx-main-1",
        call_id: "call_main_01",
        ppid: 1110,
      },
      t3code: { thread_id: "thr-codex-1", provider: "codex" },
    });

    // A second Codex thread on the same MCP server process is refused (thread pinning preserved).
    const otherThreadRes = await callMcpTool(
      codex,
      "self",
      {},
      {
        threadId: "cx-other-2",
        callId: "call_other_02",
        [TURN_META]: {
          thread_id: "cx-other-2",
          cwd: "/work/codex",
        },
      },
    );
    expect(otherThreadRes.isError).toBe(true);
    expect(JSON.stringify(otherThreadRes.content)).toContain("cx-main-1");
    expect(codexHellos).toHaveLength(1);
  });

  it("antigravityServer preserves full conversation and subagent refusals under T3CODE_THREAD_ID", async () => {
    const busDir = mkdtempSync(join(tmpdir(), "oa-t3-agy-"));
    try {
      const agyPid = 4444;
      const procStart = "Tue Dec  8 21:00:00 2026";
      writeAgyConversation(
        busDir,
        {
          pid: agyPid,
          procStart,
          conversationId: "conv-parent",
          cwd: "/work/agy",
        },
        () => true,
      );

      const agyHellos: Hello[] = [];
      const agy = antigravityServer({
        env: () => ({ T3CODE_THREAD_ID: "thr-agy-1" }),
        pid: () => 2222,
        ppid: agyPid,
        proc: (p) => (p === agyPid ? { ppid: 1, name: "/usr/bin/agy" } : null),
        cwd: () => "/work/agy",
        busHome: () => busDir,
        procStart: (p) => (p === agyPid ? procStart : null),
        connect: async (h) => {
          agyHellos.push(h);
          return fakeClient();
        },
      });

      // Main joined conversation succeeds and identifies as t3code:<threadId>.
      const mainRes = await callMcpTool(
        agy,
        "self",
        {},
        {
          [AGY_META_CONVERSATION]: "conv-parent",
          [AGY_META_ROOT_CONVERSATION]: "conv-parent",
        },
      );
      expect(mainRes.isError).not.toBe(true);
      expect(agyHellos).toHaveLength(1);
      expect(agyHellos[0]).toMatchObject({
        kind: "t3code",
        agent_ref: "t3code:thr-agy-1",
        cwd: "/work/agy",
        t3code: { thread_id: "thr-agy-1", provider: "antigravity" },
      });

      // Child subagent (root_conversation_id !== conversation_id) is refused under T3 Code,
      // even when the child conversation itself has a joined record.
      writeAgyConversation(
        busDir,
        {
          pid: agyPid,
          procStart,
          conversationId: "conv-child",
          cwd: "/work/agy",
        },
        () => true,
      );
      const subRes = await callMcpTool(
        agy,
        "self",
        {},
        {
          [AGY_META_CONVERSATION]: "conv-child",
          [AGY_META_ROOT_CONVERSATION]: "conv-parent",
        },
      );
      expect(subRes.isError).toBe(true);
      expect(JSON.stringify(subRes.content)).toContain(AGY_SUBAGENT_REFUSAL);
      expect(agyHellos).toHaveLength(1);

      // Non-T3 Antigravity (no T3CODE_THREAD_ID) preserves named-conversation behavior (#3593):
      // a joined child conversation with root_conversation_id !== conversation_id still speaks as itself.
      const nonT3Hellos: Hello[] = [];
      const nonT3Agy = antigravityServer({
        env: () => ({}),
        pid: () => 2223,
        ppid: agyPid,
        proc: (p) => (p === agyPid ? { ppid: 1, name: "/usr/bin/agy" } : null),
        cwd: () => "/work/agy",
        busHome: () => busDir,
        procStart: (p) => (p === agyPid ? procStart : null),
        connect: async (h) => {
          nonT3Hellos.push(h);
          return fakeClient("agy-child");
        },
      });
      const nonT3ChildRes = await callMcpTool(
        nonT3Agy,
        "self",
        {},
        {
          [AGY_META_CONVERSATION]: "conv-child",
          [AGY_META_ROOT_CONVERSATION]: "conv-parent",
        },
      );
      expect(nonT3ChildRes.isError).not.toBe(true);
      expect(nonT3Hellos).toHaveLength(1);
      expect(nonT3Hellos[0]).toMatchObject({
        kind: "antigravity",
        agent_ref: "conv-child",
        cwd: "/work/agy",
      });

      // root_conversation_id without conversation_id is refused.
      const rootOnlyRes = await callMcpTool(
        agy,
        "self",
        {},
        {
          [AGY_META_ROOT_CONVERSATION]: "conv-parent",
        },
      );
      expect(rootOnlyRes.isError).toBe(true);
      expect(JSON.stringify(rootOnlyRes.content)).toContain(AGY_UNATTRIBUTED);
      expect(agyHellos).toHaveLength(1);

      // Unjoined child conversation_id (even without root_conversation_id) is refused.
      const unjoinedChildRes = await callMcpTool(
        agy,
        "self",
        {},
        {
          [AGY_META_CONVERSATION]: "conv-unjoined-child",
        },
      );
      expect(unjoinedChildRes.isError).toBe(true);
      expect(JSON.stringify(unjoinedChildRes.content)).toContain(
        AGY_NOT_JOINED,
      );
      expect(agyHellos).toHaveLength(1);

      // Multiple live conversations with omitted conversation_id fails closed.
      writeAgyConversation(
        busDir,
        {
          pid: agyPid,
          procStart,
          conversationId: "conv-second",
          cwd: "/work/agy",
        },
        () => true,
      );
      const ambiguousRes = await callMcpTool(agy, "self");
      expect(ambiguousRes.isError).toBe(true);
      expect(JSON.stringify(ambiguousRes.content)).toContain(AGY_UNATTRIBUTED);
      expect(agyHellos).toHaveLength(1);

      // Process not under agy is refused even when T3CODE_THREAD_ID is set.
      const nonAgy = antigravityServer({
        env: () => ({ T3CODE_THREAD_ID: "thr-agy-1" }),
        ppid: 9999,
        proc: () => ({ ppid: 1, name: "bash" }),
        busHome: () => busDir,
        procStart: () => procStart,
        connect: async () => fakeClient(),
      });
      const nonAgyRes = await callMcpTool(nonAgy, "self");
      expect(nonAgyRes.isError).toBe(true);
      expect(JSON.stringify(nonAgyRes.content)).toContain(NOT_UNDER_AGY);
    } finally {
      rmSync(busDir, { recursive: true, force: true });
    }
  });

  it("freehandServer detects T3CODE_THREAD_ID and carries provider metadata", async () => {
    const fhHellos: Hello[] = [];
    const fh = freehandServer({
      env: () => ({ T3CODE_THREAD_ID: "thr-fh-1" }),
      pid: () => 3333,
      cwd: () => "/work/fh",
      connect: async (h) => {
        fhHellos.push(h);
        return fakeClient();
      },
    });
    const fhRes = await callMcpTool(fh, "self");
    expect(fhRes.isError).not.toBe(true);
    expect(fhHellos[0]).toMatchObject({
      kind: "t3code",
      agent_ref: "t3code:thr-fh-1",
      t3code: { thread_id: "thr-fh-1", provider: "freehand" },
    });
  });

  it("resolveArtifactsLinkSession attributes T3CODE_THREAD_ID calls to t3code:<threadId> and refuses subagents/invalid metadata", async () => {
    const kinds: string[] = [];
    const session = await resolveArtifactsLinkSession(
      {
        threadId: "cx-1",
        callId: "call_12345678",
        [TURN_META]: {
          thread_id: "cx-1",
          cwd: "/work/t3-wt",
        },
      },
      {
        pid: 5555,
        ppid: 5554,
        cwd: "/fallback",
        env: { T3CODE_THREAD_ID: "thr-link-9" },
        onKind: (k) => kinds.push(k),
      },
    );
    expect(kinds).toEqual(["t3code"]);
    expect(session).toBeDefined();
    expect(session && "hello" in session ? session.key : undefined).toBe(
      "t3code:thr-link-9",
    );
    expect(
      session && "hello" in session ? session.hello : undefined,
    ).toMatchObject({
      kind: "t3code",
      agent_ref: "t3code:thr-link-9",
      cwd: "/work/t3-wt",
      codex: { thread_id: "cx-1", call_id: "call_12345678", ppid: 5554 },
      t3code: { thread_id: "thr-link-9", provider: "codex" },
    });

    // Incomplete/inconsistent Codex metadata under T3 Code is refused.
    const badCodex = await resolveArtifactsLinkSession(
      { threadId: "cx-1" },
      {
        pid: 5555,
        ppid: 5554,
        cwd: "/work/t3-wt",
        env: { T3CODE_THREAD_ID: "thr-link-9" },
      },
    );
    expect(badCodex).toBeUndefined();

    // Subagent under Antigravity inside T3 Code is refused.
    const agySub = await resolveArtifactsLinkSession(
      {
        "antigravity.google/conversation_id": "conv-child",
        "antigravity.google/root_conversation_id": "conv-parent",
      },
      {
        pid: 5555,
        ppid: 5554,
        cwd: "/work/t3-wt",
        env: { T3CODE_THREAD_ID: "thr-link-9" },
      },
    );
    expect(agySub).toBeUndefined();
  });
});
