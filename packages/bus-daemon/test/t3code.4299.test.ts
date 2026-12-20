// #4299: T3 Code project-root threads, the claude-code twin, title sync,
// token ceilings and the runtime_mode_escalation_denied refusal.
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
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
import { BUS_CAPS } from "@oa/bus-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  attestT3Code,
  runsUnderT3Code,
  T3CODE_REFUSALS,
  t3codeRefusalKey,
} from "../src/attest.ts";
import {
  extractT3CodeThreadInfo,
  inspectT3CodeToken,
  inspectT3CodeTokenCeiling,
  resolveT3CodeThreadWorkspace,
  t3codeModeAboveCeiling,
  t3codeTokenAccess,
  writeT3CodeToken,
} from "../src/liveness/t3code.ts";
import { closeAll, daemonHarness, eventCounter, stopAll } from "./helpers.ts";

const cleanup: (() => Promise<void> | void)[] = [];
const SIG = Buffer.alloc(32, 0x5a).toString("base64url");
const SERVER_INFO = { name: "t3code-test", version: "0.1.0" };
const T3_PID = 7777;
const PROVIDER_PID = 4100;
const MCP_PID = 4101;

afterEach(async () => {
  vi.useRealTimers();
  while (cleanup.length > 0) await cleanup.pop()?.();
  await stopAll();
  await closeAll();
});

function tmp(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const sessionToken = (claims: Record<string, unknown>) =>
  `${Buffer.from(
    JSON.stringify({
      v: 1,
      kind: "session",
      sid: "s1",
      sub: "mcp-client",
      ...claims,
    }),
  ).toString("base64url")}.${SIG}`;

type Thread = Record<string, unknown>;
type MockState = {
  threads: Map<string, Thread>;
  /** Pages of `t3_project_list`; page n is served for `cursor: n` (none: 0). */
  projectPages: Record<string, unknown>[][];
  sendError?: string;
  calls: string[];
};

/** A loopback T3 Code MCP server answering the tools the bus calls. */
async function mockT3(token: string, state: MockState) {
  const reply = (res: ServerResponse, id: unknown, result: unknown) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
  };
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      if (req.headers.authorization !== `Bearer ${token}`) {
        res.writeHead(401);
        res.end();
        return;
      }
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        id?: unknown;
        method?: string;
        params?: { name?: string; arguments?: Record<string, unknown> };
      };
      if (body.method === "initialize") {
        reply(res, body.id, {
          protocolVersion: "2025-06-18",
          capabilities: {},
          serverInfo: SERVER_INFO,
        });
        return;
      }
      if (body.method === "notifications/initialized") {
        res.writeHead(202);
        res.end();
        return;
      }
      const name = body.params?.name ?? "";
      const args = body.params?.arguments ?? {};
      state.calls.push(name);
      if (name === "t3_thread_read") {
        const t = state.threads.get(String(args.threadId));
        if (!t) {
          reply(res, body.id, {
            isError: true,
            content: [{ type: "text", text: "Thread not found" }],
          });
          return;
        }
        // T3's real shape: { thread: OrchestratorMcpThreadDetail, items, ... }
        reply(res, body.id, {
          structuredContent: { thread: t, items: [], hasMore: false },
        });
        return;
      }
      if (name === "t3_project_list") {
        const page = typeof args.cursor === "number" ? args.cursor : 0;
        const projects = state.projectPages[page] ?? [];
        const nextCursor =
          page + 1 < state.projectPages.length ? page + 1 : null;
        reply(res, body.id, { structuredContent: { projects, nextCursor } });
        return;
      }
      if (name === "t3_thread_send") {
        if (state.sendError) {
          reply(res, body.id, {
            isError: true,
            content: [
              {
                type: "text",
                text: JSON.stringify({ code: state.sendError, message: "no" }),
              },
            ],
          });
          return;
        }
        reply(res, body.id, { structuredContent: { delivery: "started" } });
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  cleanup.push(() => new Promise<void>((r) => server.close(() => r())));
  return { origin: `http://127.0.0.1:${port}`, port };
}

/** A T3 home, bus home, running server and token, with a project-root thread in `projectDir`. */
async function t3World(opts: { threadTitle?: string } = {}) {
  const t3Home = tmp("oa-4299-t3-");
  const busHome = tmp("oa-4299-bus-");
  const projectDir = tmp("oa-4299-proj-");
  // The MCP child process inherits ~/.claude, not the project.
  const dotClaude = tmp("oa-4299-dotclaude-");
  const token = "t3_tok_4299";
  const state: MockState = {
    threads: new Map([
      [
        "thr-root",
        {
          threadId: "thr-root",
          projectId: "proj-oa",
          title: opts.threadTitle ?? "Message Bus Connection Check",
          worktreePath: null,
          runtimeMode: "full-access",
          status: "idle",
        },
      ],
    ]),
    projectPages: [
      [
        {
          id: "proj-other",
          title: "Other",
          workspaceRoot: tmp("oa-4299-other-"),
        },
        { id: "proj-oa", title: "open-artifacts", workspaceRoot: projectDir },
      ],
    ],
    calls: [],
  };
  const srv = await mockT3(token, state);
  writeT3CodeToken(busHome, {
    token,
    origin: srv.origin,
    t3Home,
    source: "oauth",
  });
  mkdirSync(join(t3Home, "userdata"), { recursive: true });
  writeFileSync(
    join(t3Home, "userdata", "server-runtime.json"),
    JSON.stringify({
      version: 1,
      pid: T3_PID,
      port: srv.port,
      origin: srv.origin,
      startedAt: "2026-12-08T21:00:00Z",
    }),
    { mode: 0o600 },
  );
  const cwdOf = (pid: number) =>
    pid === PROVIDER_PID ? projectDir : pid === MCP_PID ? dotClaude : null;
  const attestDeps = {
    t3codeHome: t3Home,
    t3codeBusHome: busHome,
    isRunning: (p: number) => p === T3_PID,
    t3codeIsListeningOnPort: (p: number, pt: number) =>
      p === T3_PID && pt === srv.port,
    t3codeProcStart: () => "Tue Dec  8 21:00:00 2026",
    t3codeProcUid: () => process.getuid?.() ?? 1000,
    ancestors: (p: number) =>
      p === MCP_PID ? [MCP_PID, PROVIDER_PID, T3_PID, 1] : [p, 1],
    t3codeProcEnv: (p: number) =>
      p === MCP_PID ? { T3CODE_THREAD_ID: "thr-root" } : null,
    t3codeProcCwd: cwdOf,
  };
  const hello = (threadId = "thr-root") =>
    // biome-ignore lint/style/noNonNullAssertion: a valid id always builds a hello
    t3codeHello({
      threadId,
      pid: MCP_PID,
      cwd: dotClaude,
      provider: "claude-code",
    })!;
  return {
    t3Home,
    busHome,
    projectDir,
    dotClaude,
    srv,
    state,
    attestDeps,
    hello,
    token,
  };
}

describe("#4299 project-root T3 Code threads", () => {
  it("reads projectId/titleRenamed/runtimeMode from T3's { thread } shape", () => {
    expect(
      extractT3CodeThreadInfo({
        thread: {
          threadId: "thr-1",
          projectId: "proj-1",
          title: "T",
          worktreePath: null,
          titleRenamed: true,
          runtimeMode: "auto",
        },
      }),
    ).toEqual({
      threadId: "thr-1",
      projectId: "proj-1",
      title: "T",
      titleRenamed: true,
      runtimeMode: "auto",
    });
  });

  it("attests a project-root thread whose MCP process runs in ~/.claude under the project's workspaceRoot", async () => {
    const w = await t3World();
    expect(await attestT3Code(w.hello(), w.attestDeps)).toEqual({
      ok: true,
      pid: T3_PID,
      cwd: w.projectDir,
      title: "Message Bus Connection Check",
    });
    expect(w.state.calls).toEqual(["t3_thread_read", "t3_project_list"]);
  });

  it("fails closed when no process between the caller and T3 is in the workspace", async () => {
    const w = await t3World();
    const r = await attestT3Code(w.hello(), {
      ...w.attestDeps,
      t3codeProcCwd: (p: number) => (p === T3_PID ? w.projectDir : w.dotClaude),
    });
    expect(r).toEqual({
      ok: false,
      reason: T3CODE_REFUSALS.t3code_proc_cwd_mismatch,
    });
    // Unreadable cwds are no proof either.
    expect(
      await attestT3Code(w.hello(), {
        ...w.attestDeps,
        t3codeProcCwd: () => null,
      }),
    ).toEqual({ ok: false, reason: T3CODE_REFUSALS.t3code_proc_cwd_mismatch });
  });

  it("fails closed when the workspace cannot be resolved, never trusting hello.cwd", async () => {
    const w = await t3World();
    w.state.threads.set("thr-noproj", {
      threadId: "thr-noproj",
      title: "x",
      worktreePath: null,
    });
    w.state.threads.set("thr-lost", {
      threadId: "thr-lost",
      projectId: "proj-gone",
      title: "x",
      worktreePath: null,
    });
    for (const id of ["thr-noproj", "thr-lost"]) {
      const r = await attestT3Code(w.hello(id), {
        ...w.attestDeps,
        t3codeProcEnv: () => ({ T3CODE_THREAD_ID: id }),
      });
      expect(r).toEqual({
        ok: false,
        reason: T3CODE_REFUSALS.t3code_no_workspace,
      });
    }
    expect(t3codeRefusalKey(T3CODE_REFUSALS.t3code_windows_listener)).toBe(
      "t3code_windows_listener",
    );
    expect(t3codeRefusalKey(T3CODE_REFUSALS.t3code_no_workspace)).toBe(
      "t3code_no_workspace",
    );
  });

  it("pages t3_project_list to find the thread's project", async () => {
    const w = await t3World();
    const later = tmp("oa-4299-later-");
    w.state.projectPages = [
      [{ id: "proj-a", title: "A", workspaceRoot: tmp("oa-4299-a-") }],
      [{ id: "proj-oa", title: "OA", workspaceRoot: later }],
    ];
    const r = await resolveT3CodeThreadWorkspace({
      runtime: { origin: w.srv.origin, port: w.srv.port },
      token: w.token,
      thread: { threadId: "thr-root", projectId: "proj-oa" },
    });
    expect(r).toEqual({ ok: true, cwd: later, source: "project" });
  });

  it("skips the runtime probe while no T3 agents are live", async () => {
    const w = await t3World();
    const isRunning = vi.fn(() => true);
    const h = await daemonHarness({
      t3code: { t3codeHome: w.t3Home, busHome: w.busHome, isRunning },
    });
    h.daemon.syncNow();
    expect(isRunning).not.toHaveBeenCalled();
  });

  it("registers the thread under the project's namespace, not ~/.claude's", async () => {
    const w = await t3World();
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const h = await daemonHarness({
      resolveNamespace: (cwd) =>
        cwd === w.projectDir
          ? {
              namespace: "github.com/acme/open-artifacts",
              global: false,
              source: "git",
            }
          : { namespace: "claude", global: false, source: "cwd" },
      t3code: {
        t3codeHome: w.t3Home,
        busHome: w.busHome,
        isRunning: (p) => p === T3_PID,
        isListeningOnPort: (p, pt) => p === T3_PID && pt === w.srv.port,
        procStart: () => "Tue Dec  8 21:00:00 2026",
        procUid: () => process.getuid?.() ?? 1000,
      },
      attest: (hello) => attestT3Code(hello, w.attestDeps),
    });
    const client = await connectDaemon({
      path: h.socketPath,
      hello: w.hello(),
    });
    cleanup.push(() => client.close());
    expect(await h.next("agent_up")).toMatchObject({
      agent_ref: "t3code:thr-root",
      kind: "t3code",
      namespace: "github.com/acme/open-artifacts",
      proposed_name: "Message Bus Connection Check",
    });
    expect(h.daemon.agents.byRef("t3code:thr-root")?.cwd).toBe(w.projectDir);
  });
});

describe("#4299 T3 Code rename sync and escalation refusal", () => {
  const helloOk = {
    id: "w",
    type: "hello_ok",
    machine_id: "1".repeat(16),
    machine_label: "laptop",
    server_version: "1",
    caps: [BUS_CAPS.ids, BUS_CAPS.mailbox, BUS_CAPS.nameChosen],
  };

  async function start(w: Awaited<ReturnType<typeof t3World>>) {
    const polled = eventCounter();
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const h = await daemonHarness({
      t3code: {
        t3codeHome: w.t3Home,
        busHome: w.busHome,
        isRunning: (p) => p === T3_PID,
        isListeningOnPort: (p, pt) => p === T3_PID && pt === w.srv.port,
        procStart: () => "Tue Dec  8 21:00:00 2026",
        procUid: () => process.getuid?.() ?? 1000,
        titlePollMs: 0,
        onTitlePolled: () => polled.hook(),
      },
      attest: (hello) => attestT3Code(hello, w.attestDeps),
    });
    h.toDaemon(helloOk);
    await h.quiet();
    const client = await connectDaemon({
      path: h.socketPath,
      hello: w.hello(),
    });
    cleanup.push(() => client.close());
    await h.next("agent_up");
    return { h, polled };
  }

  it("renames the t3code agent when T3 renames the thread, chosen when titleRenamed", async () => {
    const w = await t3World();
    const { h, polled } = await start(w);
    const thread = w.state.threads.get("thr-root") as Thread;

    // T3's generated title changes: an automatic name.
    thread.title = "Let's test the oa bus";
    let before = polled.count;
    h.daemon.syncNow();
    await polled.reach(before + 1);
    expect(await h.next("rename")).toMatchObject({
      agent_ref: "t3code:thr-root",
      proposed_name: "Let's test the oa bus",
      name_chosen: false,
    });

    // A person renames it in T3 (or /rename): chosen.
    thread.title = "Mr Bean";
    thread.titleRenamed = true;
    before = polled.count;
    h.daemon.syncNow();
    await polled.reach(before + 1);
    expect(await h.next("rename", 2)).toMatchObject({
      agent_ref: "t3code:thr-root",
      proposed_name: "Mr Bean",
      name_chosen: true,
    });

    // An unchanged title sends nothing more.
    before = polled.count;
    h.daemon.syncNow();
    await polled.reach(before + 1);
    await h.barrier();
    expect(h.of("rename")).toHaveLength(2);
  });

  it.each(["runtime_mode_escalation_denied", "capability_denied"])(
    "refuses mail on %s and keeps the thread live",
    async (code) => {
      const w = await t3World();
      const { h } = await start(w);
      w.state.sendError = code;
      h.toDaemon({
        id: "d1",
        type: "deliver",
        msg_id: "123456789ABCDEFG",
        to_ref: "t3code:thr-root",
        from_name: "reviewer",
        namespace: "ns",
        body: "hello",
      });
      expect(await h.next("refuse")).toMatchObject({
        msg_id: "123456789ABCDEFG",
        detail: "denied",
      });
      // The thread itself stays live: only that message is refused.
      expect(h.daemon.agents.byRef("t3code:thr-root")?.live).toBe(true);
      expect(h.of("ack")).toHaveLength(0);
    },
  );
});

describe("#4299 no claude-code twin for a Claude session T3 Code runs", () => {
  it("runsUnderT3Code: the env's T3CODE_THREAD_ID, else the T3 server among the ancestors", () => {
    expect(
      runsUnderT3Code(10, { procEnv: () => ({ T3CODE_THREAD_ID: "thr-1" }) }),
    ).toBe(true);
    expect(
      runsUnderT3Code(10, {
        procEnv: () => null,
        ancestors: () => [10, 9, T3_PID, 1],
        t3ServerPid: T3_PID,
      }),
    ).toBe(true);
    expect(
      runsUnderT3Code(10, {
        procEnv: () => ({ T3CODE_THREAD_ID: "../bad id" }),
        ancestors: () => [10, 9, 1],
        t3ServerPid: T3_PID,
      }),
    ).toBe(false);
    expect(runsUnderT3Code(10, { procEnv: () => ({}) })).toBe(false);
    // A readable env without the thread id wins over the ancestor check: a
    // standalone claude in T3's integrated terminal is not T3's provider.
    expect(
      runsUnderT3Code(10, {
        procEnv: () => ({}),
        ancestors: () => [10, 9, T3_PID, 1],
        t3ServerPid: T3_PID,
      }),
    ).toBe(false);
  });

  it("the session scan skips a Claude session under T3 Code and still adopts the rest", async () => {
    const d = tmp("oa-4299-cs-");
    const session = (pid: number, name: string) =>
      writeFileSync(
        join(d, `${pid}.json`),
        JSON.stringify({
          pid,
          sessionId: `s${pid}`,
          procStart: "t0",
          name,
          messagingSocketPath: `/tmp/cc-socks/${pid}.sock`,
          cwd: "/repo",
        }),
      );
    session(PROVIDER_PID, "T3 Test");
    session(4242, "plain-claude");
    const running = new Set([PROVIDER_PID, 4242]);
    const asked: number[] = [];
    const syncs = eventCounter();
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const h = await daemonHarness({
      claude: {
        sessionsDir: d,
        socketsDir: join(d, "sinks"),
        syncMs: 20,
        onSync: () => syncs.hook(),
        procStart: (pid: number) => (running.has(pid) ? "t0" : null),
        isRunning: (pid: number) => running.has(pid),
        underT3Code: (pid) => {
          asked.push(pid);
          return pid === PROVIDER_PID;
        },
      },
    });
    expect(await h.next("agent_up")).toMatchObject({
      agent_ref: "s4242",
      kind: "claude-code",
    });
    const before = syncs.count;
    await vi.advanceTimersByTimeAsync(100);
    await syncs.reach(before + 5);
    await h.barrier();
    expect(h.of("agent_up").map((u) => u.agent_ref)).toEqual(["s4242"]);
    expect(h.daemon.agents.byRef(`s${PROVIDER_PID}`)).toBeUndefined();
    // Asked once per process: the positive answer is kept.
    expect(asked.filter((p) => p === PROVIDER_PID)).toHaveLength(1);
  });
});

describe("#4299 token access and ceilings", () => {
  it("reads read-only from the scopes claim and records access from OAuth", () => {
    const readOnly = sessionToken({ scopes: ["orchestration:read"] });
    expect(inspectT3CodeTokenCeiling(readOnly, "oauth")).toEqual({
      state: "limited",
      ceiling: "read-only",
      inferredFromCli: false,
    });
    expect(t3codeTokenAccess(readOnly)).toBe("read-only");

    const full = sessionToken({
      scopes: ["orchestration:read", "orchestration:operate"],
      rtc: "full-access",
    });
    expect(inspectT3CodeTokenCeiling(full, "oauth")).toEqual({
      state: "full",
      ceiling: "full-access",
    });
    expect(t3codeTokenAccess(full)).toBe("full-access");

    const auto = sessionToken({
      scopes: ["orchestration:read", "orchestration:operate"],
      rtc: "auto",
    });
    expect(inspectT3CodeTokenCeiling(auto, "oauth")).toMatchObject({
      state: "limited",
      ceiling: "auto",
    });

    // An opaque OAuth token: the response's scope, recorded at sign-in.
    const scope =
      "orchestration:read orchestration:operate settings:write source-control:write";
    expect(t3codeTokenAccess("opaque_tok", scope)).toBe("full-access");
    expect(t3codeTokenAccess("opaque_tok", "orchestration:read")).toBe(
      "read-only",
    );
    expect(t3codeTokenAccess("opaque_tok")).toBeUndefined();
    expect(inspectT3CodeTokenCeiling("opaque_tok", "oauth")).toEqual({
      state: "unknown",
    });
    expect(
      inspectT3CodeTokenCeiling("opaque_tok", "oauth", "full-access"),
    ).toEqual({ state: "full", ceiling: "full-access" });
  });

  it("persists the recorded access in t3code-token.json", () => {
    const busHome = tmp("oa-4299-tok-");
    writeT3CodeToken(busHome, {
      token: "opaque_tok",
      source: "oauth",
      access: "full-access",
    });
    const inspected = inspectT3CodeToken(busHome);
    expect(inspected.state === "ok" && inspected.record.access).toBe(
      "full-access",
    );
  });

  it("ranks thread modes against a ceiling as T3 does", () => {
    expect(t3codeModeAboveCeiling("full-access", "auto")).toBe(true);
    expect(t3codeModeAboveCeiling("auto", "auto")).toBe(false);
    expect(t3codeModeAboveCeiling("approval-required", "read-only")).toBe(true);
    expect(t3codeModeAboveCeiling("weird", "auto")).toBeNull();
  });
});
