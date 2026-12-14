/// <reference types="node" />
// Boots the real apps/server for the desktop walk (#4270 P02): `wrangler dev`
// on loopback with a fresh local D1/R2/KV/DO store in a temp folder, serving
// the built dashboard, with artifact content on content.localhost. The config
// is the dashboard real suite's (devConfig), plus what this walk needs.
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import {
  createWriteStream,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  APP,
  devConfig,
  inUse,
  PORT,
  portBusy,
} from "../../../../apps/dashboard/e2e/real/fixtures.ts";

const ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const SERVER = join(ROOT, "apps/server");
// Launch the JS entry directly. Windows .cmd shims need a shell.
const WRANGLER = join(SERVER, "node_modules/wrangler/bin/wrangler.js");

/**
 * Flags the walk turns on, on top of the dashboard suite's (Design, Slides):
 * the desktop sign-in endpoints and every surface in the matrix that still
 * sits behind a flag. Off is the server tests' to prove.
 */
const FLAGS = [
  "desktop.app=true",
  "app.command_palette=true",
  "desktop.local_sync=true",
  "memory.enabled=true",
  "artifacts.inline_edit=true",
];

/** The child env: never the dashboard's mock build. */
function devEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.VITE_MOCK;
  return env;
}

function walkConfig(): Record<string, unknown> {
  process.env.OA_E2E_FLAG_OVERRIDES = [
    process.env.OA_E2E_FLAG_OVERRIDES ?? "",
    ...FLAGS,
  ]
    .filter(Boolean)
    .join(",");
  const cfg = devConfig() as { vars: Record<string, string> };
  cfg.vars = {
    ...cfg.vars,
    // Docs: a paid plan and the creation switch (services/docs-available.ts).
    PLAN: "paid",
    DOCS_PREVIEW: "1",
  };
  return cfg;
}

/** Builds, migrates and starts the server; resolves to its teardown once /healthz answers. */
export async function startRealServer(): Promise<() => Promise<void>> {
  if (await portBusy(PORT)) throw inUse(PORT);
  if (!process.env.OA_E2E_SKIP_BUILD) {
    const pnpm = process.env.npm_execpath;
    const run = (args: string[]) =>
      execFileSync(
        pnpm ? process.execPath : "pnpm",
        pnpm ? [pnpm, ...args] : args,
        {
          cwd: ROOT,
          stdio: "inherit",
          env: devEnv(),
        },
      );
    run(["--filter", "@oa/shared", "build"]);
    run(["--filter", "@oa/server", "build"]);
  }
  const dir = mkdtempSync(join(tmpdir(), "oa-desktop-real-"));
  const config = join(dir, "wrangler.json");
  // Keep the worker's local state and logs out of the developer's account.
  const workerEnv = {
    ...devEnv(),
    CI: "1",
    HOME: dir,
    USERPROFILE: dir,
    XDG_CONFIG_HOME: join(dir, ".config"),
    WRANGLER_SEND_METRICS: "false",
  };
  const state = join(dir, "state");
  const logPath = join(dir, "wrangler.log");
  let child: ChildProcess | undefined;
  let exited = false;
  // The group (wrangler and workerd), only while wrangler is alive: once it
  // has exited its group id may be reused, so a signal could hit something else.
  const kill = (signal: NodeJS.Signals = "SIGTERM") => {
    if (child?.pid === undefined || exited) return;
    try {
      if (process.platform === "win32") {
        // Windows has no POSIX process groups. Stop only our live Wrangler
        // process and its descendants, including workerd.
        execFileSync("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], {
          stdio: "ignore",
          windowsHide: true,
        });
      } else {
        process.kill(-child.pid, signal);
      }
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== "ESRCH" && code !== "EPERM") throw e;
    }
  };
  const onExit = () => kill();
  process.once("exit", onExit);
  const logged = () => {
    try {
      return readFileSync(logPath, "utf8");
    } catch {
      return "";
    }
  };
  try {
    writeFileSync(config, JSON.stringify(walkConfig(), null, 2));
    execFileSync(
      process.execPath,
      [
        WRANGLER,
        "d1",
        "migrations",
        "apply",
        "DB",
        "--local",
        "-c",
        config,
        "--persist-to",
        state,
      ],
      { cwd: SERVER, stdio: "inherit", env: workerEnv },
    );
    // Again right before spawn: the build takes minutes, and a sibling
    // worktree's server may have taken the port meanwhile.
    if (await portBusy(PORT)) throw inUse(PORT);
    child = spawn(
      process.execPath,
      [
        WRANGLER,
        "dev",
        "-c",
        config,
        "--persist-to",
        state,
        "--port",
        String(PORT),
        "--ip",
        "127.0.0.1",
        "--show-interactive-dev-session=false",
      ],
      {
        cwd: SERVER,
        stdio: ["ignore", "pipe", "pipe"],
        detached: process.platform !== "win32",
        windowsHide: true,
        env: workerEnv,
      },
    );
    const proc = child;
    const log = createWriteStream(logPath, { flags: "a" });
    proc.stdout?.pipe(log, { end: false });
    proc.stderr?.pipe(log, { end: false });
    // Ours, not whatever else answers on PORT: wrangler says it bound the
    // port. Each chunk of its output wakes the check; nothing polls.
    const marker = `Ready on http://127.0.0.1:${PORT}`;
    await new Promise<void>((resolve, reject) => {
      let seen = "";
      const done = (err?: Error) => {
        clearTimeout(deadline);
        proc.stdout?.off("data", onData);
        proc.off("exit", onGone);
        if (err) reject(err);
        else resolve();
      };
      const notStarted = () =>
        new Error(
          `desktop real walk: wrangler dev did not start\n${logged() || seen}`,
        );
      const onData = (chunk: Buffer) => {
        seen += chunk.toString("utf8");
        if (seen.includes(marker)) done();
      };
      const onGone = () => {
        exited = true;
        done(notStarted());
      };
      const deadline = setTimeout(() => done(notStarted()), 120_000);
      proc.stdout?.on("data", onData);
      proc.once("exit", onGone);
    });
    proc.on("exit", () => {
      exited = true;
    });
    const health = await fetch(`${APP}/healthz`, {
      signal: AbortSignal.timeout(15_000),
    }).catch(() => undefined);
    if (!health?.ok || exited)
      throw new Error(
        `desktop real walk: wrangler dev is not healthy after Ready\n${logged()}`,
      );
    return async () => {
      const gone = exited
        ? Promise.resolve(true)
        : once(proc, "exit", { signal: AbortSignal.timeout(10_000) }).then(
            () => true,
            () => false,
          );
      kill();
      // Still up after SIGTERM: kill the whole group (workerd too) while the
      // group is certainly still ours.
      if (!(await gone)) kill("SIGKILL");
      process.removeListener("exit", onExit);
      log.end();
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    };
  } catch (e) {
    kill("SIGKILL");
    process.removeListener("exit", onExit);
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    throw e;
  }
}
