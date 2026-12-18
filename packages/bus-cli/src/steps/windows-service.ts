import { join } from "node:path";

export const WINDOWS_TASK = "OpenArtifactsBus";
/** EX_CONFIG: the daemon's exit on revoke. systemd and the Windows runner never restart it. */
export const REVOKED_EXIT = 78;

/** Minimal shape needed to render a Windows Task Scheduler runner script. */
export type WindowsRunnerUnit = {
  node: string;
  entry: string;
  env: Record<string, string>;
  out: string;
  err: string;
};

/** A line break would end the value and start a key or directive of its own. */
const oneLine = (v: string) => {
  if (/[\r\n\0]/.test(v))
    throw new Error(
      `refusing a service value with a line break: ${JSON.stringify(v)}`,
    );
  return v;
};

const xml = (v: string) =>
  oneLine(v)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");

/** Per-user runner script under `<home>` that Windows Task Scheduler invokes. */
export const windowsRunnerOf = (home: string): string =>
  join(home, "service-runner.mjs");

/** Formats the current Windows account for per-user Task Scheduler XML (`DOMAIN\User` or `User`). */
export function windowsTaskUserId(
  user: string,
  env: Record<string, string | undefined> = {},
): string | undefined {
  const u = user.trim();
  if (!u) return undefined;
  if (u.includes("\\") || u.includes("@")) return oneLine(u);
  const domain = (env.USERDOMAIN ?? env.COMPUTERNAME ?? "").trim();
  return oneLine(domain ? `${domain}\\${u}` : u);
}

/** Quotes a path for Windows Task Scheduler `<Arguments>`. */
const winArgQuote = (v: string): string =>
  `"${oneLine(v).replaceAll('"', '\\"')}"`;

/**
 * Self-contained Node ESM supervisor executed by Windows Task Scheduler.
 * Applies `u.env`, appends stdout/stderr to `u.out`/`u.err` (so `oa-bus logs`
 * works on Windows), hides the console window, supervises and restarts the
 * daemon child on non-zero exits with capped exponential backoff (since Task
 * Scheduler `RestartOnFailure` only retries launch failures), and stops cleanly
 * on exit `0`, `REVOKED_EXIT` (78), or SIGINT/SIGTERM.
 */
export function renderWindowsRunner(u: WindowsRunnerUnit): string {
  oneLine(u.node);
  oneLine(u.entry);
  oneLine(u.out);
  oneLine(u.err);
  for (const [k, v] of Object.entries(u.env)) {
    oneLine(k);
    oneLine(v);
  }
  const cfg = JSON.stringify({
    node: u.node,
    entry: u.entry,
    env: u.env,
    out: u.out,
    err: u.err,
  });
  return `// Written by oa-bus install: supervises the bus daemon under Windows Task Scheduler.
import { spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";

const cfg = ${cfg};
const REVOKED_EXIT = ${REVOKED_EXIT};
const BASE_BACKOFF_MS = Number(process.env.OA_BUS_RUNNER_BACKOFF_MS) || 1000;
const MAX_BACKOFF_MS = Number(process.env.OA_BUS_RUNNER_MAX_BACKOFF_MS) || 60000;
const HEALTHY_RESET_MS = Number(process.env.OA_BUS_RUNNER_RESET_MS) || 30000;

mkdirSync(dirname(cfg.out), { recursive: true });
mkdirSync(dirname(cfg.err), { recursive: true });
const outFd = openSync(cfg.out, "a");
const errFd = cfg.err === cfg.out ? outFd : openSync(cfg.err, "a");

let closed = false;
const closeFds = () => {
  if (closed) return;
  closed = true;
  try {
    closeSync(outFd);
    if (errFd !== outFd) closeSync(errFd);
  } catch {}
};

let stopping = false;
let child = null;
let restartTimer = null;
let backoffMs = BASE_BACKOFF_MS;

const stop = () => {
  if (stopping) return;
  stopping = true;
  if (restartTimer !== null) {
    clearTimeout(restartTimer);
    restartTimer = null;
  }
  if (child && child.exitCode === null) {
    try {
      child.kill("SIGTERM");
    } catch {}
    return;
  }
  closeFds();
  process.exit(0);
};
process.once("SIGINT", stop);
process.once("SIGTERM", stop);

const scheduleRestart = () => {
  if (stopping) {
    closeFds();
    process.exit(0);
    return;
  }
  const delay = backoffMs;
  backoffMs = Math.min(backoffMs * 2, MAX_BACKOFF_MS);
  restartTimer = setTimeout(() => {
    restartTimer = null;
    if (!stopping) start();
  }, delay);
};

const start = () => {
  const startedAt = Date.now();
  const proc = spawn(cfg.node, [cfg.entry, "daemon"], {
    stdio: ["ignore", outFd, errFd],
    windowsHide: true,
    env: { ...process.env, ...cfg.env },
  });
  child = proc;
  let handled = false;
  proc.once("error", () => {
    if (handled) return;
    handled = true;
    if (child === proc) child = null;
    scheduleRestart();
  });
  proc.once("exit", (code) => {
    if (handled) return;
    handled = true;
    if (child === proc) child = null;
    if (stopping || code === 0 || code === REVOKED_EXIT) {
      closeFds();
      process.exit(0);
      return;
    }
    if (Date.now() - startedAt >= HEALTHY_RESET_MS) {
      backoffMs = BASE_BACKOFF_MS;
    }
    scheduleRestart();
  });
};

start();
`;
}

export type WindowsTaskXmlOpts = {
  node: string;
  runner: string;
  workDir: string;
  userId?: string;
  description?: string;
};

/**
 * Encodes rendered Task Scheduler XML as UTF-16LE with BOM (`0xFF 0xFE`).
 * `schtasks /Create /XML` loads the file into a UTF-16 BSTR before passing it
 * to MSXML, which rejects `encoding="UTF-8"` with `unable to switch the encoding`.
 */
export function encodeWindowsTaskXml(xmlText: string): Buffer {
  return Buffer.concat([
    Buffer.from([0xff, 0xfe]),
    Buffer.from(xmlText, "utf16le"),
  ]);
}

/**
 * Windows Task Scheduler v1.2 XML definition for a per-user daemon task that
 * starts at user logon (`LogonTrigger`) with `LeastPrivilege` (no Administrator
 * elevation). `RestartOnFailure` retries launch failures while
 * `service-runner.mjs` supervises child daemon crashes with exponential backoff.
 */
export function renderWindowsTaskXml(opts: WindowsTaskXmlOpts): string {
  const userTag = opts.userId
    ? `\n      <UserId>${xml(opts.userId)}</UserId>`
    : "";
  const desc = opts.description ?? "Open Artifacts bus daemon";
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>${xml(desc)}</Description>
  </RegistrationInfo>
  <Triggers>
    <LogonTrigger>
      <Enabled>true</Enabled>${userTag}
    </LogonTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">${userTag}
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>true</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <IdleSettings>
      <StopOnIdleEnd>false</StopOnIdleEnd>
      <RestartOnIdle>false</RestartOnIdle>
    </IdleSettings>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>true</Hidden>
    <RunOnlyIfIdle>false</RunOnlyIfIdle>
    <WakeToRun>false</WakeToRun>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Priority>7</Priority>
    <RestartOnFailure>
      <Interval>PT1M</Interval>
      <Count>999</Count>
    </RestartOnFailure>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>${xml(opts.node)}</Command>
      <Arguments>${xml(winArgQuote(opts.runner))}</Arguments>
      <WorkingDirectory>${xml(opts.workDir)}</WorkingDirectory>
    </Exec>
  </Actions>
</Task>
`;
}
