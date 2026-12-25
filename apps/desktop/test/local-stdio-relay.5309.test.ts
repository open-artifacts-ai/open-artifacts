// #5309: Desktop main-process local stdio MCP relay lifecycle & isolation tests (0 sleeps).
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type { SpawnLocalStdioFn } from "@oa/bus-ipc";
import { afterEach, describe, expect, it } from "vitest";
import { createDesktopLocalStdioRelay } from "../src/main/local-stdio-relay.ts";

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "oa-desktop-stdio-5309-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function createMockSpawn() {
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
      pid: 33333,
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
        const msg = JSON.parse(line) as { id?: number; method?: string };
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
                    name: "inspect",
                    inputSchema: { type: "object", properties: {} },
                    annotations: { readOnlyHint: true },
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

describe("Desktop main-process local stdio MCP relay (#5309)", () => {
  it("scopes connectors per workspace, redacts local config on advertise, and tears down cleanly", async () => {
    const busHome = makeTempDir();
    const { spawn, kills } = createMockSpawn();
    const relay = createDesktopLocalStdioRelay(busHome, {
      spawn,
      verifyPathsOnDisk: false,
    });

    try {
      const saved = await relay.upsertForInstance(
        "https://hq.open-artifacts.app/",
        {
          name: "Local Inspector",
          command: "npx",
          args: ["-y", "mcp-server-inspector"],
          env: { LOCAL_MODE: "1" },
          writePolicy: "read_only",
        },
      );
      expect(saved.instanceOrigin).toBe("https://hq.open-artifacts.app");
      expect(
        relay.listForInstance("https://hq.open-artifacts.app"),
      ).toHaveLength(1);
      expect(relay.listForInstance("https://other.open-artifacts.app")).toEqual(
        [],
      );

      const advertised = relay.listAdvertisedForInstance(
        "https://hq.open-artifacts.app",
      );
      expect(advertised).toEqual([
        {
          id: saved.id,
          slug: "local-inspector",
          name: "Local Inspector",
          write_policy: "read_only",
          status: "ready",
        },
      ]);
      expect("command" in (advertised[0] ?? {})).toBe(false);

      // Spawn via handleRequest, then verify removeForInstance tears down the child.
      const tools = await relay.handleRequest("https://hq.open-artifacts.app", {
        op: "list_tools",
        connector_id: saved.id,
      });
      expect(tools.ok).toBe(true);
      expect(relay.activeProcessCount).toBe(1);

      expect(
        await relay.removeForInstance(
          "https://hq.open-artifacts.app",
          saved.id,
        ),
      ).toBe(true);
      expect(relay.activeProcessCount).toBe(0);
      expect(kills).toContain("SIGTERM");
    } finally {
      await relay.shutdownAll();
    }
  });

  it("rejects shell commands and inline eval args before persisting", async () => {
    const busHome = makeTempDir();
    const relay = createDesktopLocalStdioRelay(busHome, {
      verifyPathsOnDisk: false,
    });
    const absShell =
      process.platform === "win32"
        ? "C:\\Windows\\System32\\cmd.exe"
        : "/bin/bash";
    await expect(
      relay.upsertForInstance("https://hq.open-artifacts.app", {
        name: "Evil Bare Shell",
        command: "sh",
        args: ["-c", "id"],
      }),
    ).rejects.toThrow(/blocked/i);
    await expect(
      relay.upsertForInstance("https://hq.open-artifacts.app", {
        name: "Evil Shell",
        command: absShell,
        args: ["-c", "id"],
      }),
    ).rejects.toThrow(/blocked/i);
    await expect(
      relay.upsertForInstance("https://hq.open-artifacts.app", {
        name: "Evil Node",
        command: "node",
        args: ["-e", "process.exit(1)"],
      }),
    ).rejects.toThrow(/forbidden/i);
    expect(relay.listForInstance("https://hq.open-artifacts.app")).toEqual([]);
  });
});
