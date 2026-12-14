import { realpathSync } from "node:fs";
import { posix, win32 } from "node:path";

export interface ContainedPathOptions {
  platform?: NodeJS.Platform;
  /** Defaults to `fs.realpathSync.native` inside `buildBusSpawnSpec`. */
  realpath?: (p: string) => string;
}

export interface SanitizeBusEnvOptions {
  busHome: string;
  platform: NodeJS.Platform;
}

export interface BusSpawnSpecOptions {
  execPath: string;
  resourcesDir: string;
  entryRelPath?: string;
  busHome: string;
  args?: readonly string[];
  parentEnv: Record<string, string | undefined>;
  platform: NodeJS.Platform;
  /** Defaults to `fs.realpathSync.native` so symlink containment is always enforced. */
  realpath?: (p: string) => string;
}

export interface BusSpawnSpec {
  command: string;
  args: string[];
  env: Record<string, string>;
  detached: true;
  stdio: ["ignore", "ignore", "pipe"];
  windowsHide: true;
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: rejects NUL/control characters in paths
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const WINDOWS_ABS_RE = /^(?:[A-Za-z]:[/\\]|\\\\)/;

const COMMON_ENV_KEYS = [
  "PATH",
  "HOME",
  "LANG",
  "LC_ALL",
  "TZ",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
] as const;

const DARWIN_ENV_KEYS = ["TMPDIR", "USER", "LOGNAME"] as const;

const WIN32_ENV_KEYS = [
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "PATHEXT",
  "SystemRoot",
  "ComSpec",
  "TEMP",
  "TMP",
  "USERNAME",
  "HOMEDRIVE",
  "HOMEPATH",
] as const;

const WIN32_ALLOWED_LOWER = new Set<string>(
  [...COMMON_ENV_KEYS, ...WIN32_ENV_KEYS].map((k) => k.toLowerCase()),
);

function assertAbsolutePath(
  value: string,
  label: string,
  platform: NodeJS.Platform,
): void {
  if (!value || CONTROL_CHAR_RE.test(value)) {
    throw new Error(`Invalid ${label}`);
  }
  const pathApi = platform === "win32" ? win32 : posix;
  if (!pathApi.isAbsolute(value)) {
    throw new Error(`${label} must be an absolute path for ${platform}`);
  }
}

function isInsideDir(
  rootDir: string,
  candidate: string,
  pathApi: typeof posix | typeof win32,
): boolean {
  const rel = pathApi.relative(rootDir, candidate);
  return (
    rel !== "" &&
    rel !== ".." &&
    !rel.startsWith(`..${pathApi.sep}`) &&
    !pathApi.isAbsolute(rel)
  );
}

/**
 * Verifies that `relPath` resolves strictly inside `rootDir`, rejecting NUL bytes,
 * absolute paths, parent traversal, and (when `realpath` is supplied) symlink escapes.
 */
export function verifyContainedPath(
  rootDir: string,
  relPath: string,
  opts: ContainedPathOptions = {},
): string {
  const platform = opts.platform ?? process.platform;
  const pathApi = platform === "win32" ? win32 : posix;

  assertAbsolutePath(rootDir, "rootDir", platform);
  if (!relPath || CONTROL_CHAR_RE.test(relPath)) {
    throw new Error("Invalid relative path");
  }
  if (
    relPath.startsWith("/") ||
    relPath.startsWith("\\") ||
    WINDOWS_ABS_RE.test(relPath) ||
    pathApi.isAbsolute(relPath)
  ) {
    throw new Error("Entry path must be relative to resourcesDir");
  }

  const resolvedRoot = pathApi.resolve(rootDir);
  const resolvedCandidate = pathApi.resolve(resolvedRoot, relPath);
  if (!isInsideDir(resolvedRoot, resolvedCandidate, pathApi)) {
    throw new Error("Entry path escapes resourcesDir");
  }

  if (opts.realpath) {
    const realRoot = opts.realpath(resolvedRoot);
    const realCandidate = opts.realpath(resolvedCandidate);
    if (!isInsideDir(realRoot, realCandidate, pathApi)) {
      throw new Error("Entry symlink escapes resourcesDir");
    }
    return realCandidate;
  }

  return resolvedCandidate;
}

/**
 * Builds a strict minimal environment for spawning the detached bundled `oa-bus` runtime
 * under `ELECTRON_RUN_AS_NODE=1`. Strips debuggers, injection vars, and unrelated secrets.
 * On `win32`, allowlisted keys are matched case-insensitively (e.g. `Path` vs `PATH`).
 */
export function sanitizeBusEnv(
  parentEnv: Record<string, string | undefined>,
  opts: SanitizeBusEnvOptions,
): Record<string, string> {
  assertAbsolutePath(opts.busHome, "busHome", opts.platform);

  const out: Record<string, string> = {
    ELECTRON_RUN_AS_NODE: "1",
    OA_BUS_HOME: opts.busHome,
  };

  if (opts.platform === "win32") {
    for (const [key, val] of Object.entries(parentEnv)) {
      if (
        typeof val === "string" &&
        val.length > 0 &&
        WIN32_ALLOWED_LOWER.has(key.toLowerCase())
      ) {
        out[key] = val;
      }
    }
    return out;
  }

  const allowedKeys: readonly string[] =
    opts.platform === "darwin"
      ? [...COMMON_ENV_KEYS, ...DARWIN_ENV_KEYS]
      : [
          ...COMMON_ENV_KEYS,
          "TMPDIR",
          "USER",
          "XDG_CONFIG_HOME",
          "XDG_DATA_HOME",
        ];

  for (const key of allowedKeys) {
    const val = parentEnv[key];
    if (typeof val === "string" && val.length > 0) {
      out[key] = val;
    }
  }

  return out;
}

/**
 * Builds a verified detached spawn specification for the bundled `oa-bus` runtime.
 * Callers must invoke `child.unref()` after spawning so the detached daemon outlives the shell.
 */
export function buildBusSpawnSpec(opts: BusSpawnSpecOptions): BusSpawnSpec {
  assertAbsolutePath(opts.execPath, "execPath", opts.platform);
  const entryAbsPath = verifyContainedPath(
    opts.resourcesDir,
    opts.entryRelPath ?? "runtime/oa-bus.mjs",
    {
      platform: opts.platform,
      realpath: opts.realpath ?? realpathSync.native,
    },
  );
  const env = sanitizeBusEnv(opts.parentEnv, {
    busHome: opts.busHome,
    platform: opts.platform,
  });

  return {
    command: opts.execPath,
    args: [entryAbsPath, ...(opts.args ?? [])],
    env,
    detached: true,
    stdio: ["ignore", "ignore", "pipe"],
    windowsHide: true,
  };
}
