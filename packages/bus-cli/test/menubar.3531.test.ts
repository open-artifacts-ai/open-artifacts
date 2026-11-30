// #3531 (#3274 Slice 2): macOS menu-bar helper to restore and start agents.
// Tests the shared restore/start code path, NDJSON bridge, install/upgrade
// macOS offer & toggle, daemon lifecycle supervision (with fake timers, zero
// sleeps), and the real JXA script handshake on macOS.

import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { verifyRelease } from "@oa/bus-daemon";
import type { RestoreStateReply } from "@oa/bus-ipc";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  GOLDEN_NOW,
  GOLDEN_VERSION,
  golden,
} from "../../bus-daemon/test/update-helpers.ts";
import { daemon } from "../src/commands/daemon.ts";
import { doctor } from "../src/commands/doctor.ts";
import { install } from "../src/commands/install.ts";
import {
  buildMenubarState,
  handleMenubarRequest,
  type MenubarResponse,
  type MenubarSession,
  type MenubarTransport,
  menubarCommand,
  runMenubarBridge,
  spawnOsascriptTransport,
  startMenubarManager,
} from "../src/commands/menubar.ts";
import { type UpgradeDeps, upgrade } from "../src/commands/upgrade.ts";
import type { Ctx } from "../src/context.ts";
import { parse } from "../src/index.ts";
import type { TabLaunchSpec, TerminalTarget } from "../src/launcher.ts";
import { main } from "../src/main.ts";
import {
  MENUBAR_NO_GUI_EXIT,
  menubarEnabled,
  menubarScriptPath,
  menubarTooltip,
  readMenubarSetting,
  setMenubarEnabled,
} from "../src/steps/menubar.ts";
import { fakeCtx, HUB, LABEL, NS, status, TOKEN } from "./fake.ts";

const stateReply = (
  over: Partial<RestoreStateReply> = {},
): RestoreStateReply => ({
  v: 1,
  id: "restore_state",
  type: "restore_state",
  machine: "MacBook Pro",
  running: 1,
  saved: [
    {
      ref: "cl-1",
      kind: "claude-code",
      name: "Builder",
      cwd: "/repo/app",
      namespace: "github.com/org/repo",
      global: false,
      name_chosen: true,
      saved_at: 1_700_000_000_000,
    },
    {
      ref: "cx-1",
      kind: "codex",
      name: "Reviewer",
      cwd: "/repo/app",
      namespace: "github.com/org/repo",
      global: false,
      name_chosen: true,
      saved_at: 1_700_000_000_000,
    },
    {
      ref: "pi-1",
      kind: "pi",
      name: "Docs",
      cwd: "/repo/docs",
      namespace: "github.com/org/repo",
      global: false,
      name_chosen: true,
      saved_at: 1_700_000_000_000,
    },
  ],
  existing_names: [
    { name: "Builder", namespace: "github.com/org/repo", global: false },
    { name: "Reviewer", namespace: "github.com/org/repo", global: false },
    { name: "Docs", namespace: "github.com/org/repo", global: false },
  ],
  cwd_namespace: "github.com/org/repo",
  cwd_global: false,
  ...over,
});

function approve(ctx: Ctx) {
  mkdirSync(ctx.home, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(ctx.home, "machine.json"),
    JSON.stringify({
      hub: HUB,
      machine_id: "m1",
      label: LABEL,
      machine_token: TOKEN,
    }),
    { mode: 0o600 },
  );
}

function fakeTransport() {
  const sent: MenubarResponse[] = [];
  const msgListeners: Array<(raw: string) => void> = [];
  const exitListeners: Array<
    (info: { code: number | null; stderr: string }) => void
  > = [];
  let stopped = false;
  let exited = false;
  const finish = (code: number | null, stderr = "") => {
    if (exited) return;
    exited = true;
    for (const fn of exitListeners) fn({ code, stderr });
  };
  const transport: MenubarTransport = {
    send(msg) {
      sent.push(msg);
    },
    onMessage(fn) {
      msgListeners.push(fn);
    },
    onExit(fn) {
      exitListeners.push(fn);
    },
    stop() {
      stopped = true;
      finish(0);
    },
  };
  return {
    transport,
    sent,
    emitMessage: (obj: unknown) => {
      const raw = JSON.stringify(obj);
      for (const fn of msgListeners) fn(raw);
    },
    emitExit: finish,
    isStopped: () => stopped,
  };
}

function fakeManagedSession() {
  let resolveExit!: (info: { code: number | null; stderr: string }) => void;
  const exited = new Promise<{ code: number | null; stderr: string }>(
    (resolve) => {
      resolveExit = resolve;
    },
  );
  let stopped = false;
  const session: MenubarSession = {
    stop() {
      stopped = true;
      resolveExit({ code: 0, stderr: "" });
    },
    exited,
  };
  return {
    session,
    crash: (code: number | null, stderr = "") => resolveExit({ code, stderr }),
    isStopped: () => stopped,
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("menubar bridge — same restore & start code paths (#3531)", () => {
  it("reports 'N running · M to restore' and disables Restore when nothing is saved", async () => {
    const withSaved = fakeCtx({
      restoreState: vi.fn(async () => stateReply({ running: 2 })),
      checkSessionAvailable: (s) => s.ref !== "cx-1",
    });
    const s1 = await buildMenubarState(withSaved, "q1");
    expect(s1.ok).toBe(true);
    if (!s1.ok) return;
    expect(s1.id).toBe("q1");
    expect(s1.counts).toBe("2 running · 3 to restore");
    expect(s1.running).toBe(2);
    expect(s1.toRestore).toBe(3);
    expect(s1.machine).toBe("MacBook Pro");
    expect(s1.sessions.map((s) => [s.name, s.appLabel, s.available])).toEqual([
      ["Builder", "Claude Code", true],
      ["Reviewer", "Codex", false],
      ["Docs", "Pi", true],
    ]);

    const empty = fakeCtx({
      restoreState: vi.fn(async () => stateReply({ running: 3, saved: [] })),
    });
    const s2 = await buildMenubarState(empty);
    expect(s2.ok).toBe(true);
    if (!s2.ok) return;
    expect(s2.counts).toBe("3 running · 0 to restore");
    expect(s2.toRestore).toBe(0);
    expect(s2.sessions).toEqual([]);
  });

  it("handles unreachable daemon cleanly without throwing", async () => {
    const ctx = fakeCtx({
      restoreState: vi.fn(async () => {
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      }),
    });
    const s = await buildMenubarState(ctx);
    expect(s.ok).toBe(false);
    expect(s.counts).toBe("Bus daemon not answering");
  });

  it("restores picked sessions through the same executeRestoreRows path as oa-bus restore", async () => {
    const launched: TabLaunchSpec[] = [];
    const ctx = fakeCtx({
      restoreState: vi.fn(async () => stateReply()),
      checkSessionAvailable: () => true,
      launchTab: vi.fn(async (spec): Promise<TerminalTarget> => {
        launched.push(spec);
        return "iterm";
      }),
    });

    const replies = await handleMenubarRequest(
      { type: "restore", id: "r1", refs: ["cl-1", "pi-1"] },
      ctx,
    );
    expect(replies[0]).toMatchObject({
      type: "restore_result",
      id: "r1",
      ok: true,
    });
    expect(replies[1]).toMatchObject({ type: "state", ok: true });
    expect(launched).toEqual([
      {
        mode: "resume",
        kind: "claude-code",
        cwd: "/repo/app",
        ref: "cl-1",
        roleName: "Builder",
      },
      {
        mode: "resume",
        kind: "pi",
        cwd: "/repo/docs",
        ref: "pi-1",
        roleName: "Docs",
      },
    ]);

    // Empty selection refuses without opening any tab.
    const emptyRes = await handleMenubarRequest(
      { type: "restore", id: "r2", refs: [] },
      ctx,
    );
    expect(emptyRes).toEqual([
      {
        type: "restore_result",
        id: "r2",
        ok: false,
        error: "Choose at least one saved session.",
      },
    ]);
  });

  it("starts a replacement for an unavailable saved session through registerLocalLaunch + launchTab", async () => {
    const launched: TabLaunchSpec[] = [];
    const registered: unknown[] = [];
    const ctx = fakeCtx({
      restoreState: vi.fn(async () => stateReply()),
      checkSessionAvailable: (s) => s.ref !== "cx-1",
      registerLaunch: vi.fn(async (req) => {
        registered.push(req);
        return { ok: true };
      }),
      launchTab: vi.fn(async (spec): Promise<TerminalTarget> => {
        launched.push(spec);
        return "terminal";
      }),
    });

    const replies = await handleMenubarRequest(
      { type: "replace", id: "rep1", ref: "cx-1" },
      ctx,
    );
    expect(replies[0]).toMatchObject({
      type: "replace_result",
      id: "rep1",
      ref: "cx-1",
      ok: true,
    });
    expect(registered).toEqual([
      expect.objectContaining({
        mode: "replace",
        kind: "codex",
        roleName: "Reviewer",
        cwd: "/repo/app",
        replacesRef: "cx-1",
      }),
    ]);
    expect(launched).toEqual([
      {
        mode: "replace",
        kind: "codex",
        cwd: "/repo/app",
        roleName: "Reviewer",
      },
    ]);
  });

  it("starts a new agent and refuses duplicate role names through the same executeStart path as oa-bus start", async () => {
    const projectDir = mkdtempSync(join(tmpdir(), "ob-menubar-proj-"));
    const launched: TabLaunchSpec[] = [];
    const registered: unknown[] = [];
    const ctx = fakeCtx({
      restoreState: vi.fn(async () => stateReply()),
      registerLaunch: vi.fn(async (req) => {
        registered.push(req);
        if (req.roleName.toLowerCase() === "builder") {
          return { ok: false, reason: "role_exists" as const };
        }
        return { ok: true };
      }),
      launchTab: vi.fn(async (spec): Promise<TerminalTarget> => {
        launched.push(spec);
        return "iterm";
      }),
    });

    // Duplicate role name is refused with the exact copy and opens no tab.
    const dup = await handleMenubarRequest(
      {
        type: "start",
        id: "s1",
        name: "Builder",
        app: "Codex",
        dir: projectDir,
        message: "Audit the API",
      },
      ctx,
    );
    expect(dup).toEqual([
      {
        type: "start_result",
        id: "s1",
        ok: false,
        reason: "role_exists",
        error: "That role already exists. Choose another name.",
      },
    ]);
    expect(launched).toHaveLength(0);

    // Valid new role succeeds and passes first message.
    const ok = await handleMenubarRequest(
      {
        type: "start",
        id: "s2",
        name: "OA Search",
        app: "Codex",
        dir: projectDir,
        message: "Build semantic search",
      },
      ctx,
    );
    expect(ok[0]).toMatchObject({
      type: "start_result",
      id: "s2",
      ok: true,
    });
    expect(ok[1]).toMatchObject({ type: "state", ok: true });
    expect(registered.at(-1)).toEqual(
      expect.objectContaining({
        mode: "start",
        kind: "codex",
        roleName: "OA Search",
        cwd: projectDir,
      }),
    );
    expect(launched).toEqual([
      {
        mode: "start",
        kind: "codex",
        cwd: projectDir,
        roleName: "OA Search",
        firstMessage: "Build semantic search",
      },
    ]);
  });

  it("disable message persists menubar.enabled=false and sends quit", async () => {
    const ctx = fakeCtx();
    setMenubarEnabled(ctx.home, true, new Date(ctx.now()).toISOString());
    expect(menubarEnabled(ctx.home)).toBe(true);

    const t = fakeTransport();
    const session = runMenubarBridge(ctx, t.transport);
    t.emitMessage({ type: "disable", id: "d1" });
    await vi.waitFor(() => {
      expect(t.sent).toContainEqual({ type: "quit" });
    });
    expect(readMenubarSetting(ctx.home)).toBe(false);
    expect(menubarEnabled(ctx.home)).toBe(false);
    session.stop();
    await session.exited;
  });
});

describe("menubar CLI, install/upgrade offer, and doctor (#3531)", () => {
  it("parses menubar subcommands and mutually exclusive --menubar/--no-menubar flags", () => {
    expect(parse(["menubar", "on"])).toMatchObject({
      cmd: "menubar",
      sub: "on",
    });
    expect(parse(["menubar", "off"])).toMatchObject({
      cmd: "menubar",
      sub: "off",
    });
    expect(parse(["menubar", "status"])).toMatchObject({
      cmd: "menubar",
      sub: "status",
    });
    expect(parse(["menubar", "run"])).toMatchObject({
      cmd: "menubar",
      sub: "run",
    });
    expect(() => parse(["menubar"])).toThrow(/usage:/);
    expect(parse(["install", "--menubar"])).toMatchObject({
      cmd: "install",
      menubar: true,
    });
    expect(parse(["install", "--no-menubar"])).toMatchObject({
      cmd: "install",
      menubar: false,
    });
    expect(() => parse(["install", "--menubar", "--no-menubar"])).toThrow(
      /use only one/,
    );
    expect(parse(["upgrade", "--menubar"])).toMatchObject({
      cmd: "upgrade",
      menubar: true,
    });
    expect(parse(["upgrade", "--no-menubar"])).toMatchObject({
      cmd: "upgrade",
      menubar: false,
    });
  });

  it("oa-bus menubar on/off/status persists preference and guards non-macOS", async () => {
    const mac = fakeCtx({
      platform: "darwin arm64",
      status: vi.fn(async () => status()),
    });
    expect(await menubarCommand({ sub: "status" }, mac)).toBe(0);
    expect(mac.out().at(-1)).toContain("Menu-bar icon: off");

    expect(await menubarCommand({ sub: "on" }, mac)).toBe(0);
    expect(menubarEnabled(mac.home)).toBe(true);
    expect(mac.out().at(-1)).toContain("Running with the bus daemon");

    expect(await menubarCommand({ sub: "status" }, mac)).toBe(0);
    expect(mac.out().at(-1)).toBe("Menu-bar icon: on");

    expect(await menubarCommand({ sub: "off" }, mac)).toBe(0);
    expect(readMenubarSetting(mac.home)).toBe(false);
    expect(mac.out().at(-1)).toContain("Menu-bar icon: off");

    const linux = fakeCtx({ platform: "linux x64" });
    expect(await menubarCommand({ sub: "on" }, linux)).toBe(1);
    expect(linux.err().join("\n")).toContain("only available on macOS");
  });

  it("interactive macOS install offers the menu-bar icon once, saves before daemon ensure(), and never re-prompts", async () => {
    let enabledAtServiceEnsure: boolean | undefined;
    const readLine = vi.fn(async (_q: string) => "y");
    const ctx = fakeCtx(
      {
        platform: "darwin arm64",
        stdinIsTTY: true,
        readLine,
        service: {
          kind: "launchd",
          ensure: vi.fn(async () => {
            enabledAtServiceEnsure = menubarEnabled(ctx.home);
            return {};
          }),
          remove: vi.fn(async () => ({ unit: "launchd" as const })),
          cli: () => ["oa-bus"],
        },
        status: vi.fn(async () =>
          status({ namespaces: [{ namespace: NS, agents: [] }] }),
        ),
      },
      true,
    );
    approve(ctx);

    expect(await install({ hub: HUB }, ctx)).toBe(0);
    expect(readLine).toHaveBeenCalledTimes(1);
    expect(readLine.mock.calls[0]?.[0]).toContain("macOS menu bar");
    expect(enabledAtServiceEnsure).toBe(true);
    expect(menubarEnabled(ctx.home)).toBe(true);

    // Second install (or upgrade re-running install) preserves the choice and does not prompt again.
    expect(await install({ hub: HUB }, ctx)).toBe(0);
    expect(readLine).toHaveBeenCalledTimes(1);
  });

  it("interactive macOS install records opt-out when user declines", async () => {
    const readLine = vi.fn(async () => "n");
    const ctx = fakeCtx(
      {
        platform: "darwin arm64",
        stdinIsTTY: true,
        readLine,
        status: vi.fn(async () => status()),
      },
      true,
    );
    approve(ctx);

    expect(await install({ hub: HUB, noService: true }, ctx)).toBe(0);
    expect(readMenubarSetting(ctx.home)).toBe(false);
    expect(ctx.out().join("\n")).toContain("Menu-bar icon: off");
  });

  it("explicit --menubar / --no-menubar works non-interactively and upgrade forwards it", async () => {
    const ctx = fakeCtx({
      platform: "darwin arm64",
      status: vi.fn(async () => status()),
    });
    approve(ctx);
    expect(
      await install({ hub: HUB, noService: true, menubar: true }, ctx),
    ).toBe(0);
    expect(menubarEnabled(ctx.home)).toBe(true);

    const linux = fakeCtx({ platform: "linux x64" });
    approve(linux);
    expect(
      await install({ hub: HUB, noService: true, menubar: true }, linux),
    ).toBe(1);

    // Upgrade forwards --menubar / --no-menubar to the unpacked installer.
    const up = fakeCtx(
      {
        platform: "darwin arm64",
        version: "0.185.0",
        stdinIsTTY: false,
        fetch: vi.fn(async (url: string | URL | Request) => {
          if (String(url) === `${HUB}/healthz`) {
            return new Response(JSON.stringify({ version: GOLDEN_VERSION }), {
              status: 200,
            });
          }
          throw new Error("no network");
        }) as unknown as typeof fetch,
      },
      false,
    );
    approve(up);
    const ran: string[][] = [];
    const udeps: UpgradeDeps = {
      fetchRelease: async (v) => ({ ...golden(), version: v }),
      verifyRelease: (r) => verifyRelease(r, { now: GOLDEN_NOW }),
      runInstaller: (_entry, args) => {
        ran.push(args);
        return 0;
      },
    };
    expect(await upgrade(up, { menubar: false }, udeps)).toBe(0);
    expect(ran[0]).toContain("--no-menubar");
  });

  it("doctor prints menubar status on macOS and omits it on Linux", async () => {
    const mac = fakeCtx({
      platform: "darwin arm64",
      status: vi.fn(async () => status()),
      fetch: vi.fn(async () => new Response("ok")) as unknown as typeof fetch,
    });
    approve(mac);
    setMenubarEnabled(mac.home, true, new Date(mac.now()).toISOString());
    await doctor(mac);
    expect(mac.out()).toContain("Menu-bar icon: on");

    const lin = fakeCtx({
      platform: "linux x64",
      status: vi.fn(async () => status()),
      fetch: vi.fn(async () => new Response("ok")) as unknown as typeof fetch,
    });
    approve(lin);
    await doctor(lin);
    expect(lin.out().join("\n")).not.toContain("Menu-bar icon:");
  });
});

describe("daemon menubar lifecycle manager (#3531, fake timers)", () => {
  it("runs with the bus daemon when enabled, reconciles live toggles, and stops on SIGTERM", async () => {
    const ctx = fakeCtx({ platform: "darwin arm64" });
    approve(ctx);
    setMenubarEnabled(ctx.home, true, new Date(ctx.now()).toISOString());

    const sessions: ReturnType<typeof fakeManagedSession>[] = [];
    let watchCb: ((event: string, name: string | null) => void) | undefined;
    const fakeWatch = ((_dir: unknown, _opts: unknown, cb: typeof watchCb) => {
      watchCb = cb;
      const w = new EventEmitter() as EventEmitter & { close: () => void };
      w.close = vi.fn();
      return w;
    }) as unknown as typeof import("node:fs").watch;

    const signals = new EventEmitter();
    const daemonStop = vi.fn(async () => {});
    const done = daemon(
      ctx,
      async () => ({ stop: daemonStop }) as never,
      signals as never,
      async () => ({ refreshed: [], skipped: [] }),
      (c) =>
        startMenubarManager(c, {
          startSession: () => {
            const s = fakeManagedSession();
            sessions.push(s);
            return s.session;
          },
          watchDir: fakeWatch,
        }),
    );

    await vi.waitFor(() => expect(sessions).toHaveLength(1));

    // Turn off via install.json -> live watch stops helper immediately.
    setMenubarEnabled(ctx.home, false, new Date(ctx.now()).toISOString());
    watchCb?.("rename", "install.json");
    expect(sessions[0]?.isStopped()).toBe(true);

    // Turn back on -> live watch restarts helper immediately.
    setMenubarEnabled(ctx.home, true, new Date(ctx.now()).toISOString());
    watchCb?.("rename", "install.json");
    expect(sessions).toHaveLength(2);
    expect(sessions[1]?.isStopped()).toBe(false);

    // SIGTERM stops both daemon and menubar helper cleanly.
    signals.emit("SIGTERM");
    expect(await done).toBe(0);
    expect(daemonStop).toHaveBeenCalledTimes(1);
    expect(sessions[1]?.isStopped()).toBe(true);
  });

  it("pauses without retry loops on headless no-GUI exit and bounds crash retries with fake timers", async () => {
    vi.useFakeTimers();
    const ctx = fakeCtx({ platform: "darwin arm64" });
    setMenubarEnabled(ctx.home, true, new Date(ctx.now()).toISOString());

    // Case 1: Permanent no-GUI exit (exit 78) logs once and does not retry.
    const noGuiSessions: ReturnType<typeof fakeManagedSession>[] = [];
    const logs: string[] = [];
    const m1 = startMenubarManager(ctx, {
      startSession: () => {
        const s = fakeManagedSession();
        noGuiSessions.push(s);
        return s.session;
      },
      log: (msg) => logs.push(msg),
    });
    expect(noGuiSessions).toHaveLength(1);
    noGuiSessions[0]?.crash(MENUBAR_NO_GUI_EXIT, "");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(noGuiSessions).toHaveLength(1);
    expect(logs.join("\n")).toContain("no macOS GUI session");
    await m1.stop();

    // Case 2: Transient crash retries with bounded backoff (max 3 restarts = 4 starts total).
    const crashSessions: ReturnType<typeof fakeManagedSession>[] = [];
    const m2 = startMenubarManager(ctx, {
      startSession: () => {
        const s = fakeManagedSession();
        crashSessions.push(s);
        return s.session;
      },
      log: () => {},
    });
    expect(crashSessions).toHaveLength(1);
    for (let i = 0; i < 4; i++) {
      crashSessions[i]?.crash(1, "boom");
      await vi.advanceTimersByTimeAsync(35_000);
    }
    expect(crashSessions).toHaveLength(4);
    await m2.stop();
  });

  it("never starts when disabled, on Linux, or under OA_BUS_NO_MENUBAR=1", async () => {
    const disabled = fakeCtx({ platform: "darwin arm64" });
    const startSpy = vi.fn(() => fakeManagedSession().session);
    const mOff = startMenubarManager(disabled, { startSession: startSpy });
    expect(startSpy).not.toHaveBeenCalled();
    await mOff.stop();

    const linux = fakeCtx({ platform: "linux x64" });
    setMenubarEnabled(linux.home, true, new Date(linux.now()).toISOString());
    const mLin = startMenubarManager(linux, { startSession: startSpy });
    expect(startSpy).not.toHaveBeenCalled();
    await mLin.stop();

    const suppressed = fakeCtx({
      platform: "darwin arm64",
      env: { OA_BUS_NO_MENUBAR: "1" },
    });
    setMenubarEnabled(
      suppressed.home,
      true,
      new Date(suppressed.now()).toISOString(),
    );
    const mSup = startMenubarManager(suppressed, { startSession: startSpy });
    expect(startSpy).not.toHaveBeenCalled();
    await mSup.stop();
  });
});

describe("macOS AppKit JXA script & asset checks (#3531)", () => {
  it("ships the Open Artifacts template logo and required menu/dialog copy with zero network listeners", () => {
    const scriptPath = menubarScriptPath();
    const src = readFileSync(scriptPath, "utf8");
    // Open Artifacts logo paths + template image mode for light/dark menu bars.
    expect(src).toContain("M10 0 H2.5");
    expect(src).toContain("setTemplate(true)");
    // Required menu & dialog controls from #3531 and TG3tMBL4JfbsWSHf.
    expect(src).toContain("Restore agents");
    expect(src).toContain("Start an agent");
    expect(src).toContain("Saved session unavailable");
    expect(src).toContain("Start replacement");
    expect(src).toContain("Restore selected");
    expect(src).toContain("Later");
    expect(src).toContain("Turn off menu-bar icon");
    // Strictly local — no HTTP/TCP/socket server in the helper.
    expect(src).not.toMatch(/NSURLSession|CFStream|createServer|http:\/\//i);
    // Non-default home tooltip distinguishes staging installs.
    expect(menubarTooltip("/Users/leo/.oa-bus", "/Users/leo")).toBe(
      "Open Artifacts Bus",
    );
    expect(menubarTooltip("/tmp/oa-staging", "/Users/leo")).toBe(
      "Open Artifacts Bus (oa-staging)",
    );
  });

  it.skipIf(process.platform !== "darwin")(
    "real osascript JXA script connects to runMenubarBridge, receives state, and quits cleanly",
    async () => {
      const ctx = fakeCtx({
        platform: "darwin arm64",
        restoreState: vi.fn(async () => stateReply({ running: 2 })),
        checkSessionAvailable: () => true,
      });
      const transport = spawnOsascriptTransport({
        scriptPath: menubarScriptPath(),
        tooltip: "Open Artifacts Bus (test)",
        env: {},
      });
      const seenReady = new Promise<void>((resolve) => {
        transport.onMessage((raw) => {
          if (JSON.parse(raw).type === "ready") resolve();
        });
      });
      const session = runMenubarBridge(ctx, transport);
      await seenReady;
      // Wait for the state query triggered by `ready` to complete, then stop cleanly.
      await vi.waitFor(() => {
        expect(ctx.restoreState).toHaveBeenCalledTimes(1);
      });
      session.stop();
      const exit = await session.exited;
      expect(exit.code).toBe(0);
    },
  );

  it("main(['menubar', 'status']) dispatches cleanly", async () => {
    const ctx = fakeCtx({ platform: "darwin arm64" });
    expect(await main(["menubar", "status"], () => ctx)).toBe(0);
    expect(ctx.out().join("\n")).toContain("Menu-bar icon: off");
  });
});
