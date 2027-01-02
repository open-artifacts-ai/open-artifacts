// #3995: End-to-end tests across ArtifactsMcpProxy -> real bus-daemon -> link_proof -> /mcp.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ArtifactsMcpProxy,
  claudeProcStartOf,
  MachineRevokedError,
  resolveArtifactsLinkSession,
  SingleFlightTokenStore,
  TURN_META,
  writeAgyConversation,
} from "@oa/bus-adapter-claude-code";
import { openCodeLinkHello } from "@oa/bus-adapter-opencode";
import {
  connectDaemon,
  LINK_KIND_HEADER,
  LINK_PROOF_HEADER,
} from "@oa/bus-ipc";
import { BUS_CAPS } from "@oa/bus-protocol";
import { afterEach, describe, expect, it } from "vitest";
import {
  codexArtifactsProxyNamespaces,
  parseCodexArtifactsProxyNamespaces,
} from "../src/codex-attest.ts";
import { daemonHarness, stopAll } from "./helpers.ts";

afterEach(async () => {
  await stopAll();
});

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

function jsonRpcResponse(result: unknown): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

describe("ArtifactsMcpProxy -> real bus-daemon -> /mcp E2E (#3995)", () => {
  it("binds concurrent OpenCode calls to their attached roots and FreeHand to its live session owner", async () => {
    const home = mkdtempSync(join(tmpdir(), "oa-proxy-hosts-"));
    const sessionDir = join(home, "sessions", "fh-owner");
    mkdirSync(sessionDir, { recursive: true });
    const owner = process.pid;
    const service = 5001;
    const open = new Set(["ses_first", "ses_second"]);
    writeFileSync(
      join(sessionDir, "session.json"),
      JSON.stringify({
        id: "fh-owner",
        cwd: home,
        pid: owner,
        // FreeHand records ps output in the host timezone.
        proc_start:
          process.platform === "linux"
            ? claudeProcStartOf(owner)
            : execFileSync("/bin/ps", ["-o", "lstart=", "-p", String(owner)], {
                encoding: "utf8",
                env: { ...process.env, LC_ALL: "C" },
              }).trim(),
      }),
    );
    const h = await daemonHarness({
      attest: undefined,
      opencode: {
        ancestors: (pid) => [pid, service],
        comm: (pid) => (pid === service ? "/bin/opencode" : null),
        openSessions: () => open,
      },
      freehand: { freehandHome: home },
    });
    h.toDaemon({
      id: "welcome",
      type: "hello_ok",
      machine_id: "3".repeat(16),
      machine_label: "proxy",
      server_version: "1",
      caps: [BUS_CAPS.ids, BUS_CAPS.link, BUS_CAPS.linkArg],
    });
    await h.quiet();
    const instance = `http://127.0.0.1:${(h.wss.address() as { port: number }).port}`;
    const bound = new Map<string, string>();
    h.onFrame((f) => {
      if (f.type === "link_bind") bound.set(f.hash, f.agent_ref);
    });
    const argumentProof = "x".repeat(43);
    const common = {
      instance,
      tokens: new SingleFlightTokenStore({ getToken: () => "oa_machine_test" }),
      connect: (hello: Parameters<typeof connectDaemon>[0]["hello"]) =>
        connectDaemon({ path: h.socketPath, hello }),
      fetch: async (_input: RequestInfo | URL, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        const proof = headers.get(LINK_PROOF_HEADER);
        expect(proof).not.toBe(argumentProof);
        const args = JSON.parse(String(init?.body)).params.arguments ?? {};
        expect(args).not.toHaveProperty("_oa_agent_proof");
        return jsonRpcResponse({
          ref: proof ? bound.get(sha256(proof)) : null,
          kind: headers.get(LINK_KIND_HEADER),
        });
      },
    };
    const proxy = new ArtifactsMcpProxy({
      ...common,
      resolveSession: (meta, onKind) =>
        resolveArtifactsLinkSession(meta, {
          onKind,
          home,
          ppid: service,
          proc: () => ({ ppid: 1, name: "/bin/opencode" }),
          openCodeHello: (id) =>
            openCodeLinkHello(id, {
              cache: new Map(),
              api: async (_op, p) =>
                p.sessionID === "missing"
                  ? undefined
                  : p.sessionID === "child"
                    ? { parentID: "ses_first" }
                    : { directory: home },
            }),
        }),
    });
    const call = (id: string) =>
      proxy.call({
        name: "list_artifacts",
        _meta: { "ai.opencode/sessionID": id },
        arguments: { _oa_agent_proof: argumentProof },
      });
    expect(
      await Promise.all(
        ["child", "ses_second", "ses_closed", "missing"].map(call),
      ),
    ).toEqual([
      { ref: "ses_first", kind: "opencode" },
      { ref: "ses_second", kind: "opencode" },
      { ref: null, kind: "opencode" },
      { ref: null, kind: "opencode" },
    ]);

    const freehand = new ArtifactsMcpProxy({
      ...common,
      resolveSession: (meta) =>
        resolveArtifactsLinkSession(meta, {
          home,
          pid: owner,
          ppid: process.ppid,
          proc: () => null,
          sessionsDir: join(home, "claude"),
          env: { FREEHAND_HOME: home, FREEHAND_SESSION: sessionDir },
        }),
    });
    expect(await freehand.call({ name: "list_artifacts" })).toEqual({
      ref: "fh-owner",
      kind: "freehand",
    });
    writeFileSync(
      join(sessionDir, "session.json"),
      JSON.stringify({
        id: "fh-owner",
        cwd: home,
        pid: owner,
        proc_start: "stale",
      }),
    );
    expect(await freehand.call({ name: "list_artifacts" })).toEqual({
      ref: null,
      kind: "freehand",
    });
  });

  it("attests Codex oa-bus mcp-artifacts via $CODEX_HOME/config.toml against the real daemon and binds link_proof", async () => {
    const codexDir = mkdtempSync(join(tmpdir(), "oa-e2e-codex-"));
    const busDir = mkdtempSync(join(tmpdir(), "oa-e2e-bus-"));
    const workDir = mkdtempSync(join(tmpdir(), "oa-e2e-work-"));
    const threadId = "01a184f2-14eb-73d0-9da0-ffd91d13abd9";
    const callId = "call_e2e_artifacts_1";
    const codexPid = 42420;
    const proxyPid = 42421;

    // Real $CODEX_HOME/config.toml configuring `oa-bus mcp-artifacts` under `open_artifacts`
    writeFileSync(
      join(codexDir, "config.toml"),
      [
        "[mcp_servers.open_artifacts]",
        'command = "oa-bus"',
        'args = ["mcp-artifacts"]',
        `env = { OA_BUS_HOME = ${JSON.stringify(busDir)} }`,
        "",
        "[mcp_servers.open-artifacts-memory]",
        'command = "node"',
        'args = ["oa-bus.mjs", "mcp-memory", "--instance", "http://localhost:8787"]',
        `env = { OA_BUS_HOME = ${JSON.stringify(busDir)} }`,
        "",
        "[mcp_servers.disabled_oa]",
        'command = "oa-bus"',
        'args = ["mcp-artifacts"]',
        "enabled = false",
        "",
        "[mcp_servers.other_home_oa]",
        'command = "oa-bus"',
        'args = ["mcp-artifacts"]',
        'env = { OA_BUS_HOME = "/tmp/some-other-bus-home" }',
      ].join("\n"),
    );

    expect(codexArtifactsProxyNamespaces(codexDir, busDir)).toEqual([
      "mcp__open_artifacts",
      "mcp__open_artifacts_memory",
    ]);
    expect(
      parseCodexArtifactsProxyNamespaces(
        `[mcp_servers.my-oa]\ncommand = "oa-bus"\nargs = ["mcp", "open-artifacts"]\n`,
      ),
    ).toEqual(["mcp__my_oa"]);

    // Real Codex rollout JSONL + writer lock for the thread
    const sessionsDir = join(codexDir, "sessions", "2026", "12", "06");
    mkdirSync(sessionsDir, { recursive: true });
    const nowIso = new Date().toISOString();
    writeFileSync(
      join(sessionsDir, `rollout-2026-12-06T00-00-00-${threadId}.jsonl`),
      `${[
        JSON.stringify({
          timestamp: nowIso,
          type: "session_meta",
          payload: {
            id: threadId,
            session_id: threadId,
            cwd: workDir,
            source: "cli",
            thread_source: "user",
          },
        }),
        JSON.stringify({
          timestamp: nowIso,
          type: "response_item",
          payload: {
            type: "function_call",
            id: "fc_e2e_1",
            name: "publish_artifact",
            namespace: "mcp__open_artifacts",
            call_id: callId,
            arguments: '{"title":"Codex E2E"}',
          },
        }),
      ].join("\n")}\n`,
    );
    const locksDir = join(codexDir, "thread-writer-locks");
    mkdirSync(locksDir, { recursive: true });
    writeFileSync(join(locksDir, `${threadId}.lock`), "1");

    // Start REAL bus-daemon with real codexAttestor (no deps.attest override!)
    const hReal = await daemonHarness({
      attest: undefined,
      codex: {
        home: codexDir,
        busHome: busDir,
        discover: false,
        watchLocks: false,
        retryMs: 0,
        procs: (pids) => {
          const m = new Map<
            number,
            { ppid: number; start: string; comm: string }
          >();
          if (pids.includes(codexPid))
            m.set(codexPid, {
              ppid: 1,
              start: "Sun Dec 6 00:00:00 2026",
              comm: "/usr/local/bin/codex",
            });
          if (pids.includes(proxyPid))
            m.set(proxyPid, {
              ppid: codexPid,
              start: "Sun Dec 6 00:00:01 2026",
              comm: "/usr/local/bin/node",
            });
          return m;
        },
        holding: (pairs) => pairs.map(() => true),
      },
    });
    hReal.toDaemon({
      id: "w",
      type: "hello_ok",
      machine_id: "1".repeat(16),
      machine_label: "codex-box",
      server_version: "1",
      caps: [BUS_CAPS.ids, BUS_CAPS.link, BUS_CAPS.linkArg],
    });

    const hubOrigin = `http://127.0.0.1:${(hReal.wss.address() as { port: number }).port}`;
    const boundByHash = new Map<string, string>();
    hReal.onFrame((f) => {
      if (f.type === "link_bind") boundByHash.set(f.hash, f.agent_ref);
    });

    const received: Array<{
      auth: string | null;
      proof: string | null;
      kind: string | null;
      resolvedRef: string | undefined;
    }> = [];

    const proxy = new ArtifactsMcpProxy({
      instance: hubOrigin,
      tokens: new SingleFlightTokenStore({
        getToken: () => "oa_machine_codex111111111111111111111111111",
      }),
      connect: (hello) => connectDaemon({ path: hReal.socketPath, hello }),
      resolveSession: (meta) =>
        resolveArtifactsLinkSession(meta, {
          home: busDir,
          pid: proxyPid,
          ppid: codexPid,
          proc: () => null,
        }),
      fetch: async (_input, init) => {
        const hdrs = new Headers(init?.headers);
        const proof = hdrs.get(LINK_PROOF_HEADER);
        received.push({
          auth: hdrs.get("authorization"),
          proof,
          kind: hdrs.get(LINK_KIND_HEADER),
          resolvedRef: proof ? boundByHash.get(sha256(proof)) : undefined,
        });
        return jsonRpcResponse({ ok: true });
      },
    });

    await proxy.call({
      name: "publish_artifact",
      arguments: { title: "Codex E2E" },
      _meta: {
        threadId,
        callId,
        [TURN_META]: { thread_id: threadId, cwd: workDir },
      },
    });

    expect(received).toHaveLength(1);
    expect(received[0]?.auth).toBe(
      "Bearer oa_machine_codex111111111111111111111111111",
    );
    expect(received[0]?.proof).toBeTruthy();
    expect(received[0]?.kind).toBe("codex");
    expect(received[0]?.resolvedRef).toBe(threadId);
  });

  it("handles concurrent sessions, Antigravity subagent refusal, nested Claude-in-Antigravity precedence, multi-instance origin mismatch, and revocation end-to-end", async () => {
    const h = await daemonHarness();
    h.toDaemon({
      id: "w",
      type: "hello_ok",
      machine_id: "2".repeat(16),
      machine_label: "dev-mac",
      server_version: "1",
      caps: [BUS_CAPS.ids, BUS_CAPS.link, BUS_CAPS.linkArg],
    });

    const hubOrigin = `http://127.0.0.1:${(h.wss.address() as { port: number }).port}`;
    const boundByHash = new Map<string, string>();
    h.onFrame((f) => {
      if (f.type === "link_bind") boundByHash.set(f.hash, f.agent_ref);
    });

    const busDir = mkdtempSync(join(tmpdir(), "oa-e2e-multi-"));
    // Two Antigravity conversations on pid 5000
    writeAgyConversation(
      busDir,
      {
        pid: 5000,
        procStart: "start-5000",
        conversationId: "conv-parent",
        cwd: "/tmp/a",
      },
      () => true,
    );
    writeAgyConversation(
      busDir,
      {
        pid: 5000,
        procStart: "start-5000",
        conversationId: "conv-peer",
        cwd: "/tmp/b",
      },
      () => true,
    );

    // Claude Code (pid 5200) running inside Antigravity (pid 5000) -> shell (pid 5100)
    const claudeDir = join(busDir, "claude-sessions");
    mkdirSync(claudeDir, { recursive: true });
    writeFileSync(
      join(claudeDir, "5200.json"),
      JSON.stringify({
        sessionId: "claude-nested-5200",
        procStart: "ticks-5200",
        cwd: "/tmp/claude",
        name: "nested-claude",
      }),
    );

    let revoked = false;
    const tokenStore = new SingleFlightTokenStore({
      getToken: () =>
        revoked ? undefined : "oa_machine_shared11111111111111111111111111",
      refreshToken: async () => undefined,
    });

    const mcpCalls: Array<{
      label: string;
      proof: string | null;
      kind: string | null;
      resolvedRef: string | undefined;
    }> = [];

    const mcpFetch: typeof fetch = async (_input, init) => {
      if (revoked) return new Response("Unauthorized", { status: 401 });
      const body = JSON.parse(String(init?.body)) as {
        params?: { arguments?: { label?: string } };
      };
      const hdrs = new Headers(init?.headers);
      const proof = hdrs.get(LINK_PROOF_HEADER);
      mcpCalls.push({
        label: body.params?.arguments?.label ?? "unknown",
        proof,
        kind: hdrs.get(LINK_KIND_HEADER),
        resolvedRef: proof ? boundByHash.get(sha256(proof)) : undefined,
      });
      return jsonRpcResponse({ ok: true });
    };

    const agyProxy = new ArtifactsMcpProxy({
      instance: hubOrigin,
      tokens: tokenStore,
      connect: (hello) => connectDaemon({ path: h.socketPath, hello }),
      resolveSession: (meta) =>
        resolveArtifactsLinkSession(meta, {
          home: busDir,
          pid: 5001,
          ppid: 5000,
          proc: (p) =>
            p === 5000 ? { ppid: 1, name: "/usr/local/bin/agy" } : null,
          procStart: (p) => (p === 5000 ? "start-5000" : null),
          sessionsDir: claudeDir,
          env: {},
        }),
      fetch: mcpFetch,
    });

    const nestedClaudeProxy = new ArtifactsMcpProxy({
      instance: hubOrigin,
      tokens: tokenStore,
      connect: (hello) => connectDaemon({ path: h.socketPath, hello }),
      resolveSession: (meta) =>
        resolveArtifactsLinkSession(meta, {
          home: busDir,
          pid: 5201,
          ppid: 5200,
          proc: (p) => {
            if (p === 5200)
              return { ppid: 5100, name: "/usr/local/bin/claude" };
            if (p === 5100) return { ppid: 5000, name: "/bin/bash" };
            if (p === 5000) return { ppid: 1, name: "/usr/local/bin/agy" };
            return null;
          },
          procStart: (p) => (p === 5000 ? "start-5000" : null),
          sessionsDir: claudeDir,
          claudeProcStart: (p) => (p === 5200 ? "ticks-5200" : null),
          env: {},
          cwd: "/tmp/claude",
        }),
      fetch: mcpFetch,
    });

    // 1. Concurrent Antigravity + nested Claude-in-Antigravity sessions bind distinct proofs
    await Promise.all([
      agyProxy.call({
        name: "publish_artifact",
        arguments: { label: "agy-parent" },
        _meta: { "antigravity.google/conversation_id": "conv-parent" },
      }),
      agyProxy.call({
        name: "publish_artifact",
        arguments: { label: "agy-peer" },
        _meta: { "antigravity.google/conversation_id": "conv-peer" },
      }),
      nestedClaudeProxy.call({
        name: "publish_artifact",
        arguments: { label: "nested-claude" },
      }),
    ]);

    const byLabel = new Map(mcpCalls.map((c) => [c.label, c]));
    expect(byLabel.get("agy-parent")?.resolvedRef).toBe("conv-parent");
    expect(byLabel.get("agy-peer")?.resolvedRef).toBe("conv-peer");
    expect(byLabel.get("nested-claude")?.resolvedRef).toBe(
      "claude-nested-5200",
    );
    expect(byLabel.get("nested-claude")?.kind).toBe("claude-code");
    // All three proofs are distinct
    const distinctProofs = new Set([
      byLabel.get("agy-parent")?.proof,
      byLabel.get("agy-peer")?.proof,
      byLabel.get("nested-claude")?.proof,
    ]);
    expect(distinctProofs.size).toBe(3);

    // 2. Antigravity subagent (root_conversation_id !== conversation_id) binds nothing
    const bindsBeforeSub = h.of("link_bind").length;
    await agyProxy.call({
      name: "publish_artifact",
      arguments: { label: "agy-subagent" },
      _meta: {
        "antigravity.google/conversation_id": "conv-peer",
        "antigravity.google/root_conversation_id": "conv-parent",
      },
    });
    expect(h.of("link_bind").length).toBe(bindsBeforeSub);
    const subCall = mcpCalls.find((c) => c.label === "agy-subagent");
    expect(subCall?.proof).toBeNull();
    expect(subCall?.kind).toBeNull();

    // 3. Multi-instance wrong-origin: proxy targeting a DIFFERENT origin must NEVER
    //    bind on the daemon's lane or transmit X-OA-Agent-Proof-Token!
    //    #6213: writes fail fast with an actionable wrong_instance MCP error instead
    //    of silently forwarding an unlinked write, while read-only calls still pass
    //    through without a proof header.
    const bindsBeforeOrigin = h.of("link_bind").length;
    const wrongOriginProxy = new ArtifactsMcpProxy({
      instance: "https://other-instance.example.com",
      tokens: tokenStore,
      connect: (hello) => connectDaemon({ path: h.socketPath, hello }),
      resolveSession: (meta) =>
        resolveArtifactsLinkSession(meta, {
          home: busDir,
          pid: 5001,
          ppid: 5000,
          proc: (p) =>
            p === 5000 ? { ppid: 1, name: "/usr/local/bin/agy" } : null,
          procStart: (p) => (p === 5000 ? "start-5000" : null),
          sessionsDir: claudeDir,
          env: {},
        }),
      fetch: mcpFetch,
    });
    const wrongOriginWrite = (await wrongOriginProxy.call({
      name: "publish_artifact",
      arguments: { label: "wrong-origin-write" },
      _meta: { "antigravity.google/conversation_id": "conv-parent" },
    })) as {
      isError?: boolean;
      content?: Array<{ type: string; text: string }>;
      structuredContent?: Record<string, string>;
    };
    expect(h.of("link_bind").length).toBe(bindsBeforeOrigin);
    expect(wrongOriginWrite.isError).toBe(true);
    expect(wrongOriginWrite.content?.[0]?.text).toContain("wrong_instance");
    expect(wrongOriginWrite.content?.[0]?.text).toContain("main");
    expect(wrongOriginWrite.content?.[0]?.text).toContain(
      "https://other-instance.example.com",
    );
    expect(wrongOriginWrite.structuredContent).toMatchObject({
      error: "wrong_instance",
      active_instance: "main",
      target_origin: "https://other-instance.example.com",
    });
    expect(
      mcpCalls.find((c) => c.label === "wrong-origin-write"),
    ).toBeUndefined();

    await wrongOriginProxy.call({
      name: "list_artifacts",
      arguments: { label: "wrong-origin-read" },
      _meta: { "antigravity.google/conversation_id": "conv-parent" },
    });
    expect(h.of("link_bind").length).toBe(bindsBeforeOrigin);
    const wrongOriginRead = mcpCalls.find(
      (c) => c.label === "wrong-origin-read",
    );
    expect(wrongOriginRead?.proof).toBeNull();
    expect(wrongOriginRead?.kind).toBe("antigravity");

    // 4. Revocation: immediately throws MachineRevokedError and never dials daemon
    revoked = true;
    const bindsBeforeRevoke = h.of("link_bind").length;
    await expect(
      agyProxy.call({
        name: "publish_artifact",
        arguments: { label: "after-revoke" },
        _meta: { "antigravity.google/conversation_id": "conv-parent" },
      }),
    ).rejects.toThrow(MachineRevokedError);
    expect(h.of("link_bind").length).toBe(bindsBeforeRevoke);
  });
});
