import { statSync } from "node:fs";
import { join, resolve } from "node:path";
import type { RestorableKind } from "@oa/bus-ipc";
import { BusNameSchema } from "@oa/bus-protocol";
import { type Ctx, say, sayErr, tilde } from "../context.ts";
import { kindLabel } from "../copy.ts";
import { launchTerminalTab, type TabLaunchSpec } from "../launcher.ts";
import {
  explainDaemonError,
  queryRestoreState,
  registerLocalLaunch,
} from "./restore.ts";

export type StartOpts = {
  name?: string;
  app?: string;
  dir?: string;
  message?: string;
};

function parseApp(raw: string): RestorableKind | undefined {
  const s = raw.trim().toLowerCase();
  if (
    s === "" ||
    s === "1" ||
    s === "claude" ||
    s === "claude-code" ||
    s === "claude code"
  )
    return "claude-code";
  if (s === "2" || s === "codex") return "codex";
  if (s === "3" || s === "pi") return "pi";
  return undefined;
}

function resolveFolder(raw: string, ctx: Ctx): string {
  const trimmed = raw.trim();
  if (!trimmed) return ctx.cwd;
  if (trimmed === "~") return ctx.userHome;
  if (trimmed.startsWith("~/")) return join(ctx.userHome, trimmed.slice(2));
  return resolve(ctx.cwd, trimmed);
}

function isDirectory(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/**
 * `oa-bus start` (#3530): asks for a role name, app (Claude Code, Codex, Pi),
 * project folder, and first message; refuses duplicate role names; registers
 * a local launch handover with the daemon and opens a new terminal tab.
 */
export async function start(opts: StartOpts, ctx: Ctx): Promise<number> {
  let state: Awaited<ReturnType<typeof queryRestoreState>>;
  try {
    state = await queryRestoreState(ctx, ctx.cwd);
  } catch (e) {
    explainDaemonError(ctx, e);
    return 1;
  }

  say(ctx, ctx.copy.restoreCounts(state.running, state.saved.length));

  const needPrompt =
    opts.name === undefined ||
    opts.app === undefined ||
    opts.dir === undefined ||
    opts.message === undefined;
  if (needPrompt && !ctx.readLine) {
    sayErr(ctx, ctx.copy.startNeedTty());
    return 1;
  }

  const read = ctx.readLine as (q: string) => Promise<string>;

  const roleName = (
    opts.name !== undefined ? opts.name : await read("Role name: ")
  ).trim();

  const rawApp =
    opts.app !== undefined
      ? opts.app
      : await read("App (1: Claude Code, 2: Codex, 3: Pi) [1]: ");
  const kind = parseApp(rawApp);
  if (!kind) {
    sayErr(ctx, ctx.copy.startBadApp(rawApp.trim()));
    return 1;
  }

  const rawDir =
    opts.dir !== undefined
      ? opts.dir
      : await read(`Project folder [${tilde(ctx, ctx.cwd)}]: `);
  const folder = resolveFolder(rawDir, ctx);

  const firstMessage = (
    opts.message !== undefined ? opts.message : await read("First message: ")
  ).trim();

  if (!roleName || !folder || !firstMessage) {
    sayErr(ctx, ctx.copy.startMissingFields());
    return 1;
  }

  if (!BusNameSchema.safeParse(roleName).success) {
    sayErr(ctx, ctx.copy.startBadRole(roleName));
    return 1;
  }

  if (!isDirectory(folder)) {
    sayErr(ctx, ctx.copy.startNotDir(tilde(ctx, folder)));
    return 1;
  }

  const reg = await registerLocalLaunch(ctx, {
    mode: "start",
    kind,
    roleName,
    cwd: folder,
  });
  if (!reg.ok) {
    if (reg.reason === "role_exists") {
      sayErr(ctx, ctx.copy.startRoleExists());
      return 1;
    }
    sayErr(
      ctx,
      ctx.copy.failed(
        `Could not start ${roleName} (${reg.reason ?? "error"}).`,
      ),
    );
    return 1;
  }

  const spec: TabLaunchSpec = {
    mode: "start",
    kind,
    cwd: folder,
    roleName,
    firstMessage,
  };
  if (ctx.launchTab) {
    await ctx.launchTab(spec);
  } else {
    await launchTerminalTab(spec, {
      platform: ctx.platform,
      env: ctx.env,
      userHome: ctx.userHome,
      home: ctx.home,
      which: ctx.which,
      exec: ctx.exec,
    });
  }

  say(
    ctx,
    ctx.copy.startLaunched(roleName, kindLabel(kind), tilde(ctx, folder)),
  );
  return 0;
}
