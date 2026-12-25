// #5309: bus-daemon local stdio MCP relay frame tests (0 sleeps).
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { LocalStdioConnectorStore, type SpawnLocalStdioFn } from "@oa/bus-ipc";
import { BUS_CAPS } from "@oa/bus-protocol";
import { afterEach, describe, expect, it } from "vitest";
import { HUB_EXTRA_CAPS } from "../src/hub.ts";
import { daemonHarness, stopAll } from "./helpers.ts";

const tempDirs: string[] = [];
const busHomeWas = process.env.OA_BUS_HOME;

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "oa-daemon-stdio-5309-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await stopAll();
  if (busHomeWas === undefined) delete process.env.OA_BUS_HOME;
  else process.env.OA_BUS_HOME = busHomeWas;
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function createMockMcpSpawn() {
  const kills: string[] = [];
  const spawn: SpawnLocalStdioFn = () => {
    const ee = new EventEmitter();
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const child = Object.assign(ee, {
      stdin,
      stdout,
      stderr,
      pid: 22222,
      kill: (sig?: NodeJS.Signals | number) => {
        kills.push(String(sig ?? "SIGTERM"));
        queueMicrotask(() => {
          ee.emit("exit", 0, null);
          ee.emit("close", 0, null);
        });
        return true;
      },
    }) as unknown as ChildProcess;

    let buf = "";
    stdin.on("data", (chunk: Buffer | string) => {
      buf += chunk.toString();
      for (;;) {
        const nl = buf.indexOf("\n");
        if (nl === -1) break;
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line) as {
          id?: number;
          method?: string;
          params?: { name?: string; arguments?: Record<string, unknown> };
        };
        if (msg.method === "initialize" && typeof msg.id === "number") {
          stdout.write(
            `${JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: { protocolVersion: "2024-11-05", capabilities: {} },
            })}\n`,
          );
        } else if (msg.method === "tools/list" && typeof msg.id === "number") {
          stdout.write(
            `${JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                tools: [
                  {
                    name: "query",
                    description: "Read-only query",
                    inputSchema: { type: "object", properties: {} },
                    annotations: { readOnlyHint: true },
                  },
                ],
              },
            })}\n`,
          );
        } else if (msg.method === "tools/call" && typeof msg.id === "number") {
          stdout.write(
            `${JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                content: [
                  {
                    type: "text",
                    text: `ran:${msg.params?.name}:${JSON.stringify(msg.params?.arguments ?? {})}`,
                  },
                ],
              },
            })}\n`,
          );
        }
      }
    });
    return child;
  };
  return { spawn, kills };
}

const helloOk = (caps: string[]) => ({
  id: "w",
  type: "hello_ok",
  machine_id: "1".repeat(16),
  machine_label: "laptop",
  server_version: "1.2.0",
  caps,
});

describe("bus-daemon local stdio MCP relay (#5309)", () => {
  it("advertises BUS_CAPS.localStdioMcp in HUB_EXTRA_CAPS", () => {
    expect(HUB_EXTRA_CAPS).toContain(BUS_CAPS.localStdioMcp);
  });

  it("ignores local_stdio_request without cap, scopes strictly to lane hub origin, and tears down children on stop", async () => {
    const relayHome = makeTempDir();
    const store = new LocalStdioConnectorStore(relayHome, {
      allowDevHttp: true,
    });
    const { spawn, kills } = createMockMcpSpawn();
    const h = await daemonHarness({
      localStdioRelay: {
        home: relayHome,
        allowDevHttp: true,
        spawn,
        verifyPathsOnDisk: false,
      },
    });

    // Seed one connector for this lane's exact hub origin and one for a DIFFERENT workspace.
    const { port } = h.wss.address() as { port: number };
    const hubOrigin = `http://127.0.0.1:${port}`;
    const mine = store.upsertForInstance(hubOrigin, {
      name: "Workspace SQLite",
      command: "uvx",
      args: ["mcp-server-sqlite"],
      writePolicy: "read_only",
    });
    const other = store.upsertForInstance("https://other-workspace.example", {
      name: "Other Workspace DB",
      command: "uvx",
      args: ["mcp-server-sqlite"],
    });

    // Without capability negotiated, local_stdio_request is silently ignored.
    h.toDaemon(helloOk([BUS_CAPS.ids]));
    h.toDaemon({
      id: "ignored-1",
      type: "local_stdio_request",
      op: "list_connectors",
    });

    // Negotiate local_stdio_mcp cap.
    h.toDaemon(helloOk([BUS_CAPS.ids, BUS_CAPS.localStdioMcp]));
    h.toDaemon({
      id: "req-list",
      type: "local_stdio_request",
      op: "list_connectors",
    });
    const listResp = await h.next("local_stdio_response");
    expect(listResp).toMatchObject({
      re: "req-list",
      ok: true,
      connectors: [
        {
          id: mine.id,
          slug: mine.slug,
          name: "Workspace SQLite",
          write_policy: "read_only",
          status: "ready",
        },
      ],
    });
    expect(h.of("local_stdio_response")).toHaveLength(1);

    // Cross-workspace connector id is refused as not_found.
    h.toDaemon({
      id: "req-cross",
      type: "local_stdio_request",
      op: "list_tools",
      connector_id: other.id,
    });
    const crossResp = await h.next("local_stdio_response", 2);
    expect(crossResp).toMatchObject({
      re: "req-cross",
      ok: false,
      error_code: "not_found",
    });

    // Calling a read tool on this workspace's connector succeeds.
    h.toDaemon({
      id: "req-call",
      type: "local_stdio_request",
      op: "call_tool",
      connector_id: mine.id,
      tool: "query",
      arguments_json: JSON.stringify({ sql: "select 1" }),
    });
    const callResp = await h.next("local_stdio_response", 3);
    expect(callResp).toMatchObject({ re: "req-call", ok: true });
    expect(JSON.parse(callResp.result_json ?? "null")).toEqual({
      content: [{ type: "text", text: 'ran:query:{"sql":"select 1"}' }],
    });

    // Stopping daemon tears down all spawned stdio children cleanly.
    await stopAll();
    expect(kills).toContain("SIGTERM");
  });
});
