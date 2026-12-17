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

  it("preserves T3's project and MCP thread IDs through detection, hello and delivery", () => {
    const uuid = "28f1c33a-87db-4449-8815-bb6069384797";
    for (const id of [
      `mcp:${uuid}`,
      `mcp:${uuid}:fork`,
      `mcp:launch:${"a".repeat(64)}`,
      `thread:project:${uuid}:2d60749f-c9f6-4307-9758-6c478441d51a`,
    ]) {
      const ref = `t3code:${id}`;
      expect(detectT3CodeThread({ T3CODE_THREAD_ID: id })?.agentRef).toBe(ref);
      expect(t3codeHello({ threadId: id })).toMatchObject({
        agent_ref: ref,
        attest: { session_id: id },
        t3code: { thread_id: id },
      });
      expect(parseT3CodeAgentRef(ref)).toBe(id);
    }
  });

  it("rejects traversal, arbitrary colon prefixes, slashes, and oversized refs", () => {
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
      "mcp:..",
      "mcp:../escape",
      "mcp:launch:invalid",
      "thread:project:..:bad",
      "t3code:mcp:28f1c33a-87db-4449-8815-bb6069384797",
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

  it("t3codeServer detects provider: antigravity from Antigravity env and refuses Antigravity subagents", async () => {
    const hellos: Hello[] = [];
    const serverByAgentEnv = t3codeServer({
      env: () => ({
        T3CODE_THREAD_ID: "thr-t3-agy-1",
        ANTIGRAVITY_AGENT: "1",
      }),
      pid: () => 4322,
      cwd: () => "/work/repo",
      connect: async (h) => {
        hellos.push(h);
        return fakeClient("t3-agy");
      },
    });
    const okRes = await callMcpTool(serverByAgentEnv, "self");
    expect(okRes.isError).not.toBe(true);
    expect(hellos).toHaveLength(1);
    expect(hellos[0]).toMatchObject({
      kind: "t3code",
      agent_ref: "t3code:thr-t3-agy-1",
      pid: 4322,
      cwd: "/work/repo",
      t3code: { thread_id: "thr-t3-agy-1", provider: "antigravity" },
    });

    // ANTIGRAVITY_CONVERSATION_ID alone also marks provider: "antigravity".
    const serverByConvEnv = t3codeServer({
      env: () => ({
        T3CODE_THREAD_ID: "thr-t3-agy-2",
        ANTIGRAVITY_CONVERSATION_ID: "conv-main-2",
      }),
      pid: () => 4323,
      cwd: () => "/work/repo",
      connect: async (h) => {
        hellos.push(h);
        return fakeClient("t3-agy-2");
      },
    });
    const okConvRes = await callMcpTool(
      serverByConvEnv,
      "self",
      {},
      {
        [AGY_META_CONVERSATION]: "conv-main-2",
        [AGY_META_ROOT_CONVERSATION]: "conv-main-2",
      },
    );
    expect(okConvRes.isError).not.toBe(true);
    expect(hellos).toHaveLength(2);
    expect(hellos[1]).toMatchObject({
      kind: "t3code",
      agent_ref: "t3code:thr-t3-agy-2",
      t3code: { thread_id: "thr-t3-agy-2", provider: "antigravity" },
    });

    // Subagent (root_conversation_id !== conversation_id) is refused.
    const subRes = await callMcpTool(
      serverByAgentEnv,
      "self",
      {},
      {
        [AGY_META_CONVERSATION]: "conv-child",
        [AGY_META_ROOT_CONVERSATION]: "conv-parent",
      },
    );
    expect(subRes.isError).toBe(true);
    expect(JSON.stringify(subRes.content)).toContain(AGY_SUBAGENT_REFUSAL);
    expect(hellos).toHaveLength(2);

    // root_conversation_id without conversation_id is refused.
    const rootOnlyRes = await callMcpTool(
      serverByAgentEnv,
      "self",
      {},
      { [AGY_META_ROOT_CONVERSATION]: "conv-parent" },
    );
    expect(rootOnlyRes.isError).toBe(true);
    expect(JSON.stringify(rootOnlyRes.content)).toContain(AGY_UNATTRIBUTED);
    expect(hellos).toHaveLength(2);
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
    expect(JSON.stringify(otherThreadRes.content)).toContain(
      "another Codex thread",
    );
    expect(JSON.stringify(otherThreadRes.content)).not.toContain("cx-main-1");
    expect(codexHellos).toHaveLength(1);
  });

  it("antigravityServer bypasses findAgy and agy-hello under T3CODE_THREAD_ID while keeping subagent refusals", async () => {
    const busDir = mkdtempSync(join(tmpdir(), "oa-t3-agy-"));
    try {
      const agyPid = 4444;
      const procStart = "Tue Dec  8 21:00:00 2026";
      const agyHellos: Hello[] = [];
      // No agy-hello conversation files in busDir AND parent is NOT an agy binary:
      // T3 Code isolated Antigravity still succeeds and falls back to cwd().
      const agy = antigravityServer({
        env: () => ({ T3CODE_THREAD_ID: "thr-agy-1" }),
        pid: () => 2222,
        ppid: 9999,
        proc: () => ({ ppid: 1, name: "bash" }),
        cwd: () => "/work/t3-agy",
        busHome: () => busDir,
        procStart: () => null,
        connect: async (h) => {
          agyHellos.push(h);
          return fakeClient();
        },
      });

      // Main conversation without any agy-hello record succeeds and sends t3code hello with provider: "antigravity".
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
        pid: 2222,
        cwd: "/work/t3-agy",
        t3code: { thread_id: "thr-agy-1", provider: "antigravity" },
      });

      // Call with no _meta at all also succeeds under T3CODE_THREAD_ID.
      const plainRes = await callMcpTool(agy, "self");
      expect(plainRes.isError).not.toBe(true);
      expect(agyHellos).toHaveLength(2);
      expect(agyHellos[1]).toMatchObject({
        kind: "t3code",
        agent_ref: "t3code:thr-agy-1",
        cwd: "/work/t3-agy",
        t3code: { thread_id: "thr-agy-1", provider: "antigravity" },
      });

      // Child subagent (root_conversation_id !== conversation_id) is refused under T3 Code.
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
      expect(agyHellos).toHaveLength(2);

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
      expect(agyHellos).toHaveLength(2);

      // Malformed conversation_id is refused.
      const badConvRes = await callMcpTool(
        agy,
        "self",
        {},
        {
          [AGY_META_CONVERSATION]: "../escape",
        },
      );
      expect(badConvRes.isError).toBe(true);
      expect(JSON.stringify(badConvRes.content)).toContain(AGY_UNATTRIBUTED);
      expect(agyHellos).toHaveLength(2);

      // Non-T3 Antigravity (no T3CODE_THREAD_ID) STILL requires findAgy, conversation record,
      // and preserves named-conversation behavior (#3593).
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

      const nonT3Unjoined = await callMcpTool(
        nonT3Agy,
        "self",
        {},
        { [AGY_META_CONVERSATION]: "conv-unjoined" },
      );
      expect(nonT3Unjoined.isError).toBe(true);
      expect(JSON.stringify(nonT3Unjoined.content)).toContain(AGY_NOT_JOINED);

      const nonT3NotAgy = antigravityServer({
        env: () => ({}),
        ppid: 9999,
        proc: () => ({ ppid: 1, name: "bash" }),
        busHome: () => busDir,
        procStart: () => procStart,
        connect: async () => fakeClient(),
      });
      const nonT3NotAgyRes = await callMcpTool(nonT3NotAgy, "self");
      expect(nonT3NotAgyRes.isError).toBe(true);
      expect(JSON.stringify(nonT3NotAgyRes.content)).toContain(NOT_UNDER_AGY);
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

    // Main Antigravity conversation inside T3 Code gets a valid t3code link session
    // without needing agy-hello conversation files.
    const agyMain = await resolveArtifactsLinkSession(
      {
        "antigravity.google/conversation_id": "conv-main",
        "antigravity.google/root_conversation_id": "conv-main",
      },
      {
        pid: 5556,
        ppid: 5554,
        cwd: "/work/t3-wt",
        env: { T3CODE_THREAD_ID: "thr-link-9" },
      },
    );
    expect(agyMain && "hello" in agyMain ? agyMain.key : undefined).toBe(
      "t3code:thr-link-9",
    );
    expect(
      agyMain && "hello" in agyMain ? agyMain.hello : undefined,
    ).toMatchObject({
      kind: "t3code",
      agent_ref: "t3code:thr-link-9",
      cwd: "/work/t3-wt",
      t3code: { thread_id: "thr-link-9", provider: "antigravity" },
    });

    // Antigravity env without _meta under T3 Code still detects provider: "antigravity".
    const agyEnvOnly = await resolveArtifactsLinkSession(
      {},
      {
        pid: 5557,
        ppid: 5554,
        cwd: "/work/t3-wt",
        env: {
          T3CODE_THREAD_ID: "thr-link-9",
          ANTIGRAVITY_AGENT: "1",
        },
      },
    );
    expect(
      agyEnvOnly && "hello" in agyEnvOnly ? agyEnvOnly.hello : undefined,
    ).toMatchObject({
      kind: "t3code",
      agent_ref: "t3code:thr-link-9",
      t3code: { thread_id: "thr-link-9", provider: "antigravity" },
    });
  });
});
