/// <reference types="node" />
// Real-server e2e: `wrangler dev` for @oa/server (ENVIRONMENT=dev) on a fresh
// local D1/R2/KV/DO persisted to a temp dir, serving the built dashboard.
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  watch,
  writeFileSync,
} from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import {
  AUTH,
  LIMITS,
  type PublishInput,
  type PublishResult,
  R,
  type Role,
  TIER_FEATURES,
  type TokenCreated,
} from "@oa/shared";
import { test as base, expect, type Page } from "@playwright/test";

export const PORT = Number(process.env.OA_E2E_PORT ?? 8787);
// The app on plain `localhost` (an OAuth loopback host): the MCP resource can
// then be http://localhost:PORT/mcp, matching what the OAuth provider derives
// from request URLs. `app.localhost` is NOT loopback per
// @cloudflare/workers-oauth-provider, so its resource must be https and can
// never match dev's http origin (token audience mismatch). The content host
// keeps a separate origin for the app/content split.
export const APP_HOST = `localhost:${PORT}`;
export const CONTENT_HOST = `content.localhost:${PORT}`;
export const APP = `http://${APP_HOST}`;
/**
 * A page on another loopback origin that frames `?src=` (an /a/<id>/full on
 * APP), allowed by EMBED_ORIGINS. Served by global-setup: a page.route page
 * counts as public, and Chrome's local network access check would block it
 * from framing localhost.
 */
export const EMBEDDER_PORT = PORT + 1;
export const EMBEDDER = `http://embedder.localhost:${EMBEDDER_PORT}`;
/** OIDC issuer host: reserved, so the IdP leg of a login never leaves the machine. */
export const ACCESS_TEAM_DOMAIN = "access.e2e.invalid";

const ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const SERVER = join(ROOT, "apps/server");
const WRANGLER = join(SERVER, "node_modules/.bin/wrangler");

const isSqliteBusy = (err: unknown) => {
  if (!err || typeof err !== "object") return false;
  const e = err as {
    message?: unknown;
    stderr?: unknown;
    stdout?: unknown;
  };
  const text = `${String(e.message ?? "")}\n${String(e.stderr ?? "")}\n${String(e.stdout ?? "")}`;
  return /SQLITE_BUSY|database is locked/i.test(text);
};

/** Run a callback against the disposable local D1 SQLite database with a busy timeout. */
export function withLocalD1<T>(fn: (db: DatabaseSync) => T): T {
  const dir = process.env.OA_E2E_LOCAL_STORE_DIR;
  if (!dir) throw new Error("Missing local Playwright store");
  const d1Dir = join(dir, "state/v3/d1/miniflare-D1DatabaseObject");
  const file = readdirSync(d1Dir).find((name) => name.endsWith(".sqlite"));
  if (!file) throw new Error(`Missing local D1 database in ${d1Dir}`);
  const db = new DatabaseSync(join(d1Dir, file), { timeout: 15_000 });
  try {
    db.exec("PRAGMA busy_timeout = 15000;");
    return fn(db);
  } finally {
    db.close();
  }
}

/** Run a fixture command against the disposable local D1 and R2 stores. */
export function runLocalWrangler(...args: string[]) {
  const dir = process.env.OA_E2E_LOCAL_STORE_DIR;
  if (!dir) throw new Error("Missing local Playwright store");
  const maxAttempts = 6;
  for (let attempt = 1; ; attempt++) {
    try {
      return execFileSync(
        WRANGLER,
        [
          ...args,
          "--local",
          "-c",
          join(dir, "wrangler.json"),
          "--persist-to",
          join(dir, "state"),
        ],
        { cwd: SERVER, encoding: "utf8", env: { ...devEnv(), CI: "1" } },
      );
    } catch (err) {
      if (attempt < maxAttempts && isSqliteBusy(err)) continue;
      throw err;
    }
  }
}

const run = (cmd: string, args: string[], cwd = ROOT) =>
  execFileSync(cmd, args, { cwd, stdio: "inherit", env: devEnv() });

/** The child env: never the mock build. */
function devEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.VITE_MOCK;
  return env;
}

/** wrangler.template.jsonc with placeholders filled, routes dropped and dev vars. */
export function devConfig(): Record<string, unknown> {
  const fill: Record<string, string> = {
    WORKER_NAME: "oa-e2e",
    APP_HOST,
    CONTENT_HOST,
    D1_NAME: "oa-e2e",
    D1_ID: "00000000-0000-0000-0000-000000000000",
    R2_BUCKET: "oa-e2e",
    KV_ID: "oa-e2e-kv",
    OWNER_EMAIL: "owner@e2e.test",
    // wrangler dev simulates send_email locally: nothing is sent.
    EMAIL_FROM: "noreply@mail.e2e.test",
    ACCESS_TEAM_DOMAIN,
    ACCESS_CLIENT_ID: "e2e-client",
    CF_ACCOUNT_ID: "e2e-account",
    RECALL_INDEX: "oa-e2e-recall",
  };
  const raw = readFileSync(join(SERVER, "wrangler.template.jsonc"), "utf8");
  const filled = raw.replace(/\{\{(\w+)\}\}/g, (_, k: string) => {
    const v = fill[k];
    if (v === undefined) throw new Error(`fixtures: no value for {{${k}}}`);
    return v;
  });
  const cfg = JSON.parse(filled);
  // Custom-domain routes would make wrangler dev rewrite the request host.
  delete cfg.routes;
  delete cfg.triggers;
  // Workers AI and Vectorize have no local simulation: the suite runs keyword-only.
  delete cfg.ai;
  delete cfg.vectorize;
  const hosted = process.env.OA_E2E_HOSTED === "1";
  cfg.main = join(SERVER, hosted ? "test/hosted-e2e.ts" : cfg.main);
  cfg.assets.directory = join(SERVER, cfg.assets.directory);
  for (const db of cfg.d1_databases)
    db.migrations_dir = join(SERVER, db.migrations_dir);
  // The suite runs far faster than a person: past a real install's per-IP
  // limits (device codes, token polls, sign-ins), which only slow a local run.
  // The limits themselves are the server tests' to prove, not this suite's.
  for (const rl of (cfg.ratelimits ?? []) as {
    simple?: { limit: number };
  }[])
    if (rl.simple) rl.simple.limit *= 100;
  const secret = () => randomBytes(32).toString("hex");
  cfg.vars = {
    ...cfg.vars,
    ENVIRONMENT: "dev",
    // A test-only page that frames /a/<id>/full (artifact-links.spec, embed mode).
    EMBED_ORIGINS: EMBEDDER,
    EMBED_ALLOW_SAME_SITE: "1",
    // The spaces suite (playwright.spaces.config.ts) also passes OA_E2E_FEATURES
    // for a direct-sign-in install with hosted features on.
    FLAG_OVERRIDES: [
      // Docs specs opt into creation; production stays default-off.
      "docs.enabled=true",
      // The isolated real-test install exercises native Design and Slides in the full suite.
      // Explicit config/environment overrides below can still turn them off.
      "design.enabled=true",
      "design.html_artboards=true",
      "slides.enabled=true",
      // #5257: exercise editing on the real slide, objects and text.
      "slides.manual_edit=true",
      "artifacts.inline_edit=true",
      // Exercise the hosted viewer's Info panel (#4826).
      hosted && "viewer.top_nav_v2=true",
      // #4296: readable links (/@<handle>/<slug>) for slug-urls.spec.ts. Off
      // is proved by the server tests and the mocked e2e/slug-urls-4296 spec.
      "artifacts.slug_urls=true",
      // #4790: exercise Inbox and viewer permalinks against real comment IDs.
      "comments.permalinks=true",
      // #4994: exercise the same rollout for members and signed-out readers.
      "comments.reaction_cards=true",
      // #4730: real stream and link Asks in the bell and both Inbox layouts.
      "asks.system=true",
      "artifacts.streams=true",
      // #4263: the first-party React runtime at /_oa/react-v1/ for
      // react-runtime-4263.spec.ts. Off is the server tests' (404 on every path).
      "artifacts.react_runtime=true",
      typeof cfg.vars?.FLAG_OVERRIDES === "string"
        ? cfg.vars.FLAG_OVERRIDES
        : "",
      process.env.OA_E2E_FLAG_OVERRIDES ?? "",
    ]
      .filter(Boolean)
      .join(","),
    FEATURES: [
      typeof cfg.vars?.FEATURES === "string" ? cfg.vars.FEATURES : "",
      process.env.OA_E2E_FEATURES ?? "",
    ]
      .filter(Boolean)
      .join(","),
    ...(process.env.OA_E2E_FEATURES ? { AUTH_PROVIDERS: "email" } : {}),
    // Live Docs needs a paid self-host. Leave other installs on the template.
    ...(!hosted && process.env.OA_E2E_PLAN === "paid" && { PLAN: "paid" }),
    // Keep the template's PLAN=free on hosted: HOSTED alone must select Workers Paid
    // on both /healthz and /me, even with a stale provisioned plan (#4829).
    ...(hosted && {
      HOSTED: "1",
      TIER: "team",
      FEATURES: [
        ...TIER_FEATURES.team,
        "usage_off",
        // Allow hosted runs to provision the same optional bus as self-host.
        process.env.OA_E2E_FEATURES,
      ]
        .filter(Boolean)
        .join(","),
      AUTH_PROVIDERS: "email",
      AUTH_DOMAIN_JOIN: "invite",
    }),
    ACCESS_CLIENT_SECRET: secret(),
    // Random per run. globalSetup puts it in the env first, so a spec can mint
    // a signed link the way the server does (share-optout.spec.ts).
    SESSION_SECRET: process.env.OA_E2E_SESSION_SECRET ?? secret(),
    CONTENT_SIGNING_KEY: secret(),
  };
  return cfg;
}

/** Whether anything accepts connections on `port`, on 127.0.0.1 or ::1. */
const busyOn = (host: string, port: number) =>
  new Promise<boolean>((resolve) => {
    const sock = connect({ host, port });
    sock.once("connect", () => {
      sock.destroy();
      resolve(true);
    });
    sock.once("error", () => resolve(false));
  });
export const portBusy = async (port: number) =>
  (await busyOn("127.0.0.1", port)) || (await busyOn("::1", port));

export const inUse = (port: number) =>
  new Error(
    `fixtures: port ${port} is already in use (a leftover wrangler dev, or a sibling worktree's?). Stop it, or set OA_E2E_PORT to a free port.`,
  );

/** Builds, migrates and starts the server; resolves to its teardown once /healthz answers. */
export async function startServer(): Promise<() => Promise<void>> {
  if (await portBusy(PORT)) throw inUse(PORT);
  if (!process.env.OA_E2E_SKIP_BUILD) {
    run("pnpm", ["--filter", "@oa/shared", "build"]);
    run("pnpm", ["--filter", "@oa/server", "build"]);
  }
  const dir = mkdtempSync(join(tmpdir(), "oa-e2e-"));
  let child: ChildProcess | undefined;
  let exited = false;
  // The group (wrangler and workerd), only while wrangler is alive: once it has
  // exited, its group id may be reused (on a shared machine, by anyone's
  // processes), so signalling -pid then could hit something else.
  const kill = (signal: NodeJS.Signals = "SIGTERM") => {
    if (child?.pid === undefined || exited) return;
    try {
      process.kill(-child.pid, signal);
    } catch (e) {
      // Gone already, or no longer ours.
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== "ESRCH" && code !== "EPERM") throw e;
    }
  };
  const onExit = () => kill();
  process.once("exit", onExit);
  try {
    const config = join(dir, "wrangler.json");
    const state = join(dir, "state");
    writeFileSync(config, JSON.stringify(devConfig(), null, 2));
    execFileSync(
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
      { cwd: SERVER, stdio: "inherit", env: { ...devEnv(), CI: "1" } },
    );
    // Again right before spawn: the build above takes minutes, and a sibling
    // worktree's server may have taken the port meanwhile.
    if (await portBusy(PORT)) throw inUse(PORT);
    const logPath = join(dir, "wrangler.log");
    const log = openSync(logPath, "a");
    child = spawn(
      WRANGLER,
      [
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
        stdio: ["ignore", log, log],
        detached: true,
        env: devEnv(),
      },
    );
    const proc = child;
    proc.on("exit", () => {
      exited = true;
    });
    // Ours, not whatever else answers on PORT: our wrangler is alive and has
    // logged that it bound the port. The log file is watched for that line (a
    // file change wakes the check; nothing polls on a timer), then /healthz
    // is asked once, bounded.
    const marker = `Ready on http://127.0.0.1:${PORT}`;
    await new Promise<void>((resolve, reject) => {
      const logged = () => readFileSync(logPath, "utf8");
      const watcher = watch(logPath);
      const cleanup = () => {
        clearTimeout(deadline);
        watcher.close();
        proc.off("exit", check);
      };
      const check = () => {
        if (exited) {
          cleanup();
          reject(
            new Error(`fixtures: wrangler dev did not start\n${logged()}`),
          );
        } else if (logged().includes(marker)) {
          cleanup();
          resolve();
        }
      };
      const deadline = setTimeout(() => {
        cleanup();
        reject(new Error(`fixtures: wrangler dev did not start\n${logged()}`));
      }, 120_000);
      watcher.on("change", check);
      proc.once("exit", check);
      // The line may already be there before the watch began.
      check();
    });
    const ask = await fetch(`${APP}/healthz`, {
      signal: AbortSignal.timeout(15_000),
    }).catch(() => undefined);
    if (!ask?.ok || exited)
      throw new Error(
        `fixtures: wrangler dev is not healthy after Ready\n${readFileSync(logPath, "utf8")}`,
      );
    // Playwright workers can seed archived fixtures directly in this run's
    // local store. The running app has no fixture-seeding endpoint.
    process.env.OA_E2E_LOCAL_STORE_DIR = dir;
    return async () => {
      const gone = exited
        ? Promise.resolve(true)
        : new Promise<void>((resolve, reject) => {
            const onDone = () => {
              clearTimeout(timer);
              resolve();
            };
            const timer = setTimeout(() => {
              proc.removeListener("exit", onDone);
              reject(new Error("wrangler exit timeout"));
            }, 10_000).unref();
            proc.once("exit", onDone);
          }).then(
            () => true,
            () => false,
          );
      kill();
      // Still up after SIGTERM: kill the whole group (workerd too) while the
      // group is certainly still ours.
      if (!(await gone)) kill("SIGKILL");
      process.removeListener("exit", onExit);
      rmSync(dir, { recursive: true, force: true });
    };
  } catch (e) {
    kill("SIGKILL");
    process.removeListener("exit", onExit);
    rmSync(dir, { recursive: true, force: true });
    throw e;
  }
}

/** Alphanumeric, so it is one search token. */
export const uniq = () => randomBytes(6).toString("hex");

/** A fresh address per test and project, so specs never see each other's data. */
export const freshEmail = (tag: string) => `${tag}-${uniq()}@e2e.test`;

/** Signs `page`'s context in through AUTH.devLogin (the request shares the context's cookies). */
/**
 * Signs in. Dev login names users after the email's local part, which the
 * dashboard asks to replace with a real name (a dialog over every page), so
 * this sets one unless `named` is false.
 */
export async function loginAs(
  page: Page,
  email: string,
  role: Role,
  { named = true }: { named?: boolean } = {},
) {
  const q = new URLSearchParams({ email, role, next: "/" });
  const res = await page.request.get(`${APP}${AUTH.devLogin}?${q}`, {
    maxRedirects: 0,
  });
  expect(res.status(), await res.text()).toBe(302);
  if (!named) return;
  const me = await page.request.patch(`${APP}${R.me}`, {
    headers: { "X-OA-Request": "1" },
    data: { displayName: `E2E ${email.split("@")[0]}` },
  });
  expect(me.ok(), await me.text()).toBe(true);
}

/** A PAT for the signed-in user of `page`. */
export async function createToken(page: Page, label = "e2e") {
  const res = await page.request.post(`${APP}${R.tokens}`, {
    headers: { "X-OA-Request": "1" },
    data: { label },
  });
  expect(res.ok(), await res.text()).toBe(true);
  return ((await res.json()) as TokenCreated).token;
}

export async function publishViaApi(
  pat: string,
  input: PublishInput,
): Promise<PublishResult> {
  // Every fixture publishes inline; a larger one must go through R.uploads instead.
  const body = JSON.stringify(input);
  expect(
    new TextEncoder().encode(body).length,
    "publishViaApi: inline publish over LIMITS.inlineBytes",
  ).toBeLessThan(LIMITS.inlineBytes);
  const res = await fetch(`${APP}${R.artifacts}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${pat}`,
      "content-type": "application/json",
    },
    body,
  });
  const text = await res.text();
  expect(res.ok, text).toBe(true);
  return JSON.parse(text) as PublishResult;
}

export type Member = { email: string; pat: string };

export const test = base.extend<{ member: Member }>({
  // A fresh member signed in on `page`, with a PAT for API publishing.
  member: async ({ page }, use, info) => {
    const email = freshEmail(info.project.name);
    await loginAs(page, email, "member");
    await use({ email, pat: await createToken(page) });
  },
});
export { expect };

/** The artifact iframe in the viewer. */
export const artifactFrame = (page: Page) =>
  page.frameLocator("iframe.oa-vframe");

/** macOS WebKit uses Option+Tab to include buttons in keyboard traversal. */
export const controlTabKey = (browserName: string) =>
  browserName === "webkit" && process.platform === "darwin" ? "Alt+Tab" : "Tab";

/** Slides save only from a person's own browser session (dev only, auth.ts ?fresh=1). */
export async function signInAsPerson(page: Page, email: string) {
  const q = new URLSearchParams({ email, fresh: "1", next: "/" });
  const res = await page.request.get(`${APP}${AUTH.devLogin}?${q}`, {
    maxRedirects: 0,
  });
  expect(res.status(), await res.text()).toBe(302);
}
