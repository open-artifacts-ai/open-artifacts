import {
  daemonSocketPath,
  socketDirProblem,
} from "@oa/bus-adapter-claude-code";
import { checkSavedSessionAvailable, type SavedSession } from "@oa/bus-daemon";
import {
  DaemonSilentError,
  daemonCancelLaunch,
  daemonRegisterLaunch,
  daemonRestoreState,
  type SavedSessionInfo,
  type StartableKind,
  stripTerminalControls,
} from "@oa/bus-ipc";
import { type Ctx, say, sayErr, tilde } from "../context.ts";
import { kindLabel } from "../copy.ts";
import {
  detectTerminalTarget,
  launchTerminalTab,
  type TabLaunchSpec,
  type TerminalTarget,
} from "../launcher.ts";

/** Queries the local daemon for live count and saved sessions. */
export async function queryRestoreState(ctx: Ctx, cwd?: string) {
  const problem = socketDirProblem(ctx.home);
  if (problem) throw new Error(problem);
  const path = daemonSocketPath(ctx.home);
  const fn = ctx.restoreState ?? daemonRestoreState;
  return await fn({ path, ...(cwd ? { cwd } : {}) });
}

/** Registers a local handover (`replace` or `start`) with the daemon. */
export async function registerLocalLaunch(
  ctx: Ctx,
  opts: {
    mode: "replace" | "start";
    kind: StartableKind;
    roleName: string;
    cwd: string;
    replacesRef?: string;
  },
) {
  const problem = socketDirProblem(ctx.home);
  if (problem) throw new Error(problem);
  const path = daemonSocketPath(ctx.home);
  const fn = ctx.registerLaunch ?? daemonRegisterLaunch;
  return await fn({ path, ...opts });
}

/** Releases a previously registered local launch reservation when spawn fails. */
export async function cancelLocalLaunch(
  ctx: Ctx,
  opts: {
    mode: "replace" | "start";
    kind: StartableKind;
    roleName: string;
    cwd: string;
    replacesRef?: string;
  },
) {
  const problem = socketDirProblem(ctx.home);
  if (problem) return { removed: false };
  const path = daemonSocketPath(ctx.home);
  const fn = ctx.cancelLaunch ?? daemonCancelLaunch;
  return await fn({ path, ...opts });
}

/** Friendly message when the local daemon isn't reachable for restore/start. */
export function explainDaemonError(ctx: Ctx, err: unknown): void {
  if (err instanceof DaemonSilentError) {
    sayErr(ctx, ctx.copy.daemonStarting());
    return;
  }
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  if (code === "ENOENT" || code === "ECONNREFUSED") {
    sayErr(ctx, ctx.copy.restoreNoDaemon());
    return;
  }
  sayErr(
    ctx,
    ctx.copy.failed(err instanceof Error ? err.message : String(err)),
  );
}

export type RestoreRow = {
  session: SavedSessionInfo;
  available: boolean;
  checked: boolean;
};

export type RestoreView = {
  running: number;
  machine: string;
  rows: RestoreRow[];
};

export type ReplacedSummary = {
  role: string;
  app: string;
  dir: string;
};

export type RestoreOutcome =
  | { ok: true; resumed: number; replaced: ReplacedSummary[] }
  | { ok: false; error: string; resumed: number; replaced: ReplacedSummary[] };

/**
 * Loads the live running count and saved sessions with on-disk availability.
 * Shared by `oa-bus restore` and the macOS menu-bar helper (#3531).
 */
export async function loadRestoreView(ctx: Ctx): Promise<RestoreView> {
  const state = await queryRestoreState(ctx);
  const checkAvail =
    ctx.checkSessionAvailable ??
    ((s: SavedSessionInfo) =>
      checkSavedSessionAvailable(
        s as Pick<SavedSession, "ref" | "kind" | "cwd">,
        { env: ctx.env, userHome: ctx.userHome },
      ));
  const rows: RestoreRow[] = state.saved.map((session) => {
    const available = checkAvail(session);
    return { session, available, checked: available };
  });
  return { running: state.running, machine: state.machine, rows };
}

/**
 * Reopens selected available sessions and registers + launches replacements
 * for unavailable ones. Shared by `oa-bus restore` and the macOS menu-bar
 * helper (#3531) so both run through the exact same code path.
 */
export async function executeRestoreRows(
  ctx: Ctx,
  selected: readonly RestoreRow[],
): Promise<RestoreOutcome> {
  if (selected.length === 0) {
    return {
      ok: false,
      error: "Choose at least one saved session.",
      resumed: 0,
      replaced: [],
    };
  }
  const target = ctx.launchTab
    ? undefined
    : await detectTerminalTarget({
        platform: ctx.platform,
        env: ctx.env,
        which: ctx.which,
        exec: ctx.exec,
      });

  let resumed = 0;
  const replaced: ReplacedSummary[] = [];
  for (const row of selected) {
    const { session, available } = row;
    if (available) {
      await openTab(
        ctx,
        {
          mode: "resume",
          kind: session.kind,
          cwd: session.cwd,
          ref: session.ref,
          roleName: session.name,
        },
        target,
      );
      resumed++;
    } else {
      const reg = await registerLocalLaunch(ctx, {
        mode: "replace",
        kind: session.kind,
        roleName: session.name,
        cwd: session.cwd,
        replacesRef: session.ref,
      });
      if (!reg.ok) {
        return {
          ok: false,
          error: `Could not register replacement for ${session.name} (${reg.reason ?? "error"}).`,
          resumed,
          replaced,
        };
      }
      await openTab(
        ctx,
        {
          mode: "replace",
          kind: session.kind,
          cwd: session.cwd,
          roleName: session.name,
        },
        target,
      );
      replaced.push({
        role: stripTerminalControls(session.name),
        app: kindLabel(session.kind),
        dir: tilde(ctx, stripTerminalControls(session.cwd)),
      });
    }
  }
  return { ok: true, resumed, replaced };
}

function parseToggleIndices(input: string, max: number): number[] | undefined {
  const parts = input
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.length === 0) return undefined;
  const out: number[] = [];
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return undefined;
    const n = Number(part);
    if (n < 1 || n > max) return undefined;
    out.push(n - 1);
  }
  return out;
}

function renderChecklist(
  ctx: Ctx,
  machine: string,
  rows: readonly RestoreRow[],
): void {
  say(ctx, "", ctx.copy.restoreChoose(stripTerminalControls(machine)));
  rows.forEach((row, i) => {
    const mark = row.checked ? "[x]" : "[ ]";
    const name = stripTerminalControls(row.session.name);
    const app = kindLabel(row.session.kind);
    const dir = tilde(ctx, stripTerminalControls(row.session.cwd));
    if (row.available) {
      say(ctx, `  ${i + 1}. ${mark} ${name} · ${app}  (${dir})`);
    } else {
      say(
        ctx,
        `  ${i + 1}. ${mark} ${name} · ${app} · Saved session unavailable — Start replacement  (${dir})`,
      );
    }
  });
}

async function openTab(
  ctx: Ctx,
  spec: TabLaunchSpec,
  target: TerminalTarget | undefined,
): Promise<TerminalTarget> {
  if (ctx.launchTab) return await ctx.launchTab(spec);
  return await launchTerminalTab(spec, {
    platform: ctx.platform,
    env: ctx.env,
    userHome: ctx.userHome,
    home: ctx.home,
    which: ctx.which,
    exec: ctx.exec,
    ...(target ? { target } : {}),
  });
}

/**
 * `oa-bus restore` (#3530): lists saved sessions from this machine, lets the
 * person pick some or all (or "Later"), reopens resumable ones in their own
 * terminal tab, and offers "Start replacement" for unavailable saved sessions.
 */
export async function restore(ctx: Ctx): Promise<number> {
  let view: RestoreView;
  try {
    view = await loadRestoreView(ctx);
  } catch (e) {
    explainDaemonError(ctx, e);
    return 1;
  }

  const { running, machine, rows } = view;
  say(ctx, ctx.copy.restoreCounts(running, rows.length));
  if (rows.length === 0) {
    say(ctx, ctx.copy.restoreNone());
    return 0;
  }

  if (!ctx.readLine) {
    renderChecklist(ctx, machine, rows);
    sayErr(ctx, ctx.copy.restoreNeedTty());
    return 1;
  }

  renderChecklist(ctx, machine, rows);

  let selected: RestoreRow[] = [];
  let emptyAttempts = 0;
  const hasUnavailable = rows.some((r) => !r.available);

  for (;;) {
    const prompt = hasUnavailable
      ? 'Press Enter to restore selected, numbers to toggle, "Start replacement", or "Later": '
      : 'Press Enter to restore selected, numbers to toggle (e.g. 2 or 1,3), or "Later": ';
    const answer = (await ctx.readLine(prompt)).trim();
    const lower = answer.toLowerCase();

    if (lower === "later" || lower === "l" || lower === "q") {
      say(ctx, ctx.copy.restoreLater());
      return 0;
    }

    if (lower === "start replacement" || lower === "replace") {
      const missing = rows.filter((r) => !r.available);
      if (missing.length === 0) {
        say(ctx, ctx.copy.restoreNoUnavailable());
        continue;
      }
      selected = missing;
      break;
    }

    if (lower === "all") {
      for (const r of rows) r.checked = true;
      renderChecklist(ctx, machine, rows);
      continue;
    }

    if (lower === "none") {
      for (const r of rows) r.checked = false;
      renderChecklist(ctx, machine, rows);
      continue;
    }

    if (answer === "") {
      const picked = rows.filter((r) => r.checked);
      if (picked.length === 0) {
        emptyAttempts++;
        say(ctx, ctx.copy.restoreEmptySelection());
        // Avoid spinning forever on closed stdin (EOF returns "").
        if (emptyAttempts >= 3) return 0;
        continue;
      }
      selected = picked;
      break;
    }

    const indices = parseToggleIndices(answer, rows.length);
    if (!indices) {
      say(ctx, ctx.copy.restoreBadInput(rows.length));
      continue;
    }
    for (const idx of indices) {
      const row = rows[idx];
      if (row) row.checked = !row.checked;
    }
    renderChecklist(ctx, machine, rows);
  }

  const outcome = await executeRestoreRows(ctx, selected);
  for (const r of outcome.replaced) {
    say(ctx, ctx.copy.restoreReplacementStarted(r.role, r.app, r.dir));
  }
  if (!outcome.ok) {
    sayErr(ctx, ctx.copy.failed(outcome.error));
    return 1;
  }
  if (outcome.resumed > 0) say(ctx, ctx.copy.restoreReopened());
  return 0;
}
