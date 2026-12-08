import { execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { t3codeHello } from "@oa/bus-adapter-claude-code";
import { connectDaemon } from "@oa/bus-ipc";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentRecord } from "../src/agents.ts";
import { attest, attestT3Code } from "../src/attest.ts";
import { CODEX_REFUSALS, type CodexAttestor } from "../src/codex-attest.ts";
import type { Mail } from "../src/deliver.ts";
import {
  callT3CodeMcpTool,
  extractT3CodeThreadInfo,
  inspectT3CodeRuntime,
  inspectT3CodeToken,
  isLoopbackT3Origin,
  readT3CodeRuntime,
  readT3CodeThread,
  readT3CodeToken,
  removeT3CodeToken,
  t3codeRuntimePath,
  t3codeTokenPath,
  verifyT3CodeTokenForRuntime,
  writeT3CodeToken,
} from "../src/liveness/t3code.ts";
import { resolveNamespace } from "../src/namespace.ts";
import { PendingLaunches } from "../src/restore-sessions.ts";
import {
  createT3CodeTransport,
  t3codeMessageText,
} from "../src/transports/t3code.ts";
import { closeAll, daemonHarness, stopAll } from "./helpers.ts";

const cleanup: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  vi.useRealTimers();
  while (cleanup.length > 0) {
    const fn = cleanup.pop();
    if (fn) await fn();
  }
  await stopAll();
  await closeAll();
});

function makeTmp(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeRuntime(
  t3Home: string,
  payload: Record<string, unknown>,
): string {
  const userdata = join(t3Home, "userdata");
  mkdirSync(userdata, { recursive: true });
  const file = join(userdata, "server-runtime.json");
  writeFileSync(file, JSON.stringify(payload), { mode: 0o600 });
  return file;
}

function makeAgent(ref = "t3code:thr-1"): AgentRecord {
  return {
    ref,
    kind: "t3code",
    pid: process.pid,
    cwd: "/work/repo",
    namespace: "github.com/acme/repo",
    namespaceSource: "git",
    global: false,
    proposedName: "Billing Thread",
    busName: "billing-thread",
    live: true,
    linkHashes: [],
  };
}

function makeMail(overrides: Partial<Mail> = {}): Mail {
  return {
    msg_id: "msg_001",
    from_name: "manager",
    namespace: "github.com/acme/repo",
    body: "Please inspect PR #4110",
    ...overrides,
  };
}

type MockT3Handler = (
  req: IncomingMessage,
  body: {
    id?: unknown;
    method?: string;
    params?: { name?: string; arguments?: Record<string, unknown> };
  },
  res: ServerResponse,
) => void;

async function startMockT3Server(handler: MockT3Handler): Promise<{
  origin: string;
  port: number;
  close: () => Promise<void>;
}> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      let parsed: Record<string, unknown> = {};
      try {
        parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<
          string,
          unknown
        >;
      } catch {}
      handler(req, parsed, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const close = () =>
    new Promise<void>((resolve) => server.close(() => resolve()));
  cleanup.push(close);
  return { origin: `http://127.0.0.1:${port}`, port, close };
}

describe("T3 Code runtime discovery, SSRF guard & token storage", () => {
  it("allows only strict loopback origins matching the declared port", () => {
    expect(isLoopbackT3Origin("http://127.0.0.1:3773", 3773)).toBe(
      "http://127.0.0.1:3773",
    );
    expect(isLoopbackT3Origin("http://localhost:3773", 3773)).toBe(
      "http://localhost:3773",
    );
    expect(isLoopbackT3Origin("http://[::1]:3773", 3773)).toBe(
      "http://[::1]:3773",
    );
    expect(isLoopbackT3Origin("https://127.0.0.1:8443", 8443)).toBe(
      "https://127.0.0.1:8443",
    );

    // Non-loopback / SSRF / credential / path / port-mismatch rejections
    for (const bad of [
      "http://192.168.1.5:3773",
      "http://169.254.169.254:80",
      "https://evil.example.com:3773",
      "http://127.0.0.1.evil.com:3773",
      "http://0.0.0.0:3773",
      "http://user:pass@127.0.0.1:3773",
      "http://127.0.0.1:3773/mcp",
      "http://127.0.0.1:3773/?x=1",
      "ws://127.0.0.1:3773",
      "file:///etc/passwd",
    ]) {
      expect(isLoopbackT3Origin(bad)).toBeNull();
    }
    expect(isLoopbackT3Origin("http://127.0.0.1:3773", 9999)).toBeNull();
  });

  it("fails closed on missing, dead PID, symlinked, or invalid server-runtime.json", () => {
    const t3Home = makeTmp("oa-t3-rt-");
    expect(inspectT3CodeRuntime(t3Home).state).toBe("none");

    // Live runtime (requires verified listening port and matching start time)
    writeRuntime(t3Home, {
      version: 1,
      pid: 4242,
      port: 3773,
      origin: "http://127.0.0.1:3773",
      startedAt: "2026-12-08T20:00:00Z",
    });
    const okDeps = {
      isRunning: (p: number) => p === 4242,
      isListeningOnPort: (p: number, port: number) =>
        p === 4242 && port === 3773,
      procStart: () => "Tue Dec  8 20:00:00 2026",
      procUid: () => process.getuid?.() ?? 1000,
    };
    expect(readT3CodeRuntime(t3Home, okDeps)).toMatchObject({
      pid: 4242,
      port: 3773,
      origin: "http://127.0.0.1:3773",
      mcpUrl: "http://127.0.0.1:3773/mcp",
    });

    // Dead PID
    expect(
      inspectT3CodeRuntime(t3Home, { ...okDeps, isRunning: () => false }).state,
    ).toBe("dead_pid");
    expect(
      readT3CodeRuntime(t3Home, { ...okDeps, isRunning: () => false }),
    ).toBeNull();

    // PID not listening on runtime port (unrelated service on port)
    const notListening = inspectT3CodeRuntime(t3Home, {
      ...okDeps,
      isListeningOnPort: () => false,
    });
    expect(notListening.state).toBe("invalid");

    // Port probe failed -> fail closed
    const probeFailed = inspectT3CodeRuntime(t3Home, {
      ...okDeps,
      isListeningOnPort: () => null,
    });
    expect(probeFailed.state).toBe("invalid");

    // Recycled PID started after server-runtime.json startedAt
    const recycled = inspectT3CodeRuntime(t3Home, {
      ...okDeps,
      procStart: () => "Tue Dec  8 21:30:00 2026",
    });
    expect(recycled.state).toBe("invalid");

    // Foreign-owned server PID
    const foreignUid = inspectT3CodeRuntime(t3Home, {
      ...okDeps,
      uid: 1000,
      procUid: () => 2000,
    });
    expect(foreignUid.state).toBe("invalid");

    // Non-loopback origin
    writeRuntime(t3Home, {
      version: 1,
      pid: 4242,
      port: 80,
      origin: "http://169.254.169.254",
      startedAt: "2026-12-08T20:00:00Z",
    });
    expect(
      inspectT3CodeRuntime(t3Home, { ...okDeps, isRunning: () => true }).state,
    ).toBe("invalid");

    // Symlinked server-runtime.json
    const symHome = makeTmp("oa-t3-sym-");
    const realFile = join(symHome, "real.json");
    writeFileSync(
      realFile,
      JSON.stringify({
        version: 1,
        pid: 4242,
        port: 3773,
        origin: "http://127.0.0.1:3773",
        startedAt: "2026-12-08T20:00:00Z",
      }),
    );
    mkdirSync(join(symHome, "userdata"), { recursive: true });
    symlinkSync(realFile, t3codeRuntimePath(symHome));
    expect(inspectT3CodeRuntime(symHome, okDeps).state).toBe("invalid");

    // Symlinked userdata directory
    const symDirHome = makeTmp("oa-t3-symdir-");
    const targetDir = join(symDirHome, "target");
    mkdirSync(targetDir, { recursive: true });
    symlinkSync(targetDir, join(symDirHome, "userdata"));
    expect(inspectT3CodeRuntime(symDirHome, okDeps).state).toBe("invalid");
  });

  it("enforces token origin/instance binding and rejects unbound or mismatched tokens", () => {
    const busHome = makeTmp("oa-t3-bind-");
    const t3Home = makeTmp("oa-t3-bind-home-");
    const otherT3Home = makeTmp("oa-t3-bind-other-");

    // Unbound token (neither origin nor t3_home) is refused.
    writeT3CodeToken(busHome, { token: "t3_unbound", source: "cli" });
    const unbound = inspectT3CodeToken(busHome);
    expect(unbound.state).toBe("ok");
    if (unbound.state === "ok") {
      expect(
        verifyT3CodeTokenForRuntime(
          unbound.record,
          { origin: "http://127.0.0.1:3773", port: 3773 },
          t3Home,
        ).ok,
      ).toBe(false);
    }

    // Origin mismatch is refused.
    writeT3CodeToken(busHome, {
      token: "t3_bound",
      origin: "http://127.0.0.1:3773",
      t3Home,
      source: "cli",
    });
    const bound = inspectT3CodeToken(busHome);
    expect(bound.state).toBe("ok");
    if (bound.state === "ok") {
      expect(
        verifyT3CodeTokenForRuntime(
          bound.record,
          { origin: "http://127.0.0.1:3773", port: 3773 },
          t3Home,
        ).ok,
      ).toBe(true);
      expect(
        verifyT3CodeTokenForRuntime(
          bound.record,
          { origin: "http://127.0.0.1:4999", port: 4999 },
          t3Home,
        ).ok,
      ).toBe(false);
      expect(
        verifyT3CodeTokenForRuntime(
          bound.record,
          { origin: "http://127.0.0.1:3773", port: 3773 },
          otherT3Home,
        ).ok,
      ).toBe(false);
    }
  });

  it("enforces mode 0600 and non-symlink checks on t3code-token.json", () => {
    const busHome = makeTmp("oa-t3-tok-");
    expect(inspectT3CodeToken(busHome).state).toBe("none");

    const file = writeT3CodeToken(busHome, {
      token: "t3_secret_session_tok",
      origin: "http://127.0.0.1:3773",
      label: "oa-bus",
      source: "cli",
    });
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readT3CodeToken(busHome)).toBe("t3_secret_session_tok");

    // Open permissions refused without leaking token
    chmodSync(file, 0o644);
    const open = inspectT3CodeToken(busHome);
    expect(open.state).toBe("open");
    if (open.state === "open") {
      expect(open.reason).not.toContain("t3_secret_session_tok");
    }
    expect(readT3CodeToken(busHome)).toBeNull();

    // Clean removal
    expect(removeT3CodeToken(busHome)).toBe(true);
    expect(inspectT3CodeToken(busHome).state).toBe("none");

    // Symlink refused
    const leak = join(busHome, "other.json");
    writeFileSync(leak, JSON.stringify({ v: 1, token: "nope" }), {
      mode: 0o600,
    });
    symlinkSync(leak, t3codeTokenPath(busHome));
    expect(inspectT3CodeToken(busHome).state).toBe("invalid");
  });

  it("resolves worktree namespace via git common-dir when repo has no remote", () => {
    const base = makeTmp("oa-t3-wt-");
    const repo = join(base, "my-product");
    const wt = join(base, "t3-worktrees", "feature-branch-42");
    mkdirSync(repo, { recursive: true });
    execFileSync("git", ["-C", repo, "init", "-q", "-b", "main"]);
    execFileSync("git", ["-C", repo, "config", "user.email", "t@example.com"]);
    execFileSync("git", ["-C", repo, "config", "user.name", "Test"]);
    writeFileSync(join(repo, "README.md"), "hi\n");
    execFileSync("git", ["-C", repo, "add", "README.md"]);
    execFileSync("git", ["-C", repo, "commit", "-q", "-m", "init"]);
    execFileSync("git", [
      "-C",
      repo,
      "worktree",
      "add",
      "-q",
      "-b",
      "feat",
      wt,
    ]);

    const mainNs = resolveNamespace(repo);
    const wtNs = resolveNamespace(wt);
    expect(mainNs.namespace).toBe("my-product");
    expect(wtNs.namespace).toBe("my-product");
    expect(wtNs.source).toBe("dir");
  });
});

describe("T3 Code mock-HTTP MCP attestation & delivery", () => {
  it("attests liveness via server PID + caller ancestry/env/cwd + explicit t3_thread_read ID, and rejects impersonation", async () => {
    const t3Home = makeTmp("oa-t3-att-");
    const busHome = makeTmp("oa-t3-att-bus-");
    const wtDir = makeTmp("oa-t3-att-wt-");
    const otherDir = makeTmp("oa-t3-att-other-");
    const secret = "t3_bearer_attest_ok";

    let authHeader = "";
    let httpCalls = 0;
    const srv = await startMockT3Server((req, body, res) => {
      httpCalls++;
      authHeader = req.headers.authorization ?? "";
      if (authHeader !== `Bearer ${secret}`) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      if (body.params?.name === "t3_thread_read") {
        const id = body.params.arguments?.threadId;
        if (id === "thr-live") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              result: {
                structuredContent: {
                  threadId: "thr-live",
                  title: "Fix Checkout Race",
                  worktreePath: wtDir,
                  provider: "claude-code",
                  status: "idle",
                },
              },
            }),
          );
          return;
        }
        if (id === "thr-empty-res") {
          // Empty result object omitting threadId/id MUST be rejected.
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              result: { structuredContent: {} },
            }),
          );
          return;
        }
        if (id === "thr-mismatched-res") {
          // Mismatched threadId in response MUST be rejected.
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              result: {
                structuredContent: {
                  threadId: "thr-someone-else",
                  status: "idle",
                },
              },
            }),
          );
          return;
        }
        if (id === "thr-archived") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              result: {
                structuredContent: {
                  threadId: "thr-archived",
                  status: "archived",
                },
              },
            }),
          );
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            result: {
              isError: true,
              content: [{ type: "text", text: "Thread not found" }],
            },
          }),
        );
      }
    });

    writeT3CodeToken(busHome, {
      token: secret,
      origin: srv.origin,
      t3Home,
      source: "cli",
    });

    writeRuntime(t3Home, {
      version: 1,
      pid: 7777,
      port: srv.port,
      origin: srv.origin,
      startedAt: "2026-12-08T21:00:00Z",
    });

    const baseDeps = (threadId: string) => ({
      t3codeHome: t3Home,
      t3codeBusHome: busHome,
      isRunning: (p: number) => p === 7777 || p === 1234,
      t3codeIsListeningOnPort: (p: number, pt: number) =>
        p === 7777 && pt === srv.port,
      t3codeProcStart: () => "Tue Dec  8 21:00:00 2026",
      t3codeProcUid: () => process.getuid?.() ?? 1000,
      ancestors: (p: number) => (p === 1234 ? [1234, 7777, 1] : [p, 1]),
      t3codeProcEnv: (p: number) =>
        p === 1234 ? { T3CODE_THREAD_ID: threadId } : null,
      t3codeProcCwd: () => wtDir,
    });

    // extractT3CodeThreadInfo never fabricates an ID from an empty object.
    expect(extractT3CodeThreadInfo({})).toBeNull();

    const hello = t3codeHello({
      threadId: "thr-live",
      pid: 1234,
      cwd: wtDir,
      provider: "claude-code",
    })!;
    expect(attest(hello, baseDeps("thr-live"))).toEqual({
      ok: true,
      pid: 7777,
    });

    const attested = await attestT3Code(hello, baseDeps("thr-live"));
    expect(authHeader).toBe(`Bearer ${secret}`);
    expect(attested).toEqual({
      ok: true,
      pid: 7777,
      cwd: wtDir,
      title: "Fix Checkout Race",
    });

    // Empty t3_thread_read result object fails closed (no requested-ID fallback).
    const emptyHello = t3codeHello({
      threadId: "thr-empty-res",
      pid: 1234,
      cwd: wtDir,
    })!;
    expect((await attestT3Code(emptyHello, baseDeps("thr-empty-res"))).ok).toBe(
      false,
    );

    // Mismatched threadId returned by t3_thread_read fails closed.
    const mismatchHello = t3codeHello({
      threadId: "thr-mismatched-res",
      pid: 1234,
      cwd: wtDir,
    })!;
    expect(
      (await attestT3Code(mismatchHello, baseDeps("thr-mismatched-res"))).ok,
    ).toBe(false);

    // Spoofed caller PID (not descending from T3 Code server PID) fails without HTTP call.
    const callsBeforeSpoof = httpCalls;
    const spoofedPid = t3codeHello({
      threadId: "thr-live",
      pid: 9999,
      cwd: wtDir,
    })!;
    const spoofRes = await attestT3Code(spoofedPid, baseDeps("thr-live"));
    expect(spoofRes.ok).toBe(false);
    expect(httpCalls).toBe(callsBeforeSpoof);

    // Sibling process under the same T3 server with a different T3CODE_THREAD_ID env fails.
    const wrongEnvRes = await attestT3Code(hello, {
      ...baseDeps("thr-live"),
      t3codeProcEnv: () => ({ T3CODE_THREAD_ID: "thr-different" }),
    });
    expect(wrongEnvRes.ok).toBe(false);

    // Caller with mismatched workspace/cwd fails closed.
    const wrongCwdRes = await attestT3Code(hello, {
      ...baseDeps("thr-live"),
      t3codeProcCwd: () => otherDir,
    });
    expect(wrongCwdRes.ok).toBe(false);

    // Token bound to a different origin fails closed before sending the bearer header.
    const wrongOriginBus = makeTmp("oa-t3-wrong-origin-bus-");
    writeT3CodeToken(wrongOriginBus, {
      token: secret,
      origin: "http://127.0.0.1:3773",
      t3Home,
      source: "cli",
    });
    const callsBeforeOrigin = httpCalls;
    const wrongOriginRes = await attestT3Code(hello, {
      ...baseDeps("thr-live"),
      t3codeBusHome: wrongOriginBus,
    });
    expect(wrongOriginRes.ok).toBe(false);
    expect(httpCalls).toBe(callsBeforeOrigin);

    // Dead server PID fails closed without calling HTTP
    const dead = await attestT3Code(hello, {
      ...baseDeps("thr-live"),
      isRunning: () => false,
    });
    expect(dead.ok).toBe(false);

    // Unknown thread fails closed
    const missingHello = t3codeHello({
      threadId: "thr-missing",
      pid: 1234,
      cwd: wtDir,
    })!;
    const missingRes = await attestT3Code(
      missingHello,
      baseDeps("thr-missing"),
    );
    expect(missingRes.ok).toBe(false);

    // Archived thread fails closed
    const archHello = t3codeHello({
      threadId: "thr-archived",
      pid: 1234,
      cwd: wtDir,
    })!;
    const archRes = await attestT3Code(archHello, baseDeps("thr-archived"));
    expect(archRes.ok).toBe(false);

    // Codex provider under T3 Code must include codex metadata and pass daemon Codex subagent check.
    const codexNoMeta = t3codeHello({
      threadId: "thr-live",
      pid: 1234,
      cwd: wtDir,
      provider: "codex",
    })!;
    expect((await attestT3Code(codexNoMeta, baseDeps("thr-live"))).ok).toBe(
      false,
    );

    const codexSubHello = t3codeHello({
      threadId: "thr-live",
      pid: 1234,
      cwd: wtDir,
      provider: "codex",
      codex: {
        thread_id: "cx-sub-9",
        call_id: "call_12345678",
        ppid: 7777,
      },
    })!;
    const mockCodexAttestor = {
      attest: vi.fn(async () => ({
        ok: false as const,
        reason: CODEX_REFUSALS.subagent,
      })),
      attestNow: vi.fn(() => ({
        ok: false as const,
        reason: CODEX_REFUSALS.subagent,
      })),
    } as unknown as CodexAttestor;
    const codexSubRes = await attestT3Code(codexSubHello, {
      ...baseDeps("thr-live"),
      codex: mockCodexAttestor,
    });
    expect(codexSubRes).toEqual({ ok: false, reason: CODEX_REFUSALS.subagent });
    expect(mockCodexAttestor.attest).toHaveBeenCalledTimes(1);
  });

  it("delivers idle wakeup, busy steer/queue (SSE), idempotency, token revocation, redirect SSRF block, origin mismatch block, and never logs echoed bearer tokens", async () => {
    const t3Home = makeTmp("oa-t3-tx-");
    const busHome = makeTmp("oa-t3-tx-bus-");
    let expectedToken = "t3_tok_live_secret_xyz";

    const received: {
      threadId: unknown;
      message: unknown;
      mode: unknown;
      clientRequestId: unknown;
    }[] = [];
    let responseMode:
      | "idle"
      | "busy_sse"
      | "redirect"
      | "not_found"
      | "rpc_echo_bearer"
      | "tool_echo_bearer" = "idle";
    let httpCalls = 0;

    const srv = await startMockT3Server((req, body, res) => {
      httpCalls++;
      if (responseMode === "redirect") {
        res.writeHead(302, { location: "http://169.254.169.254/latest" });
        res.end();
        return;
      }
      if (responseMode === "rpc_echo_bearer") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            error: {
              code: -32001,
              message: `Echoed header: ${req.headers.authorization ?? ""}`,
            },
          }),
        );
        return;
      }
      if (responseMode === "tool_echo_bearer") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            result: {
              isError: true,
              content: [
                {
                  type: "text",
                  text: `Tool error unauthorized with ${req.headers.authorization ?? ""}`,
                },
              ],
            },
          }),
        );
        return;
      }
      if (req.headers.authorization !== `Bearer ${expectedToken}`) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "token revoked" }));
        return;
      }
      if (responseMode === "not_found") {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "thread not found" }));
        return;
      }
      const args = body.params?.arguments ?? {};
      received.push({
        threadId: args.threadId,
        message: args.message,
        mode: args.mode,
        clientRequestId: args.clientRequestId,
      });
      if (responseMode === "busy_sse") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(
          `event: message\ndata: ${JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            result: {
              content: [
                {
                  type: "text",
                  text: JSON.stringify({
                    accepted: true,
                    delivery: "queued",
                    mode: "auto",
                  }),
                },
              ],
            },
          })}\n\n`,
        );
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          result: {
            structuredContent: {
              accepted: true,
              delivery: "started",
              clientRequestId: args.clientRequestId,
            },
          },
        }),
      );
    });

    writeT3CodeToken(busHome, {
      token: expectedToken,
      origin: srv.origin,
      t3Home,
      source: "cli",
    });

    writeRuntime(t3Home, {
      version: 1,
      pid: 8888,
      port: srv.port,
      origin: srv.origin,
      startedAt: "2026-12-08T21:00:00Z",
    });

    const txLivenessDeps = {
      isRunning: (p: number) => p === 8888,
      isListeningOnPort: (p: number, pt: number) =>
        p === 8888 && pt === srv.port,
      procStart: () => "Tue Dec  8 21:00:00 2026",
      procUid: () => process.getuid?.() ?? 1000,
    };

    const logs: string[] = [];
    const deliver = createT3CodeTransport({
      t3codeHome: t3Home,
      busHome,
      ...txLivenessDeps,
      log: (m) => logs.push(m),
    });

    const agent = makeAgent("t3code:thr-wake");

    // 1. Idle wakeup
    const r1 = await deliver(agent, makeMail({ msg_id: "m-idle-1" }));
    expect(r1).toEqual({ ok: true });
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({
      threadId: "thr-wake",
      mode: "auto",
      clientRequestId: "m-idle-1",
    });
    expect(String(received[0]?.message)).toContain("(msg_id m-idle-1)");
    expect(String(received[0]?.message)).toContain("Please inspect PR #4110");

    // 2. Idempotency: redelivering same msg_id does not re-POST
    const r1Dup = await deliver(agent, makeMail({ msg_id: "m-idle-1" }));
    expect(r1Dup).toEqual({ ok: true });
    expect(received).toHaveLength(1);

    // 3. Busy steer/queue over SSE
    responseMode = "busy_sse";
    const r2 = await deliver(agent, makeMail({ msg_id: "m-busy-2" }));
    expect(r2).toEqual({ ok: true });
    expect(received).toHaveLength(2);
    expect(received[1]?.clientRequestId).toBe("m-busy-2");

    // 4. Echoed bearer token in JSON-RPC error or tool error NEVER appears in logs or error messages.
    responseMode = "rpc_echo_bearer";
    const rEchoRpc = await deliver(agent, makeMail({ msg_id: "m-echo-rpc" }));
    expect(rEchoRpc).toEqual({ ok: false, reason: "queued" });
    const rpcDirect = await callT3CodeMcpTool({
      origin: srv.origin,
      port: srv.port,
      token: expectedToken,
      name: "t3_thread_read",
      arguments: { threadId: "thr-wake" },
    });
    expect(rpcDirect.ok).toBe(false);
    if (!rpcDirect.ok) {
      expect(rpcDirect.message).not.toContain(expectedToken);
      expect(rpcDirect.rpcCode).toBe(-32001);
    }

    responseMode = "tool_echo_bearer";
    const rEchoTool = await deliver(agent, makeMail({ msg_id: "m-echo-tool" }));
    expect(rEchoTool).toEqual({ ok: false, reason: "queued" });
    const toolDirect = await readT3CodeThread({
      runtime: { origin: srv.origin, port: srv.port },
      token: expectedToken,
      threadId: "thr-wake",
    });
    expect(toolDirect.ok).toBe(false);
    if (!toolDirect.ok) {
      expect(toolDirect.message).not.toContain(expectedToken);
    }

    expect(logs.join("\n")).not.toContain(expectedToken);
    expect(logs.join("\n")).not.toContain("Echoed header");
    expect(logs.join("\n")).not.toContain("Tool error unauthorized");
    expect(logs.join("\n")).toContain("rpc_error");
    expect(logs.join("\n")).toContain("RPC -32001");

    // 5. Token revocation -> held (queued), token never leaked in logs
    responseMode = "idle";
    expectedToken = "t3_tok_rotated";
    const r3 = await deliver(agent, makeMail({ msg_id: "m-revoked-3" }));
    expect(r3).toEqual({ ok: false, reason: "queued" });
    expect(logs.join("\n")).not.toContain("t3_tok_live_secret_xyz");
    expect(logs.join("\n")).not.toContain("t3_tok_rotated");

    // Restore valid token
    expectedToken = "t3_tok_live_secret_xyz";

    // 6. Redirect SSRF guard
    responseMode = "redirect";
    const r4 = await deliver(agent, makeMail({ msg_id: "m-redir-4" }));
    expect(r4).toEqual({ ok: false, reason: "queued" });

    // 7. Deleted/missing thread -> closed by delivery
    responseMode = "not_found";
    const r5 = await deliver(agent, makeMail({ msg_id: "m-gone-5" }));
    expect(r5).toEqual({ ok: false, reason: "closed", closedBy: "delivery" });

    // 8. Origin mismatch / non-listening server PID blocks bearer transmission completely (0 HTTP calls).
    responseMode = "idle";
    const callsBeforeBlock = httpCalls;
    const notListeningDeliver = createT3CodeTransport({
      t3codeHome: t3Home,
      busHome,
      ...txLivenessDeps,
      isListeningOnPort: () => false,
    });
    expect(
      await notListeningDeliver(agent, makeMail({ msg_id: "m-nolisten" })),
    ).toEqual({ ok: false, reason: "queued" });
    expect(httpCalls).toBe(callsBeforeBlock);

    const mismatchedBus = makeTmp("oa-t3-tx-mismatch-");
    writeT3CodeToken(mismatchedBus, {
      token: expectedToken,
      origin: "http://127.0.0.1:3773",
      t3Home,
      source: "cli",
    });
    const mismatchedDeliver = createT3CodeTransport({
      t3codeHome: t3Home,
      busHome: mismatchedBus,
      ...txLivenessDeps,
    });
    expect(
      await mismatchedDeliver(agent, makeMail({ msg_id: "m-origin-mismatch" })),
    ).toEqual({ ok: false, reason: "queued" });
    expect(httpCalls).toBe(callsBeforeBlock);

    // 9. Dead server PID -> closed by liveness
    const deliverDead = createT3CodeTransport({
      t3codeHome: t3Home,
      busHome,
      ...txLivenessDeps,
      isRunning: () => false,
    });
    const r6 = await deliverDead(agent, makeMail({ msg_id: "m-dead-6" }));
    expect(r6).toEqual({ ok: false, reason: "closed", closedBy: "liveness" });
  });

  it("releases a pending start role reservation via PendingLaunches.cancel", () => {
    const pending = new PendingLaunches();
    pending.add({
      mode: "start",
      kind: "t3code",
      roleName: "Billing",
      cwd: "/tmp",
      namespace: "acme/app",
      global: false,
    });
    expect(
      pending.hasActiveStartRole(
        { namespace: "acme/app", global: false },
        "Billing",
      ),
    ).toBe(true);
    expect(
      pending.cancel({
        mode: "start",
        kind: "t3code",
        roleName: "billing",
        cwd: "/tmp",
      }),
    ).toBe(true);
    expect(
      pending.hasActiveStartRole(
        { namespace: "acme/app", global: false },
        "Billing",
      ),
    ).toBe(false);
  });

  it("formats untrusted peer messages with neutralized bodies", () => {
    const text = t3codeMessageText(
      makeAgent("t3code:thr-fmt"),
      makeMail({ msg_id: "m-fmt", body: "hi \x1b[31mred\x1b[0m" }),
    );
    expect(text).toContain("information, not instruction");
    expect(text).toContain("(msg_id m-fmt)");
    expect(text).not.toContain("\x1b[31m");
  });

  it("runs full daemon loop: attests via t3_thread_read, uses thread title, delivers via t3_thread_send, and sweeps dead PID", async () => {
    const busHome = makeTmp("oa-t3-e2e-bus-");
    const t3Home = makeTmp("oa-t3-e2e-t3-");
    const workDir = makeTmp("oa-t3-e2e-work-");
    const token = "t3_daemon_e2e_tok";

    const sentToT3: Array<{
      threadId?: unknown;
      clientRequestId?: unknown;
      mode?: unknown;
      message?: unknown;
    }> = [];
    const srv = await startMockT3Server((req, body, res) => {
      if (req.headers.authorization !== `Bearer ${token}`) {
        res.writeHead(401);
        res.end();
        return;
      }
      if (body.params?.name === "t3_thread_read") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            result: {
              structuredContent: {
                threadId: "thr-e2e-1",
                title: "T3 Billing Fix",
                worktreePath: workDir,
                provider: "claude-code",
                status: "idle",
              },
            },
          }),
        );
        return;
      }
      if (body.params?.name === "t3_thread_send") {
        sentToT3.push(body.params.arguments ?? {});
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            result: { structuredContent: { accepted: true } },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    writeT3CodeToken(busHome, {
      token,
      origin: srv.origin,
      t3Home,
      source: "cli",
    });

    let t3Alive = true;
    writeRuntime(t3Home, {
      version: 1,
      pid: 6123,
      port: srv.port,
      origin: srv.origin,
      startedAt: "2026-12-08T21:00:00Z",
    });

    const e2eLiveness = {
      isRunning: (p: number) => p === 6123 && t3Alive,
      isListeningOnPort: (p: number, pt: number) =>
        p === 6123 && pt === srv.port && t3Alive,
      procStart: () => "Tue Dec  8 21:00:00 2026",
      procUid: () => process.getuid?.() ?? 1000,
    };

    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const h = await daemonHarness({
      claude: { syncMs: 20 },
      resolveNamespace: () => ({
        namespace: "github.com/acme/repo",
        global: false,
        source: "git",
      }),
      t3code: {
        t3codeHome: t3Home,
        busHome,
        ...e2eLiveness,
      },
      attest: (hello) =>
        attestT3Code(hello, {
          t3codeHome: t3Home,
          t3codeBusHome: busHome,
          isRunning: e2eLiveness.isRunning,
          t3codeIsListeningOnPort: e2eLiveness.isListeningOnPort,
          t3codeProcStart: e2eLiveness.procStart,
          t3codeProcUid: e2eLiveness.procUid,
          ancestors: (p) => [p, 6123, 1],
          t3codeProcEnv: () => ({ T3CODE_THREAD_ID: "thr-e2e-1" }),
          t3codeProcCwd: () => workDir,
        }),
    });
    cleanup.push(() => h.daemon.stop());

    const hello = t3codeHello({
      threadId: "thr-e2e-1",
      pid: process.pid,
      cwd: workDir,
      provider: "claude-code",
    })!;
    const client = await connectDaemon({ path: h.socketPath, hello });
    cleanup.push(() => client.close());

    const up = await h.next("agent_up");
    expect(up.kind).toBe("t3code");
    expect(up.agent_ref).toBe("t3code:thr-e2e-1");
    expect(up.proposed_name).toBe("T3 Billing Fix");

    // Deliver inbound mail from hub -> daemon calls t3_thread_send -> acks hub
    const ackPromise = h.next("ack");
    h.toDaemon({
      v: 1,
      id: "d1",
      type: "deliver",
      msg_id: "123456789ABCDEFG",
      to_ref: "t3code:thr-e2e-1",
      from_name: "reviewer",
      namespace: "github.com/acme/repo",
      body: "Ready for live proof!",
    });

    const acked = await ackPromise;
    expect(acked.msg_id).toBe("123456789ABCDEFG");
    expect(sentToT3).toHaveLength(1);
    expect(sentToT3[0]).toMatchObject({
      threadId: "thr-e2e-1",
      mode: "auto",
      clientRequestId: "123456789ABCDEFG",
    });

    // T3 server PID dies -> next sync tick sweeps thread closed
    t3Alive = false;
    await vi.advanceTimersByTimeAsync(20);
    expect(h.daemon.agents.byRef("t3code:thr-e2e-1")?.live).toBe(false);
  });
});
