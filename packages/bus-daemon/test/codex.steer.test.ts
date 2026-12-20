import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { daemonStatus } from "@oa/bus-ipc";
import { BUS_CAPS } from "@oa/bus-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import { CodexControlWatch } from "../src/transports/codex-control-watch.ts";
import { steerCodex } from "../src/transports/codex-steer.ts";
import { daemonHarness, deliverFrame, stopAll } from "./helpers.ts";

afterEach(stopAll);

it("status names only live Codex writers outside the managed daemon", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-pid-"));
  mkdirSync(join(home, "app-server-daemon"));
  writeFileSync(
    join(home, "app-server-daemon", "daemon.pid"),
    JSON.stringify({ pid: process.pid }),
  );
  const h = await daemonHarness({ codex: { home } });
  for (const [name, pid, live] of [
    ["managed", process.pid, true],
    ["local", process.pid + 1, true],
    ["away", process.pid + 2, false],
    ["invalid", 0, true],
    ["duplicate", process.pid + 3, true],
  ] as const) {
    h.daemon.agents.up({
      ref: name,
      kind: "codex",
      proposedName: name,
      busName: name === "duplicate" ? "local" : name,
      namespace: name === "duplicate" ? "other" : "ns",
      global: false,
      pid,
      cwd: home,
      live,
    });
  }
  const st = await daemonStatus({ path: h.socketPath, timeoutMs: 3000 });
  expect(st?.codex_in_process).toEqual(["local"]);
});

describe.skipIf(process.platform === "win32")(
  "steering and waking through the local Codex control socket (#2956, #3539)",
  () => {
    it.each([
      ["active", "steered"],
      ["missing-pid", "steered"],
      ["stale-pid", "steered"],
      ["invalid-writer", "steered"],
      ["idle", "started"],
      ["unloaded", "started"],
      ["empty-turns", "started"],
      ["steer-finished-race", "started"],
      ["resume-active-race", "steered"],
      ["resume-error", { reason: "rpc_error", step: "resume", code: -32600 }],
      [
        "conflict",
        { reason: "in_process_writer", step: "resume", code: -32600 },
      ],
      ["in-process", { reason: "in_process_writer", step: "writer" }],
      ["start-rejected", { reason: "rpc_error", step: "start", code: -32600 }],
      ["start-disconnect", "uncertain"],
      ["start-lost-reply", "uncertain"],
      ["overload", { reason: "rpc_error", step: "steer", code: -32001 }],
      ["unsafe", { reason: "no_socket", step: "socket" }],
      ["disconnect", "uncertain"],
      ["lost-reply", "uncertain"],
    ] as const)("handles %s", async (mode, expected) => {
      const home = mkdtempSync(join(tmpdir(), "ob-st-"));
      const dir = join(home, "app-server-control");
      mkdirSync(dir, { mode: 0o700 });
      const target = join(home, "target");
      mkdirSync(target, { mode: 0o700 });
      const path = join(target, "s");
      if (mode === "unsafe") chmodSync(home, 0o777);
      symlinkSync(path, join(dir, "app-server-control.sock"));
      const server = createServer();
      const rpc = new WebSocketServer({ server });
      const calls: { method: string; params?: unknown }[] = [];
      let listCount = 0;
      rpc.on("connection", (ws) =>
        ws.on("message", (raw) => {
          const m = JSON.parse(raw.toString());
          calls.push(m);
          const result = (value: unknown) =>
            ws.send(JSON.stringify({ id: m.id, result: value }));
          const error = (code: number, message = "err") =>
            ws.send(JSON.stringify({ id: m.id, error: { code, message } }));
          if (m.method === "initialize") result({});
          if (m.method === "thread/turns/list") {
            listCount++;
            if (mode === "unloaded") return error(-32600, "thread not loaded");
            if (mode === "empty-turns") return result({ data: [] });
            if (mode === "resume-active-race") {
              return result({
                data: [
                  {
                    id: listCount === 1 ? "turn-old" : "turn-B",
                    status: listCount === 1 ? "completed" : "inProgress",
                  },
                ],
              });
            }
            const idle =
              mode === "idle" ||
              mode === "conflict" ||
              mode === "resume-error" ||
              mode === "start-rejected" ||
              mode === "start-disconnect" ||
              mode === "start-lost-reply";
            return result({
              data: [
                { id: "turn-A", status: idle ? "completed" : "inProgress" },
              ],
            });
          }
          if (m.method === "turn/steer") {
            if (mode === "lost-reply") return;
            if (mode === "disconnect") return ws.terminate();
            if (mode === "overload") return error(-32001);
            if (mode === "steer-finished-race") return error(-32600);
            const expectedTurnId = (m.params as { expectedTurnId?: string })
              ?.expectedTurnId;
            return result({ turnId: expectedTurnId ?? "turn-A" });
          }
          if (m.method === "thread/resume") {
            if (mode === "conflict")
              return error(
                -32600,
                "thread-store conflict: thread A already has an active writer",
              );
            if (mode === "resume-error") return error(-32600, "missing");
            return result({
              thread: {
                id: "thread-A",
                status: {
                  type: mode === "resume-active-race" ? "active" : "idle",
                },
              },
            });
          }
          if (m.method === "turn/start") {
            if (mode === "start-lost-reply") return;
            if (mode === "start-disconnect") return ws.terminate();
            if (mode === "start-rejected") return error(-32600);
            return result({
              turn: { id: "turn-new", status: "inProgress" },
            });
          }
        }),
      );
      await new Promise<void>((resolve, reject) =>
        server.once("error", reject).listen(path, resolve),
      );
      try {
        mkdirSync(join(home, "app-server-daemon"));
        if (mode !== "missing-pid") {
          writeFileSync(
            join(home, "app-server-daemon", "daemon.pid"),
            JSON.stringify({
              pid: mode === "stale-pid" ? 2147483647 : process.pid,
            }),
          );
        }
        const result = await steerCodex(home, "thread-A", "[oa-bus] message", {
          writerPid:
            mode === "invalid-writer"
              ? 0
              : mode === "in-process"
                ? process.pid + 1
                : process.pid,
          timeoutMs: mode.endsWith("lost-reply") ? 150 : 2_000,
        });
        expect(result).toEqual(expected);

        const steers = calls.filter((c) => c.method === "turn/steer");
        const resumes = calls.filter((c) => c.method === "thread/resume");
        const starts = calls.filter((c) => c.method === "turn/start");

        if (mode === "unsafe" || mode === "in-process") {
          expect(calls).toEqual([]);
        } else if (expected === "steered" && mode !== "resume-active-race") {
          expect(steers.map((c) => c.params)).toEqual([
            {
              threadId: "thread-A",
              expectedTurnId: "turn-A",
              input: [{ type: "text", text: "[oa-bus] message" }],
            },
          ]);
          expect(resumes).toEqual([]);
          expect(starts).toEqual([]);
        } else if (
          mode === "idle" ||
          mode === "unloaded" ||
          mode === "empty-turns"
        ) {
          expect(steers).toEqual([]);
          expect(resumes.map((c) => c.params)).toEqual([
            { threadId: "thread-A", excludeTurns: true },
          ]);
          expect(starts.map((c) => c.params)).toEqual([
            {
              threadId: "thread-A",
              input: [{ type: "text", text: "[oa-bus] message" }],
            },
          ]);
        } else if (mode === "steer-finished-race") {
          expect(steers).toHaveLength(1);
          expect(resumes).toHaveLength(1);
          expect(starts).toHaveLength(1);
        } else if (mode === "resume-active-race") {
          expect(resumes).toHaveLength(1);
          expect(starts).toEqual([]);
          expect(steers.map((c) => c.params)).toEqual([
            {
              threadId: "thread-A",
              expectedTurnId: "turn-B",
              input: [{ type: "text", text: "[oa-bus] message" }],
            },
          ]);
        }
      } finally {
        rpc.close();
        await new Promise<void>((r) => server.close(() => r()));
      }
    });

    it("CodexControlWatch connects while pending, fires on thread/status/changed and turn/completed, and closes when idle (#3539)", async () => {
      const home = mkdtempSync(join(tmpdir(), "ob-cw-"));
      const dir = join(home, "app-server-control");
      mkdirSync(dir, { mode: 0o700 });
      const target = join(home, "target");
      mkdirSync(target, { mode: 0o700 });
      const path = join(target, "s");
      symlinkSync(path, join(dir, "app-server-control.sock"));
      const server = createServer();
      const rpc = new WebSocketServer({ server });
      let sock: import("ws").WebSocket | undefined;
      let closed = false;
      let initialized = false;
      rpc.on("connection", (ws) => {
        sock = ws;
        ws.on("close", () => {
          closed = true;
        });
        ws.on("message", (raw) => {
          const m = JSON.parse(raw.toString());
          if (m.method === "initialize")
            ws.send(JSON.stringify({ id: m.id, result: {} }));
          if (m.method === "initialized") initialized = true;
        });
      });
      await new Promise<void>((resolve, reject) =>
        server.once("error", reject).listen(path, resolve),
      );
      let pending = false;
      const seen: string[] = [];
      const watch = new CodexControlWatch({
        home,
        hasPending: () => pending,
        onEvent: (tid) => seen.push(tid),
      });
      try {
        // Nothing pending -> does not connect.
        watch.sync();
        expect(sock).toBeUndefined();

        // Pending mail arrives -> connects and initializes.
        pending = true;
        watch.sync();
        await vi.waitFor(() => expect(initialized).toBe(true));

        // Server pushes thread/status/changed and turn/completed -> onEvent fires immediately.
        sock?.send(
          JSON.stringify({
            method: "thread/status/changed",
            params: { threadId: "t-1", status: { type: "idle" } },
          }),
        );
        sock?.send(
          JSON.stringify({
            method: "turn/completed",
            params: {
              threadId: "t-2",
              turn: { id: "u1", status: "completed" },
            },
          }),
        );
        await vi.waitFor(() => expect(seen).toEqual(["t-1", "t-2"]));

        // No more pending mail -> closes socket cleanly.
        pending = false;
        watch.sync();
        await vi.waitFor(() => expect(closed).toBe(true));
      } finally {
        watch.stop();
        rpc.close();
        await new Promise<void>((r) => server.close(() => r()));
      }
    });

    it("daemon acks idle Codex immediately via turn/start and fast-acks steered mail on turn/completed (#3539)", async () => {
      const THREAD = "019a0000-0000-7000-8000-000000000099";
      const home = mkdtempSync(join(tmpdir(), "ob-e2e-"));
      const dir = join(home, "app-server-control");
      mkdirSync(dir, { mode: 0o700 });
      const target = join(home, "target");
      mkdirSync(target, { mode: 0o700 });
      const sockPath = join(target, "s");
      symlinkSync(sockPath, join(dir, "app-server-control.sock"));
      const day = join(home, "sessions", "2026", "11", "30");
      mkdirSync(day, { recursive: true });
      const rollout = join(day, `rollout-2026-11-30T00-00-00-${THREAD}.jsonl`);
      writeFileSync(
        rollout,
        `${JSON.stringify({ type: "session_meta", payload: { id: THREAD, cwd: home } })}\n`,
      );

      let threadState: "idle" | "busy" = "idle";
      let watcherSock: import("ws").WebSocket | undefined;
      let steeredText = "";
      const server = createServer();
      const rpc = new WebSocketServer({ server });
      rpc.on("connection", (ws) =>
        ws.on("message", (raw) => {
          const m = JSON.parse(raw.toString());
          const result = (value: unknown) =>
            ws.send(JSON.stringify({ id: m.id, result: value }));
          if (m.method === "initialize") {
            if (m.params?.clientInfo?.name === "oa-bus-watch") watcherSock = ws;
            return result({});
          }
          if (m.method === "thread/turns/list") {
            return result({
              data: [
                {
                  id: "turn-1",
                  status: threadState === "busy" ? "inProgress" : "completed",
                },
              ],
            });
          }
          if (m.method === "thread/resume") {
            return result({
              thread: { id: THREAD, status: { type: "idle" } },
            });
          }
          if (m.method === "turn/start") {
            return result({ turn: { id: "turn-2", status: "inProgress" } });
          }
          if (m.method === "turn/steer") {
            steeredText = String(m.params?.input?.[0]?.text ?? "");
            return result({ turnId: "turn-1" });
          }
        }),
      );
      await new Promise<void>((resolve, reject) =>
        server.once("error", reject).listen(sockPath, resolve),
      );
      const takenFile = join(mkdtempSync(join(tmpdir(), "ob-tf-")), "p.json");
      const h = await daemonHarness({
        claude: { syncMs: 60_000 }, // long sync interval proves event-driven fast ack
        codex: {
          home,
          takenFile,
          resolveBin: () => undefined, // no CLI binary needed when socket works!
          wakes: async () => true,
        } as never,
      });
      try {
        h.toDaemon({
          id: "h0",
          type: "hello_ok",
          machine_id: "mmmmmmmmmmmmmmmm",
          machine_label: "laptop",
          server_version: "0.0.0",
          caps: [BUS_CAPS.ackConfirm],
        });
        h.daemon.agents.up({
          ref: THREAD,
          kind: "codex",
          proposedName: "cx",
          busName: "cx",
          namespace: "ns",
          global: false,
          instance: "main",
          pid: process.pid,
          cwd: home,
          live: true,
        });

        // 1. Idle thread: thread/resume + turn/start -> immediate ack (no syncNow needed).
        const ID1 = "mmmmmmmmmmmmmm11";
        h.toDaemon(deliverFrame(ID1, THREAD));
        await vi.waitFor(() =>
          expect(h.of("ack").some((f) => f.msg_id === ID1)).toBe(true),
        );
        const ack1 = h.of("ack").find((f) => f.msg_id === ID1);
        h.toDaemon({ id: ack1?.id, type: "acked", msg_id: ID1 });
        await vi.waitFor(() => {
          const rec = JSON.parse(readFileSync(takenFile, "utf8"))[ID1];
          expect(rec?.confirmed).toBe(true);
        });

        // 2. Busy thread: turn/steer accepted -> no immediate ack; watcher receives turn/completed -> immediate ack!
        threadState = "busy";
        const ID2 = "mmmmmmmmmmmmmm22";
        h.toDaemon(deliverFrame(ID2, THREAD));
        await vi.waitFor(() => expect(steeredText).toContain(`msg_id ${ID2}`));
        await vi.waitFor(() => expect(watcherSock).toBeDefined());
        expect(h.of("ack").some((f) => f.msg_id === ID2)).toBe(false);

        // Codex appends the steered user item to rollout and emits turn/completed on socket.
        writeFileSync(
          rollout,
          `${readFileSync(rollout, "utf8")}${JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: steeredText } })}\n`,
        );
        watcherSock?.send(
          JSON.stringify({
            method: "turn/completed",
            params: {
              threadId: THREAD,
              turn: { id: "turn-1", status: "completed" },
            },
          }),
        );
        // Ack arrives immediately via CodexControlWatch despite 60s syncMs!
        await vi.waitFor(() =>
          expect(h.of("ack").some((f) => f.msg_id === ID2)).toBe(true),
        );
      } finally {
        await stopAll();
        rpc.close();
        await new Promise<void>((r) => server.close(() => r()));
      }
    });
  },
);
