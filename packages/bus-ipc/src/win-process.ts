import { execFile, execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Bounded timeout for one PowerShell CIM/NetTCP query on Windows (cold PowerShell 5.1 startup can exceed 4s). */
export const WIN_PROC_TIMEOUT_MS = 10_000;
// Leave headroom for a cold Windows process query (#4813, #5091) without
// extending any synchronous probes or native lock checks.
export const WIN_SNAPSHOT_TIMEOUT_MS = 20_000;
const WIN_PROC_MAX_BUFFER = 16 * 1024 * 1024;

export type WinProcessInfo = {
  pid: number;
  ppid: number;
  name: string;
  executablePath: string | null;
  commandLine: string | null;
  creationDate: string | null;
};

export type WinTcpPair = { local: string; remote: string };

export type WinExecDeps = {
  execSync?: (
    file: string,
    args: string[],
    opts: {
      encoding: "utf8";
      timeout: number;
      maxBuffer: number;
      stdio: ["ignore", "pipe", "ignore"];
      windowsHide: boolean;
      env: NodeJS.ProcessEnv;
    },
  ) => string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  throwOnTimeout?: boolean;
};

export type WinExecAsyncDeps = {
  exec?: (
    file: string,
    args: string[],
    opts: {
      encoding: "utf8";
      timeout: number;
      maxBuffer: number;
      windowsHide: boolean;
      env: NodeJS.ProcessEnv;
    },
  ) => Promise<string>;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
};

/** Strict numeric Windows PID validation: positive 32-bit safe integer only. */
export function isValidPid(pid: number): boolean {
  return Number.isSafeInteger(pid) && pid > 0 && pid <= 0xffffffff;
}

/** Case-insensitive lookup for Windows environment variables on plain JS objects. */
function getEnvCI(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const exact = env[name];
  if (exact !== undefined) return exact;
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === target && v !== undefined) return v;
  }
  return undefined;
}

/** Resolves Windows PowerShell from SystemRoot, avoiding PATH shadowing. */
export function windowsPowerShellPath(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const sysRoot = getEnvCI(env, "SystemRoot") ?? getEnvCI(env, "WINDIR");
  return sysRoot
    ? join(sysRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
    : "powershell.exe";
}

/** Parses an ISO-8601 string or PowerShell `/Date(<ms>)/` JSON value to a UTC ISO string. */
export function parseWinDate(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const s = raw.trim();
  if (!s) return null;
  const msMatch = /^\/Date\((-?\d+)(?:[+-]\d{4})?\)\/$/.exec(s);
  if (msMatch?.[1]) {
    const ms = Number(msMatch[1]);
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
  }
  return s;
}

function toWinProcessInfo(raw: unknown): WinProcessInfo | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    return null;
  const r = raw as Record<string, unknown>;
  const pid = Number(r.ProcessId);
  const ppid = Number(r.ParentProcessId ?? 0);
  if (!isValidPid(pid) || !Number.isSafeInteger(ppid) || ppid < 0) return null;
  const name = typeof r.Name === "string" ? r.Name.trim() : "";
  const executablePath =
    typeof r.ExecutablePath === "string" && r.ExecutablePath.trim()
      ? r.ExecutablePath.trim()
      : null;
  const commandLine =
    typeof r.CommandLine === "string" && r.CommandLine.trim()
      ? r.CommandLine.trim()
      : null;
  const creationDate = parseWinDate(r.CreationDateUtc ?? r.CreationDate);
  return { pid, ppid, name, executablePath, commandLine, creationDate };
}

/** Parses JSON for a single Windows process query. */
export function parseWinProcessJson(stdout: string): WinProcessInfo | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (Array.isArray(parsed)) return toWinProcessInfo(parsed[0]);
    return toWinProcessInfo(parsed);
  } catch {
    return null;
  }
}

/** Parses a Windows process list (handles 0, 1, or N items). */
export function parseWinProcessListJson(stdout: string): WinProcessInfo[] {
  const trimmed = stdout.trim();
  if (!trimmed) return [];
  try {
    const parsed: unknown = JSON.parse(trimmed);
    const items = Array.isArray(parsed) ? parsed : [parsed];
    const out: WinProcessInfo[] = [];
    for (const item of items) {
      const info = toWinProcessInfo(item);
      if (info) out.push(info);
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * Splits a Windows command line into argv tokens following standard Win32
 * `CommandLineToArgvW` quoting and backslash-escaping rules.
 */
export function splitWindowsCommandLine(cmdLine: string): string[] {
  const args: string[] = [];
  let i = 0;
  const n = cmdLine.length;
  while (i < n) {
    while (i < n && (cmdLine[i] === " " || cmdLine[i] === "\t")) i++;
    if (i >= n) break;
    let cur = "";
    let inQuotes = false;
    while (i < n) {
      const ch = cmdLine[i] as string;
      if (ch === "\\") {
        let bs = 0;
        while (i < n && cmdLine[i] === "\\") {
          bs++;
          i++;
        }
        if (i < n && cmdLine[i] === '"') {
          cur += "\\".repeat(Math.floor(bs / 2));
          if (bs % 2 === 1) {
            cur += '"';
            i++;
          }
        } else {
          cur += "\\".repeat(bs);
        }
      } else if (ch === '"') {
        if (inQuotes && cmdLine[i + 1] === '"') {
          cur += '"';
          i += 2;
        } else {
          inQuotes = !inQuotes;
          i++;
        }
      } else if (!inQuotes && (ch === " " || ch === "\t")) {
        break;
      } else {
        cur += ch;
        i++;
      }
    }
    args.push(cur);
  }
  return args;
}

/** Basename handling both `/` and `\` separators, with optional `.exe` stripping. */
export function winBasename(path: string, stripExe = false): string {
  const base = path.split(/[\\/]/).filter(Boolean).pop() ?? "";
  return stripExe ? base.replace(/\.exe$/i, "") : base;
}

const SINGLE_PROC_SCRIPT = (pid: number): string =>
  `Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" | Select-Object ProcessId,ParentProcessId,Name,ExecutablePath,CommandLine,@{Name='CreationDateUtc';Expression={if($_.CreationDate){$_.CreationDate.ToUniversalTime().ToString('o')}else{$null}}} | ConvertTo-Json -Compress`;

const ANCESTOR_CHAIN_SCRIPT = (pid: number, maxDepth: number): string =>
  `$map = @{}; Get-CimInstance Win32_Process | ForEach-Object { $map[[int]$_.ProcessId] = $_ }; $cur = ${pid}; $out = @(); for ($i = 0; $i -lt ${maxDepth} -and $cur -gt 0; $i++) { $p = $map[$cur]; if (-not $p) { break }; $out += [pscustomobject]@{ ProcessId = [int]$p.ProcessId; ParentProcessId = [int]$p.ParentProcessId; Name = $p.Name; ExecutablePath = $p.ExecutablePath; CommandLine = $p.CommandLine; CreationDateUtc = if ($p.CreationDate) { $p.CreationDate.ToUniversalTime().ToString('o') } else { $null } }; $next = [int]$p.ParentProcessId; if ($next -le 0 -or $next -eq $cur) { break }; $cur = $next }; if ($out.Count -gt 0) { $out | ConvertTo-Json -Compress }`;

// Loading PowerShell cmdlets in Desktop's restricted environment can stall
// before the query even starts. Use the same Win32_Process provider through
// System.Management. Only validated numeric PIDs enter the WQL filter.
const processListScript = (filter = "", withArgs = false) => `
$ErrorActionPreference = 'Stop'
$null = [Reflection.Assembly]::Load('System.Web.Extensions, Version=4.0.0.0, Culture=neutral, PublicKeyToken=31bf3856ad364e35')
$query = [System.Management.ManagementObjectSearcher]::new('SELECT ProcessId,ParentProcessId,Name,ExecutablePath,CreationDate${withArgs ? ",CommandLine" : ""} FROM Win32_Process${filter}')
$rows = [Collections.Generic.List[object]]::new()
foreach ($p in $query.Get()) {
  $stamp = $null
  if ($p.CreationDate) {
    $stamp = [System.Management.ManagementDateTimeConverter]::ToDateTime($p.CreationDate).ToUniversalTime().ToString('o')
  }
  $rows.Add(@{
    ProcessId = [long]$p.ProcessId
    ParentProcessId = [long]$p.ParentProcessId
    Name = [string]$p.Name
    ExecutablePath = [string]$p.ExecutablePath
    CreationDateUtc = $stamp
    ${withArgs ? "CommandLine = [string]$p.CommandLine" : ""}
  })
}
if ($rows.Count) {
  $json = [System.Web.Script.Serialization.JavaScriptSerializer]::new()
  $json.MaxJsonLength = ${WIN_PROC_MAX_BUFFER}
  $bytes = [Text.Encoding]::UTF8.GetBytes($json.Serialize($rows))
  [Console]::OpenStandardOutput().Write($bytes, 0, $bytes.Length)
}
`;

const ESTABLISHED_TCP_SCRIPT = (pid: number): string =>
  `Get-NetTCPConnection -OwningProcess ${pid} -State Established -ErrorAction SilentlyContinue | Select-Object LocalAddress,LocalPort,RemoteAddress,RemotePort | ConvertTo-Json -Compress`;

const CURRENT_USER_SID_SCRIPT =
  "[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value";

const PROCESS_OWNER_SID_SCRIPT = (pid: number): string =>
  `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}"; if ($p) { $r = Invoke-CimMethod -InputObject $p -MethodName GetOwnerSid -ErrorAction SilentlyContinue; if ($r -and $r.ReturnValue -eq 0 -and $r.Sid) { $r.Sid } }`;

const WIN_SID_RE = /^S-1-\d+(?:-\d+)+$/i;

/** Validates and normalizes a Windows SID string (e.g. `S-1-5-21-...-1001`). */
export function parseWinSid(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const s = raw.trim().toUpperCase();
  return WIN_SID_RE.test(s) ? s : null;
}

const PS_STRIPPED_ENV_KEYS = new Set([
  "home",
  "userprofile",
  "appdata",
  "localappdata",
]);

/**
 * Builds the child environment for `powershell.exe` on Windows.
 * PowerShell 5.1 creates `AppData\\Roaming` under `HOME`/`USERPROFILE` even with
 * `-NoProfile -NonInteractive`, which dirties test home sentinels (and user
 * profiles). Strip all case variants of `HOME`/`USERPROFILE`/`APPDATA`/
 * `LOCALAPPDATA` and point profile/AppData vars at a temp directory so CIM and
 * NetTCP queries never write into `HOME`/`USERPROFILE`.
 */
function powerShellEnv(env?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const src = env ?? process.env;
  const tempDir =
    getEnvCI(src, "TEMP") ??
    getEnvCI(src, "TMP") ??
    getEnvCI(src, "TMPDIR") ??
    tmpdir();
  const base: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(src)) {
    if (PS_STRIPPED_ENV_KEYS.has(k.toLowerCase())) continue;
    base[k] = v;
  }
  base.USERPROFILE = tempDir;
  base.APPDATA = tempDir;
  base.LOCALAPPDATA = tempDir;
  return base;
}

function runPowerShellSync(
  script: string,
  deps: WinExecDeps = {},
): string | null {
  const ps = windowsPowerShellPath(deps.env);
  const args = [
    "-NoProfile",
    "-NonInteractive",
    "-InputFormat",
    "None",
    "-Command",
    script,
  ];
  const opts = {
    encoding: "utf8" as const,
    timeout: deps.timeoutMs ?? WIN_PROC_TIMEOUT_MS,
    maxBuffer: WIN_PROC_MAX_BUFFER,
    stdio: ["ignore", "pipe", "ignore"] as ["ignore", "pipe", "ignore"],
    windowsHide: true,
    env: powerShellEnv(deps.env),
  };
  try {
    return deps.execSync
      ? deps.execSync(ps, args, opts)
      : execFileSync(ps, args, opts);
  } catch (e) {
    if (
      deps.throwOnTimeout &&
      (e as NodeJS.ErrnoException | null)?.code === "ETIMEDOUT"
    ) {
      throw e;
    }
    return null;
  }
}

function runPowerShellAsync(
  script: string,
  deps: WinExecAsyncDeps = {},
): Promise<string | null> {
  const ps = windowsPowerShellPath(deps.env);
  const args = [
    "-NoProfile",
    "-NonInteractive",
    "-InputFormat",
    "None",
    "-Command",
    script,
  ];
  const opts = {
    encoding: "utf8" as const,
    timeout: deps.timeoutMs ?? WIN_PROC_TIMEOUT_MS,
    maxBuffer: WIN_PROC_MAX_BUFFER,
    windowsHide: true,
    env: powerShellEnv(deps.env),
  };
  if (deps.exec) {
    return deps.exec(ps, args, opts).catch(() => null);
  }
  return new Promise((resolve) => {
    const child = execFile(ps, args, opts, (err, stdout) =>
      resolve(err ? null : stdout),
    );
    // The entire command is on argv. Give a detached PowerShell host EOF
    // just as the synchronous path does with stdin set to "ignore".
    child.stdin?.end();
  });
}

/** Inspects a single Windows process by numeric PID via `Get-CimInstance Win32_Process`. */
export function winProcessInfo(
  pid: number,
  deps: WinExecDeps = {},
): WinProcessInfo | null {
  if (!isValidPid(pid)) return null;
  const out = runPowerShellSync(SINGLE_PROC_SCRIPT(pid), deps);
  return out === null ? null : parseWinProcessJson(out);
}

/** Async version of `winProcessInfo`. */
export async function winProcessInfoAsync(
  pid: number,
  deps: WinExecAsyncDeps = {},
): Promise<WinProcessInfo | null> {
  if (!isValidPid(pid)) return null;
  const out = await runPowerShellAsync(
    processListScript(` WHERE ProcessId=${pid}`, true),
    deps,
  );
  return out === null ? null : parseWinProcessJson(out);
}

/** Command line of Windows process `pid`, or undefined when gone/unreadable. */
export function winProcessArgs(
  pid: number,
  deps: WinExecDeps = {},
): string | undefined {
  return winProcessInfo(pid, deps)?.commandLine ?? undefined;
}

/** Async command line of Windows process `pid`, or undefined when gone/unreadable. */
export async function winProcessArgsAsync(
  pid: number,
  deps: WinExecAsyncDeps = {},
): Promise<string | undefined> {
  return (await winProcessInfoAsync(pid, deps))?.commandLine ?? undefined;
}

/**
 * Walks process ancestry starting at `pid` up to `maxDepth` hops in one
 * PowerShell invocation. Returns `[]` when `pid` is invalid or the query fails.
 */
export function winAncestorChain(
  pid: number,
  maxDepth = 12,
  deps: WinExecDeps = {},
): WinProcessInfo[] {
  if (!isValidPid(pid)) return [];
  const depth = Number.isSafeInteger(maxDepth)
    ? Math.max(1, Math.min(maxDepth, 64))
    : 12;
  const out = runPowerShellSync(ANCESTOR_CHAIN_SCRIPT(pid, depth), deps);
  return out === null ? [] : parseWinProcessListJson(out);
}

/** Sync process table snapshot keyed by PID, or null on query failure. */
export function winProcessSnapshot(
  deps: WinExecDeps = {},
): Map<number, WinProcessInfo> | null {
  const out = runPowerShellSync(processListScript(), deps);
  if (out === null) return null;
  const list = parseWinProcessListJson(out);
  if (list.length === 0) return null;
  return new Map(list.map((p) => [p.pid, p]));
}

/** One Win32_Process query for a batch of PIDs (all if omitted). No command lines. */
export async function winProcessListAsync(
  deps: WinExecAsyncDeps & { pids?: readonly number[] } = {},
): Promise<WinProcessInfo[] | null> {
  const pids = deps.pids && new Set(deps.pids);
  if (pids?.size === 0) return [];
  if (pids && ![...pids].every(isValidPid)) return null;
  // Avoid the cost of serializing the entire process table for each hello
  // and liveness tick. Bound the WQL expression for unusually large sweeps.
  const filter =
    pids && pids.size <= 64
      ? ` WHERE ${[...pids].map((pid) => `ProcessId=${pid}`).join(" OR ")}`
      : "";
  const out = await runPowerShellAsync(processListScript(filter), {
    ...deps,
    timeoutMs:
      deps.timeoutMs ?? (pids ? WIN_SNAPSHOT_TIMEOUT_MS : WIN_PROC_TIMEOUT_MS),
  });
  if (out === null) return null;
  const rows = parseWinProcessListJson(out);
  if (!rows.length && (out.trim() || !filter)) return null;
  return pids ? rows.filter((p) => pids.has(p.pid)) : rows;
}

function formatWinEndpoint(addr: string, port: number): string | null {
  const a = addr.trim();
  if (!a || !Number.isSafeInteger(port) || port < 0 || port > 65535)
    return null;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(a);
  if (mapped?.[1]) return `${mapped[1]}:${port}`;
  if (a.includes(":")) return `[${a.toLowerCase()}]:${port}`;
  return `${a}:${port}`;
}

/** Parses `Get-NetTCPConnection | ConvertTo-Json` output into endpoint pairs. */
export function parseWinNetTcpJson(stdout: string): WinTcpPair[] {
  const trimmed = stdout.trim();
  if (!trimmed) return [];
  try {
    const parsed: unknown = JSON.parse(trimmed);
    const items = Array.isArray(parsed) ? parsed : [parsed];
    const out: WinTcpPair[] = [];
    for (const item of items) {
      if (typeof item !== "object" || item === null || Array.isArray(item))
        continue;
      const r = item as Record<string, unknown>;
      if (
        typeof r.LocalAddress !== "string" ||
        typeof r.RemoteAddress !== "string"
      )
        continue;
      const local = formatWinEndpoint(r.LocalAddress, Number(r.LocalPort));
      const remote = formatWinEndpoint(r.RemoteAddress, Number(r.RemotePort));
      if (local && remote) out.push({ local, remote });
    }
    return out;
  } catch {
    return [];
  }
}

/** Established TCP connections owned by Windows process `pid`, or null on failure. */
export function winEstablishedTcp(
  pid: number,
  deps: WinExecDeps = {},
): WinTcpPair[] | null {
  if (!isValidPid(pid)) return null;
  const out = runPowerShellSync(ESTABLISHED_TCP_SCRIPT(pid), deps);
  return out === null ? null : parseWinNetTcpJson(out);
}

let cachedCurrentUserSid: string | null | undefined;

/** Returns the current Windows user's SID (cached for default deps), or null on failure. */
export function winCurrentUserSid(deps: WinExecDeps = {}): string | null {
  const useCache = !deps.execSync && !deps.env && deps.timeoutMs === undefined;
  if (useCache && cachedCurrentUserSid !== undefined) {
    return cachedCurrentUserSid;
  }
  const out = runPowerShellSync(CURRENT_USER_SID_SCRIPT, deps);
  const sid = parseWinSid(out);
  if (useCache && sid !== null) {
    cachedCurrentUserSid = sid;
  }
  return sid;
}

/** Maximum entries retained in the `(pid, procStartMs)` owner-SID cache. */
export const WIN_OWNER_SID_CACHE_MAX = 256;
/** Time-to-live (ms) for cached `winProcessOwnerSid` entries. */
export const WIN_OWNER_SID_CACHE_TTL_MS = 30_000;

export type WinOwnerSidDeps = WinExecDeps & {
  /**
   * Process creation timestamp (epoch ms, ISO string, or PowerShell `/Date(ms)/`)
   * used to key the bounded `(pid, procStartMs)` owner-SID cache safely against
   * Windows PID reuse.
   */
  procStartMs?: number | string | null;
  /** Injectable clock (ms) for cache TTL tests. */
  now?: () => number;
};

const ownerSidCache = new Map<string, { sid: string; cachedAt: number }>();

/** Clears the cached `(pid, procStartMs) -> SID` map (for deterministic tests). */
export function clearWinOwnerSidCache(): void {
  ownerSidCache.clear();
}

function parseProcStartMs(
  raw: number | string | null | undefined,
): number | null {
  if (typeof raw === "number") {
    return Number.isFinite(raw) && raw > 0 ? Math.trunc(raw) : null;
  }
  if (typeof raw === "string") {
    const iso = parseWinDate(raw);
    if (!iso) return null;
    const ms = Date.parse(iso);
    return Number.isFinite(ms) && ms > 0 ? ms : null;
  }
  return null;
}

/** Returns the owner SID of Windows process `pid` via `Win32_Process.GetOwnerSid()`, or null on failure. */
export function winProcessOwnerSid(
  pid: number,
  deps: WinOwnerSidDeps = {},
): string | null {
  if (!isValidPid(pid)) return null;
  const startMs = parseProcStartMs(deps.procStartMs);
  const key = startMs !== null ? `${pid}:${startMs}` : null;
  const nowMs = (deps.now ?? Date.now)();

  if (key !== null) {
    const cached = ownerSidCache.get(key);
    if (cached !== undefined) {
      if (nowMs - cached.cachedAt < WIN_OWNER_SID_CACHE_TTL_MS) {
        // Refresh LRU position.
        ownerSidCache.delete(key);
        ownerSidCache.set(key, cached);
        return cached.sid;
      }
      ownerSidCache.delete(key);
    }
  }

  const out = runPowerShellSync(PROCESS_OWNER_SID_SCRIPT(pid), deps);
  const sid = parseWinSid(out);
  if (key !== null && sid !== null) {
    if (ownerSidCache.size >= WIN_OWNER_SID_CACHE_MAX) {
      for (const [k, v] of ownerSidCache) {
        if (nowMs - v.cachedAt >= WIN_OWNER_SID_CACHE_TTL_MS) {
          ownerSidCache.delete(k);
        }
      }
      while (ownerSidCache.size >= WIN_OWNER_SID_CACHE_MAX) {
        const oldest = ownerSidCache.keys().next().value;
        if (oldest === undefined) break;
        ownerSidCache.delete(oldest);
      }
    }
    ownerSidCache.set(key, { sid, cachedAt: nowMs });
  }
  return sid;
}
