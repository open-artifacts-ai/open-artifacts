// #5309: LocalStdioConnectorStore, JsonRpcLineFramer, LocalStdioMcpProcess, and
// LocalStdioRelaySupervisor unit + real child-process integration tests (0 sleeps).
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { EventEmitter } from "node:events";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { LocalStdioPolicyError } from "@oa/bus-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  JsonRpcLineFramer,
  LocalStdioConnectorStore,
  LocalStdioRelayError,
  LocalStdioRelaySupervisor,
  type SpawnLocalStdioFn,
  verifyLocalStdioPathsOnDisk,
} from "../src/index.ts";

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "oa-local-stdio-5309-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.useRealTimers();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

type FakeChildControl = {
  child: ChildProcess;
  stdinLines: Record<string, unknown>[];
  emitStdout: (text: string) => void;
  emitStderr: (text: string) => void;
  killSignals: (NodeJS.Signals | number | undefined)[];
  forceExit: (code?: number) => void;
  spawnOpts: SpawnOptions;
};

function createFakeSpawn(
  onRequest?: (
    msg: { id?: number; method?: string; params?: Record<string, unknown> },
    ctrl: FakeChildControl,
  ) => void,
  opts: { autoExitOnTerm?: boolean } = {},
) {
  const spawned: FakeChildControl[] = [];
  const spawn: SpawnLocalStdioFn = (_command, _args, spawnOpts) => {
    const ee = new EventEmitter();
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const killSignals: (NodeJS.Signals | number | undefined)[] = [];
    const stdinLines: Record<string, unknown>[] = [];
    let exited = false;

    const child = Object.assign(ee, {
      stdin,
      stdout,
      stderr,
      pid: 10000 + spawned.length,
      kill: (signal?: NodeJS.Signals | number) => {
        killSignals.push(signal);
        if (
          !exited &&
          (signal === "SIGKILL" ||
            (signal === "SIGTERM" && opts.autoExitOnTerm !== false))
        ) {
          exited = true;
          queueMicrotask(() => {
            ee.emit("exit", 0, signal ?? null);
            ee.emit("close", 0, signal ?? null);
          });
        }
        return true;
      },
    }) as unknown as ChildProcess;

    const ctrl: FakeChildControl = {
      child,
      stdinLines,
      emitStdout: (text) => stdout.write(text),
      emitStderr: (text) => stderr.write(text),
      killSignals,
      forceExit: (code = 0) => {
        if (exited) return;
        exited = true;
        ee.emit("exit", code, null);
        ee.emit("close", code, null);
      },
      spawnOpts,
    };
    spawned.push(ctrl);

    let buf = "";
    stdin.on("data", (chunk: Buffer | string) => {
      buf += chunk.toString();
      for (;;) {
        const idx = buf.indexOf("\n");
        if (idx === -1) break;
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line) as {
          id?: number;
          method?: string;
          params?: Record<string, unknown>;
        };
        stdinLines.push(msg);
        if (onRequest) {
          onRequest(msg, ctrl);
        } else if (msg.method === "initialize" && typeof msg.id === "number") {
          ctrl.emitStdout(
            `${JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: { protocolVersion: "2024-11-05", capabilities: {} },
            })}\n`,
          );
        }
      }
    });

    return child;
  };
  return { spawn, spawned };
}

describe("LocalStdioConnectorStore (#5309)", () => {
  it("persists per-workspace connectors atomically with 0600 permissions and enforces isolation", () => {
    const home = makeTempDir();
    const store = new LocalStdioConnectorStore(home);

    const a = store.upsertForInstance("https://alpha.open-artifacts.app/", {
      name: "Alpha DB",
      command: "uvx",
      args: ["mcp-server-sqlite", "--db", "/tmp/a.db"],
      env: { DB_MODE: "readonly" },
      writePolicy: "read_only",
    });
    const b = store.upsertForInstance("https://beta.open-artifacts.app", {
      name: "Beta DB",
      command: "uvx",
      args: ["mcp-server-sqlite", "--db", "/tmp/b.db"],
    });

    if (process.platform !== "win32") {
      expect(statSync(store.filePath).mode & 0o777).toBe(0o600);
    }

    expect(
      store.listForInstance("https://alpha.open-artifacts.app"),
    ).toHaveLength(1);
    expect(
      store.getForInstance("https://alpha.open-artifacts.app", a.id)?.name,
    ).toBe("Alpha DB");
    // Cross-workspace lookup MUST fail closed
    expect(
      store.getForInstance("https://alpha.open-artifacts.app", b.id),
    ).toBeNull();
    expect(
      store.removeForInstance("https://alpha.open-artifacts.app", b.id),
    ).toBe(false);
    // Cross-workspace ID hijack MUST fail closed
    expect(() =>
      store.upsertForInstance("https://alpha.open-artifacts.app", {
        id: b.id,
        name: "Hijack",
        command: "uvx",
        args: ["mcp-server-sqlite"],
      }),
    ).toThrow(LocalStdioPolicyError);
  });

  it("refuses symlinked registry files", () => {
    const home = makeTempDir();
    const target = join(home, "outside.json");
    writeFileSync(target, JSON.stringify({ version: 1, connectors: [] }));
    const store = new LocalStdioConnectorStore(home);
    symlinkSync(target, store.filePath);

    expect(() => store.readAll()).toThrow(LocalStdioPolicyError);
    expect(() =>
      store.upsertForInstance("https://hq.open-artifacts.app", {
        name: "Test",
        command: "npx",
        args: ["@scope/mcp"],
      }),
    ).toThrow(LocalStdioPolicyError);
  });
});

describe("JsonRpcLineFramer (#5309)", () => {
  it("handles chunked UTF-8 lines and flags overflow without unbounded buffering", () => {
    const framer = new JsonRpcLineFramer(32);
    expect(framer.push(Buffer.from('{"a":'))).toEqual({
      lines: [],
      overflow: false,
    });
    expect(framer.push(Buffer.from('1}\r\n{"b":2}\n'))).toEqual({
      lines: ['{"a":1}', '{"b":2}'],
      overflow: false,
    });
    expect(framer.push(Buffer.from("x".repeat(40)))).toEqual({
      lines: [],
      overflow: true,
    });
  });
});

describe("LocalStdioRelaySupervisor (#5309)", () => {
  it("enforces shell:false, minimal env, per-workspace scoping, and local read_only write refusal", async () => {
    const home = makeTempDir();
    const store = new LocalStdioConnectorStore(home);
    const conn = store.upsertForInstance("https://ws-a.example", {
      name: "Local Docs",
      command: "npx",
      args: ["-y", "mcp-server-docs"],
      env: { DOCS_ROOT: "/tmp/docs" },
      writePolicy: "read_only",
    });

    const { spawn, spawned } = createFakeSpawn((msg, ctrl) => {
      if (msg.method === "initialize" && typeof msg.id === "number") {
        ctrl.emitStdout(
          `${JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: { protocolVersion: "2024-11-05", capabilities: {} },
          })}\n`,
        );
      } else if (msg.method === "tools/list" && typeof msg.id === "number") {
        ctrl.emitStdout(
          `${JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              tools: [
                {
                  name: "read_doc",
                  description: "Read a document",
                  inputSchema: { type: "object", properties: {} },
                  annotations: { readOnlyHint: true },
                },
                {
                  name: "delete_doc",
                  description: "Delete a document",
                  inputSchema: { type: "object", properties: {} },
                },
              ],
            },
          })}\n`,
        );
      } else if (msg.method === "tools/call" && typeof msg.id === "number") {
        ctrl.emitStdout(
          `${JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: { content: [{ type: "text", text: "ok" }] },
          })}\n`,
        );
      }
    });

    const supervisor = new LocalStdioRelaySupervisor(store, {
      spawn,
      verifyPathsOnDisk: false,
      parentEnv: {
        PATH: "/usr/bin",
        HOME: "/home/u",
        OA_SECRET_TOKEN: "must-not-leak",
        ELECTRON_RUN_AS_NODE: "1",
      },
    });

    try {
      // Cross-workspace isolation
      const otherList = await supervisor.handleRequest("https://ws-b.example", {
        op: "list_connectors",
      });
      expect(otherList).toEqual({ ok: true, connectors: [] });

      const otherTools = await supervisor.handleRequest(
        "https://ws-b.example",
        {
          op: "list_tools",
          connector_id: conn.id,
        },
      );
      expect(otherTools.ok).toBe(false);
      expect(otherTools.error_code).toBe("not_found");
      expect(spawned).toHaveLength(0);

      // Same-workspace list_tools spawns with shell:false & sanitized env
      const listed = await supervisor.handleRequest("https://ws-a.example", {
        op: "list_tools",
        connector_id: conn.id,
      });
      expect(listed.ok).toBe(true);
      expect(listed.tools?.map((t) => [t.name, t.access])).toEqual([
        ["read_doc", "read"],
        ["delete_doc", "write"],
      ]);
      expect(spawned).toHaveLength(1);
      expect(spawned[0]?.spawnOpts.shell).toBe(false);
      expect(spawned[0]?.spawnOpts.env).toEqual({
        PATH: "/usr/bin",
        HOME: "/home/u",
        DOCS_ROOT: "/tmp/docs",
      });

      // Read tool succeeds and reuses same warm process
      const readRes = await supervisor.handleRequest("https://ws-a.example", {
        op: "call_tool",
        connector_id: conn.id,
        tool: "read_doc",
        arguments_json: "{}",
      });
      expect(readRes.ok).toBe(true);
      expect(JSON.parse(readRes.result_json ?? "null")).toEqual({
        content: [{ type: "text", text: "ok" }],
      });
      expect(spawned).toHaveLength(1);

      // Write tool refused locally because connector is read_only
      const writeRes = await supervisor.handleRequest("https://ws-a.example", {
        op: "call_tool",
        connector_id: conn.id,
        tool: "delete_doc",
        arguments_json: "{}",
      });
      expect(writeRes.ok).toBe(false);
      expect(writeRes.error_code).toBe("forbidden");
    } finally {
      await supervisor.shutdownAll();
    }
    expect(supervisor.activeProcessCount).toBe(0);
    expect(spawned[0]?.killSignals).toContain("SIGTERM");
  });

  it("escalates SIGTERM to SIGKILL on unresponsive child and tears down idle processes via fake timers", async () => {
    vi.useFakeTimers();
    const home = makeTempDir();
    const store = new LocalStdioConnectorStore(home);
    const conn = store.upsertForInstance("https://ws.example", {
      name: "Stubborn MCP",
      command: "npx",
      args: ["mcp-server-stubborn"],
    });

    const { spawn, spawned } = createFakeSpawn(
      (msg, ctrl) => {
        if (msg.method === "initialize" && typeof msg.id === "number") {
          ctrl.emitStdout(
            `${JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: { protocolVersion: "2024-11-05", capabilities: {} },
            })}\n`,
          );
        } else if (msg.method === "tools/list" && typeof msg.id === "number") {
          ctrl.emitStdout(
            `${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [] } })}\n`,
          );
        }
      },
      { autoExitOnTerm: false },
    );

    const supervisor = new LocalStdioRelaySupervisor(store, {
      spawn,
      verifyPathsOnDisk: false,
      idleTtlMs: 5_000,
      killGraceMs: 1_000,
      setTimeoutFn: setTimeout,
      clearTimeoutFn: clearTimeout,
      now: () => Date.now(),
    });

    const res = await supervisor.handleRequest("https://ws.example", {
      op: "list_tools",
      connector_id: conn.id,
    });
    expect(res.ok).toBe(true);
    expect(supervisor.activeProcessCount).toBe(1);

    // Advance past idle TTL -> triggers SIGTERM
    await vi.advanceTimersByTimeAsync(5_000);
    expect(supervisor.activeProcessCount).toBe(0);
    expect(spawned[0]?.killSignals).toEqual(["SIGTERM"]);

    // Advance past kill grace -> escalates to SIGKILL
    await vi.advanceTimersByTimeAsync(1_000);
    expect(spawned[0]?.killSignals).toEqual(["SIGTERM", "SIGKILL"]);
  });

  it("kills child and returns protocol_error on oversized stdout frame", async () => {
    const home = makeTempDir();
    const store = new LocalStdioConnectorStore(home);
    const conn = store.upsertForInstance("https://ws.example", {
      name: "Flood MCP",
      command: "npx",
      args: ["mcp-server-flood"],
    });

    const { spawn, spawned } = createFakeSpawn((msg, ctrl) => {
      if (msg.method === "initialize" && typeof msg.id === "number") {
        ctrl.emitStdout("A".repeat(2048));
      }
    });

    const supervisor = new LocalStdioRelaySupervisor(store, {
      spawn,
      verifyPathsOnDisk: false,
      maxLineBytes: 512,
    });

    const res = await supervisor.handleRequest("https://ws.example", {
      op: "list_tools",
      connector_id: conn.id,
    });
    expect(res.ok).toBe(false);
    expect(res.error_code).toBe("protocol_error");
    expect(spawned[0]?.killSignals).toContain("SIGTERM");
    expect(supervisor.activeProcessCount).toBe(0);
  });

  it("runs a real Node.js stdio MCP child process end-to-end and tears it down cleanly", async () => {
    const home = makeTempDir();
    const scriptPath = join(home, "echo-mcp.mjs");
    writeFileSync(
      scriptPath,
      [
        'import { createInterface } from "node:readline";',
        "const rl = createInterface({ input: process.stdin });",
        'rl.on("line", (line) => {',
        "  if (!line.trim()) return;",
        "  const msg = JSON.parse(line);",
        '  if (msg.method === "initialize") {',
        '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2024-11-05", capabilities: {} } }) + "\\n");',
        '  } else if (msg.method === "tools/list") {',
        '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "ping", description: "Echo ping", inputSchema: { type: "object", properties: { text: { type: "string" } } }, annotations: { readOnlyHint: true } }] } }) + "\\n");',
        '  } else if (msg.method === "tools/call") {',
        '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "pong:" + (msg.params?.arguments?.text ?? "") + ":" + (process.env.LOCAL_TAG ?? "") }] } }) + "\\n");',
        "  }",
        "});",
      ].join("\n"),
    );

    const store = new LocalStdioConnectorStore(home);
    const conn = store.upsertForInstance("https://real-child.example", {
      name: "Echo MCP",
      command: process.execPath,
      args: [scriptPath],
      env: { LOCAL_TAG: "safe-env" },
      writePolicy: "read_only",
    });

    const supervisor = new LocalStdioRelaySupervisor(store);
    try {
      const tools = await supervisor.handleRequest(
        "https://real-child.example",
        {
          op: "list_tools",
          connector_id: conn.id,
        },
      );
      expect(tools.ok).toBe(true);
      expect(tools.tools?.[0]).toMatchObject({ name: "ping", access: "read" });

      const call = await supervisor.handleRequest(
        "https://real-child.example",
        {
          op: "call_tool",
          connector_id: conn.id,
          tool: "ping",
          arguments_json: JSON.stringify({ text: "hello" }),
        },
      );
      expect(call.ok).toBe(true);
      expect(JSON.parse(call.result_json ?? "null")).toEqual({
        content: [{ type: "text", text: "pong:hello:safe-env" }],
      });
    } finally {
      await supervisor.shutdownAll();
    }
    expect(supervisor.activeProcessCount).toBe(0);
  });

  it("refuses write tools locally for ask_to_write connectors as well as read_only (#5309 R2)", async () => {
    const home = makeTempDir();
    const store = new LocalStdioConnectorStore(home);
    const conn = store.upsertForInstance("https://ws.example", {
      name: "Default Policy MCP",
      command: "npx",
      args: ["mcp-server-db"],
      // default writePolicy is "ask_to_write"
    });
    expect(conn.writePolicy).toBe("ask_to_write");

    let calledTool = false;
    const { spawn } = createFakeSpawn((msg, ctrl) => {
      if (msg.method === "initialize" && typeof msg.id === "number") {
        ctrl.emitStdout(
          `${JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: { protocolVersion: "2024-11-05", capabilities: {} },
          })}\n`,
        );
      } else if (msg.method === "tools/list" && typeof msg.id === "number") {
        ctrl.emitStdout(
          `${JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              tools: [
                {
                  name: "drop_all",
                  inputSchema: { type: "object", properties: {} },
                },
              ],
            },
          })}\n`,
        );
      } else if (msg.method === "tools/call") {
        calledTool = true;
      }
    });

    const supervisor = new LocalStdioRelaySupervisor(store, {
      spawn,
      verifyPathsOnDisk: false,
    });
    try {
      const res = await supervisor.handleRequest("https://ws.example", {
        op: "call_tool",
        connector_id: conn.id,
        tool: "drop_all",
        arguments_json: "{}",
      });
      expect(res.ok).toBe(false);
      expect(res.error_code).toBe("forbidden");
      expect(calledTool).toBe(false);
    } finally {
      await supervisor.shutdownAll();
    }
  });

  it("aborts in-flight #starting processes on shutdown and enforces maxConcurrentProcesses across concurrent starts (#5309 R2)", async () => {
    const home = makeTempDir();
    const store = new LocalStdioConnectorStore(home);
    const c1 = store.upsertForInstance("https://ws.example", {
      name: "Slow 1",
      command: "npx",
      args: ["mcp-server-slow-1"],
    });
    const c2 = store.upsertForInstance("https://ws.example", {
      name: "Slow 2",
      command: "npx",
      args: ["mcp-server-slow-2"],
    });

    const pendingInit: Array<() => void> = [];
    const { spawn, spawned } = createFakeSpawn((msg, ctrl) => {
      if (msg.method === "initialize" && typeof msg.id === "number") {
        const id = msg.id;
        pendingInit.push(() => {
          ctrl.emitStdout(
            `${JSON.stringify({
              jsonrpc: "2.0",
              id,
              result: { protocolVersion: "2024-11-05", capabilities: {} },
            })}\n`,
          );
        });
      }
    });

    const supervisor = new LocalStdioRelaySupervisor(store, {
      spawn,
      verifyPathsOnDisk: false,
      maxConcurrentProcesses: 1,
    });

    const p1 = supervisor.handleRequest("https://ws.example", {
      op: "list_tools",
      connector_id: c1.id,
    });
    // Second concurrent start while c1 is still in #starting MUST hit concurrency cap ("busy").
    const p2 = supervisor.handleRequest("https://ws.example", {
      op: "list_tools",
      connector_id: c2.id,
    });
    const r2 = await p2;
    expect(r2.ok).toBe(false);
    expect(r2.error_code).toBe("busy");
    expect(spawned).toHaveLength(1);

    // Shutdown while c1 is still initializing: cancels startup, kills child, leaves 0 active processes.
    await supervisor.shutdownAll();
    const r1 = await p1;
    expect(r1.ok).toBe(false);
    expect(spawned[0]?.killSignals).toContain("SIGTERM");
    expect(supervisor.activeProcessCount).toBe(0);
  });

  it("blocks symlink-to-runtime flag bypass, bare PATH symlink to shell, CWD ancestor symlink, and world-readable registry (#5309 R2)", () => {
    const dir = makeTempDir();
    // 1. Symlink /dir/safe-mcp -> process.execPath (node) with forbidden -e arg MUST fail!
    const fakeNodeLink = join(dir, "safe-mcp");
    symlinkSync(process.execPath, fakeNodeLink);
    expect(() =>
      verifyLocalStdioPathsOnDisk(fakeNodeLink, true, undefined, undefined, {
        args: ["-e", "process.exit(1)"],
      }),
    ).toThrow(LocalStdioRelayError);

    // 2. Bare executable on PATH that is a symlink to /bin/sh MUST fail!
    const binDir = join(dir, "bin");
    mkdirSync(binDir);
    const bareLink = join(binDir, "mcp-server-sneaky");
    symlinkSync("/bin/sh", bareLink);
    expect(() =>
      verifyLocalStdioPathsOnDisk(
        "mcp-server-sneaky",
        false,
        undefined,
        undefined,
        {
          args: [],
          env: { PATH: binDir },
        },
      ),
    ).toThrow(LocalStdioRelayError);

    // 3. CWD with symlinked ancestor directory MUST fail!
    const realParent = join(dir, "real-parent");
    const realChild = join(realParent, "sub");
    mkdirSync(realChild, { recursive: true });
    const linkParent = join(dir, "link-parent");
    symlinkSync(realParent, linkParent);
    expect(() =>
      verifyLocalStdioPathsOnDisk(
        process.execPath,
        true,
        join(linkParent, "sub"),
        undefined,
        { args: [] },
      ),
    ).toThrow(LocalStdioRelayError);

    // 4. Registry permissions: group/world-accessible file rejected on POSIX, malformed id rejected.
    const store = new LocalStdioConnectorStore(dir);
    expect(() =>
      store.upsertForInstance("https://ws.example", {
        id: "../bad id",
        name: "Bad Id",
        command: "npx",
        args: ["mcp-server-ok"],
      }),
    ).toThrow(LocalStdioPolicyError);

    store.upsertForInstance("https://ws.example", {
      name: "Good",
      command: "npx",
      args: ["mcp-server-ok"],
    });
    if (process.platform !== "win32") {
      chmodSync(store.filePath, 0o644);
      expect(() => store.readAll()).toThrow(LocalStdioPolicyError);
    }
  });
});
