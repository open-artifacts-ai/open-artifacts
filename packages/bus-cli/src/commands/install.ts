import { existsSync, readdirSync } from "node:fs";
import { dirname, join, win32 } from "node:path";
import {
  canonicalHome,
  daemonSocketPath,
  enrolledProxyTargets,
  isNamedPipePath,
} from "@oa/bus-adapter-claude-code";
import { codexBinFile } from "@oa/bus-daemon";
import { BUS_CMD, type StatusReply } from "@oa/bus-ipc";
import { verifiedInstallHint } from "@oa/bus-protocol";
import { installedConnector } from "@oa/shared/connector-detection";
import { copyFor, installedForm, useBusCmd } from "../bus-cmd.ts";
import {
  askDaemon,
  type Ctx,
  isolated,
  say,
  sayErr,
  socketFolderLines,
  tilde,
  tildeReason,
} from "../context.ts";
import type { RosterAgent } from "../copy.ts";
import { spinner } from "../live.ts";
import { originOf, readMachine } from "../machine.ts";
import {
  checkAdapters,
  type Harness,
  installAdapters,
  readAssets,
  unshownNotes,
} from "../steps/adapters.ts";
import { installClaudeWaitingHooks } from "../steps/claude-hooks.ts";
import { installClaudePlugins } from "../steps/claude-plugins.ts";
import { readCodexVersion } from "../steps/codex.ts";
import { codexMcpProblems } from "../steps/codex-check.ts";
import { habitsOptedOut, removeHabitsBlocks } from "../steps/habits.ts";
import { hermesEnabled } from "../steps/hermes.ts";
import { noteMade, pruneMade } from "../steps/leftovers.ts";
import { memorySetupHint } from "../steps/machine-proxy.ts";
import {
  isMacPlatform,
  readMenubarSetting,
  setMenubarEnabled,
} from "../steps/menubar.ts";
import { openclawVerify } from "../steps/openclaw.ts";
import { detectOpenCode } from "../steps/opencode.ts";
import { orcaInstallNotes } from "../steps/orca.ts";
import { installShim } from "../steps/path-shim.ts";
import { isDefaultHome } from "../steps/service.ts";
import { fetchSkillText, installSkill } from "../steps/skill.ts";
import { checkSteps, runSteps, type Step } from "../steps/step.ts";
import { parseAddress } from "./add.ts";
import { type HabitsMode, habitsCommand, removeOldHabits } from "./habits.ts";
import { DifferentMain, LoginFailed, login } from "./login.ts";
import { provisionSshHosts, type SshExec } from "./ssh-install.ts";
import { probeHealthz } from "./status.ts";

/** Transcript state 6: four attempts, waiting 2, 4 and 8 s between them. */
export const CODE_RETRY_MS = [2000, 4000, 8000];
export const DAEMON_WAIT_MS = 60_000;
const DAEMON_POLL_MS = 250;
const DAEMON_POLL_MAX_MS = 2000;
/** Before this, a daemon that is not up yet may still be spawning. */
const DAEMON_GONE_AFTER_MS = 10_000;
const ROSTER_ROWS = 20;

export type InstallOpts = {
  hub?: string;
  noOpen?: boolean;
  /** The machine label; defaults to the sanitized hostname. */
  label?: string;
  /** Skip the launchd or systemd step: the user runs the daemon. */
  noService?: boolean;
  /** --alongside (needs a non-default --home): set up this bus only, no harness settings. */
  alongside?: boolean;
  /** --habits, --no-habits or --show-habits: only the always-on block, nothing else reruns. */
  habits?: HabitsMode;
  /** #3531: --menubar or --no-menubar: macOS menu-bar icon preference. */
  menubar?: boolean;
  /** #3995: --ssh host1,host2: provision remote Linux/macOS hosts from this signed-in machine. */
  ssh?: string[];
  /** Test seam for SSH execution. */
  sshExec?: SshExec;
  /** --t3code-oauth: explicitly authorize T3 Code via interactive OAuth (for threads above approval-required). */
  t3codeOauth?: boolean;
  /** The result as one JSON line on stdout; the human lines go to stderr. */
  json?: boolean;
};

const hostOf = (hub: string) => {
  try {
    return new URL(hub).host;
  } catch {
    return hub;
  }
};

/** The approval flow, as the transcript prints it. Shared with `oa-bus login`. */
export async function loginStep(
  ctx: Ctx,
  opts: InstallOpts & {
    /** `oa-bus login`: always approve again. */
    force?: boolean;
  },
): Promise<boolean> {
  const c = ctx.copy;
  const machine = readMachine(ctx.home);
  const asked = opts.hub ?? ctx.env.OA_BUS_INSTANCE;
  if (machine.state === "ok" && !machine.revoked && !opts.force) {
    // Never keep the old hub silently when another was asked for.
    if (asked && originOf(asked) !== originOf(machine.hub)) {
      sayErr(ctx, c.hubMismatch(hostOf(machine.hub), hostOf(asked), asked));
      return false;
    }
    say(ctx, c.alreadyConnected(machine.label), "");
    return true;
  }
  // A revoked machine re-approves on the hub it was approved for.
  const hub = asked ?? (machine.state === "ok" ? machine.hub : undefined);
  if (!hub) {
    sayErr(ctx, c.noHub());
    return false;
  }
  const host = hostOf(hub);
  const tty = Boolean(ctx.stdout.isTTY);
  const live = spinner(ctx);
  let deadline = 0;
  try {
    const result = await login({
      hub,
      home: ctx.home,
      mainOnly: !opts.force,
      label: opts.label,
      exec: ctx.exec,
      noOpen: opts.noOpen,
      codeRetryMs: CODE_RETRY_MS,
      fetch: ctx.fetch,
      openBrowser: ctx.openBrowser,
      sleep: ctx.sleep,
      now: ctx.now,
      print: ctx.print,
      events: {
        retrying: ({ attempt, total, waitMs }) => {
          const lines = c.unreachable(host, waitMs / 1000, attempt + 1, total);
          if (tty) live.draw(lines);
          else say(ctx, lines);
        },
        code: ({ url, userCode, opened, noOpen }) => {
          live.clear();
          say(
            ctx,
            opened
              ? [c.opening(), c.ifNotOpened(url)]
              : [noOpen ? c.openThisUrl() : c.noBrowser(), c.url(url)],
            "",
            c.codeBox(userCode),
            "",
          );
          deadline = ctx.now() + 10 * 60_000;
          if (tty) live.spin(deadline);
          else say(ctx, c.waitingPlain());
        },
        poll: (ok) => live.failing(!ok),
      },
    });
    live.clear();
    say(
      ctx,
      c.approved(result.label),
      c.tokenSaved(
        tilde(ctx, result.instanceFile ?? join(ctx.home, "machine.json")),
        result.machineToken,
      ),
      c.connected(originOf(result.hub)),
      "",
    );
    return true;
  } catch (e) {
    live.clear();
    if (e instanceof DifferentMain) {
      const parsed = parseAddress(hub);
      sayErr(ctx, c.loginMismatch("hub" in parsed ? parsed.hub : undefined));
    } else if (e instanceof LoginFailed) {
      // On Windows before the launcher and PATH shim exist,
      // never tell a first-run user to run bare `oa-bus`: point to the
      // verified install command from `/llms.txt` instead (#4260).
      const retryOrigin =
        ctx.platform.startsWith("win32") &&
        !installedForm(ctx.home, ctx.platform)
          ? originOf(hub)
          : undefined;
      if (e.kind === "denied") sayErr(ctx, c.denied(retryOrigin));
      else if (e.kind === "expired")
        sayErr(ctx, c.expired(e.detail.userCode ?? "", retryOrigin));
      else
        sayErr(
          ctx,
          c.unreachableFinal(
            host,
            e.detail.attempts ?? 1,
            e.detail.error ?? "",
          ),
        );
    } else sayErr(ctx, c.failed(e instanceof Error ? e.message : String(e)));
    return false;
  } finally {
    live.clear();
  }
}

async function harnessesStep(
  ctx: Ctx,
  { hub, noOpen, t3codeOauth, json }: InstallOpts,
): Promise<boolean> {
  const c = ctx.copy;
  const hubOrigin = hub ? originOf(hub) : machineOrigin(ctx);
  const out = await installAdapters({
    home: ctx.userHome,
    busHome: ctx.home,
    env: ctx.env,
    ...(hubOrigin ? { hub: hubOrigin } : {}),
    // The service runs this same copy.
    busBin: ctx.service.cli(),
    assets: readAssets(),
    which: ctx.which,
    ...(ctx.findOnPath ? { findOnPath: ctx.findOnPath } : {}),
    exec: ctx.exec,
    fetch: ctx.fetch,
    ...((ctx.stdinIsTTY || t3codeOauth) && !noOpen
      ? { openBrowser: ctx.openBrowser }
      : {}),
    ...(t3codeOauth ? { t3codeOauth: true } : {}),
    print: (line: string) => say(ctx, line),
    codexApp: ctx.codexApp,
    isolated: isolated(ctx),
  });
  if (out.t3codeAuthFailed) t3codeFailure.set(ctx, out.t3codeAuthFailed);
  else t3codeFailure.delete(ctx);
  const orcaOrigins = [
    ...(hubOrigin ? [hubOrigin] : []),
    ...enrolledProxyTargets(ctx.home).map((t) => t.origin),
  ];
  const orcaHint = orcaInstallNotes(ctx, {
    installedHarnesses: out.installed,
    origins: orcaOrigins,
  });
  if (out.installed.length > 0) say(ctx, c.configured(out.installed));
  else if (out.skipped.length === 0) {
    const windows = ctx.platform.startsWith("win32");
    const pathJoin = windows ? win32.join : join;
    const desktop =
      (!ctx.platform.startsWith("darwin") &&
        (ctx.which("cursor") ||
          existsSync(pathJoin(ctx.userHome, ".cursor")))) ||
      existsSync(join(ctx.userHome, ".config", "Claude")) ||
      existsSync(
        join(ctx.userHome, "Library", "Application Support", "Claude"),
      ) ||
      existsSync(
        join(
          ctx.env.APPDATA ?? join(ctx.userHome, "AppData", "Roaming"),
          "Claude",
        ),
      ) ||
      (ctx.platform.startsWith("darwin") &&
        ["Cursor.app", "Claude.app"].some((app) =>
          existsSync(join("/Applications", app)),
        )) ||
      ["cursor", "claude-desktop"].some((id) =>
        installedConnector(id, {
          platform: windows ? "win32" : (ctx.platform.split(" ")[0] ?? ""),
          home: ctx.userHome,
          local:
            ctx.env.LOCALAPPDATA ?? pathJoin(ctx.userHome, "AppData", "Local"),
          path: ctx.env.PATH ?? ctx.env.Path,
          join: pathJoin,
          exists: existsSync,
          entries: (dir) => {
            try {
              return readdirSync(dir);
            } catch {
              return [];
            }
          },
        }),
      );
    if (desktop)
      say(
        ctx,
        "Open Connectors in Open Artifacts Desktop to set up Cursor or Claude Desktop.",
      );
    else if (orcaHint.guidedFallback) say(ctx, orcaHint.guidedFallback);
    else say(ctx, c.noHarness());
  }
  for (const note of orcaHint.notes) say(ctx, [note]);
  if (out.sharedPiFile) say(ctx, c.sharedPiFile());
  if (out.codexNoWake) say(ctx, c.codexNoWake());
  if (out.hermesRestart) say(ctx, c.hermesRestart());
  if (out.cyberstrikeRestart) say(ctx, c.cyberstrikeRestart());
  if (out.openclawRestart) say(ctx, c.openclawRestart());
  if (out.openclawNix) say(ctx, c.openclawNix());
  for (const n of unshownNotes(out.notes)) say(ctx, [n]);
  if (out.installed.includes("codex"))
    for (const { head, fixes } of await codexMcpProblems(ctx))
      say(ctx, c.check("warn", head, fixes));
  for (const s of out.skipped) {
    // reportT3CodeFailure emits the full reason once, including in JSON mode.
    if (s.harness === "t3code" && out.t3codeAuthFailed) continue;
    say(ctx, await skippedLines(ctx, s.harness, s.reason));
  }
  if (out.installed.includes("opencode")) {
    if (out.opencodeV1) say(ctx, c.opencodeV1Restart());
    else if (out.opencodeRestartByUser)
      say(ctx, c.opencodeRestartYourself(out.opencodeIsolated));
    else if (out.opencodeRestarted) say(ctx, c.restarted());
    else if (
      out.notes.some((n) => n.startsWith("opencode service restart failed"))
    )
      say(ctx, c.opencodeNotRunning());
  }

  // The skill goes next to the tools, fetched from the instance, never vendored.
  // A fetch failure does not stop later steps: it is recorded and the run exits
  // non-zero at the end, after the daemon (or whatever follows) has had its turn.
  const codexVersion = out.installed.includes("codex")
    ? await readCodexVersion({
        configFile: codexBinFile(ctx.home),
        exec: ctx.exec,
        path: ctx.env.PATH,
        app: ctx.codexApp,
      })
    : undefined;
  // Use only the freshly fetched, redirect-free skill, never a possibly
  // stale file on disk. A CLI-only install has no skill request to reuse.
  let memory = false;
  const skill = await installSkill(
    {
      home: ctx.userHome,
      env: ctx.env,
      codexVersion,
      fetchSkill: async (url) => {
        const text = await fetchSkillText(ctx.fetch, url);
        memory = text.includes(`\`${hubOrigin}/memory/mcp\``);
        return text;
      },
    },
    hubOrigin,
    out.installed,
  );
  for (const n of skill.notes) say(ctx, [n]);
  if (skill.failedUrl) skillFailure.set(ctx, skill.failedUrl);
  else if (!json && hubOrigin) {
    const hint = memorySetupHint(hubOrigin);
    if (hint && out.installed.length === 0) {
      const health = await probeHealthz(ctx, hubOrigin, {
        hints: true,
        timeoutMs: 500,
      });
      memory = health.memory === true && !health.problem;
    }
    if (hint && memory) say(ctx, hint);
  }
  // The Claude Code plugins (session shortcuts, output style), through Claude Code's own
  // marketplace commands. A failure here is a note, never a stop.
  try {
    const plugins = await installClaudePlugins(
      {
        home: ctx.userHome,
        busHome: ctx.home,
        env: ctx.env,
        exec: ctx.exec,
        version: ctx.version,
        origin: hubOrigin,
        copy: c,
      },
      out.installed,
    );
    for (const n of plugins.notes) say(ctx, [n]);
    if (plugins.ok) say(ctx, c.pluginsInstalled());
    if (plugins.styleOn) say(ctx, c.outputStyleOn());
    else if (plugins.keptStyleFirst)
      say(ctx, c.outputStyleKept(plugins.keptStyle));
  } catch (e) {
    say(ctx, c.pluginsSetupFailed(e instanceof Error ? e.message : String(e)));
  }
  // #3363: Claude Code permission-wait hooks in ~/.claude/settings.json.
  if (out.installed.includes("claude")) {
    let skipped = true;
    try {
      const result = installClaudeWaitingHooks({
        home: ctx.userHome,
        busHome: ctx.home,
        env: ctx.env,
        busBin: ctx.service.cli(),
      });
      skipped = Boolean(result.skipped);
    } catch {
      // Errors may include paths or settings. Hook setup is optional.
    }
    if (skipped) say(ctx, c.claudeHooksWarning("skipped"));
  }
  return true;
}

/** A skill fetch that failed, reported once the remaining steps have run. */
const skillFailure = new WeakMap<Ctx, string>();

/** A T3 Code auth failure recorded during harnesses setup; independent harnesses and daemon still run. */
const t3codeFailure = new WeakMap<Ctx, string>();

/** Prints the skill failure and its rerun line, when the harnesses step recorded one. */
function reportSkillFailure(ctx: Ctx): boolean {
  const url = skillFailure.get(ctx);
  if (!url) return false;
  const retry =
    ctx.platform.startsWith("win32") && !installedForm(ctx.home, ctx.platform)
      ? `Re-run ${verifiedInstallHint(originOf(url))} to write the skill.`
      : `Rerun ${ctx.busCmd} install to write the skill.`;
  sayErr(ctx, [
    `Could not fetch the skill from ${url}.`,
    `The bus tools are set up. ${retry}`,
  ]);
  return true;
}

/** Prints the T3 Code auth failure on stderr when harnesses setup recorded one. */
function reportT3CodeFailure(ctx: Ctx): string | undefined {
  const reason = t3codeFailure.get(ctx);
  if (!reason) return undefined;
  t3codeFailure.delete(ctx);
  sayErr(ctx, [`T3 Code setup failed: ${reason}`]);
  return reason;
}

/** The approved machine's hub origin, or undefined when there is no machine. */
function machineOrigin(ctx: Ctx): string | undefined {
  const m = readMachine(ctx.home);
  return m.state === "ok" ? originOf(m.hub) : undefined;
}

async function skippedLines(ctx: Ctx, h: Harness, reason: string) {
  if (h !== "opencode") return ctx.copy.skipped(h, tildeReason(ctx, h, reason));
  const oc = await detectOpenCode(ctx);
  if (oc.kind === "absent" || oc.kind === "unknown")
    return ctx.copy.opencodeUnknown();
  if (oc.kind === "unsupported")
    return ctx.copy.opencodeTooOld(oc.version, oc.minimum);
  // Not the version: a malformed config, a dangling link…
  return ctx.copy.skipped(h, reason);
}

/** The daemon socket as the user named its home (`~/.oa-bus/daemon.sock` or Windows named pipe), not canonical. */
function shownSocket(ctx: Ctx): string {
  const path = daemonSocketPath(ctx.home);
  if (isNamedPipePath(path)) return path;
  const real = `${canonicalHome(ctx.home)}/`;
  return tilde(
    ctx,
    path.startsWith(real) ? join(ctx.home, path.slice(real.length)) : path,
  );
}

/**
 * Polls the daemon socket, backing off, until it answers or `DAEMON_WAIT_MS`
 * passes. `gone`: the process exited or the service manager says it failed;
 * `gone` is also true when liveness is unknown; a live but silent daemon at the bound is not gone (#2358).
 */
export async function waitForDaemon(
  ctx: Ctx,
): Promise<{ st?: StatusReply; gone: boolean }> {
  const start = ctx.now();
  let poll = DAEMON_POLL_MS;
  let down = 0;
  for (;;) {
    try {
      return {
        st: await askDaemon(ctx, { cwd: ctx.cwd, timeoutMs: 1000 }),
        gone: false,
      };
    } catch {}
    const waited = ctx.now() - start;
    if (waited >= DAEMON_GONE_AFTER_MS) {
      const alive = await ctx.service.alive?.().catch(() => undefined);
      down = alive === false ? down + 1 : 0;
      if (down >= 3) return { gone: true };
    }
    if (waited >= DAEMON_WAIT_MS) {
      const alive = await ctx.service.alive?.().catch(() => undefined);
      return { gone: alive !== true };
    }
    await ctx.sleep(poll);
    poll = Math.min(poll * 2, DAEMON_POLL_MAX_MS);
  }
}

/**
 * #3531: applies explicit `--menubar` / `--no-menubar`, or offers the macOS
 * menu-bar helper once in an interactive Mac terminal when not yet decided
 * (covering both fresh `oa-bus install` and `oa-bus upgrade`).
 */
async function configureMenubarForInstall(
  ctx: Ctx,
  opts: InstallOpts,
): Promise<void> {
  const stamp = () => new Date(ctx.now()).toISOString();
  if (opts.menubar === true) {
    setMenubarEnabled(ctx.home, true, stamp());
    say(ctx, ctx.copy.menubarEnabledOnInstall());
    return;
  }
  if (opts.menubar === false) {
    setMenubarEnabled(ctx.home, false, stamp());
    say(ctx, ctx.copy.menubarOff());
    return;
  }
  if (
    isMacPlatform(ctx.platform) &&
    readMenubarSetting(ctx.home) === undefined &&
    ctx.stdinIsTTY === true &&
    ctx.stdout.isTTY === true &&
    ctx.readLine &&
    !opts.json
  ) {
    const answer = (await ctx.readLine(ctx.copy.menubarPrompt()))
      .trim()
      .toLowerCase();
    const enable = answer === "" || answer === "y" || answer === "yes";
    setMenubarEnabled(ctx.home, enable, stamp());
    say(
      ctx,
      enable ? ctx.copy.menubarEnabledOnInstall() : ctx.copy.menubarOff(),
    );
  }
}

async function daemonStep(
  ctx: Ctx,
  opts: InstallOpts,
  noService = Boolean(opts.noService),
  offerMenubar = true,
): Promise<boolean> {
  const c = ctx.copy;
  if (offerMenubar) await configureMenubarForInstall(ctx, opts);
  if (noService) {
    // No service call at all: report the daemon if the user already runs one.
    const st = await askDaemon(ctx, { cwd: ctx.cwd, timeoutMs: 1000 }).catch(
      () => undefined,
    );
    if (!st) {
      say(ctx, c.serviceSkipped());
      return true;
    }
    // Started by the user: the "without a service" variant, not "run install".
    say(ctx, c.daemonRunning(st.pid, undefined, true), "");
    say(ctx, roster(ctx, st), "", c.statusHint());
    return true;
  }
  const { running, skipped, idle } = await ctx.service.ensure();
  if (skipped) say(ctx, c.serviceOtherHome(skipped, false, !idle));
  // Nothing was started: report a daemon already running, or how to start one.
  if (idle) return daemonStep(ctx, opts, true, false);
  if (running !== undefined) {
    sayErr(ctx, c.daemonInTheWay(shownSocket(ctx), running));
    return false;
  }
  const unsafe = socketFolderLines(ctx);
  if (unsafe) {
    sayErr(ctx, unsafe);
    return false;
  }
  const { st, gone } = await waitForDaemon(ctx);
  if (!st) {
    if (gone) {
      const installed = installedForm(ctx.home, ctx.platform);
      const isWin = ctx.platform.startsWith("win32");
      const doctorCopy = isWin && installed ? copyFor(ctx, installed) : c;
      sayErr(
        ctx,
        doctorCopy.daemonTimeout(
          DAEMON_WAIT_MS / 1000,
          isWin && !installed ? (machineOrigin(ctx) ?? "") : undefined,
        ),
      );
      return false;
    }
    // Alive but silent: a busy machine. Not a failure.
    say(ctx, c.daemonStarting());
    return true;
  }
  say(ctx, c.daemonRunning(st.pid, ctx.service.kind, ctx.service.fallback), "");
  say(ctx, roster(ctx, st), "", c.statusHint());
  return true;
}

type Roster = StatusReply["namespaces"][number];

/** One namespace's summary line and table, as the transcript prints them. */
export function rosterBlock(
  ctx: Ctx,
  ns: Roster,
): { lines: string[]; queued: boolean } {
  const c = ctx.copy;
  if (ns.agents.length === 0)
    return { lines: c.noAgents(ns.namespace), queued: false };
  const rows: RosterAgent[] = [...ns.agents].sort(
    (a, b) =>
      Number(a.state === "queued") - Number(b.state === "queued") ||
      a.name.localeCompare(b.name),
  );
  const queued = rows.filter((r) => r.state === "queued").length;
  // A row's status on the line under it.
  const shown = rows.slice(0, ROSTER_ROWS);
  const now = ctx.now();
  return {
    lines: [
      c.rosterHeader(ns.namespace, rows.length - queued, queued),
      ...(ns.source ? [c.namespaceSource(ns.source)] : []),
      ...shown.flatMap((r) => {
        const says = c.rosterSays(r, now);
        return [c.rosterRow(r), ...(says ? [says] : [])];
      }),
      ...(rows.length > ROSTER_ROWS
        ? [c.rosterMore(rows.length - ROSTER_ROWS)]
        : []),
    ],
    queued: queued > 0,
  };
}

/**
 * Every namespace's block, a blank line between them, and the queued
 * footnote once, after the last table with a queued row.
 */
export function rosters(ctx: Ctx, namespaces: Roster[]): string[] {
  const blocks = namespaces.map((ns) => rosterBlock(ctx, ns));
  const last = blocks.map((b) => b.queued).lastIndexOf(true);
  return blocks.flatMap((b, i) => [
    ...(i > 0 ? [""] : []),
    ...b.lines,
    ...(i === last ? ctx.copy.queuedFootnote() : []),
  ]);
}

/** The cwd's namespace, for install's closing table. */
export function roster(ctx: Ctx, st: StatusReply): string[] {
  const ns = st.namespaces.find((n) => n.namespace === st.namespace);
  return ns ? rosters(ctx, [ns]) : [ctx.copy.noNamespace()];
}

/** States that fail `install --check`. */
const BAD = new Set(["missing", "disabled", "not loaded"]);

/** Each harness found here and how it is wired; read-only. */

export async function harnessStates(
  ctx: Ctx,
): Promise<Partial<Record<Harness, string>>> {
  const wiring: Record<string, string> = checkAdapters({
    home: ctx.userHome,
    busHome: ctx.home,
    env: ctx.env,
    which: ctx.which,
    codexApp: ctx.codexApp,
    busBin: ctx.service.argv?.(),
  });
  // The plugin files can be right while Hermes has it disabled.
  if (
    wiring.hermes === "configured" &&
    !(await hermesEnabled({
      home: ctx.userHome,
      env: ctx.env,
      exec: ctx.exec,
    }))
  )
    wiring.hermes = "disabled";
  // Likewise OpenClaw: installed and enabled, and its runtime shows the plugin loaded.
  if (
    wiring.openclaw === "configured" &&
    (await openclawVerify({
      home: ctx.userHome,
      env: ctx.env,
      exec: ctx.exec,
    })) !== undefined
  )
    wiring.openclaw = "not loaded";
  return Object.fromEntries(
    Object.entries(wiring).filter(([, st]) => st !== "absent"),
  );
}

export const installSteps = (
  opts: InstallOpts,
  bus: string = BUS_CMD,
  secondHome = false,
): Step<Ctx>[] => [
  {
    name: "login",
    label: "Machine approved",
    failed: "Machine not approved",
    action: `Run ${bus} to approve it.`,
    check: async (ctx) => {
      const m = readMachine(ctx.home);
      return m.state === "ok" && !m.revoked ? "done" : "todo";
    },
    apply: (ctx) => loginStep(ctx, opts),
  },
  ...(secondHome ? [] : [harnessesStepDef(opts, bus)]),
  {
    name: "daemon",
    label: "Daemon answering",
    failed: "Daemon not answering",
    action: `Run ${bus} to start it.`,
    check: async (ctx) => {
      try {
        await askDaemon(ctx, { timeoutMs: 1000 });
        return "done";
      } catch {
        return "todo";
      }
    },
    apply: (ctx) => daemonStep(ctx, opts),
  },
];

function harnessesStepDef(opts: InstallOpts, bus: string): Step<Ctx> {
  return {
    name: "harnesses",
    label: "Harnesses configured",
    failed: "Harnesses not configured",
    action: `Run ${bus} to configure them.`,
    check: async (ctx) => {
      const states = await harnessStates(ctx);
      return Object.values(states).some((st) => BAD.has(st)) ? "todo" : "done";
    },
    apply: (ctx) => harnessesStep(ctx, opts),
  };
}

/** #1626: `oa-bus` on PATH. Never fails the install: a note at most. */
function reportShim(ctx: Ctx): ReturnType<typeof installShim> | undefined {
  const argv = ctx.service.argv?.();
  if (!argv || argv.length !== 2) return undefined;
  try {
    const r = installShim({
      userHome: ctx.userHome,
      busHome: ctx.home,
      platform: ctx.platform,
      env: ctx.env,
      argv,
    });
    if (r.kind === "installed") {
      say(ctx, ctx.copy.shimInstalled(tilde(ctx, r.path)));
      if (!r.onPath && r.hint)
        say(ctx, ctx.copy.shimNotOnPath(tilde(ctx, dirname(r.path)), r.hint));
    } else if (r.kind === "other-home")
      say(ctx, ctx.copy.shimOtherHome(tilde(ctx, r.path), tilde(ctx, r.home)));
    else if (r.kind === "foreign")
      say(ctx, ctx.copy.shimForeign(tilde(ctx, r.path)));
    return r;
  } catch (e) {
    say(ctx, [
      `Could not add the oa-bus command: ${e instanceof Error ? e.message : String(e)}`,
    ]);
    return undefined;
  }
}

export async function install(
  opts: InstallOpts & { check?: boolean },
  realCtx: Ctx,
): Promise<number> {
  // A read-only run, or one that only sets the habits, makes nothing to record.
  if (opts.check || opts.habits) return installRun(opts, realCtx);
  const deps = {
    home: realCtx.userHome,
    busHome: realCtx.home,
    env: realCtx.env,
  };
  // Before install writes anything: purge later deletes only what was not there.
  try {
    noteMade(deps);
  } catch {}
  try {
    return await installRun(opts, realCtx);
  } finally {
    try {
      pruneMade(deps);
    } catch {}
  }
}

async function installRun(
  opts: InstallOpts & { check?: boolean },
  realCtx: Ctx,
): Promise<number> {
  // A second bus home sets up only itself: the harness configs are global.
  const second = Boolean(opts.alongside);
  if (second && isDefaultHome(realCtx.home, realCtx.userHome)) {
    sayErr(realCtx, [
      "--alongside sets up a second bus, so it needs --home <dir> for a folder other than the main one.",
      `Run ${realCtx.busCmd} install --alongside --home <dir> --instance <url>.`,
    ]);
    return 2;
  }
  if (opts.habits && second) {
    sayErr(realCtx, [
      "The always-on habits are one setting for every session, so they belong to your first bus.",
      `Run ${realCtx.busCmd} install --habits without --alongside.`,
    ]);
    return 1;
  }
  if (opts.habits) return habitsCommand(opts.habits, realCtx);
  if (opts.ssh && opts.ssh.length > 0) {
    const json = Boolean(opts.json);
    const ctx: Ctx = json ? { ...realCtx, stdout: realCtx.stderr } : realCtx;
    say(ctx, ctx.copy.header(ctx.version), "");
    const res = await provisionSshHosts(opts.ssh, ctx, {
      ...(opts.hub ? { hub: opts.hub } : {}),
      ...(opts.noOpen !== undefined ? { noOpen: opts.noOpen } : {}),
      ...(opts.sshExec ? { sshExec: opts.sshExec } : {}),
    });
    if (json) {
      realCtx.stdout.write(`${JSON.stringify(res)}\n`);
    }
    return res.ok ? 0 : 1;
  }
  if (opts.menubar === true && !isMacPlatform(realCtx.platform)) {
    sayErr(realCtx, realCtx.copy.menubarMacOnly());
    return 1;
  }
  const json = Boolean(opts.json && !opts.check);
  const ctx: Ctx = json ? { ...realCtx, stdout: realCtx.stderr } : realCtx;
  const c = ctx.copy;
  say(ctx, c.header(ctx.version), "");
  const steps = installSteps(opts, ctx.busCmd, second);
  if (opts.check) {
    const results = await checkSteps(steps, ctx);
    let ok = results.every((r) => r.state === "done");
    for (const { step, state } of results) {
      // The harnesses line names each harness found here and how it is wired.
      const states = step.name === "harnesses" ? await harnessStates(ctx) : {};
      const details = Object.entries(states).map(([h, st]) =>
        c.checkHarness(h as Harness, st),
      );
      if (state === "done") say(ctx, c.checkOk(step.label, details));
      else sayErr(ctx, c.checkFailed(step.failed, step.action, details));
      if (states.codex === "configured") {
        for (const { head, fixes } of await codexMcpProblems(ctx)) {
          sayErr(ctx, c.check("fail", head, fixes));
          ok = false;
        }
      }
    }
    return ok ? 0 : 1;
  }
  // #3043: habits now come with the bus; remove any old managed blocks left by
  // earlier installs before runSteps restarts the daemon (which also removes
  // them on startup for the auto-update path), so install sees the true count.
  const preRemoved = !second
    ? removeHabitsBlocks({
        home: ctx.userHome,
        env: ctx.env,
        busHome: ctx.home,
      })
    : undefined;
  const ok = await runSteps(steps, ctx, {
    path: join(ctx.home, "install.json"),
    now: ctx.now,
  });
  if (ok && second) say(ctx, "", c.secondBus(ctx.home));
  else if (ok) {
    const shim = reportShim(ctx);
    // Switch printed hints to `oa-bus` (or the installed node+entry form) only
    // when a PATH shim or installed binary actually exists (#4260).
    if (
      shim?.kind === "installed" ||
      installedForm(ctx.home, ctx.platform) !== undefined
    ) {
      useBusCmd(ctx);
    }
  }
  const skillFailed = reportSkillFailure(ctx);
  const t3codeFailed = reportT3CodeFailure(ctx);
  // Print the moved line even if runSteps failed: the files were already changed.
  const removed = preRemoved ? removeOldHabits(ctx, preRemoved) : 0;
  const code = ok && !skillFailed && !t3codeFailed ? 0 : 1;
  if (json)
    realCtx.stdout.write(
      `${JSON.stringify({
        ok: code === 0,
        habits:
          ok && !second
            ? {
                state: habitsOptedOut(ctx.home) ? "off" : "on",
                removed,
              }
            : undefined,
        ...(t3codeFailed ? { t3code_error: t3codeFailed } : {}),
        question: null,
      })}\n`,
    );
  return code;
}
