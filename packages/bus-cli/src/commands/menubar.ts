// macOS menu-bar helper (#3531): runs with the bus daemon on macOS and routes
// "Restore agents", "Start replacement", and "Start an agent" strictly through
// the exact same local code paths as `oa-bus restore` and `oa-bus start`.
//
// Communication with the native AppKit JXA UI (`menubar.jxa.js`) uses only
// stdin/stdout NDJSON over a local child-process pipe — zero TCP/HTTP ports,
// zero remote triggers.

import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, type FSWatcher, watch } from "node:fs";
import { stripTerminalControls } from "@oa/bus-ipc";
import { askDaemon, type Ctx, say, sayErr, tilde } from "../context.ts";
import { kindLabel } from "../copy.ts";
import {
  isMacPlatform,
  MENUBAR_NO_GUI_EXIT,
  menubarEnabled,
  menubarScriptPath,
  menubarTooltip,
  setMenubarEnabled,
} from "../steps/menubar.ts";
import {
  executeRestoreRows,
  loadRestoreView,
  type RestoreRow,
} from "./restore.ts";
import { executeStart } from "./start.ts";

export type MenubarSessionItem = {
  ref: string;
  name: string;
  kind: RestoreRow["session"]["kind"];
  appLabel: string;
  cwd: string;
  displayDir: string;
  available: boolean;
};

/** Messages sent from the native AppKit UI (`menubar.jxa.js`) to Node over stdout. */
export type MenubarRequest =
  | { type: "ready" }
  | { type: "refresh"; id?: string }
  | { type: "restore"; id: string; refs: string[] }
  | { type: "replace"; id: string; ref: string }
  | {
      type: "start";
      id: string;
      name: string;
      app: string;
      dir: string;
      message: string;
    }
  | { type: "disable"; id?: string };

/** Messages sent from Node to the native AppKit UI (`menubar.jxa.js`) over stdin. */
export type MenubarResponse =
  | {
      type: "state";
      id?: string;
      ok: true;
      counts: string;
      running: number;
      toRestore: number;
      machine: string;
      defaultDir: string;
      sessions: MenubarSessionItem[];
    }
  | {
      type: "state";
      id?: string;
      ok: false;
      counts: string;
      error: string;
    }
  | {
      type: "restore_result";
      id: string;
      ok: boolean;
      message?: string;
      error?: string;
    }
  | {
      type: "replace_result";
      id: string;
      ref: string;
      ok: boolean;
      message?: string;
      error?: string;
    }
  | {
      type: "start_result";
      id: string;
      ok: boolean;
      reason?: string;
      message?: string;
      error?: string;
    }
  | { type: "quit" };

/** Pluggable transport for one running menu-bar UI process (real osascript or test double). */
export type MenubarTransport = {
  send: (msg: MenubarResponse) => void;
  onMessage: (fn: (raw: string) => void) => void;
  onExit: (fn: (info: { code: number | null; stderr: string }) => void) => void;
  stop: () => void;
};

export type MenubarSession = {
  stop: () => void;
  exited: Promise<{ code: number | null; stderr: string }>;
};

export type MenubarManager = {
  reconcile: () => void;
  stop: () => Promise<void>;
  running: () => boolean;
};

const RETRY_DELAYS_MS = [2_000, 10_000, 30_000] as const;
const HEALTHY_UPTIME_MS = 60_000;

function pickDefaultDir(ctx: Ctx, rows: readonly RestoreRow[]): string {
  const first = rows[0]?.session.cwd;
  if (first) return tilde(ctx, stripTerminalControls(first));
  if (ctx.cwd && ctx.cwd !== "/") return tilde(ctx, ctx.cwd);
  return "~";
}

function parseRequest(raw: string): MenubarRequest | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const o = parsed as Record<string, unknown>;
  const id = typeof o.id === "string" ? o.id : undefined;
  switch (o.type) {
    case "ready":
      return { type: "ready" };
    case "refresh":
      return id ? { type: "refresh", id } : { type: "refresh" };
    case "disable":
      return id ? { type: "disable", id } : { type: "disable" };
    case "restore":
      if (
        !id ||
        !Array.isArray(o.refs) ||
        !o.refs.every((r) => typeof r === "string")
      )
        return undefined;
      return { type: "restore", id, refs: o.refs };
    case "replace":
      if (!id || typeof o.ref !== "string") return undefined;
      return { type: "replace", id, ref: o.ref };
    case "start":
      if (
        !id ||
        typeof o.name !== "string" ||
        typeof o.app !== "string" ||
        typeof o.dir !== "string" ||
        typeof o.message !== "string"
      )
        return undefined;
      return {
        type: "start",
        id,
        name: o.name,
        app: o.app,
        dir: o.dir,
        message: o.message,
      };
    default:
      return undefined;
  }
}

/** Builds a fresh `state` snapshot from the same `loadRestoreView` used by `oa-bus restore`. */
export async function buildMenubarState(
  ctx: Ctx,
  id?: string,
): Promise<Extract<MenubarResponse, { type: "state" }>> {
  try {
    const view = await loadRestoreView(ctx);
    const sessions: MenubarSessionItem[] = view.rows.map((row) => ({
      ref: row.session.ref,
      name: stripTerminalControls(row.session.name),
      kind: row.session.kind,
      appLabel: kindLabel(row.session.kind),
      cwd: row.session.cwd,
      displayDir: tilde(ctx, stripTerminalControls(row.session.cwd)),
      available: row.available,
    }));
    return {
      type: "state",
      ...(id ? { id } : {}),
      ok: true,
      counts: ctx.copy.restoreCounts(view.running, sessions.length),
      running: view.running,
      toRestore: sessions.length,
      machine: stripTerminalControls(view.machine),
      defaultDir: pickDefaultDir(ctx, view.rows),
      sessions,
    };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return {
      type: "state",
      ...(id ? { id } : {}),
      ok: false,
      counts: "Bus daemon not answering",
      error: msg,
    };
  }
}

/**
 * Handles one request from the macOS menu-bar UI, returning one or more
 * responses to write back. Purely local; every restore/replace/start action
 * goes through `loadRestoreView`, `executeRestoreRows`, and `executeStart`.
 */
export async function handleMenubarRequest(
  req: MenubarRequest,
  ctx: Ctx,
): Promise<MenubarResponse[]> {
  switch (req.type) {
    case "ready":
      return [await buildMenubarState(ctx)];

    case "refresh":
      return [await buildMenubarState(ctx, req.id)];

    case "disable":
      setMenubarEnabled(ctx.home, false, new Date(ctx.now()).toISOString());
      return [{ type: "quit" }];

    case "restore": {
      if (req.refs.length === 0) {
        return [
          {
            type: "restore_result",
            id: req.id,
            ok: false,
            error: "Choose at least one saved session.",
          },
        ];
      }
      try {
        const view = await loadRestoreView(ctx);
        const want = new Set(req.refs);
        const picked = view.rows.filter((r) => want.has(r.session.ref));
        if (picked.length === 0) {
          return [
            {
              type: "restore_result",
              id: req.id,
              ok: false,
              error: "Selected saved sessions are no longer available.",
            },
            await buildMenubarState(ctx),
          ];
        }
        const outcome = await executeRestoreRows(ctx, picked);
        const refreshed = await buildMenubarState(ctx);
        if (!outcome.ok) {
          return [
            {
              type: "restore_result",
              id: req.id,
              ok: false,
              error: outcome.error,
            },
            refreshed,
          ];
        }
        const message =
          outcome.resumed > 0
            ? "Selected sessions checked. Reopened sessions keep their role, mentions, asks and follows."
            : outcome.replaced.length > 0
              ? `Starting replacement for ${outcome.replaced.map((r) => r.role).join(", ")}.`
              : "Done.";
        return [
          { type: "restore_result", id: req.id, ok: true, message },
          refreshed,
        ];
      } catch (e) {
        return [
          {
            type: "restore_result",
            id: req.id,
            ok: false,
            error: e instanceof Error ? e.message : String(e),
          },
          await buildMenubarState(ctx),
        ];
      }
    }

    case "replace": {
      try {
        const view = await loadRestoreView(ctx);
        const row = view.rows.find((r) => r.session.ref === req.ref);
        if (!row) {
          return [
            {
              type: "replace_result",
              id: req.id,
              ref: req.ref,
              ok: false,
              error: "Saved session is no longer listed.",
            },
            await buildMenubarState(ctx),
          ];
        }
        // Always route through executeRestoreRows with available=false so
        // Start replacement uses the exact same registerLocalLaunch + openTab path.
        const outcome = await executeRestoreRows(ctx, [
          { session: row.session, available: false, checked: true },
        ]);
        const refreshed = await buildMenubarState(ctx);
        if (!outcome.ok) {
          return [
            {
              type: "replace_result",
              id: req.id,
              ref: req.ref,
              ok: false,
              error: outcome.error,
            },
            refreshed,
          ];
        }
        const rep = outcome.replaced[0];
        const message = rep
          ? `Starting replacement for ${rep.role} (${rep.app}) in ${rep.dir} — holding the same role in a new conversation.`
          : "Starting replacement.";
        return [
          {
            type: "replace_result",
            id: req.id,
            ref: req.ref,
            ok: true,
            message,
          },
          refreshed,
        ];
      } catch (e) {
        return [
          {
            type: "replace_result",
            id: req.id,
            ref: req.ref,
            ok: false,
            error: e instanceof Error ? e.message : String(e),
          },
          await buildMenubarState(ctx),
        ];
      }
    }

    case "start": {
      try {
        const outcome = await executeStart(
          {
            name: req.name,
            app: req.app,
            dir: req.dir,
            message: req.message,
          },
          ctx,
        );
        if (!outcome.ok) {
          return [
            {
              type: "start_result",
              id: req.id,
              ok: false,
              reason: outcome.reason,
              error: outcome.error,
            },
          ];
        }
        const refreshed = await buildMenubarState(ctx);
        return [
          {
            type: "start_result",
            id: req.id,
            ok: true,
            message: `Started ${outcome.roleName} (${outcome.appLabel}) in ${outcome.displayDir}.`,
          },
          refreshed,
        ];
      } catch (e) {
        return [
          {
            type: "start_result",
            id: req.id,
            ok: false,
            error: e instanceof Error ? e.message : String(e),
          },
        ];
      }
    }
  }
}

/** Wires a `MenubarTransport` to `handleMenubarRequest`, serializing requests in order. */
export function runMenubarBridge(
  ctx: Ctx,
  transport: MenubarTransport,
): MenubarSession {
  let queue: Promise<void> = Promise.resolve();
  let stopped = false;

  transport.onMessage((raw) => {
    if (stopped) return;
    const req = parseRequest(raw);
    if (!req) return;
    queue = queue
      .then(async () => {
        if (stopped) return;
        const replies = await handleMenubarRequest(req, ctx);
        if (stopped) return;
        for (const r of replies) transport.send(r);
      })
      .catch(() => {});
  });

  const exited = new Promise<{ code: number | null; stderr: string }>(
    (resolve) => {
      transport.onExit((info) => {
        stopped = true;
        resolve(info);
      });
    },
  );

  return {
    stop() {
      if (stopped) return;
      stopped = true;
      try {
        transport.send({ type: "quit" });
      } catch {}
      transport.stop();
    },
    exited,
  };
}

/** Spawns `/usr/bin/osascript -l JavaScript <menubar.jxa.js>` wired via stdin/stdout NDJSON. */
export function spawnOsascriptTransport(opts: {
  scriptPath: string;
  tooltip: string;
  env: Ctx["env"];
}): MenubarTransport {
  const child: ChildProcess = spawn(
    "/usr/bin/osascript",
    ["-l", "JavaScript", opts.scriptPath, opts.tooltip],
    {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, ...opts.env },
    },
  );

  const msgListeners: Array<(raw: string) => void> = [];
  const exitListeners: Array<
    (info: { code: number | null; stderr: string }) => void
  > = [];
  let buf = "";
  let stderr = "";
  let exited = false;
  let killTimer: ReturnType<typeof setTimeout> | undefined;

  const finish = (code: number | null) => {
    if (exited) return;
    exited = true;
    if (killTimer) {
      clearTimeout(killTimer);
      killTimer = undefined;
    }
    for (const fn of exitListeners) fn({ code, stderr: stderr.trim() });
  };

  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    buf += chunk;
    let idx = buf.indexOf("\n");
    while (idx !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (line.length > 0) {
        for (const fn of msgListeners) fn(line);
      }
      idx = buf.indexOf("\n");
    }
  });

  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => {
    if (stderr.length < 4096) stderr += chunk;
  });

  child.once("error", (err) => {
    stderr = err.message;
    finish(1);
  });
  child.once("exit", (code) => finish(code));

  return {
    send(msg) {
      if (exited || !child.stdin || child.stdin.destroyed) return;
      try {
        child.stdin.write(`${JSON.stringify(msg)}\n`);
      } catch {}
    },
    onMessage(fn) {
      msgListeners.push(fn);
    },
    onExit(fn) {
      exitListeners.push(fn);
    },
    stop() {
      if (exited) return;
      try {
        child.stdin?.end();
      } catch {}
      // Give AppKit a brief moment to terminate cleanly on quit/EOF before SIGTERM.
      killTimer = setTimeout(() => {
        if (!exited) {
          try {
            child.kill("SIGTERM");
          } catch {}
        }
      }, 500);
      killTimer.unref?.();
    },
  };
}

/** Starts one macOS menu-bar UI session wired to `ctx`. */
export function startMenubarSession(
  ctx: Ctx,
  transport?: MenubarTransport,
): MenubarSession {
  const t =
    transport ??
    spawnOsascriptTransport({
      scriptPath: menubarScriptPath(),
      tooltip: menubarTooltip(ctx.home, ctx.userHome),
      env: ctx.env,
    });
  return runMenubarBridge(ctx, t);
}

const isNoGuiFailure = (info: { code: number | null; stderr: string }) =>
  info.code === MENUBAR_NO_GUI_EXIT ||
  /WindowServer|CGS_CONNECTION|no user interaction|CGSSession/i.test(
    info.stderr,
  );

/**
 * Supervises the macOS menu-bar helper alongside `oa-bus daemon` (#3531).
 * Starts when `install.json` has `menubar.enabled === true`, reacts to
 * `oa-bus menubar on|off` live via `fs.watch` on `ctx.home` (zero polling),
 * and tears down cleanly when the daemon stops.
 */
export function startMenubarManager(
  ctx: Ctx,
  opts: {
    startSession?: (ctx: Ctx) => MenubarSession;
    watchDir?: typeof watch;
    log?: (msg: string) => void;
  } = {},
): MenubarManager {
  if (!isMacPlatform(ctx.platform) || ctx.env.OA_BUS_NO_MENUBAR === "1") {
    return {
      reconcile() {},
      async stop() {},
      running: () => false,
    };
  }

  const launch = opts.startSession ?? ((c) => startMenubarSession(c));
  const log = opts.log ?? ((msg) => sayErr(ctx, msg));
  const watchDir = opts.watchDir ?? watch;

  let active: MenubarSession | undefined;
  let startedAt = 0;
  let retries = 0;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let noGui = false;
  let stopped = false;
  let watcher: FSWatcher | undefined;

  const clearRetry = () => {
    if (retryTimer !== undefined) {
      clearTimeout(retryTimer);
      retryTimer = undefined;
    }
  };

  const reconcile = () => {
    if (stopped) return;
    const want = menubarEnabled(ctx.home);
    if (!want) {
      clearRetry();
      retries = 0;
      noGui = false;
      if (active) {
        const s = active;
        active = undefined;
        s.stop();
      }
      return;
    }
    if (active || noGui || retryTimer !== undefined) return;
    try {
      const session = launch(ctx);
      active = session;
      startedAt = ctx.now();
      void session.exited.then((info) => {
        if (active === session) active = undefined;
        if (stopped) return;
        // User turned off the menu-bar icon (from the menu or CLI).
        if (!menubarEnabled(ctx.home)) {
          retries = 0;
          return;
        }
        if (isNoGuiFailure(info)) {
          noGui = true;
          log(
            "Menu-bar icon paused: no macOS GUI session available (will retry after next restart).",
          );
          return;
        }
        if (ctx.now() - startedAt >= HEALTHY_UPTIME_MS) retries = 0;
        const delay = RETRY_DELAYS_MS[retries];
        if (delay === undefined) {
          log(
            `Menu-bar icon stopped after ${RETRY_DELAYS_MS.length} restarts${info.stderr ? `: ${info.stderr}` : ""}.`,
          );
          return;
        }
        retries++;
        retryTimer = setTimeout(() => {
          retryTimer = undefined;
          reconcile();
        }, delay);
        retryTimer.unref?.();
      });
    } catch (e) {
      log(
        `Could not start menu-bar icon: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  };

  try {
    if (existsSync(ctx.home)) {
      watcher = watchDir(ctx.home, { persistent: false }, (_event, name) => {
        if (!name || String(name) === "install.json") reconcile();
      });
      watcher.on("error", () => {});
    }
  } catch {
    // Best-effort live toggle watch; daemon restarts still pick up install.json.
  }

  reconcile();

  return {
    reconcile,
    running: () => active !== undefined,
    async stop() {
      if (stopped) return;
      stopped = true;
      clearRetry();
      try {
        watcher?.close();
      } catch {}
      watcher = undefined;
      if (active) {
        const s = active;
        active = undefined;
        s.stop();
        await s.exited.catch(() => {});
      }
    },
  };
}

/** Informational status line for `oa-bus doctor` and `oa-bus menubar status`. */
export function menubarLine(ctx: Pick<Ctx, "home" | "busCmd">): string {
  return menubarEnabled(ctx.home)
    ? "Menu-bar icon: on"
    : `Menu-bar icon: off (run ${ctx.busCmd} menubar on to turn it on)`;
}

/** `oa-bus menubar <on|off|status|run>` (#3531). */
export async function menubarCommand(
  opts: { sub: "on" | "off" | "status" | "run" },
  ctx: Ctx,
  deps: {
    startSession?: (ctx: Ctx) => MenubarSession;
    signals?: Pick<NodeJS.Process, "once" | "off">;
  } = {},
): Promise<number> {
  const stamp = () => new Date(ctx.now()).toISOString();
  if (opts.sub === "status") {
    if (!isMacPlatform(ctx.platform)) {
      say(ctx, ctx.copy.menubarMacOnly());
      return 0;
    }
    say(ctx, menubarLine(ctx));
    return 0;
  }
  if (opts.sub === "off") {
    setMenubarEnabled(ctx.home, false, stamp());
    say(ctx, ctx.copy.menubarOff());
    return 0;
  }
  if (!isMacPlatform(ctx.platform)) {
    sayErr(ctx, ctx.copy.menubarMacOnly());
    return 1;
  }
  if (opts.sub === "on") {
    setMenubarEnabled(ctx.home, true, stamp());
    const up = await askDaemon(ctx, { timeoutMs: 1000 }).then(
      () => true,
      () => false,
    );
    say(ctx, up ? ctx.copy.menubarOnRunning() : ctx.copy.menubarOnPending());
    return 0;
  }
  // `oa-bus menubar run`: foreground helper session.
  const signals = deps.signals ?? process;
  const session = (deps.startSession ?? startMenubarSession)(ctx);
  const onSignal = () => session.stop();
  signals.once("SIGINT", onSignal);
  signals.once("SIGTERM", onSignal);
  try {
    const info = await session.exited;
    if (isNoGuiFailure(info)) {
      sayErr(ctx, ctx.copy.failed("No macOS GUI session available."));
      return 1;
    }
    if (info.code && info.code !== 0) {
      sayErr(
        ctx,
        ctx.copy.failed(info.stderr || `menu-bar helper exited (${info.code})`),
      );
      return 1;
    }
    return 0;
  } finally {
    signals.off("SIGINT", onSignal);
    signals.off("SIGTERM", onSignal);
  }
}
