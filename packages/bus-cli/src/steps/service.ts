import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import {
  basename,
  delimiter,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
} from "node:path";
import { fileURLToPath } from "node:url";
import { installVersion, isSafeVersion } from "@oa/bus-daemon";
import { BUS_CMD } from "@oa/bus-protocol";
import type {
  Isolation,
  Service,
  ServiceKind,
  ServiceProblem,
} from "../context.ts";
import type { Deps } from "../deps.ts";
import type { Env } from "../term.ts";
import { codexHomeEnv } from "./codex.ts";
import {
  checkRescueDestination,
  rescueOf,
  retireLegacyRescue,
  writeRescue,
} from "./rescue.ts";
import { readInstallFile, updateInstallFile } from "./step.ts";

export const LAUNCHD_LABEL = "com.open-artifacts.bus";
export const SYSTEMD_UNIT = "oa-bus.service";
export const WINDOWS_TASK = "OpenArtifactsBus";
/** EX_CONFIG: the daemon's exit on revoke. systemd never restarts it. */
export const REVOKED_EXIT = 78;
/** An npx cache or a package's own .bin: never for a long-lived service. */
const transient = (dir: string) =>
  dir
    .split(/[\\/]/)
    .some(
      (seg) =>
        seg === "node_modules" || seg === "_npx" || seg === "node-gyp-bin",
    );

/**
 * The service's PATH (#2105): the user's absolute PATH folders in their order,
 * minus npx's and a project's node_modules/.bin, node's folder if missing, and
 * the system folders. win32 keeps its PATH as is.
 */
export function servicePath(
  env: Env,
  execPath: string,
  platform: NodeJS.Platform,
): string {
  if (platform !== "darwin" && platform !== "linux")
    return env.PATH ?? env.Path ?? "/usr/local/bin:/usr/bin:/bin";
  const system = [
    "/usr/local/bin",
    ...(platform === "darwin" ? ["/opt/homebrew/bin"] : []),
    "/usr/bin",
    "/bin",
  ];
  const mine = (env.PATH ?? "")
    .split(delimiter)
    .filter((d) => isAbsolute(d) && !transient(d));
  const node = dirname(execPath);
  if (!mine.includes(node) && isAbsolute(node) && !transient(node))
    mine.unshift(node);
  return [...new Set([...mine, ...system])].join(delimiter);
}

const STOP_WAIT_MS = 5000;
const POLL_MS = 250;

/** What the service runs: `<node> <entry> daemon`, with `env`, logging to `out` and `err`. */
export type Unit = {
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

export function renderPlist(u: Unit, label = LAUNCHD_LABEL): string {
  const str = (v: string) => `<string>${xml(v)}</string>`;
  const env = Object.entries(u.env)
    .map(([k, v]) => `<key>${xml(k)}</key>${str(v)}`)
    .join("");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${xml(label)}</string>
  <key>ProgramArguments</key>
  <array>${str(u.node)}${str(u.entry)}${str("daemon")}</array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key>${str(u.out)}
  <key>StandardErrorPath</key>${str(u.err)}
  <key>EnvironmentVariables</key>
  <dict>${env}</dict>
</dict>
</plist>
`;
}

/** systemd expands `%` specifiers everywhere. */
const specifiers = (v: string) => oneLine(v).replaceAll("%", "%%");
/** A double-quoted word: C escapes for `\` and `"`. */
const quoted = (v: string) =>
  `"${specifiers(v).replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
/** ExecStart also expands `$VAR`. */
const execWord = (v: string) => quoted(v.replaceAll("$", "$$$$"));

export function renderSystemd(u: Unit): string {
  const env = Object.entries(u.env)
    .map(([k, v]) => `Environment=${quoted(`${k}=${v}`)}\n`)
    .join("");
  return `[Unit]
Description=Open Artifacts bus daemon
After=network-online.target

[Service]
Type=simple
ExecStart=${execWord(u.node)} ${execWord(u.entry)} daemon
Restart=on-failure
RestartSec=10
RestartPreventExitStatus=${REVOKED_EXIT}
${env}StandardOutput=append:${specifiers(u.out)}
StandardError=append:${specifiers(u.err)}

[Install]
WantedBy=default.target
`;
}

/** Per-user runner script under `<home>` that Windows Task Scheduler invokes. */
export const windowsRunnerOf = (home: string): string =>
  join(home, "service-runner.mjs");

/** Formats the current Windows account for per-user Task Scheduler XML (`DOMAIN\User` or `User`). */
export function windowsTaskUserId(
  user: string,
  env: Env = {},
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
 * Self-contained Node ESM runner executed by Windows Task Scheduler.
 * Applies `u.env`, appends stdout/stderr to `u.out` (so `oa-bus logs` works on
 * Windows), hides the console window, and maps `REVOKED_EXIT` (78) to exit 0
 * so Task Scheduler does not restart a revoked machine.
 */
export function renderWindowsRunner(u: Unit): string {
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
  return `// Written by oa-bus install: runs the bus daemon under Windows Task Scheduler.
import { spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";

const cfg = ${cfg};
mkdirSync(dirname(cfg.out), { recursive: true });
mkdirSync(dirname(cfg.err), { recursive: true });
const outFd = openSync(cfg.out, "a");
const errFd = cfg.err === cfg.out ? outFd : openSync(cfg.err, "a");
const child = spawn(cfg.node, [cfg.entry, "daemon"], {
  stdio: ["ignore", outFd, errFd],
  windowsHide: true,
  env: { ...process.env, ...cfg.env },
});
const forward = () => {
  try {
    child.kill("SIGTERM");
  } catch {}
};
process.once("SIGINT", forward);
process.once("SIGTERM", forward);
child.once("error", () => {
  try {
    closeSync(outFd);
    if (errFd !== outFd) closeSync(errFd);
  } catch {}
  process.exit(1);
});
child.once("exit", (code) => {
  try {
    closeSync(outFd);
    if (errFd !== outFd) closeSync(errFd);
  } catch {}
  if (code === 0 || code === ${REVOKED_EXIT}) process.exit(0);
  process.exit(code ?? 1);
});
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
 * Windows Task Scheduler v1.2 XML definition for a per-user daemon task that
 * starts at user logon (`LogonTrigger`) and restarts on failure
 * (`RestartOnFailure`) with `LeastPrivilege` (no Administrator elevation).
 */
export function renderWindowsTaskXml(opts: WindowsTaskXmlOpts): string {
  const userTag = opts.userId
    ? `\n      <UserId>${xml(opts.userId)}</UserId>`
    : "";
  const desc = opts.description ?? "Open Artifacts bus daemon";
  return `<?xml version="1.0" encoding="UTF-8"?>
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

/**
 * The CLI the service runs. Under npx the running copy lives in a cache that
 * is cleaned, so install copies it to `<OA_BUS_HOME>/bin` first.
 */
export type CliSource =
  /** The bundle, `<package>/dist/index.js`, with `<package>/assets`. */
  | { kind: "bundle"; file: string }
  /** The TypeScript sources through jiti, in the workspace. */
  | { kind: "dev"; main: string; jiti: string };

export function cliSource(): CliSource {
  const here = fileURLToPath(import.meta.url);
  return here.endsWith(".ts")
    ? {
        kind: "dev",
        main: fileURLToPath(new URL("../main.ts", import.meta.url)),
        jiti: import.meta.resolve("jiti"),
      }
    : { kind: "bundle", file: here };
}

/** The entry under `<home>/bin`: the bundle keeps the package's layout. */
const entryName = (src: CliSource) =>
  src.kind === "bundle"
    ? join(basename(dirname(src.file)), basename(src.file))
    : "oa-bus.js";

const shim = (src: { main: string; jiti: string }) =>
  `// Written by oa-bus install: runs the sources it was installed from.
import { createJiti } from ${JSON.stringify(src.jiti)};

const jiti = createJiti(${JSON.stringify(src.main)});
const { main } = await jiti.import(${JSON.stringify(src.main)});
const code = await main(process.argv.slice(2));
if (code !== undefined) process.exit(code);
`;

/** A POSIX sh single-quoted word. */
const shQuote = (v: string) => `'${oneLine(v).replaceAll("'", `'\\''`)}'`;

/** The oldest Node the bus runs on: doctor and the launcher share it. */
export const MIN_NODE = 22;

const DEFAULT_NODE_DIRS = [
  "/usr/local/bin",
  "/opt/homebrew/bin",
  "/usr/bin",
  `"\${HOME:-/nonexistent}/.local/bin"`,
  `"\${HOME:-/nonexistent}/n/bin"`,
];

/**
 * `<home>/bin/node`: what the unit and every harness entry run instead of an
 * absolute node. It execs the node install ran under while that still works,
 * else `node` on PATH, else the usual places (launchd and systemd start with a
 * minimal PATH), so a Node upgrade or move cannot break the bus (#1729).
 * Skips its own folder, so a PATH holding `<home>/bin` cannot loop. It reads
 * no config and logs nothing but the one line below.
 */
export function launcherText(
  recorded: string,
  /** Shell words: the places a node may be when PATH has none. */
  usual: string[] = DEFAULT_NODE_DIRS,
): string {
  return `#!/bin/sh
# Written by oa-bus install. Runs a working node, so a Node upgrade or move does not break the bus.
# A probe that lands back here (a symlinked PATH entry) must not loop.
if [ -n "$OA_BUS_NODE_PROBE" ]; then exit 127; fi
recorded=${shQuote(recorded)}
# Builtins only: a minimal PATH may hold no dirname.
case $0 in */*) here=\${0%/*} ;; *) here=. ;; esac
here=$(cd "$here" && pwd)
# A node that is ours to run: not this launcher, starts, and is v${MIN_NODE} or newer.
ok() {
  [ -f "$1" ] && [ -x "$1" ] && [ "\${1%/*}" != "$here" ] || return 1
  v=$(OA_BUS_NODE_PROBE=1 "$1" --version </dev/null 2>/dev/null) || return 1
  v=\${v#v}
  v=\${v%%.*}
  case $v in '' | *[!0-9]*) return 1 ;; esac
  [ "$v" -ge ${MIN_NODE} ]
}
if ok "$recorded"; then exec "$recorded" "$@"; fi
case $- in *f*) noglob=1 ;; *) noglob=0 ;; esac
set -f
oldifs=$IFS
IFS=:
for d in $PATH; do
  # Only absolute entries: a repo's ./node_modules/.bin/node must never run.
  case $d in /*) ;; *) continue ;; esac
  if ok "$d/node"; then IFS=$oldifs; exec "$d/node" "$@"; fi
done
IFS=$oldifs
if [ "$noglob" = 0 ]; then set +f; fi
for d in ${usual.join(" ")}; do
  if ok "$d/node"; then exec "$d/node" "$@"; fi
done
echo "oa-bus: Node.js ${MIN_NODE} or newer not found. Install it, then run: $here/node $here/dist/index.js install" >&2
exit 127
`;
}

/** The launcher's path under a bus home. */
export const launcherOf = (home: string) => join(home, "bin", "node");

/** The package's version for its folder name; "dev" for the workspace shim. */
function versionOf(src: CliSource): string {
  if (src.kind === "dev") return "dev";
  try {
    const j = JSON.parse(
      readFileSync(join(dirname(dirname(src.file)), "package.json"), "utf8"),
    );
    if (isSafeVersion(j?.version)) return j.version;
  } catch {
    // unreadable: not a version
  }
  return `unknown-${Date.now()}`;
}

/**
 * Installs `src` as `<home>/versions/<version>` and points `<home>/bin` at it
 * with one rename (no moment without a bin); returns the entry to run. One
 * previous version is kept. The home and versions are 0700: whoever can write
 * them picks what launchd runs. With `node`, also writes the launcher
 * (`launcherOf(home)`) that finds a node. A hand-run install arms update.json.
 */
export function installCli(
  home: string,
  src: CliSource,
  node?: string,
): string {
  if (node !== undefined) checkRescueDestination(home);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  chmodSync(home, 0o700);
  installVersion(
    home,
    versionOf(src),
    (tmp) => {
      if (src.kind === "bundle") {
        // dist/index.js finds its assets at ../assets: copy the package's layout.
        const pkg = dirname(dirname(src.file));
        for (const name of ["dist", "assets", "package.json"])
          if (existsSync(join(pkg, name)))
            cpSync(join(pkg, name), join(tmp, name), { recursive: true });
      } else writeFileSync(join(tmp, entryName(src)), shim(src));
      chmodSync(tmp, 0o700);
      if (node !== undefined) {
        writeFileSync(join(tmp, "node"), launcherText(node), { mode: 0o700 });
        chmodSync(join(tmp, "node"), 0o700);
      }
      if (!existsSync(join(tmp, "package.json")))
        writeFileSync(join(tmp, "package.json"), '{ "type": "module" }\n');
    },
    // Without the rescue shim (win32, or no launcher) a failed update could
    // not be undone: such an install never arms auto-update (#2552).
    { arm: node !== undefined && process.platform !== "win32" },
  );
  // The shim the service runs lives outside versions/: only a hand-run install
  // writes it (#2552).
  if (node !== undefined) writeRescue(home, launcherText(node));
  return join(home, "bin", entryName(src));
}

/** The file itself, a symlink included (existsSync follows the link). */
const present = (path: string) => {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
};

/** Temp file and rename: a symlink at `path` is replaced, never written through. */
function writeReplacing(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, text, { mode: 0o644 });
    renameSync(tmp, path);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

/**
 * The launchd label and systemd unit for one OA_BUS_HOME. The default home
 * keeps the plain names; another gets a short hash of its path, so two homes
 * on one machine never share (or remove) each other's service.
 */
/**
 * The path with symlinks resolved through its nearest existing ancestor, the
 * missing tail appended: identical before and after the path is created.
 */
const real = (path: string, native = false): string => {
  const abs = resolve(path);
  try {
    return (native ? realpathSync.native : realpathSync)(abs);
  } catch {
    const parent = dirname(abs);
    return parent === abs ? abs : join(real(parent, native), basename(abs));
  }
};

/** `<userHome>/.oa-bus`, compared by real path: HOME may be a symlink. */
export const isDefaultHome = (home: string, userHome: string) =>
  real(home) === real(join(userHome, ".oa-bus"));

export function serviceNames(home: string, userHome: string) {
  const suffix = isDefaultHome(home, userHome)
    ? ""
    : createHash("sha256").update(real(home)).digest("hex").slice(0, 8);
  return {
    label: suffix ? `${LAUNCHD_LABEL}.${suffix}` : LAUNCHD_LABEL,
    unit: suffix ? `oa-bus-${suffix}.service` : SYSTEMD_UNIT,
    task: suffix ? `${WINDOWS_TASK}-${suffix}` : WINDOWS_TASK,
  };
}

/** The CLI's flags that take a value (index.ts): `--home X`, `--instance X`. */
const VALUE_FLAGS = new Set(["--home", "--instance"]);

/**
 * `node <entry> daemon` for this home, or `oa-bus daemon` run in a
 * terminal, with any global flags before the command.
 */
export function isOurDaemon(args: string, entry: string): boolean {
  // The entry's path may hold spaces and quotes on Windows: collapse to one word.
  const words = args
    .replaceAll(entry, "\0entry")
    .split(/\s+/)
    .map((w) => w.replace(/^["']+|["']+$/g, ""))
    .filter(Boolean);
  const at = words.findIndex(
    (w) =>
      w === "\0entry" ||
      // The bin, the workspace shim, or the package's bundle (an npx cache).
      /(^|[\\/])oa-bus(\.m?js|[\\/]dist[\\/]index\.js)?$/i.test(w) ||
      /(^|[\\/])service-runner\.mjs$/i.test(w),
  );
  if (at < 0) return false;
  if (/(^|[\\/])service-runner\.mjs$/i.test(words[at] as string)) return true;
  for (let i = at + 1; i < words.length; i++) {
    const w = words[i] as string;
    if (VALUE_FLAGS.has(w)) i++;
    else if (!w.startsWith("-")) return w === "daemon";
  }
  return false;
}

export type ServiceDeps = {
  platform: NodeJS.Platform;
  userHome: string;
  /**
   * The OS account's home (`os.userInfo().homedir`). The service manager is the
   * account's, whatever HOME says: when `userHome` or the bus home is not under
   * it, no service call is made (#2099). Unset: no check.
   */
  accountHome?: string;
  /** Default `os.tmpdir()`: a bus home under it gets no daemon when isolated. */
  tmpDir?: string;
  /** OA_BUS_HOME, read on each call: `--home` sets it after the ctx is made. */
  home: () => string;
  env: Env;
  exec: Deps["exec"];
  sleep: Deps["sleep"];
  /** The node the service runs the CLI with. */
  execPath: string;
  uid: number;
  /** Who must own the rescue launcher; default the running process's uid (none on win32). */
  ownerUid?: () => number | undefined;
  user: string;
  /** systemd-logind's linger flags; default /var/lib/systemd/linger. */
  lingerDir?: string;
  source: () => CliSource;
  /** The pid of the daemon answering on the socket; undefined when none does. */
  daemonPid: () => Promise<number | undefined>;
  /** A process's command line (`ps`, else /proc); undefined when unknown. */
  processArgs: (pid: number) => string | undefined;
  /** SIGTERM to that daemon. */
  kill: (pid: number) => void;
  /** Starts the daemon detached, when no service manager will. */
  spawnDaemon: (
    cmd: string,
    args: string[],
    opts: { env: Record<string, string>; out: string; err: string },
  ) => number | undefined;
};

type Record_ = {
  kind?: ServiceKind;
  node?: string;
  entry?: string;
  unit?: string;
  /** install could not start a service and ran the daemon itself. */
  fallback?: boolean;
  /** That daemon's pid: ours even where its args cannot be read. */
  pid?: number;
  /** The service's environment, OA_BUS_SERVICE aside: doctor compares CODEX_HOME. */
  env?: Record<string, string>;
};

/** launchd on macOS, systemd --user on Linux, Task Scheduler on Windows, else a background daemon. */
export function systemService(d: ServiceDeps): Service {
  const manager: ServiceKind | undefined =
    d.platform === "darwin"
      ? "launchd"
      : d.platform === "linux"
        ? "systemd"
        : d.platform === "win32"
          ? "task-scheduler"
          : undefined;
  const home = () => resolve(d.home());
  const names = () => serviceNames(home(), d.userHome);
  // win32 has no sh: it keeps the node install ran under.
  const launcherNode = () => (d.platform === "win32" ? undefined : d.execPath);
  const nodeOf = (h: string) =>
    d.platform === "win32" ? d.execPath : launcherOf(h);
  const entryOf = () => join(home(), "bin", entryName(d.source()));
  const installFile = () => join(home(), "install.json");
  const record = (): Record_ => {
    const r = readInstallFile(installFile()).service;
    return typeof r === "object" && r !== null ? (r as Record_) : {};
  };
  // systemd ignores an empty or relative XDG_CONFIG_HOME.
  const xdg = d.env.XDG_CONFIG_HOME;
  const configHome = xdg && isAbsolute(xdg) ? xdg : join(d.userHome, ".config");
  const localAppData = d.env.LOCALAPPDATA;
  const winTasksDir = join(
    localAppData && isAbsolute(localAppData)
      ? localAppData
      : join(d.userHome, "AppData", "Local"),
    "oa-bus",
    "tasks",
  );
  const fileName = () =>
    manager === "launchd"
      ? `${names().label}.plist`
      : manager === "task-scheduler"
        ? `${names().task}.xml`
        : names().unit;
  const fresh = () =>
    manager === "launchd"
      ? join(d.userHome, "Library/LaunchAgents", fileName())
      : manager === "task-scheduler"
        ? join(winTasksDir, fileName())
        : join(configHome, "systemd/user", fileName());
  /** The unit install recorded for this home, if it is one of ours. */
  const recorded = () => {
    const r = record().unit;
    return typeof r === "string" && isAbsolute(r) && basename(r) === fileName()
      ? r
      : undefined;
  };
  /** Where install wrote the unit; the env may differ at uninstall. */
  const file = () => {
    const r = recorded();
    return r && present(r) ? r : fresh();
  };
  const installed = () => manager !== undefined && present(file());
  /** Doctor checks the launcher named by the installed unit, including pre-rename units. */
  const installedRescue = (): string | undefined => {
    if (manager === "task-scheduler") return undefined;
    try {
      const unit = readFileSync(file(), "utf8");
      const launchProgram =
        /<key>\s*ProgramArguments\s*<\/key>\s*<array>\s*<string>([^<]*)<\/string>/.exec(
          unit,
        )?.[1];
      return [rescueOf(home()), join(home(), "rescue")].find((path) =>
        manager === "launchd"
          ? launchProgram === xml(path)
          : unit.includes(`ExecStart=${execWord(path)} `),
      );
    } catch {
      return undefined;
    }
  };
  /** HOME or the bus home points away from the account's: its manager is not ours to touch. */
  const fold = (p: string) =>
    d.platform === "darwin" || d.platform === "win32"
      ? real(p, true).toLowerCase()
      : real(p, true);
  const insideAccount = (p: string) => {
    if (d.accountHome === undefined) return true;
    const r = relative(fold(d.accountHome), fold(p));
    return r === "" || (!r.startsWith("..") && !isAbsolute(r));
  };
  const isolated = (): Isolation | undefined => {
    if (manager === undefined || d.accountHome === undefined) return undefined;
    // macOS and Windows volumes are case-insensitive (fold).
    const account = fold(d.accountHome);
    if (fold(d.userHome) !== account) return "home";
    if (!insideAccount(home())) return "bus-home";
    return manager === "systemd" && !insideAccount(configHome)
      ? "xdg"
      : undefined;
  };
  const domain = `gui/${d.uid}`;
  const systemctl = (...args: string[]) =>
    d.exec("systemctl", ["--user", ...args]);
  const schtasks = (...args: string[]) => d.exec("schtasks", args);

  /** Waits, bounded, for the socket to go quiet; the pid still answering, if any. */
  async function quiet(): Promise<number | undefined> {
    for (let waited = 0; ; waited += POLL_MS) {
      const pid = await d.daemonPid();
      if (pid === undefined || waited >= STOP_WAIT_MS) return pid;
      await d.sleep(POLL_MS);
    }
  }

  /** SIGTERMs the daemon on the socket if it is ours; the pid left answering. */
  async function stopDaemon(strict = false): Promise<number | undefined> {
    const pid = await d.daemonPid();
    if (pid === undefined) return undefined;
    const args = d.processArgs(pid);
    // A pid we cannot tie to our daemon is someone else's: never signal it.
    const ours = strict
      ? record().fallback === true && record().pid === pid
      : args === undefined
        ? record().fallback === true && record().pid === pid
        : isOurDaemon(args, entryOf());
    if (!ours) return pid;
    d.kill(pid);
    return quiet();
  }

  async function startLaunchd(
    f: string,
    u: Unit,
  ): Promise<"started" | "failed"> {
    writeReplacing(f, renderPlist(u, names().label));
    // bootstrap can race the bootout's teardown: one retry.
    for (let i = 0; i < 2; i++) {
      if ((await d.exec("launchctl", ["bootstrap", domain, f])).code === 0)
        return "started";
      await d.sleep(1000);
    }
    rmSync(f, { force: true });
    return "failed";
  }

  async function startSystemd(
    f: string,
    u: Unit,
  ): Promise<"started" | "failed"> {
    const unit = names().unit;
    writeReplacing(f, renderSystemd(u));
    for (const args of [
      ["daemon-reload"],
      ["enable", unit],
      // restart stops the old daemon before it starts the new one.
      ["restart", unit],
    ]) {
      if ((await systemctl(...args)).code === 0) continue;
      // No user session (WSL, a container): undo, and run it ourselves.
      if (args[0] !== "daemon-reload") await systemctl("disable", unit);
      rmSync(f, { force: true });
      if (args[0] !== "daemon-reload") await systemctl("daemon-reload");
      return "failed";
    }
    return "started";
  }

  async function startWindowsTask(
    f: string,
    u: Unit,
  ): Promise<"started" | "failed"> {
    const task = names().task;
    const runner = windowsRunnerOf(home());
    writeReplacing(runner, renderWindowsRunner(u));
    writeReplacing(
      f,
      renderWindowsTaskXml({
        node: u.node,
        runner,
        workDir: home(),
        userId: windowsTaskUserId(d.user, d.env),
      }),
    );
    if ((await schtasks("/Create", "/TN", task, "/XML", f, "/F")).code !== 0) {
      rmSync(f, { force: true });
      rmSync(runner, { force: true });
      return "failed";
    }
    if ((await schtasks("/Run", "/TN", task)).code !== 0) {
      await schtasks("/Delete", "/TN", task, "/F");
      rmSync(f, { force: true });
      rmSync(runner, { force: true });
      return "failed";
    }
    return "started";
  }

  const skippedNow = () => isolated() !== undefined;

  return {
    get kind() {
      return installed() ? manager : undefined;
    },

    get isolated() {
      return isolated();
    },

    get fallback() {
      return !installed() && record().fallback === true;
    },

    async ensure() {
      // Isolated: no service-manager call, but the bus still runs as a daemon.
      const skipped = isolated();
      // Its bus home is the account's own (a throwaway XDG, an explicit real
      // OA_BUS_HOME): that daemon, bin and install.json are the real ones.
      if (skipped && insideAccount(home())) return { skipped, idle: true };
      // A throwaway home (tests, review harnesses, CI): a daemon would outlive it.
      if (skipped) {
        const r = relative(fold(d.tmpDir ?? tmpdir()), fold(home()));
        if (r === "" || (!r.startsWith("..") && !isAbsolute(r)))
          return { skipped, idle: true };
      }
      const h = home();
      if (launcherNode() !== undefined) checkRescueDestination(h);
      const src = d.source();
      const logs = join(h, "logs");
      const u: Unit = {
        node: nodeOf(h),
        entry: join(h, "bin", entryName(src)),
        env: {
          PATH: servicePath(d.env, d.execPath, d.platform),
          ...(isDefaultHome(h, d.userHome) ? {} : { OA_BUS_HOME: h }),
          // Attestation and wake read the Codex home this shell uses (C26e).
          ...codexHomeEnv(d.userHome, d.env),
        },
        // One file: the daemon logs to stderr, and `oa-bus logs` tails it.
        out: join(logs, "daemon.log"),
        err: join(logs, "daemon.log"),
      };
      // A service's daemon exits 0 on a lasting failure: no restart loop.
      const unit: Unit = {
        ...u,
        // The service runs the rescue shim, which execs bin/node (#2552).
        ...(d.platform === "win32" ? {} : { node: rescueOf(h) }),
        env: { ...u.env, OA_BUS_SERVICE: "1" },
      };
      // Refuse a line break before anything is written.
      renderPlist(unit);
      // Stop the unit's daemon, then whatever else holds the socket (a
      // terminal's, the fallback's): the service's daemon would find it
      // taken. If it will not stop, start nothing.
      if (skipped) {
        // Nothing of the account's manager is touched.
      } else if (manager === "launchd")
        await d.exec("launchctl", ["bootout", `${domain}/${names().label}`]);
      else if (manager === "systemd" && installed())
        await systemctl("stop", names().unit);
      else if (manager === "task-scheduler" && installed())
        await schtasks("/End", "/TN", names().task);
      // Isolated: only the fallback daemon this home recorded is ours to stop.
      const left = await stopDaemon(skipped !== undefined);
      if (left !== undefined) return { running: left };
      installCli(h, src, launcherNode());
      mkdirSync(logs, { recursive: true, mode: 0o700 });
      const f = fresh();
      // XDG_CONFIG_HOME moved since the last install: drop the old unit.
      const old = recorded();
      if (!skipped && old && old !== f) {
        if (manager === "systemd") await systemctl("disable", names().unit);
        rmSync(old, { force: true });
      }
      const started = skipped
        ? "failed"
        : manager === "launchd"
          ? await startLaunchd(f, unit)
          : manager === "systemd"
            ? await startSystemd(f, unit)
            : manager === "task-scheduler"
              ? await startWindowsTask(f, unit)
              : "failed";
      if (started === "started") {
        retireLegacyRescue(h);
        updateInstallFile(installFile(), {
          service: {
            kind: manager,
            node: u.node,
            entry: u.entry,
            unit: f,
            env: u.env,
          } satisfies Record_,
        });
        return {};
      }
      // A booted-out daemon can answer a moment longer: wait it out.
      const still = await quiet();
      if (still !== undefined)
        return { running: still, ...(skipped ? { skipped } : {}) };
      const pid = d.spawnDaemon(u.node, [u.entry, "daemon"], {
        env: u.env,
        out: u.out,
        err: u.err,
      });
      updateInstallFile(installFile(), {
        service: {
          fallback: true,
          pid,
        } satisfies Record_,
      });
      return skipped ? { skipped } : {};
    },

    async remove() {
      {
        const why = isolated();
        if (why) return { skipped: why };
      }
      if (!installed()) {
        // The fallback's daemon, or one in a terminal.
        if ((await d.daemonPid()) === undefined) return {};
        const left = await stopDaemon();
        if (left !== undefined) return { running: left };
        updateInstallFile(installFile(), { service: {} });
        return { stopped: true };
      }
      const f = file();
      const { label, unit, task } = names();
      if (manager === "launchd")
        await d.exec("launchctl", ["bootout", `${domain}/${label}`]);
      else if (manager === "task-scheduler") {
        await schtasks("/End", "/TN", task);
        await schtasks("/Delete", "/TN", task, "/F");
        rmSync(windowsRunnerOf(home()), { force: true });
      } else await systemctl("disable", "--now", unit);
      rmSync(f, { force: true });
      if (manager === "systemd") await systemctl("daemon-reload");
      if (manager === "task-scheduler") {
        // Task Scheduler /End terminates the runner; ensure the child daemon stops too.
        const still = await stopDaemon();
        if (still !== undefined) return { unit: manager, running: still };
      }
      // `--purge` next refuses while the daemon still answers.
      const left = await quiet();
      if (left !== undefined) return { unit: manager, running: left };
      updateInstallFile(installFile(), { service: {} });
      return { unit: manager };
    },

    async checkNode() {
      // The node the installed service pins, which may have broken since install
      // (brew upgrade of icu4c). Intl needs ICU: a node missing it dies here.
      if (!installed()) return undefined;
      const node = record().node;
      if (typeof node !== "string") return undefined;
      // The service's PATH, not doctor's: a node only this shell can reach
      // must show up (the launcher's PATH search is the service's).
      const path = record().env?.PATH;
      const probe =
        "new Intl.DateTimeFormat('en-US',{timeZone:'America/New_York'}).format(new Date())";
      try {
        const r =
          typeof path === "string"
            ? await d.exec(node, ["-e", probe], { env: { PATH: path } })
            : await d.exec(node, ["-e", probe]);
        if (r.code === 0) return undefined;
        return {
          node,
          reason:
            r.stderr.trim().split("\n")[0]?.slice(0, 160) || `exit ${r.code}`,
        };
      } catch (e) {
        return {
          node,
          reason: e instanceof Error ? e.message.slice(0, 160) : String(e),
        };
      }
    },

    cli() {
      const argv = [
        nodeOf(home()),
        installCli(home(), d.source(), launcherNode()),
      ];
      // The harness entries run this argv, with or without a service
      // (--no-service): argv() reads it back.
      updateInstallFile(installFile(), { cli: argv });
      return argv;
    },

    argv() {
      // What install last wrote into the entries, not the service's node
      // (stale after --no-service) nor the node running this command.
      const r = readInstallFile(installFile()).cli;
      return Array.isArray(r) &&
        r.length === 2 &&
        r.every((x) => typeof x === "string")
        ? (r as string[])
        : [nodeOf(home()), entryOf()];
    },

    env() {
      const e = installed() ? record().env : undefined;
      return typeof e === "object" && e !== null ? e : {};
    },

    async alive() {
      if (skippedNow()) return undefined;
      if (installed()) {
        if (manager === "launchd") {
          const r = await d.exec("launchctl", [
            "print",
            `${domain}/${names().label}`,
          ]);
          // A loaded job with no pid has exited (or not spawned yet).
          return r.code === 0 && /\bpid = \d+/.test(r.stdout);
        }
        if (manager === "task-scheduler") {
          const r = await schtasks(
            "/Query",
            "/TN",
            names().task,
            "/FO",
            "LIST",
          );
          if (r.code !== 0) return false;
          if (/(?:^|\r?\n)Status:\s*Running\b/i.test(r.stdout)) return true;
          if (/(?:^|\r?\n)Status:\s*\S+/i.test(r.stdout)) return false;
          // Non-English Windows localizes the Status label: fall back to live pipe probe.
          return (await d.daemonPid()) !== undefined;
        }
        const r = await systemctl(
          "show",
          "-p",
          "ActiveState,SubState,NRestarts",
          names().unit,
        );
        const v = (k: string) =>
          r.stdout.match(new RegExp(`^${k}=(.*)$`, "m"))?.[1]?.trim();
        if (r.code !== 0) return false;
        if (v("ActiveState") === "active") return true;
        // A crash loop waits in activating/auto-restart between runs.
        return (
          v("ActiveState") === "activating" &&
          v("SubState") !== "auto-restart" &&
          Number(v("NRestarts") ?? 0) === 0
        );
      }
      const pid = record().fallback === true ? record().pid : undefined;
      return typeof pid === "number"
        ? d.processArgs(pid) !== undefined
        : undefined;
    },

    others() {
      if (manager === undefined) return [];
      const dir = dirname(fresh());
      const own = fileName();
      const re =
        manager === "launchd"
          ? /^com\.open-artifacts\.bus\.[0-9a-f]{8}\.plist$/
          : manager === "task-scheduler"
            ? /^OpenArtifactsBus-[0-9a-f]{8}\.xml$/
            : /^oa-bus-[0-9a-f]{8}\.service$/;
      try {
        return readdirSync(dir)
          .filter((f) => re.test(f) && f !== own)
          .map((f) => f.replace(/\.(plist|service|xml)$/, ""))
          .sort();
      } catch {
        return [];
      }
    },

    problems() {
      if (!installed()) return [];
      const out: ServiceProblem[] = [];
      const node = record().node;
      if (typeof node === "string" && !existsSync(node))
        out.push({ kind: "node-missing", node });
      if (
        manager === "systemd" &&
        !existsSync(join(d.lingerDir ?? "/var/lib/systemd/linger", d.user))
      )
        out.push({ kind: "linger-off" });
      if (manager === "task-scheduler") {
        const runner = windowsRunnerOf(home());
        if (!existsSync(runner))
          out.push({ kind: "rescue-missing", path: runner });
      }
      // A unit that runs the rescue shim needs it there and owner-only (#2552).
      const r = installedRescue();
      if (r) {
        // Owned by whoever runs this check, which is the service's account: the
        // deps' `uid` is only the launchd domain and can be anything in a test.
        const me = (d.ownerUid ?? (() => process.getuid?.()))();
        const st = (() => {
          try {
            return lstatSync(r);
          } catch {
            return undefined;
          }
        })();
        if (!st?.isFile()) out.push({ kind: "rescue-missing", path: r });
        else if (
          (d.platform !== "win32" && (st.mode & 0o077) !== 0) ||
          (me !== undefined && st.uid !== me)
        )
          out.push({ kind: "rescue-open", path: r });
      }
      return out;
    },
  };
}
