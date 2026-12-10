import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  copyFileSync,
  constants as fsConstants,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname, posix, win32 } from "node:path";

export const CONNECTOR_IDS = [
  "claude-desktop",
  "vscode",
  "cursor",
  "claude-code",
  "codex",
  "antigravity",
  "chatgpt",
  "pi",
  "opencode",
  "hermes",
] as const;

export type ConnectorId = (typeof CONNECTOR_IDS)[number];

export type ConnectorCategory =
  | "desktop-app"
  | "editor"
  | "cli-harness"
  | "web-app";

export type ConnectorConfigFormat =
  | "json-mcpServers"
  | "json-servers"
  | "toml"
  | "remote-mcp"
  | "bus-managed";

export interface ConnectorDefinition {
  readonly id: ConnectorId;
  readonly displayName: string;
  readonly category: ConnectorCategory;
  readonly configFormat: ConnectorConfigFormat;
  readonly supportsOneClick: boolean;
  readonly logoKey: ConnectorId;
}

export const CONNECTOR_REGISTRY: readonly ConnectorDefinition[] = [
  {
    id: "claude-desktop",
    displayName: "Claude Desktop",
    category: "desktop-app",
    configFormat: "json-mcpServers",
    supportsOneClick: true,
    logoKey: "claude-desktop",
  },
  {
    id: "vscode",
    displayName: "VS Code",
    category: "editor",
    configFormat: "json-servers",
    supportsOneClick: true,
    logoKey: "vscode",
  },
  {
    id: "cursor",
    displayName: "Cursor",
    category: "editor",
    configFormat: "json-mcpServers",
    supportsOneClick: true,
    logoKey: "cursor",
  },
  {
    id: "claude-code",
    displayName: "Claude Code",
    category: "cli-harness",
    configFormat: "json-mcpServers",
    supportsOneClick: true,
    logoKey: "claude-code",
  },
  {
    id: "codex",
    displayName: "Codex",
    category: "cli-harness",
    configFormat: "toml",
    supportsOneClick: true,
    logoKey: "codex",
  },
  {
    id: "antigravity",
    displayName: "Antigravity",
    category: "desktop-app",
    configFormat: "json-mcpServers",
    supportsOneClick: true,
    logoKey: "antigravity",
  },
  {
    id: "chatgpt",
    displayName: "ChatGPT",
    category: "web-app",
    configFormat: "remote-mcp",
    supportsOneClick: false,
    logoKey: "chatgpt",
  },
  {
    id: "pi",
    displayName: "Pi",
    category: "cli-harness",
    configFormat: "bus-managed",
    supportsOneClick: true,
    logoKey: "pi",
  },
  {
    id: "opencode",
    displayName: "OpenCode",
    category: "cli-harness",
    configFormat: "bus-managed",
    supportsOneClick: true,
    logoKey: "opencode",
  },
  {
    id: "hermes",
    displayName: "Hermes",
    category: "cli-harness",
    configFormat: "bus-managed",
    supportsOneClick: true,
    logoKey: "hermes",
  },
] as const;

export class PlaintextSecretError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PlaintextSecretError";
  }
}

export class CorruptConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CorruptConfigError";
  }
}

export class SymlinkRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SymlinkRefusedError";
  }
}

export interface ConnectorPathEnv {
  homeDir: string;
  appData?: string;
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: rejects NUL/control characters in paths
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const SAFE_SERVER_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;
const RESERVED_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const SECRET_KEY_RE =
  /^(?:(?:proxy[-_])?authorization|x[-_]?api[-_]?key|api[-_]?key|cookie|credential(?:s)?|(?:.*[-_])?(?:access|auth|api|refresh|session|pat|bearer|oa)[-_]?token|token|.*secret.*|.*password.*)$/i;
const BEARER_OR_BASIC_RE = /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/i;
const OA_PAT_RE = /\boa_pat_[A-Za-z0-9_-]{8,}\b/;
const JWT_RE = /\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\b/;
const URL_CRED_RE = /^[a-z][a-z0-9+.-]*:\/\/[^/\s@]+@[^/\s]+/i;

function assertAbsoluteForPlatform(
  value: string | undefined,
  label: string,
  platform: NodeJS.Platform,
): string {
  if (!value || CONTROL_CHAR_RE.test(value)) {
    throw new Error(`Invalid ${label}`);
  }
  const pathApi = platform === "win32" ? win32 : posix;
  if (!pathApi.isAbsolute(value)) {
    throw new Error(`${label} must be an absolute path for ${platform}`);
  }
  return value;
}

/**
 * Resolves the static per-OS configuration file path for a known connector.
 * Returns `null` for remote-only connectors (e.g. ChatGPT) or unsupported platforms.
 * Never accepts arbitrary caller-supplied config paths.
 */
export function resolveConnectorConfigPath(
  id: ConnectorId,
  platform: NodeJS.Platform,
  env: ConnectorPathEnv,
): string | null {
  const homeDir = assertAbsoluteForPlatform(env.homeDir, "homeDir", platform);
  const pathApi = platform === "win32" ? win32 : posix;

  const requireAppData = (): string =>
    assertAbsoluteForPlatform(env.appData, "appData", "win32");

  switch (id) {
    case "claude-desktop":
      if (platform === "darwin") {
        return pathApi.join(
          homeDir,
          "Library",
          "Application Support",
          "Claude",
          "claude_desktop_config.json",
        );
      }
      if (platform === "win32") {
        return pathApi.join(
          requireAppData(),
          "Claude",
          "claude_desktop_config.json",
        );
      }
      return null;

    case "vscode":
      if (platform === "darwin") {
        return pathApi.join(
          homeDir,
          "Library",
          "Application Support",
          "Code",
          "User",
          "mcp.json",
        );
      }
      if (platform === "win32") {
        return pathApi.join(requireAppData(), "Code", "User", "mcp.json");
      }
      return null;

    case "cursor":
      return pathApi.join(homeDir, ".cursor", "mcp.json");

    case "claude-code":
      return pathApi.join(homeDir, ".claude.json");

    case "codex":
      return pathApi.join(homeDir, ".codex", "config.toml");

    case "antigravity":
      return pathApi.join(homeDir, ".gemini", "antigravity", "mcp_config.json");

    case "chatgpt":
    case "pi":
    case "opencode":
    case "hermes":
      return null;
  }
}

function inspectSecretValue(value: unknown, seen: Set<unknown>): void {
  if (typeof value === "string") {
    if (
      BEARER_OR_BASIC_RE.test(value) ||
      OA_PAT_RE.test(value) ||
      JWT_RE.test(value) ||
      URL_CRED_RE.test(value)
    ) {
      throw new PlaintextSecretError(
        "Refusing to write plaintext token or credentials into connector config",
      );
    }
    return;
  }
  if (!value || typeof value !== "object") return;
  if (seen.has(value)) return;
  seen.add(value);

  if (Array.isArray(value)) {
    for (const item of value) inspectSecretValue(item, seen);
    return;
  }

  for (const [k, v] of Object.entries(value)) {
    if (SECRET_KEY_RE.test(k) && typeof v === "string" && v.trim().length > 0) {
      throw new PlaintextSecretError(
        `Refusing to write secret key "${k}" into connector config`,
      );
    }
    inspectSecretValue(v, seen);
  }
}

/**
 * Throws `PlaintextSecretError` if `value` contains tokens, PATs, Bearer/Basic headers,
 * cookies, JWTs, secret env/header keys, or embedded URL credentials.
 */
export function assertNoPlaintextSecrets(value: unknown): void {
  inspectSecretValue(value, new Set());
}

export interface MergeJsonMcpOptions {
  rootKey: "mcpServers" | "servers";
  serverName: string;
  entry: Record<string, unknown>;
}

/**
 * Merges a single MCP server entry into an existing JSON config string without clobbering
 * unrelated keys or sibling servers. Rejects corrupt JSON, unsafe server names, and plaintext secrets.
 */
export function mergeJsonMcpConfig(
  existingRaw: string | null,
  opts: MergeJsonMcpOptions,
): { nextRaw: string; changed: boolean } {
  assertNoPlaintextSecrets(opts.entry);
  if (
    !SAFE_SERVER_NAME_RE.test(opts.serverName) ||
    RESERVED_KEYS.has(opts.serverName)
  ) {
    throw new Error(`Invalid serverName: ${opts.serverName}`);
  }

  let root: Record<string, unknown>;
  if (existingRaw === null || existingRaw.trim() === "") {
    root = {};
  } else {
    let parsed: unknown;
    try {
      parsed = JSON.parse(existingRaw);
    } catch {
      throw new CorruptConfigError(
        "Existing connector config is not valid JSON",
      );
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new CorruptConfigError(
        "Existing connector config root must be a JSON object",
      );
    }
    root = parsed as Record<string, unknown>;
  }

  const existingSection = root[opts.rootKey];
  if (
    existingSection !== undefined &&
    (existingSection === null ||
      typeof existingSection !== "object" ||
      Array.isArray(existingSection))
  ) {
    throw new CorruptConfigError(
      `Existing "${opts.rootKey}" field must be a JSON object`,
    );
  }

  const section: Record<string, unknown> = existingSection
    ? { ...(existingSection as Record<string, unknown>) }
    : {};
  const previousEntry = Object.hasOwn(section, opts.serverName)
    ? section[opts.serverName]
    : undefined;
  const prevSerialized =
    previousEntry !== undefined ? JSON.stringify(previousEntry) : undefined;
  const nextSerialized = JSON.stringify(opts.entry);

  section[opts.serverName] = opts.entry;
  const nextRoot: Record<string, unknown> = {
    ...root,
    [opts.rootKey]: section,
  };
  const nextRaw = `${JSON.stringify(nextRoot, null, 2)}\n`;
  const changed = prevSerialized !== nextSerialized || existingRaw !== nextRaw;

  return { nextRaw, changed };
}

function lstatOrNull(path: string) {
  try {
    return lstatSync(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

/**
 * Atomically writes a connector configuration file, creating a single one-time `.oa-backup`
 * preserving the user's original pre-OA config (via `COPYFILE_EXCL`), fsyncing the temp file
 * created with `O_CREAT | O_EXCL` (`wx`), and refusing symlinks or directories.
 */
export function writeConnectorConfigAtomic(
  targetPath: string,
  nextRaw: string,
  opts: { backupSuffix?: string; platform?: NodeJS.Platform } = {},
): void {
  const platform = opts.platform ?? process.platform;
  const backupSuffix = opts.backupSuffix ?? ".oa-backup";
  const targetStat = lstatOrNull(targetPath);
  if (targetStat?.isSymbolicLink()) {
    throw new SymlinkRefusedError(
      `Refusing to write connector config through symlink: ${targetPath}`,
    );
  }
  if (targetStat?.isDirectory()) {
    throw new Error(
      `Refusing to overwrite directory at connector config path: ${targetPath}`,
    );
  }

  const parent = dirname(targetPath);
  mkdirSync(parent, {
    recursive: true,
    ...(platform !== "win32" ? { mode: 0o700 } : {}),
  });

  if (targetStat?.isFile()) {
    const backupPath = `${targetPath}${backupSuffix}`;
    const backupStat = lstatOrNull(backupPath);
    if (backupStat?.isSymbolicLink()) {
      throw new SymlinkRefusedError(
        `Refusing to use backup symlink: ${backupPath}`,
      );
    }
    if (!backupStat) {
      try {
        copyFileSync(targetPath, backupPath, fsConstants.COPYFILE_EXCL);
        if (platform !== "win32") chmodSync(backupPath, 0o600);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      }
    }
  }

  const tmpPath = `${targetPath}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
  let fd: number | undefined;
  try {
    fd = openSync(
      tmpPath,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL,
      platform !== "win32" ? 0o600 : 0o666,
    );
    writeSync(fd, nextRaw, undefined, "utf8");
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(tmpPath, targetPath);
    if (platform !== "win32") chmodSync(targetPath, 0o600);
  } catch (err) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close failure when preserving original error.
      }
    }
    try {
      unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup failure when preserving original error.
    }
    throw err;
  }
}
