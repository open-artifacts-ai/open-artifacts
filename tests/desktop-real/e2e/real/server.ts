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
  type WriteStream,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { finished } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import {
  devConfig,
  inUse,
  PORT,
  portBusy,
} from "../../../../apps/dashboard/e2e/real/fixtures.ts";
import { realTimeout } from "./timeouts.ts";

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

function walkConfig(memory: boolean): Record<string, unknown> {
  process.env.OA_E2E_FLAG_OVERRIDES = [
    process.env.OA_E2E_FLAG_OVERRIDES ?? "",
    ...FLAGS,
  ]
    .filter(Boolean)
    .join(",");
  const cfg = devConfig() as { vars: Record<string, string> };
  if (!memory)
    cfg.vars.FLAG_OVERRIDES = cfg.vars.FLAG_OVERRIDES.replaceAll(
      "memory.enabled=true",
      "memory.enabled=false",
    );
  cfg.vars = {
    ...cfg.vars,
    // Docs: a paid plan and the creation switch (services/docs-available.ts).
    ...(process.env.HOSTED === "1"
      ? {
          HOSTED: "1",
          FEATURES: [cfg.vars.FEATURES, "bus"].filter(Boolean).join(","),
        }
      : {}),
    PLAN: "paid",
    DOCS_PREVIEW: "1",
  };
  return cfg;
}

export function removeServerDir(dir: string) {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  } catch (error) {
    // Windows can retain a Miniflare cache lock even after taskkill /T.
    const code = (error as NodeJS.ErrnoException).code;
    if (process.platform !== "win32" || (code !== "EBUSY" && code !== "EPERM"))
      throw error;
    console.warn(`desktop real walk: Windows still holds ${dir} (${code})`);
  }
}

/** Builds, migrates and starts the server; resolves to its teardown once /healthz answers. */
export async function startRealServer(
  port = PORT,
  { memory = true } = {},
): Promise<() => Promise<void>> {
  if (await portBusy(port)) throw inUse(port);
  if (port === PORT && !process.env.OA_E2E_SKIP_BUILD) {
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
    run(["--filter", "@oa/desktop", "run", "stage:bus", "--force-build"]);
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
  let log: WriteStream | undefined;
  let exited = false;
  let closed = false;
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
  const stop = async () => {
    try {
      // Unlike exit, close also waits for descendants to release the pipes.
      // Keep draining both pipes into the log until then.
      if (child && !closed) {
        kill();
        try {
          await once(child, "close", { signal: AbortSignal.timeout(10_000) });
        } catch (error) {
          if (!(error instanceof Error && error.name === "AbortError"))
            throw error;
          kill("SIGKILL");
          await once(child, "close", { signal: AbortSignal.timeout(10_000) });
        }
      }
    } finally {
      process.removeListener("exit", onExit);
      if (log) await finished(log.end());
      removeServerDir(dir);
    }
  };
  const logged = () => {
    try {
      return readFileSync(logPath, "utf8");
    } catch {
      return "";
    }
  };
  try {
    writeFileSync(
      config,
      JSON.stringify(walkConfig(memory), null, 2).replaceAll(
        `localhost:${PORT}`,
        `localhost:${port}`,
      ),
    );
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
    if (await portBusy(port)) throw inUse(port);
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
        String(port),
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
    proc.once("exit", () => {
      exited = true;
    });
    proc.once("close", () => {
      closed = true;
    });
    log = createWriteStream(logPath, { flags: "a" });
    proc.stdout?.pipe(log, { end: false });
    proc.stderr?.pipe(log, { end: false });
    // Only this child's bind message can release the health check. Playwright
    // workers can enable color, and Wrangler may log to either pipe. Keep a
    // separate buffer for each so interleaved writes cannot split the URL.
    const marker = `Ready on http://127.0.0.1:${port}`;
    await new Promise<void>((resolve, reject) => {
      const seen = { stdout: "", stderr: "" };
      const done = (err?: Error) => {
        clearTimeout(deadline);
        proc.stdout?.off("data", onOut);
        proc.stderr?.off("data", onErr);
        proc.off("exit", onGone);
        proc.off("error", done);
        if (err) reject(err);
        else resolve();
      };
      const notStarted = () =>
        new Error(
          `desktop real walk: wrangler dev did not start\n${logged() || seen.stdout + seen.stderr}`,
        );
      const listen = (pipe: keyof typeof seen) => (chunk: Buffer) => {
        seen[pipe] += chunk.toString("utf8");
        if (stripVTControlCharacters(seen[pipe]).includes(marker)) done();
      };
      const onOut = listen("stdout");
      const onErr = listen("stderr");
      const onGone = () => done(notStarted());
      const deadline = setTimeout(() => done(notStarted()), 120_000);
      proc.stdout?.on("data", onOut);
      proc.stderr?.on("data", onErr);
      proc.once("exit", onGone);
      proc.once("error", done);
    });
    const health = await fetch(`http://localhost:${port}/healthz`, {
      signal: AbortSignal.timeout(realTimeout()),
    }).catch(() => undefined);
    if (!health?.ok || exited)
      throw new Error(
        `desktop real walk: wrangler dev is not healthy after Ready\n${logged()}`,
      );
    return stop;
  } catch (e) {
    await stop();
    throw e;
  }
}
