import { statSync } from "node:fs";
import { join, resolve } from "node:path";
import type { StartableKind } from "@oa/bus-ipc";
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

function parseApp(raw: string): StartableKind | undefined {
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
  if (s === "4" || s === "opencode") return "opencode";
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

export type StartInput = {
  name: string;
  app: string;
  dir: string;
  message: string;
};

export type StartOutcome =
  | {
      ok: true;
      roleName: string;
      kind: StartableKind;
      folder: string;
      appLabel: string;
      displayDir: string;
    }
  | { ok: false; reason: "bad_app"; given: string; error: string }
  | { ok: false; reason: "missing_fields"; error: string }
  | { ok: false; reason: "bad_role"; roleName: string; error: string }
  | { ok: false; reason: "not_dir"; displayDir: string; error: string }
  | { ok: false; reason: "role_exists"; error: string }
  | { ok: false; reason: "failed"; error: string };

/**
 * Validates role name/app/folder/message, refuses duplicates via the local
 * daemon handover check, and launches a new terminal tab. Shared by
 * `oa-bus start` and the macOS menu-bar helper (#3531).
 */
export async function executeStart(
  input: StartInput,
  ctx: Ctx,
): Promise<StartOutcome> {
  const roleName = input.name.trim();
  const kind = parseApp(input.app);
  if (!kind) {
    const given = input.app.trim();
    return {
      ok: false,
      reason: "bad_app",
      given,
      error: `Unknown app "${given}". Choose Claude Code (1), Codex (2), Pi (3), or OpenCode (4).`,
    };
  }

  const folder = resolveFolder(input.dir, ctx);
  const firstMessage = input.message.trim();

  if (!roleName || !folder || !firstMessage) {
    return {
      ok: false,
      reason: "missing_fields",
      error: "Enter a role name, folder and first message.",
    };
  }

  if (!BusNameSchema.safeParse(roleName).success) {
    return {
      ok: false,
      reason: "bad_role",
      roleName,
      error: `Invalid role name "${roleName}". Start with a letter or digit and use at most 64 characters.`,
    };
  }

  if (!isDirectory(folder)) {
    const displayDir = tilde(ctx, folder);
    return {
      ok: false,
      reason: "not_dir",
      displayDir,
      error: `${displayDir} is not a directory.`,
    };
  }

  const reg = await registerLocalLaunch(ctx, {
    mode: "start",
    kind,
    roleName,
    cwd: folder,
  });
  if (!reg.ok) {
    if (reg.reason === "role_exists") {
      return {
        ok: false,
        reason: "role_exists",
        error: "That role already exists. Choose another name.",
      };
    }
    return {
      ok: false,
      reason: "failed",
      error: `Could not start ${roleName} (${reg.reason ?? "error"}).`,
    };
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

  return {
    ok: true,
    roleName,
    kind,
    folder,
    appLabel: kindLabel(kind),
    displayDir: tilde(ctx, folder),
  };
}

/**
 * `oa-bus start` (#3530): asks for a role name, app,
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

  const name = opts.name !== undefined ? opts.name : await read("Role name: ");
  const rawApp =
    opts.app !== undefined
      ? opts.app
      : await read("App (1: Claude Code, 2: Codex, 3: Pi, 4: OpenCode) [1]: ");
  // Validate app early in interactive CLI before prompting folder/message.
  if (!parseApp(rawApp)) {
    sayErr(ctx, ctx.copy.startBadApp(rawApp.trim()));
    return 1;
  }
  const rawDir =
    opts.dir !== undefined
      ? opts.dir
      : await read(`Project folder [${tilde(ctx, ctx.cwd)}]: `);
  const message =
    opts.message !== undefined ? opts.message : await read("First message: ");

  const outcome = await executeStart(
    { name, app: rawApp, dir: rawDir, message },
    ctx,
  );
  if (!outcome.ok) {
    switch (outcome.reason) {
      case "bad_app":
        sayErr(ctx, ctx.copy.startBadApp(outcome.given));
        break;
      case "missing_fields":
        sayErr(ctx, ctx.copy.startMissingFields());
        break;
      case "bad_role":
        sayErr(ctx, ctx.copy.startBadRole(outcome.roleName));
        break;
      case "not_dir":
        sayErr(ctx, ctx.copy.startNotDir(outcome.displayDir));
        break;
      case "role_exists":
        sayErr(ctx, ctx.copy.startRoleExists());
        break;
      case "failed":
        sayErr(ctx, ctx.copy.failed(outcome.error));
        break;
    }
    return 1;
  }

  say(
    ctx,
    ctx.copy.startLaunched(
      outcome.roleName,
      outcome.appLabel,
      outcome.displayDir,
    ),
  );
  return 0;
}
