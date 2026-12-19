// The real @oa/server for the local-sync suite: `wrangler dev` on a fresh local
// D1, R2, KV and Durable Object store in a temp dir, bound to a free loopback
// port. Nothing here stands in for the server: the worker is apps/server's own
// entry, built from wrangler.template.jsonc (the config a real install uses).
//
// The same shape as apps/dashboard/e2e/real/fixtures.ts, without the dashboard
// build: the sync client only speaks the REST API, so the ASSETS binding gets
// an empty folder.
import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { type AddressInfo, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const SERVER = join(ROOT, "apps/server");
const WRANGLER = join(SERVER, "node_modules/.bin/wrangler");
const START_TIMEOUT_MS = 120_000;
const STOP_TIMEOUT_MS = 10_000;
const LOG_CAP = 256 * 1024;

export interface RealServer {
  /** `http://localhost:<port>`: a loopback origin the sync client accepts with allowDevHttp. */
  readonly origin: string;
  readonly port: number;
  /** A copy of the local store as it was right after the migrations, before any request. */
  readonly migratedState: string;
  /** Stops wrangler and workerd. The local store stays, so `start` brings the same data back. */
  stop(): Promise<void>;
  /** Starts the same server again on the same port and store. */
  start(): Promise<void>;
  /** The server's own output, for a failure message. */
  log(): string;
}

/** The child env: no telemetry, and never an interactive session. */
function childEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    WRANGLER_SEND_METRICS: "false",
    CI: "1",
  };
}

/**
 * wrangler's env: a home of its own inside the run's temp dir, so it reads no
 * Cloudflare sign-in from this machine and leaves no settings behind.
 */
function wranglerEnv(home: string): NodeJS.ProcessEnv {
  return {
    ...childEnv(),
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: join(home, ".config"),
  };
}

/**
 * Runs a command to its end without holding the event loop: a scenario that
 * starts a second server lets the others carry on meanwhile. stdout is dropped
 * (the migrations print over a megabyte of progress); stderr is the failure.
 */
function run(
  cmd: string,
  args: string[],
  opts: { cwd: string; env: NodeJS.ProcessEnv },
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const proc = spawn(cmd, args, {
      ...opts,
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    proc.stderr?.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString("utf8")).slice(-LOG_CAP);
    });
    proc.once("error", reject);
    proc.once("exit", (code, signal) => {
      if (code === 0) resolve();
      else
        reject(
          new Error(
            `server: ${cmd} ${args.join(" ")} ended with ${signal ?? code}\n${stderr}`,
          ),
        );
    });
  });
}

async function freePort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => resolve(port));
    });
  });
}

/** wrangler.template.jsonc with its placeholders filled for a local dev install. */
function devConfig(port: number, assetsDir: string): Record<string, unknown> {
  const fill: Record<string, string> = {
    WORKER_NAME: "oa-sync-real",
    APP_HOST: `localhost:${port}`,
    CONTENT_HOST: `content.localhost:${port}`,
    D1_NAME: "oa-sync-real",
    D1_ID: "00000000-0000-0000-0000-000000000000",
    R2_BUCKET: "oa-sync-real",
    KV_ID: "oa-sync-real-kv",
    OWNER_EMAIL: "owner@sync.test",
    // wrangler dev simulates send_email locally: nothing is sent.
    EMAIL_FROM: "noreply@mail.sync.test",
    // A reserved host, so a sign-in leg could never leave the machine.
    ACCESS_TEAM_DOMAIN: "access.sync.invalid",
    ACCESS_CLIENT_ID: "sync-client",
    CF_ACCOUNT_ID: "sync-account",
    RECALL_INDEX: "oa-sync-real-recall",
  };
  const raw = readFileSync(join(SERVER, "wrangler.template.jsonc"), "utf8");
  const filled = raw.replace(/\{\{(\w+)\}\}/g, (_, key: string) => {
    const value = fill[key];
    if (value === undefined) throw new Error(`server: no value for {{${key}}}`);
    return value;
  });
  const cfg = JSON.parse(filled);
  // Custom-domain routes would make wrangler dev rewrite the request host.
  delete cfg.routes;
  delete cfg.triggers;
  // Workers AI, Vectorize and Browser Rendering have no part in sync and no
  // local stand-in worth starting.
  delete cfg.ai;
  delete cfg.vectorize;
  delete cfg.browser;
  cfg.main = join(SERVER, cfg.main);
  cfg.assets.directory = assetsDir;
  for (const db of cfg.d1_databases)
    db.migrations_dir = join(SERVER, db.migrations_dir);
  // One machine drives every test user: far past a real install's per-IP
  // limits, which are the server suite's to prove.
  for (const rl of (cfg.ratelimits ?? []) as { simple?: { limit: number } }[])
    if (rl.simple) rl.simple.limit *= 100;
  const secret = () => randomBytes(32).toString("hex");
  cfg.vars = {
    ...cfg.vars,
    // dev: AUTH.devLogin exists, so a test can make a user and a token.
    ENVIRONMENT: "dev",
    // This positive fixture enables preview and the creation rollout so it
    // can put a real Doc on the server and record what sync does with it (G54).
    DOCS_PREVIEW: "1",
    FLAG_OVERRIDES: [
      cfg.vars.FLAG_OVERRIDES,
      "docs.enabled=true,desktop.app=true,desktop.local_sync=true",
    ]
      .filter(Boolean)
      .join(","),
    PLAN: "paid",
    ACCESS_CLIENT_SECRET: secret(),
    SESSION_SECRET: secret(),
    CONTENT_SIGNING_KEY: secret(),
  };
  return cfg;
}

/**
 * Generates the server's sources (version, tool manifest, skill), applies the
 * D1 migrations and starts `wrangler dev`. Resolves once the server answers
 * /healthz. Each call is a separate install: its own port and its own store.
 */
export async function startRealServer(): Promise<RealServer> {
  if (!process.env.OA_SYNC_REAL_SKIP_GEN) {
    await run("pnpm", ["--filter", "@oa/server", "run", "gen"], {
      cwd: ROOT,
      env: childEnv(),
    });
  }
  const dir = mkdtempSync(join(tmpdir(), "oa-sync-real-"));
  const assets = join(dir, "assets");
  const home = join(dir, "home");
  mkdirSync(assets);
  mkdirSync(home);
  writeFileSync(
    join(assets, "index.html"),
    "<!doctype html><title>sync</title>",
  );
  const port = await freePort();
  const origin = `http://localhost:${port}`;
  const config = join(dir, "wrangler.json");
  const state = join(dir, "state");
  writeFileSync(config, JSON.stringify(devConfig(port, assets), null, 2));
  // Applying every migration is most of the start-up. The first server does
  // it and keeps a copy of the fresh store; a later one starts from that copy.
  const migrated = process.env.OA_SYNC_REAL_MIGRATED_STATE;
  if (migrated) {
    cpSync(migrated, state, { recursive: true });
  } else {
    await run(
      WRANGLER,
      [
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
      { cwd: SERVER, env: wranglerEnv(home) },
    );
    cpSync(state, join(dir, "migrated"), { recursive: true });
  }

  let child: ChildProcess | undefined;
  let exited = true;
  let log = "";
  const append = (chunk: Buffer) => {
    log = (log + chunk.toString("utf8")).slice(-LOG_CAP);
  };

  // The group (wrangler and workerd), only while wrangler is alive: once it
  // has exited its group id may be reused.
  const kill = (signal: NodeJS.Signals) => {
    if (child?.pid === undefined || exited) return;
    try {
      process.kill(-child.pid, signal);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== "ESRCH" && code !== "EPERM") throw e;
    }
  };
  const onProcessExit = () => kill("SIGKILL");
  process.once("exit", onProcessExit);

  const start = async (): Promise<void> => {
    if (!exited) return;
    const proc = spawn(
      WRANGLER,
      [
        "dev",
        "-c",
        config,
        "--persist-to",
        state,
        "--port",
        String(port),
        "--ip",
        "127.0.0.1",
        "--inspector-port",
        "0",
        "--show-interactive-dev-session=false",
      ],
      {
        cwd: SERVER,
        stdio: ["ignore", "pipe", "pipe"],
        detached: true,
        env: wranglerEnv(home),
      },
    );
    child = proc;
    exited = false;
    proc.on("exit", () => {
      if (child === proc) exited = true;
    });
    proc.stdout?.on("data", append);
    proc.stderr?.on("data", append);
    // Ours, not whatever else answers on the port: this wrangler is alive and
    // has logged that it bound it. Its output wakes the check.
    const marker = `Ready on http://127.0.0.1:${port}`;
    const from = log.length;
    await new Promise<void>((resolve, reject) => {
      const fail = () =>
        reject(new Error(`server: wrangler dev did not start\n${log}`));
      const cleanup = () => {
        clearTimeout(deadline);
        proc.stdout?.off("data", check);
        proc.stderr?.off("data", check);
        proc.off("exit", check);
      };
      const check = () => {
        if (exited) {
          cleanup();
          fail();
        } else if (log.slice(from).includes(marker)) {
          cleanup();
          resolve();
        }
      };
      const deadline = setTimeout(() => {
        cleanup();
        fail();
      }, START_TIMEOUT_MS);
      proc.stdout?.on("data", check);
      proc.stderr?.on("data", check);
      proc.once("exit", check);
      check();
    });
    const health = await fetch(`${origin}/healthz`, {
      signal: AbortSignal.timeout(15_000),
    }).catch(() => undefined);
    if (!health?.ok || exited) {
      kill("SIGKILL");
      throw new Error(
        `server: wrangler dev is not healthy after Ready\n${log}`,
      );
    }
  };

  const stop = async (): Promise<void> => {
    const proc = child;
    if (!proc || exited) return;
    const exit = new Promise<void>((resolve) => {
      proc.once("exit", () => resolve());
    });
    const inTime = new Promise<void>((resolve, reject) => {
      const onExit = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        proc.off("exit", onExit);
        reject(new Error("wrangler exit timeout"));
      }, STOP_TIMEOUT_MS);
      proc.once("exit", onExit);
    }).then(
      () => true,
      () => false,
    );
    kill("SIGTERM");
    // Still up after SIGTERM: the whole group, while it is certainly ours.
    if (!(await inTime)) {
      kill("SIGKILL");
      await exit;
    }
  };

  try {
    await start();
  } catch (e) {
    kill("SIGKILL");
    process.removeListener("exit", onProcessExit);
    throw e;
  }

  return {
    origin,
    port,
    migratedState: migrated ?? join(dir, "migrated"),
    start,
    stop,
    log: () => log,
  };
}
