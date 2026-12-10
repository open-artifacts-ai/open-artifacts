import { posix, win32 } from "node:path";

export interface ContainedPathOptions {
  platform?: NodeJS.Platform;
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
  realpath?: (p: string) => string;
}

export interface BusSpawnSpec {
  command: string;
  args: string[];
  env: Record<string, string>;
  detached: true;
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
  "SYSTEMROOT",
  "ComSpec",
  "COMSPEC",
  "TEMP",
  "TMP",
  "USERNAME",
  "HOMEDRIVE",
  "HOMEPATH",
] as const;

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

  if (!rootDir || CONTROL_CHAR_RE.test(rootDir)) {
    throw new Error("Invalid rootDir");
  }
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
 */
export function sanitizeBusEnv(
  parentEnv: Record<string, string | undefined>,
  opts: SanitizeBusEnvOptions,
): Record<string, string> {
  if (!opts.busHome || CONTROL_CHAR_RE.test(opts.busHome)) {
    throw new Error("Invalid busHome");
  }

  const allowedKeys: readonly string[] =
    opts.platform === "win32"
      ? [...COMMON_ENV_KEYS, ...WIN32_ENV_KEYS]
      : opts.platform === "darwin"
        ? [...COMMON_ENV_KEYS, ...DARWIN_ENV_KEYS]
        : [
            ...COMMON_ENV_KEYS,
            "TMPDIR",
            "USER",
            "XDG_CONFIG_HOME",
            "XDG_DATA_HOME",
          ];

  const out: Record<string, string> = {
    ELECTRON_RUN_AS_NODE: "1",
    OA_BUS_HOME: opts.busHome,
  };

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
 */
export function buildBusSpawnSpec(opts: BusSpawnSpecOptions): BusSpawnSpec {
  if (!opts.execPath || CONTROL_CHAR_RE.test(opts.execPath)) {
    throw new Error("Invalid execPath");
  }
  const entryAbsPath = verifyContainedPath(
    opts.resourcesDir,
    opts.entryRelPath ?? "runtime/oa-bus.mjs",
    { platform: opts.platform, realpath: opts.realpath },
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
    windowsHide: true,
  };
}
