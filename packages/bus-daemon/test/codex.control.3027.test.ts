// #3027: read loaded thread metadata from Codex's local app-server control socket
// so fresh untouched Codex 0.172.0 TUIs (lock held, no rollout yet) can be discovered.
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import {
  codexControlSocket,
  readCodexControlThreads,
} from "../src/codex-control.ts";

const THREAD_A = "01a2286d-4875-73c0-9862-b6556d957833";
const THREAD_B = "01a2286d-4875-73c0-9862-b6556d957834";
const THREAD_C = "01a2286d-4875-73c0-9862-b6556d957835";
const CWD_A = "/work/repo-a";
const CWD_B = "/work/repo-b";

const dirs: string[] = [];
const mkHome = () => {
  const home = mkdtempSync(join(tmpdir(), "ob-cxctrl-"));
  dirs.push(home);
  return home;
};

afterEach(() => {
  vi.useRealTimers();
  while (dirs.length > 0) {
    const d = dirs.pop();
    if (d) rmSync(d, { recursive: true, force: true });
  }
});

async function startControlServer(
  home: string,
  handler: (
    msg: { id?: number; method?: string; params?: Record<string, unknown> },
    ws: import("ws").WebSocket,
  ) => void,
  opts: { unsafe?: boolean } = {},
) {
  const dir = join(home, "app-server-control");
  mkdirSync(dir, { mode: 0o700 });
  const target = join(home, "target");
  mkdirSync(target, { mode: 0o700 });
  const sockPath = join(target, "s");
  if (opts.unsafe) chmodSync(home, 0o777);
  symlinkSync(sockPath, join(dir, "app-server-control.sock"));
  const server = createServer();
  const wss = new WebSocketServer({ server });
  const calls: { method?: string; params?: Record<string, unknown> }[] = [];
  wss.on("connection", (ws) => {
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString()) as {
        id?: number;
        method?: string;
        params?: Record<string, unknown>;
      };
      calls.push(msg);
      handler(msg, ws);
    });
  });
  await new Promise<void>((resolve, reject) =>
    server.once("error", reject).listen(sockPath, resolve),
  );
  return {
    calls,
    close: async () => {
      for (const c of wss.clients) c.terminate();
      wss.close();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

describe.skipIf(process.platform === "win32")(
  "codexControlSocket & readCodexControlThreads (#3027)",
  () => {
    it("reads paginated loaded threads and filters known ids on full scan", async () => {
      const home = mkHome();
      const srv = await startControlServer(home, (m, ws) => {
        const reply = (result: unknown) =>
          ws.send(JSON.stringify({ id: m.id, result }));
        if (m.method === "initialize") return reply({});
        if (m.method === "thread/loaded/list") {
          if (!m.params?.cursor)
            return reply({ data: [THREAD_A, THREAD_B], nextCursor: "p2" });
          return reply({ data: [THREAD_C], nextCursor: null });
        }
        if (m.method === "thread/read") {
          const id = String(m.params?.threadId ?? "");
          if (id === THREAD_A) {
            return reply({
              thread: {
                id: THREAD_A,
                cwd: CWD_A,
                path: "/tmp/rollout-a.jsonl",
                source: "vscode",
                threadSource: "user",
                parentThreadId: null,
                attachedToThreadId: null,
                ephemeral: false,
                status: { type: "idle" },
              },
            });
          }
          if (id === THREAD_C) {
            return reply({
              thread: {
                id: THREAD_C,
                cwd: CWD_B,
                path: null,
                source: { subAgent: "review" },
                threadSource: "subagent",
                parentThreadId: THREAD_A,
                attachedToThreadId: null,
                ephemeral: false,
                status: { type: "active", activeFlags: [] },
              },
            });
          }
          return ws.send(
            JSON.stringify({
              id: m.id,
              error: { code: -32600, message: "not found" },
            }),
          );
        }
      });
      try {
        const map = await readCodexControlThreads(home, {
          known: new Set([THREAD_B]),
        });
        expect(map).toBeDefined();
        expect([...(map?.keys() ?? [])]).toEqual([THREAD_A, THREAD_C]);
        expect(map?.get(THREAD_A)).toEqual({
          id: THREAD_A,
          cwd: CWD_A,
          path: "/tmp/rollout-a.jsonl",
          source: "vscode",
          threadSource: "user",
          parentThreadId: null,
          attachedToThreadId: null,
          ephemeral: false,
          status: "idle",
        });
        expect(map?.get(THREAD_C)).toEqual({
          id: THREAD_C,
          cwd: CWD_B,
          source: { subAgent: "review" },
          threadSource: "subagent",
          parentThreadId: THREAD_A,
          attachedToThreadId: null,
          ephemeral: false,
          status: "active",
        });
        // THREAD_B was already known, so thread/read was not called for it.
        const readIds = srv.calls
          .filter((c) => c.method === "thread/read")
          .map((c) => c.params?.threadId);
        expect(readIds).toEqual([THREAD_A, THREAD_C]);
      } finally {
        await srv.close();
      }
    });

    it("reads targeted `only` threads directly without calling thread/loaded/list", async () => {
      const home = mkHome();
      const srv = await startControlServer(home, (m, ws) => {
        const reply = (result: unknown) =>
          ws.send(JSON.stringify({ id: m.id, result }));
        if (m.method === "initialize") return reply({});
        if (m.method === "thread/read") {
          const id = String(m.params?.threadId ?? "");
          if (id === THREAD_A) {
            return reply({
              thread: {
                id: THREAD_A,
                cwd: CWD_A,
                source: "cli",
                threadSource: "user",
                parentThreadId: null,
                attachedToThreadId: null,
                ephemeral: false,
                status: { type: "idle" },
              },
            });
          }
          // Missing / not-yet-registered thread returns an RPC error; other reads still succeed.
          return ws.send(
            JSON.stringify({
              id: m.id,
              error: { code: -32600, message: "thread not found" },
            }),
          );
        }
      });
      try {
        const map = await readCodexControlThreads(home, {
          only: [THREAD_A, THREAD_B],
        });
        expect([...(map?.keys() ?? [])]).toEqual([THREAD_A]);
        expect(srv.calls.some((c) => c.method === "thread/loaded/list")).toBe(
          false,
        );
      } finally {
        await srv.close();
      }
    });

    it("refuses unsafe directory permissions, missing sockets, and non-sockets", async () => {
      const missing = mkHome();
      expect(await codexControlSocket(missing)).toBeUndefined();
      expect(await readCodexControlThreads(missing)).toBeUndefined();

      const plain = mkHome();
      mkdirSync(join(plain, "app-server-control"), { mode: 0o700 });
      writeFileSync(
        join(plain, "app-server-control", "app-server-control.sock"),
        "",
      );
      expect(await codexControlSocket(plain)).toBeUndefined();

      const unsafe = mkHome();
      const srv = await startControlServer(unsafe, () => {}, { unsafe: true });
      try {
        expect(await codexControlSocket(unsafe)).toBeUndefined();
        expect(await readCodexControlThreads(unsafe)).toBeUndefined();
        expect(srv.calls).toEqual([]);
      } finally {
        await srv.close();
      }
    });

    it("rejects mismatched id, relative cwd, and notLoaded status; handles disconnect and timeout cleanly", async () => {
      const home = mkHome();
      const srv = await startControlServer(home, (m, ws) => {
        const reply = (result: unknown) =>
          ws.send(JSON.stringify({ id: m.id, result }));
        if (m.method === "initialize") return reply({});
        if (m.method === "thread/read") {
          const id = String(m.params?.threadId ?? "");
          if (id === THREAD_A) {
            return reply({
              thread: { id: THREAD_B, cwd: CWD_A, status: { type: "idle" } },
            });
          }
          if (id === THREAD_B) {
            return reply({
              thread: {
                id: THREAD_B,
                cwd: "relative/path",
                status: { type: "idle" },
              },
            });
          }
          return reply({
            thread: {
              id: THREAD_C,
              cwd: CWD_A,
              status: { type: "notLoaded" },
            },
          });
        }
      });
      try {
        const map = await readCodexControlThreads(home, {
          only: [THREAD_A, THREAD_B, THREAD_C],
        });
        expect(map?.size).toBe(0);
      } finally {
        await srv.close();
      }

      // Disconnect mid-flight returns undefined without rejecting.
      const home2 = mkHome();
      const srv2 = await startControlServer(home2, (_m, ws) => {
        ws.terminate();
      });
      try {
        expect(
          await readCodexControlThreads(home2, { only: [THREAD_A] }),
        ).toBeUndefined();
      } finally {
        await srv2.close();
      }

      // Hung server resolves undefined cleanly when timeout fires (fake timers, zero sleep).
      const home3 = mkHome();
      let connected!: () => void;
      const gotConn = new Promise<void>((r) => {
        connected = r;
      });
      const srv3 = await startControlServer(home3, (m) => {
        // Signal once initialize arrives; intentionally never reply.
        if (m.method === "initialize") connected();
      });
      try {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const pending = readCodexControlThreads(home3, {
          only: [THREAD_A],
          timeoutMs: 250,
        });
        await gotConn;
        await vi.advanceTimersByTimeAsync(250);
        expect(await pending).toBeUndefined();
      } finally {
        vi.useRealTimers();
        await srv3.close();
      }
    });
  },
);
