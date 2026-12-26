import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  enrolledProxyTargets,
  instanceCredentialWarnings,
} from "@oa/bus-adapter-claude-code";
import {
  codexBinFile,
  codexOaEntries,
  formatEvent,
  globalFile,
  isGlobalDir,
  listInstances,
  nearestConfig,
  probeFsWatch,
  readFolders,
  readGlobalDirs,
  readSuggestion,
  remotesFile,
  resolveFolderHome,
  resolveNamespace,
  scanConfigFiles,
} from "@oa/bus-daemon";
import type { Harness } from "@oa/shared/harness-skills";
import {
  type Ctx,
  configFileLines,
  plain,
  probeDaemon,
  say,
  sayErr,
  socketFolderLines,
  tilde,
} from "../context.ts";
import { INSTALL_ORDER } from "../harness-table.ts";
import { readMachine } from "../machine.ts";
import {
  agyEntryIo,
  agyProblem,
  agyTargets,
  checkAdapters,
  codexProxyProblem,
  hasStandaloneAgy,
  inspectT3AgyConfigs,
  machineProxyStatus,
  opencodeProxyProblem,
  opencodeV1Configured,
  opencodeV2Configured,
  skippedProxyEntries,
  t3AgyEntryIo,
} from "../steps/adapters.ts";
import { agyPagesState, verifyAgyMovedRecord } from "../steps/agy-proof.ts";
import { agyRuleState } from "../steps/agy-rule.ts";
import { agyPluginProblem, agyWatchCommand } from "../steps/antigravity.ts";
import { checkCheckoutDrift } from "../steps/checkout-drift.ts";
import { claudeWaitingHookCoverage } from "../steps/claude-hooks.ts";
import {
  claudePluginsState,
  claudeVersion,
  cmpVersion,
  MIN_CLAUDE,
} from "../steps/claude-plugins.ts";
import {
  claudeProofChecks,
  instanceProofChecks,
  lastAutoFix,
  safeText,
} from "../steps/claude-proof-check.ts";
import {
  entryApplies,
  fetchLinkReport,
  hubOrigin,
  linkReportChecks,
  sessionChecks,
  sseCheck,
  sseEntries,
} from "../steps/claude-sessions.ts";
import {
  codexConfig,
  codexHome,
  findCodexBin,
  readToml,
  sandboxRisk,
} from "../steps/codex.ts";
import { codexMcpProblems } from "../steps/codex-check.ts";
import { inspectFreehand } from "../steps/freehand.ts";
import { hermesEnabled } from "../steps/hermes.ts";
import { memorySetupHint } from "../steps/machine-proxy.ts";
import { activeHub, memoryCoverage, memoryHarnesses } from "../steps/memory.ts";
import { isMacPlatform, readMenubarSetting } from "../steps/menubar.ts";
import { openclawVerify } from "../steps/openclaw.ts";
import { detectOpenCode } from "../steps/opencode.ts";
import { inspectOrca } from "../steps/orca.ts";
import { claudeSettingsFile, outputStyleState } from "../steps/output-style.ts";
import { shimState } from "../steps/path-shim.ts";
import { isDefaultHome, MIN_NODE } from "../steps/service.ts";
import { codexSkillState } from "../steps/skill.ts";
import {
  formatT3CodeCeilingWarning,
  formatT3CodeWrongSubjectDetail,
  inspectT3Code,
  t3codeAccessLabel,
} from "../steps/t3code.ts";
import { habitsLine } from "./habits.ts";
import { errorTail } from "./login.ts";
import { menubarLine } from "./menubar.ts";
import { approvalsFileFor } from "./namespace.ts";
import {
  codexWriterNames,
  type Healthz,
  healthzBody,
  hostOf,
  MEMORY_HINT_HEADERS,
  updateTarget,
} from "./status.ts";
import { folderBindingHint, terminalWidth } from "./status-view.ts";

const HEALTHZ_TIMEOUT_MS = 10_000;
/** The first oa-bus that reads the `instance` key of .oa-bus.json (#2840); older ones refuse the file. */
const INSTANCE_KEY_MIN_VERSION = "0.218.0";

const sameOrigin = (url: string, hub: string) => {
  const origin = hubOrigin(hub);
  return url === "" || (origin !== undefined && hubOrigin(url) === origin);
};

const skipDeps = (ctx: Ctx) => ({
  home: ctx.userHome,
  busHome: ctx.home,
  env: ctx.env,
});

type Health = Healthz & { error?: string };

/** `/healthz`: no error when it answered 2xx, else the transcript's muted tail; and its version and problem, if any. */
async function healthz(ctx: Ctx, hub: string): Promise<Health> {
  try {
    const res = await ctx.fetch(`${hub.replace(/\/+$/, "")}/healthz`, {
      headers: MEMORY_HINT_HEADERS,
      signal: AbortSignal.timeout(HEALTHZ_TIMEOUT_MS),
    });
    if (!res.ok) return { error: `HTTP ${res.status}` };
    // Redirects are followed for reachability; the body counts only from the hub's own origin.
    return sameOrigin(res.url, hub) ? await healthzBody(res) : {};
  } catch (e) {
    return { error: errorTail(e) };
  }
}

/** isolatePeerMachines from Claude's settings; undefined when there is no settings file. */
function claudeIsolates(path: string): boolean | undefined {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
  try {
    return (
      (JSON.parse(text) as { isolatePeerMachines?: unknown })
        .isolatePeerMachines === true
    );
  } catch {
    return undefined;
  }
}

/**
 * Whether the cwd's `.oa-bus.json`, read as the daemon reads it, asks for
 * global while the cwd is not in the user's allowlist: the daemon ignores
 * the request (C19).
 */
function asksForGlobal(ctx: Ctx, dirs: string[]): boolean {
  if (nearestConfig(ctx.cwd).global !== true) return false;
  return !isGlobalDir(ctx.cwd, dirs);
}

/**
 * Codex, after its wiring line: the binary the daemon wakes threads with,
 * the Codex home the service reads, and a sandbox that lets a thread write
 * Codex's own folder, which the attestation assumes only Codex writes
 * (docs/probes/codex.md §2).
 */
/** Only this much of the end of events.log is read. */
const EVENTS_TAIL = 512 * 1024;
/** A link older than this reads as not seen: the entry links on its next call. */
const LINK_RECENT_MS = 7 * 24 * 3600_000;

/** `5 minutes ago`, `3 hours ago`, `2 days ago`. */
function ago(ms: number): string {
  const m = Math.max(0, Math.floor(ms / 60_000));
  if (m < 1) return "just now";
  if (m < 60) return `${m} minute${m === 1 ? "" : "s"} ago`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h} hour${h === 1 ? "" : "s"} ago`;
  return `${Math.floor(h / 24)} days ago`;
}

/**
 * #3108: each Codex entry that signs in by itself is linked through the
 * server's call check. Reported only from what the daemon logged: a recent
 * `codex_call_linked` for the entry, else that it links on its first call.
 */
function codexLinkLines(ctx: Ctx, hub: string): void {
  const origin = hubOrigin(hub);
  if (!origin) return;
  const names = codexOaEntries(ctx.home, origin);
  if (names.length === 0) return;
  let tail = "";
  try {
    const file = join(ctx.home, "logs", "events.log");
    const text = readFileSync(file, "utf8");
    tail = text.length > EVENTS_TAIL ? text.slice(-EVENTS_TAIL) : text;
  } catch {}
  const lines = tail.split("\n");
  for (const name of names) {
    // The log's own writer makes the token, so quoting matches.
    const token = formatEvent(new Date(0), "codex_call_linked", { name })
      .split(" ")
      .slice(1)
      .join(" ");
    let last: number | undefined;
    for (const l of lines) {
      if (!l.endsWith(` ${token}`)) continue;
      const at = Date.parse(l.slice(0, l.indexOf(" ")));
      if (Number.isFinite(at) && (last === undefined || at > last)) last = at;
    }
    const age = last === undefined ? undefined : ctx.now() - last;
    if (age !== undefined && age <= LINK_RECENT_MS)
      say(ctx, ctx.copy.codexLinked(safeText(name, 80), ago(age)));
    else say(ctx, ctx.copy.codexLinksOnFirstCall(safeText(name, 80)));
  }
}

function codexChecks(
  ctx: Ctx,
  out: { pass: (line: string) => void; warn: (lines: string[]) => void },
) {
  const c = ctx.copy;
  // The daemon's own order: the pin, then PATH, then the app.
  const bin = findCodexBin({
    configFile: codexBinFile(ctx.home),
    path: ctx.env.PATH,
    app: ctx.codexApp,
  });
  if (bin) out.pass(c.codexWakes(tilde(ctx, bin)));
  else out.warn(c.codexNoWakeCheck());
  if (ctx.service.kind) {
    const shell = codexHome(ctx.userHome, ctx.env);
    const service = codexHome(ctx.userHome, ctx.service.env?.() ?? {});
    if (shell !== service)
      out.warn(c.codexHomeMismatch(tilde(ctx, shell), tilde(ctx, service)));
  }
  const skill = codexSkillState({ home: ctx.userHome, env: ctx.env });
  if (skill.file && skill.block && skill.shared)
    out.warn(c.codexSkillSharedTwice());
  else if (skill.file && skill.block && !skill.separate)
    out.warn(
      c.codexSkillTwice(tilde(ctx, skill.file), tilde(ctx, skill.block)),
    );
  else if (skill.file ?? skill.block)
    out.pass(c.codexSkill(tilde(ctx, (skill.file ?? skill.block) as string)));
  const config = codexConfig(ctx.userHome, ctx.env);
  let risk: ReturnType<typeof sandboxRisk>;
  try {
    risk = sandboxRisk(
      readToml(config).doc,
      ctx.userHome,
      codexHome(ctx.userHome, ctx.env),
    );
  } catch {}
  if (risk === "full-access") out.warn(c.codexFullAccess(tilde(ctx, config)));
  if (risk === "writable-root")
    out.warn(
      c.codexWritableHome(
        tilde(ctx, codexHome(ctx.userHome, ctx.env)),
        tilde(ctx, config),
      ),
    );
}

/**
 * Transcript state 8. Read-only. Shows a token only as `oa_machine_…7f3a`.
 */
export async function doctor(ctx: Ctx): Promise<number> {
  const c = ctx.copy;
  const n = { failed: 0, warnings: 0, passed: 0 };
  const pass = (line: string) => {
    n.passed++;
    say(ctx, line);
  };
  const warn = (lines: string[]) => {
    n.warnings++;
    say(ctx, lines);
  };
  const fail = (lines: string[]) => {
    n.failed++;
    sayErr(ctx, lines);
  };
  say(ctx, c.header(ctx.version), "");

  const node = ctx.nodeVersion.replace(/^v/, "");
  if (Number(node.split(".")[0]) >= MIN_NODE) pass(c.nodeOk(node));
  else fail(c.nodeOld(node));

  const machineFile = tilde(ctx, join(ctx.home, "machine.json"));
  const m = readMachine(ctx.home);
  if (m.state !== "ok") fail(c.noCredentials(machineFile));
  else if (m.revoked) fail(c.revokedCheck());
  else pass(c.credentials(machineFile, m.token));

  // machine.json's hub; OA_BUS_INSTANCE only matters before login.
  const hub = m.state === "ok" ? m.hub : ctx.env.OA_BUS_INSTANCE;
  let seen: Promise<Health> | undefined;
  const health = () => {
    seen ??= healthz(ctx, hub ?? "");
    return seen;
  };

  const probe = await probeDaemon(ctx, { timeoutMs: 3000 });
  if (probe.state === "up") {
    const st = probe.st;
    const lines = c.daemonRunning(
      st.pid,
      ctx.service.kind,
      ctx.service.fallback,
    );
    if (ctx.service.kind) pass(lines[0] as string);
    else warn(lines);
    const writers = codexWriterNames(st);
    if (writers) warn(c.codexInProcess(writers));
    const update = await updateTarget(
      ctx,
      st,
      async () => (await health()).version,
    );
    if (update) warn(c.updateAvailable(update, st.version, hub ?? ""));
  } else
    fail(
      probe.state === "stalled"
        ? c.daemonNotResponding()
        : (socketFolderLines(ctx) ?? c.daemonNotRunning()),
    );
  const watchFallback =
    probe.state === "up" ? probe.st.watch_fallback : undefined;
  if (watchFallback) {
    warn(c.watchFallback(watchFallback.code, true));
  } else {
    const probed = probeFsWatch(
      existsSync(ctx.home) ? ctx.home : ctx.userHome,
      ctx.fsWatch,
    );
    if (probed) warn(c.watchFallback(probed, false));
  }
  const problems = ctx.service.problems?.() ?? [];
  for (const p of problems)
    if (p.kind === "node-missing") fail(c.serviceNodeMissing(p.node));
    else if (p.kind === "rescue-missing") fail(c.rescueMissing(p.path));
    else if (p.kind === "rescue-open") fail(c.rescueOpen(p.path));
    else warn(c.lingerOff());
  // A node that is there but no longer starts (ICU gone after a brew upgrade).
  if (!problems.some((p) => p.kind === "node-missing")) {
    const bad = await ctx.service.checkNode?.();
    if (bad) fail(c.badNode(bad.node, bad.reason));
  }

  const active = activeHub(ctx);
  if (hub !== undefined) {
    const { error, problem, recall, memory } = await health();
    if (error === undefined) pass(c.hubReachable(hostOf(hub)));
    else fail(c.hubNotReachable(hostOf(hub), error, "doctor"));
    if (problem !== undefined) fail(c.hubProblem(problem));
    // An instance without the field predates recall by meaning: keywords only.
    if (error === undefined && problem === undefined) {
      say(ctx, c.hubRecall(recall === "hybrid"));
      if (
        active === hub &&
        memory &&
        m.state === "ok" &&
        !m.revoked &&
        probe.state === "up" &&
        probe.st.hub === "connected"
      ) {
        const hint = memorySetupHint(hub);
        if (hint) say(ctx, hint);
      }
    }
  }

  for (const message of instanceCredentialWarnings(ctx.home)) warn([message]);
  const targets = enrolledProxyTargets(ctx.home);
  const wiring = checkAdapters({
    home: ctx.userHome,
    busHome: ctx.home,
    env: ctx.env,
    which: ctx.which,
    codexApp: ctx.codexApp,
    busBin: ctx.service.argv?.(),
  });
  if (active && memorySetupHint(active) && (m.state !== "ok" || !m.revoked)) {
    const info = active === hub ? await health() : await healthz(ctx, active);
    // Older hubs do not advertise Memory. Do not prescribe an endpoint
    // they may not serve, or suggest setup before login (#5006).
    const connected =
      m.state === "ok" && probe.state === "up" && probe.st.hub === "connected";
    if (info.memory && !info.problem) {
      for (const h of memoryHarnesses) {
        const result = memoryCoverage(ctx, h, active);
        if (!result) continue;
        if (!result.found && wiring[h] === "absent") continue;
        if (!connected && !result.pages && !result.memory) continue;
        if (result.invalid || result.fixes.length)
          warn([result.line, ...result.fixes.map((fix) => `  Run ${fix}`)]);
        else pass(result.line);
      }
    }
  }
  const wiredHarnesses: Harness[] = [];
  for (const h of INSTALL_ORDER) {
    if (wiring[h] === "absent") continue;
    let version: string | undefined;
    let opencodeIsV1 = false;
    if (h === "opencode") {
      // Checked before wiring: an OpenCode install below 1.0.0 is not wired.
      const oc = await detectOpenCode(ctx);
      if (oc.kind === "absent" || oc.kind === "unknown") {
        warn(c.opencodeUnknown());
        continue;
      }
      if (oc.kind === "unsupported") {
        warn(c.opencodeTooOld(oc.version, oc.minimum));
        continue;
      }
      version = oc.version;
      opencodeIsV1 = oc.kind === "v1";
    }
    const ocDeps = { home: ctx.userHome, busHome: ctx.home, env: ctx.env };
    const configured =
      h === "opencode"
        ? opencodeIsV1
          ? opencodeV1Configured(ocDeps)
          : opencodeV2Configured(ocDeps)
        : wiring[h] === "configured";
    const wired =
      configured &&
      (h !== "hermes" ||
        (await hermesEnabled({
          home: ctx.userHome,
          env: ctx.env,
          exec: ctx.exec,
        }))) &&
      (h !== "openclaw" ||
        (await openclawVerify({
          home: ctx.userHome,
          env: ctx.env,
          exec: ctx.exec,
        })) === undefined);
    for (const target of wired ? targets : []) {
      const label = target.name ? `${h} (${target.origin})` : h;
      const proxy = machineProxyStatus(h, {
        home: ctx.userHome,
        busHome: ctx.home,
        env: ctx.env,
        busBin: ctx.service.argv?.() ?? [],
        hub: target.origin,
      });
      if (proxy === "configured")
        pass(`${label}: local machine MCP proxy configured.`);
      if (h === "omp" && proxy === "configured")
        say(
          ctx,
          "omp session linking requires a session-local MCP host (mcp.shared=false).",
        );
      if (proxy === "missing" && h !== "codex")
        warn([
          `${label}: local machine MCP proxy is missing or edited. Run ${ctx.busCmd} install to check the entry.`,
        ]);
      if (proxy === "custom")
        say(ctx, `${label}: Open Artifacts uses a custom connection.`);
    }
    if (h === "antigravity") {
      if (wiring[h] === "configured") wiredHarnesses.push(h);
      const bad = agyProblem({
        home: ctx.userHome,
        busHome: ctx.home,
        env: ctx.env,
      });
      const standaloneAgy = hasStandaloneAgy({
        home: ctx.userHome,
        which: ctx.which,
      });
      const t3Agy = inspectT3AgyConfigs({
        home: ctx.userHome,
        busHome: ctx.home,
        env: ctx.env,
        busBin: ctx.service.argv?.(),
        which: ctx.which,
      });
      const plugin = standaloneAgy ? agyPluginProblem(ctx.userHome) : undefined;
      if (bad?.problem === "malformed")
        fail(c.agyMalformed(tilde(ctx, bad.file)));
      else if (plugin?.problem === "foreign")
        fail(c.agyPluginForeign(tilde(ctx, plugin.dir)));
      else if (wiring[h] === "configured") pass(c.wired(h));
      else fail(c.notWired(h));
      for (const pr of t3Agy.problems) {
        if (pr.problem === "missing-config")
          fail([
            `T3 Code Antigravity provider is missing ${tilde(ctx, pr.file)}. Open Antigravity in T3 Code, then run ${ctx.busCmd} install.`,
          ]);
        else if (pr.problem === "untrusted")
          fail([
            `T3 Code Antigravity config ${tilde(ctx, pr.file)} is untrusted (${pr.reason}). Fix its ownership/permissions (chmod 700 on directories, 600 on files) and remove symlinks, then run ${ctx.busCmd} install.`,
          ]);
        else if (pr.problem === "malformed" && bad?.file !== pr.file)
          fail(c.agyMalformed(tilde(ctx, pr.file)));
        else if (pr.problem === "disabled")
          fail([
            `T3 Code Antigravity config ${tilde(ctx, pr.file)} has oa_bus disabled (disabled: true). Re-enable it to restore bus tools.`,
          ]);
        else if (pr.problem === "missing-oa-bus")
          fail([
            `T3 Code Antigravity config ${tilde(ctx, pr.file)} is missing oa_bus. Run ${ctx.busCmd} install.`,
          ]);
        else if (pr.problem === "missing-proxy")
          fail([
            `T3 Code Antigravity config ${tilde(ctx, pr.file)} is missing the machine MCP proxy entry for ${pr.origin}. Run ${ctx.busCmd} install.`,
          ]);
        else if (pr.problem === "missing-executable")
          fail([
            `T3 Code Antigravity config ${tilde(ctx, pr.file)} entry ${safeText(pr.name)} runs ${tilde(ctx, pr.missing)}, which is missing. Run ${ctx.busCmd} install.`,
          ]);
      }
      if (bad?.problem === "disabled" && wiring[h] === "configured")
        warn(c.agyDisabled());
      say(ctx, `Antigravity — ${habitsLine(ctx)}`);
      // agy S5: each Open Artifacts entry, and whether it links pages.
      const agyDeps = {
        home: ctx.userHome,
        busHome: ctx.home,
        env: ctx.env,
        busBin: ctx.service.argv?.() ?? [],
        ...(hub !== undefined ? { hub } : {}),
      };
      const agyInspectTargets = targets.length ? targets : agyTargets(agyDeps);
      if (standaloneAgy && wired && bad?.problem !== "malformed")
        try {
          for (const target of agyInspectTargets) {
            const io = agyEntryIo({ ...agyDeps, hub: target.origin });
            const lines = agyPagesState(io, [target]);
            if (io.machine && !lines.length)
              warn([
                `Antigravity: the machine MCP proxy entry for ${target.origin} is missing.`,
              ]);
            for (const l of lines)
              if (l.state === "linked")
                pass(
                  io.machine
                    ? `Antigravity: ${safeText(l.name)} uses the local machine MCP proxy${target.name ? ` for ${target.origin}` : ""}.`
                    : c.agyPagesLinked(l.name, hostOf(l.origin), l.instance),
                );
              else if (l.state === "pending")
                warn(
                  io.machine
                    ? [
                        `Antigravity: run ${ctx.busCmd} install to migrate ${safeText(l.name)} to the machine MCP proxy.`,
                      ]
                    : c.agyPagesPending(l.name),
                );
              else warn(c.agyPagesLeft(l.note));
          }
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          fail([
            `Antigravity: could not inspect Open Artifacts entries (${safeText(msg.replaceAll(ctx.userHome, "~"), 240)}).`,
          ]);
        }
      const malformedT3Agy = new Set(
        t3Agy.problems
          .filter((pr) => pr.problem === "malformed")
          .map((pr) => pr.file),
      );
      for (const file of t3Agy.configs) {
        try {
          if (malformedT3Agy.has(file)) {
            verifyAgyMovedRecord(t3AgyEntryIo(agyDeps, file));
          } else if (agyInspectTargets.length === 0) {
            agyPagesState(t3AgyEntryIo(agyDeps, file), []);
          } else {
            for (const target of agyInspectTargets) {
              agyPagesState(
                t3AgyEntryIo({ ...agyDeps, hub: target.origin }, file),
                [target],
              );
            }
          }
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          fail([
            `T3 Code Antigravity: could not inspect Open Artifacts entries for ${tilde(ctx, file)} (${safeText(msg.replaceAll(ctx.userHome, "~"), 240)}).`,
          ]);
        }
      }
      if (plugin?.problem === "off" && wiring[h] === "configured")
        warn(c.agyPluginOff());
      // agy S3: the always-allow rule for exactly the watcher's line.
      if (standaloneAgy && wiring[h] === "configured") {
        const bin = ctx.service.argv?.();
        // agy S2b: the watcher's line pins the home, default too, like the hook.
        const rule = agyRuleState(
          ctx.userHome,
          ctx.home,
          bin === undefined
            ? undefined
            : agyWatchCommand(bin, resolve(ctx.home)),
        );
        if (rule.missingTools.length)
          warn(c.agyToolsMissing(rule.missingTools));
        if (rule.state === "present") pass(c.agyRulePresent());
        else if (rule.state === "missing") warn(c.agyRuleMissing());
        else warn(c.agyRuleAltered(tilde(ctx, rule.file)));
      }
      continue;
    } else if (h === "freehand") {
      const busBin = ctx.service.argv?.();
      const fh = await inspectFreehand({
        home: ctx.userHome,
        busHome: ctx.home,
        ...(busBin !== undefined ? { busBin } : {}),
        env: ctx.env,
      });
      if (fh.config === "malformed") {
        fail([
          `FreeHand config ${tilde(ctx, fh.configFile)} is not valid JSON.`,
        ]);
      } else if (wiring[h] === "configured") {
        pass(c.wired(h));
      } else {
        fail(c.notWired(h));
      }
      if (fh.config === "ok") {
        if (!fh.hook)
          warn(["FreeHand hooks.on_session_start is missing freehand-hello."]);
        if (!fh.mcpOaBus)
          warn(["FreeHand mcp_servers.oa_bus is missing or unmanaged."]);
        if (!fh.agentsMdHabits)
          warn([
            "FreeHand AGENTS.md is missing the managed oa-bus habits block.",
          ]);
        if (fh.inboxSessions > 0) {
          pass(
            `FreeHand session inbox reachable (${fh.inboxSessions} session${fh.inboxSessions === 1 ? "" : "s"} with inbox: 1).`,
          );
        } else if (fh.webReachable) {
          pass("FreeHand web.json fallback reachable.");
        } else {
          warn([
            "FreeHand has no active inbox: 1 session and no live web.json (inbound mail will be held until FreeHand runs).",
          ]);
        }
      }
      continue;
    } else if (h === "t3code") {
      const t3 = await inspectT3Code({
        home: ctx.userHome,
        busHome: ctx.home,
        env: ctx.env,
        which: ctx.which,
        fetch: ctx.fetch,
      });
      const t3Agy = inspectT3AgyConfigs({
        home: ctx.userHome,
        busHome: ctx.home,
        env: ctx.env,
        busBin: ctx.service.argv?.(),
        which: ctx.which,
      });
      if (t3.token.state === "ok") {
        if (t3Agy.problems.length > 0) {
          fail(c.notWired(h));
        } else if (t3.mcpAuth?.state !== "unauthorized") {
          pass(c.wired(h));
        }
      } else if (t3.token.state === "open") {
        fail([
          `T3 Code token ${tilde(ctx, t3.token.path)} must have mode 0600. Run chmod 600 on it.`,
        ]);
      } else if (t3.token.state === "invalid") {
        fail([
          `T3 Code token ${tilde(ctx, t3.token.path)} is invalid (${t3.token.reason}). Run ${ctx.busCmd} install --t3code-oauth.`,
        ]);
      } else {
        fail(
          c.check("fail", "T3 Code is not wired", [
            `Start T3 Code, then run ${ctx.busCmd} install --t3code-oauth.`,
          ]),
        );
      }

      if (t3.runtime.state === "ok") {
        pass(
          `T3 Code server reachable at ${t3.runtime.runtime.origin} (PID ${t3.runtime.runtime.pid}).`,
        );
      } else if (t3.runtime.state === "dead_pid") {
        warn([
          `T3 Code server-runtime.json points to dead PID ${t3.runtime.runtime.pid}. Restart T3 Code to wake threads.`,
        ]);
      } else if (t3.runtime.state === "invalid") {
        fail([
          `T3 Code runtime ${tilde(ctx, t3.runtime.path)} is invalid: ${t3.runtime.reason}.`,
        ]);
      } else {
        warn([
          `T3 Code server is not running (no ${tilde(ctx, t3.runtime.path)}). Start T3 Code to wake threads.`,
        ]);
      }

      const originLabel =
        t3.runtime.state === "ok" ? t3.runtime.runtime.origin : "T3 Code";
      if (t3.mcpAuth?.state === "ok") {
        const access = t3codeAccessLabel(t3.tokenCeiling);
        const count = t3.mcpAuth.threadCount;
        pass(
          `T3 Code MCP read/list auth verified (${access ? `${access}, ` : ""}${count} thread${count === 1 ? "" : "s"} visible).`,
        );
      } else if (t3.mcpAuth?.state === "unauthorized") {
        if (t3.mcpAuth.cause === "binding") {
          fail([
            `T3 Code bearer token is not bound to ${originLabel}: ${t3.mcpAuth.message}`,
          ]);
        } else if (t3.mcpAuth.cause === "subject") {
          const subjectDetail = formatT3CodeWrongSubjectDetail(
            t3.mcpAuth.tokenSubject,
          );
          fail([
            `T3 Code bearer token was rejected by ${originLabel} (${subjectDetail}). Run ${ctx.busCmd} install --t3code-oauth to issue an mcp-client token.`,
          ]);
        } else {
          fail([
            `T3 Code bearer token was rejected by ${originLabel}. Run ${ctx.busCmd} install --t3code-oauth to reconnect. If the new token is rejected, check T3CODE_HOME and restart T3 Code.`,
          ]);
        }
      } else if (t3.mcpAuth?.state === "unreachable") {
        warn([`T3 Code MCP check failed (${t3.mcpAuth.message}).`]);
      }
      if (
        t3.token.state === "ok" &&
        t3.mcpAuth?.state !== "unauthorized" &&
        t3.tokenCeiling?.state === "limited"
      ) {
        // #4299: judged against the threads T3 lists, when it names their modes.
        const above =
          t3.mcpAuth?.state === "ok" && t3.mcpAuth.aboveCeiling !== undefined
            ? {
                count: t3.mcpAuth.aboveCeiling,
                total: t3.mcpAuth.threadCount,
              }
            : undefined;
        const ceilingWarn = formatT3CodeCeilingWarning(
          t3.tokenCeiling,
          t3.token.record.source,
          ctx.busCmd,
          above,
        );
        if (ceilingWarn) warn([ceilingWarn]);
      }
      continue;
    }
    if (wired) {
      wiredHarnesses.push(h);
      pass(c.wired(h, version));
    } else fail(c.notWired(h));
    if (h === "claude") {
      const opts = { home: ctx.userHome, busHome: ctx.home, env: ctx.env };
      const coverage = claudeWaitingHookCoverage(opts);
      if (coverage === "registered") pass(c.claudeHooksRegistered());
      else warn(c.claudeHooksWarning(coverage));
      const settings = claudeSettingsFile(opts);
      const isolates = claudeIsolates(settings);
      if (isolates === false) pass(c.claudeAccepts());
      if (isolates === true) warn(c.claudeIsolates(tilde(ctx, settings)));
      const style = outputStyleState({ home: ctx.userHome, env: ctx.env });
      if (style) {
        // The old file is replaced by the plugin's style, which needs a working claude.
        const v = await claudeVersion(ctx.exec);
        if ("version" in v && cmpVersion(v.version, MIN_CLAUDE) >= 0)
          warn(c.styleFileOld(tilde(ctx, style.path)));
        else warn(c.styleFileOldNoClaude(tilde(ctx, style.path), MIN_CLAUDE));
      }
      const plugins = await claudePluginsState({
        home: ctx.userHome,
        busHome: ctx.home,
        env: ctx.env,
        exec: ctx.exec,
      });
      if (plugins?.unknown) warn(c.pluginsDoctorUnknown());
      else if (plugins?.missing.length)
        fail(c.pluginsDoctorMissing(plugins.missing));
      else if (plugins?.unconfigured) warn(c.pluginsDoctorUnconfigured());
      else if (plugins) pass(c.pluginsDoctor());
      // #2688: each entry for the instance, at every scope, and what the last automatic fix did.
      if (hub !== undefined || targets.length) {
        for (const chk of [
          ...(hub ? claudeProofChecks(ctx, hub) : []),
          ...(wired ? instanceProofChecks(ctx) : []),
        ])
          if (chk.level === "pass") pass(chk.lines[0] as string);
          else if (chk.level === "warn") warn(chk.lines);
          else if (chk.level === "info") say(ctx, chk.lines);
          else fail(chk.lines);
        const fixed = lastAutoFix(ctx);
        if (fixed) say(ctx, fixed);
      }
      // #2688: which live sessions are not linked, and why; and an sse entry, which can't link.
      if (hub !== undefined)
        for (const name of sseEntries(ctx, hubOrigin(hub) ?? "")) {
          const k = sseCheck(ctx, name);
          warn(c.check(k.level, k.head, k.notes));
        }
      // #3593: the server's own record: proof-less writes by a connection that had linked.
      // Skipped when the daemon says no live session uses this instance.
      const live = probe.state === "up" ? probe.st : undefined;
      const origin = hub === undefined ? undefined : hubOrigin(hub);
      const relevant =
        live?.claude_sessions === undefined ||
        origin === undefined ||
        live.claude_sessions.some((s) => entryApplies(ctx, origin, s.cwd));
      const serverChecks =
        relevant && hub !== undefined && m.state === "ok" && !m.revoked
          ? linkReportChecks(
              ctx,
              await fetchLinkReport(ctx, hub, m.token),
              live === undefined,
            )
          : [];
      for (const chk of [
        ...sessionChecks(ctx, probe.state === "up" ? probe.st : undefined, hub),
        ...serverChecks,
      ]) {
        const ls = c.check(chk.level, chk.head, chk.notes);
        if (chk.level === "pass") pass(ls[0] as string);
        else if (chk.level === "warn") warn(ls);
        else if (chk.level === "info") say(ctx, ls);
        else fail(ls);
      }
    }
    if (h === "opencode" && !opencodeIsV1) {
      const gone = opencodeProxyProblem({
        home: ctx.userHome,
        busHome: ctx.home,
        env: ctx.env,
        which: ctx.which,
      });
      if (gone) fail(c.opencodeProxyMissing(gone.name, gone.missing));
      if (hub !== undefined)
        for (const k of skippedProxyEntries({ ...skipDeps(ctx), hub }))
          if (k.harness === "OpenCode")
            warn([`OpenCode: ${safeText(k.note, 400)}`]);
    }
    if (h === "codex") {
      codexChecks(ctx, { pass, warn });
      if (wired)
        for (const { head, fixes } of await codexMcpProblems(ctx, targets))
          fail(c.check("fail", head, fixes));
      const gone = codexProxyProblem({
        home: ctx.userHome,
        busHome: ctx.home,
        env: ctx.env,
        which: ctx.which,
      });
      if (gone)
        fail(c.codexProxyMissing(safeText(gone.name), safeText(gone.missing)));
      if (hub !== undefined) {
        for (const k of skippedProxyEntries({ ...skipDeps(ctx), hub }))
          if (k.harness === "Codex") warn([`Codex: ${safeText(k.note, 400)}`]);
        codexLinkLines(ctx, hub);
      }
    }
    if (h === "openclaw") say(ctx, c.openclawDmNote());
  }

  // #5970: read-only Orca (orca.dev) environment, worktree & duplicate MCP checks.
  const hubOrig = hub !== undefined ? hubOrigin(hub) : undefined;
  const orcaOrigins = [
    ...targets.map((t) => t.origin),
    ...(hubOrig ? [hubOrig] : []),
  ];
  const orcaReport = inspectOrca(ctx, {
    origins: orcaOrigins,
    wiredHarnesses,
  });
  for (const chk of orcaReport.checks) {
    if (chk.level === "pass") pass(chk.lines[0] as string);
    else if (chk.level === "warn") warn(chk.lines);
    else say(ctx, chk.lines);
  }

  // #1626: skipped when the service has no recorded argv (nothing installed to point at).
  if (ctx.service.argv?.().length === 2) {
    const sh = shimState({
      userHome: ctx.userHome,
      busHome: ctx.home,
      platform: ctx.platform,
      env: ctx.env,
    });
    if (sh?.kind === "ours") pass(c.shimDoctorOk(tilde(ctx, sh.path)));
    else if (sh?.kind === "off-path")
      warn(c.shimDoctorOffPath(tilde(ctx, sh.path), sh.hint));
    else if (sh?.kind === "other") warn(c.shimDoctorOther(tilde(ctx, sh.path)));
    else if (sh?.kind === "missing") warn(c.shimDoctorMissing());
  }

  // Other homes' services on this machine, in one line; from the first bus only.
  const others = isDefaultHome(ctx.home, ctx.userHome)
    ? (ctx.service.others?.() ?? [])
    : [];
  if (others.length > 0) say(ctx, c.otherHomes(others));

  // Not a pass or a warning: the habits are the user's choice either way.
  say(ctx, habitsLine(ctx));
  if (m.state === "ok" && !m.revoked) {
    if (m.open) {
      warn([
        `${machineFile} is readable by other users; run chmod 600 ${machineFile}.`,
      ]);
    }
  }
  for (const target of targets)
    say(
      ctx,
      `Local MCP proxy: ${ctx.busCmd} mcp-artifacts (ready for ${hostOf(target.origin)})`,
    );
  if (isMacPlatform(ctx.platform) && readMenubarSetting(ctx.home) !== undefined)
    say(ctx, menubarLine(ctx));

  const folderBinding = resolveFolderHome(ctx.cwd, ctx.home);
  const showFolderLine =
    listInstances(ctx.home).some((i) => !i.main) ||
    Object.keys(readFolders(ctx.home).map).length > 0 ||
    ("unmapped" in folderBinding &&
      (folderBinding.reason !== "no_main" || existsSync(ctx.cwd)));
  const folderLine = showFolderLine
    ? folderBindingHint(
        ctx.style,
        tilde(ctx, ctx.cwd),
        folderBinding,
        ctx.busCmd,
        terminalWidth(ctx),
      )
    : undefined;
  if (folderLine) {
    const lines = folderLine.split("\n").map((l) => l.trimStart());
    if ("unmapped" in folderBinding && folderBinding.reason !== "none")
      warn(lines);
    else say(ctx, lines);
  }

  const allow = globalFile(ctx.home);
  const list = readGlobalDirs(allow);
  if (list.error) warn(c.globalUnusable(tilde(ctx, allow), list.error));
  // #1570: the namespace this folder gets, and where it comes from.
  try {
    const ns = resolveNamespace(ctx.cwd, {
      globalFile: allow,
      namespacesFile: approvalsFileFor(ctx, "."),
      remotesFile: remotesFile(ctx.home),
      recordRemote: false,
      allowMissing: true,
    });
    // Only the sources a repo or file controls; a plain folder name is no news.
    if (ns.source === "git" || ns.source === "config")
      say(ctx, c.namespaceIs(plain(ns.namespace), ns.source));
  } catch {}
  // The cwd's own `.oa-bus.json` files, read as the daemon reads them.
  const files = scanConfigFiles(ctx.cwd, {
    globalFile: allow,
    namespacesFile: approvalsFileFor(ctx, "."),
    remotesFile: remotesFile(ctx.home),
  }).filter((f) => f.file !== allow);
  if (files.length > 0) {
    n.warnings += files.length;
    say(ctx, configFileLines(ctx, files));
  }
  // #2840: older buses refuse a .oa-bus.json that has `instance`, the whole file.
  if (readSuggestion(ctx.cwd) !== undefined)
    say(
      ctx,
      `This repo's .oa-bus.json has an instance key. This version reads it; oa-bus before ${INSTANCE_KEY_MIN_VERSION} refuses the whole file.`,
    );
  if (asksForGlobal(ctx, list.dirs)) warn(c.globalAsked());

  // #3783: report how far this git checkout is behind local origin/main (read-only).
  const drift = await checkCheckoutDrift(ctx.cwd, ctx.exec);
  if (drift) {
    const branch = drift.branch === undefined ? undefined : plain(drift.branch);
    if (drift.behind > 0) warn(c.checkoutBehind(drift.behind, branch));
    else pass(c.checkoutUpToDate(branch, drift.ahead));
  }

  say(ctx, "", c.summary(n.failed, n.warnings, n.passed));
  return n.failed > 0 ? 1 : 0;
}
