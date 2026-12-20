import { randomBytes } from "node:crypto";
import {
  closeSync,
  fchmodSync,
  constants as fsConstants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, posix, win32 } from "node:path";

export const CONNECTOR_IDS = [
  "claude-desktop",
  "claude-code",
  "vscode",
  "cursor",
  "codex",
  "antigravity",
  "opencode",
  "windsurf",
  "chatgpt",
  "gemini",
] as const;

export type ConnectorAction =
  | "review"
  | "cancel"
  | "repair"
  | "show-backup"
  | "check"
  | "prove"
  | "open-proof";
export type ConnectorId = (typeof CONNECTOR_IDS)[number];

export type ConnectorDocsId = ConnectorId;

export const CONNECTOR_DOCS_URLS: Readonly<Record<ConnectorDocsId, string>> =
  Object.freeze({
    "claude-desktop":
      "https://open-artifacts.com/docs/connectors/claude-desktop",
    vscode: "https://open-artifacts.com/docs/connectors/vscode",
    cursor: "https://open-artifacts.com/docs/connectors/cursor",
    "claude-code": "https://open-artifacts.com/docs/connectors/claude-code",
    codex: "https://open-artifacts.com/docs/connectors/codex",
    antigravity: "https://open-artifacts.com/docs/connectors/antigravity",
    opencode: "https://open-artifacts.com/docs/connectors/opencode",
    windsurf: "https://open-artifacts.com/docs/connectors/windsurf",
    chatgpt: "https://open-artifacts.com/docs/connectors/chatgpt",
    gemini: "https://open-artifacts.com/docs/connectors/gemini",
  });

export type ConnectorCategory =
  | "desktop-app"
  | "editor"
  | "cli-harness"
  | "web-app";

export type ConnectorConfigFormat =
  | "json-mcpServers"
  | "json-servers"
  | "json-opencode"
  | "toml"
  | "remote-mcp";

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
    id: "claude-code",
    displayName: "Claude Code",
    category: "cli-harness",
    configFormat: "json-mcpServers",
    supportsOneClick: true,
    logoKey: "claude-code",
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
    id: "opencode",
    displayName: "OpenCode",
    category: "cli-harness",
    configFormat: "json-opencode",
    supportsOneClick: true,
    logoKey: "opencode",
  },
  {
    id: "windsurf",
    displayName: "Windsurf",
    category: "editor",
    configFormat: "json-mcpServers",
    supportsOneClick: true,
    logoKey: "windsurf",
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
    id: "gemini",
    displayName: "Gemini",
    category: "web-app",
    configFormat: "remote-mcp",
    supportsOneClick: false,
    logoKey: "gemini",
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
  localAppData?: string;
  path?: string;
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: rejects NUL/control characters in paths
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const SAFE_SERVER_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;
const RESERVED_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const SECRET_KEY_RE =
  /^(?:(?:proxy[-_])?authorization|cookie|credential(?:s)?|.*(?:secret|password|passwd|api[-_]?key|(?:access|auth|api|refresh|session|pat|bearer|oa)[-_]?token).*|.*(?:^|[-_])(?:token|key|pwd)(?:s)?)$/i;
const TOKEN_COUNT_KEY_RE =
  /^(?:[a-z0-9]+[-_])*(?:max|min|prompt|completion|context|input|output|total)[-_](?:(?:input|output|prompt|completion|context|max)[-_])?tokens$/i;
const NON_SECRET_KEY_ALLOWLIST = new Set([
  "max_tokens",
  "maxtokens",
  "max-tokens",
  "max_completion_tokens",
  "max_output_tokens",
  "max_input_tokens",
  "prompt_tokens",
  "completion_tokens",
  "context_tokens",
  "keyboard",
  "keybind",
  "keybindings",
  "sort_key",
  "primary_key",
  "foreign_key",
  "public_key",
]);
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
      if (platform === "linux")
        return pathApi.join(
          homeDir,
          ".config",
          "Claude",
          "claude_desktop_config.json",
        );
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
      if (platform === "linux")
        return pathApi.join(homeDir, ".config", "Code", "User", "mcp.json");
      return null;

    case "cursor":
      return pathApi.join(homeDir, ".cursor", "mcp.json");

    case "claude-code":
      return pathApi.join(homeDir, ".claude.json");

    case "codex":
      return pathApi.join(homeDir, ".codex", "config.toml");

    case "antigravity":
      // Antigravity reads its user-level servers from here (`agy mcp add`
      // writes it); ~/.gemini/antigravity/mcp_config.json is the older path
      // it no longer reads.
      return pathApi.join(homeDir, ".gemini", "config", "mcp_config.json");

    case "opencode":
      return pathApi.join(homeDir, ".config", "opencode", "opencode.json");
    case "windsurf":
      return pathApi.join(homeDir, ".codeium", "windsurf", "mcp_config.json");

    case "chatgpt":
    case "gemini":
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
    const normalizedKey = k
      .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
      .toLowerCase();
    const isExemptKey =
      NON_SECRET_KEY_ALLOWLIST.has(k.toLowerCase()) ||
      NON_SECRET_KEY_ALLOWLIST.has(normalizedKey) ||
      TOKEN_COUNT_KEY_RE.test(k) ||
      TOKEN_COUNT_KEY_RE.test(normalizedKey);
    if (
      !isExemptKey &&
      (SECRET_KEY_RE.test(k) || SECRET_KEY_RE.test(normalizedKey)) &&
      typeof v === "string" &&
      v.trim().length > 0
    ) {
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
 * Strips JSONC line comments (`//`), block comments (`/* ... *\/`), and trailing commas
 * outside double-quoted strings while preserving strings (including `https://...`).
 */
function stripJsonc(raw: string): string {
  let noComments = "";
  let inString = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (inString) {
      noComments += ch;
      if (ch === "\\" && i + 1 < raw.length) {
        noComments += raw[i + 1];
        i++;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      noComments += ch;
      continue;
    }
    if (ch === "/" && raw[i + 1] === "/") {
      i += 2;
      while (i < raw.length && raw[i] !== "\n") i++;
      if (i < raw.length) noComments += "\n";
      continue;
    }
    if (ch === "/" && raw[i + 1] === "*") {
      const end = raw.indexOf("*/", i + 2);
      if (end === -1) {
        throw new CorruptConfigError(
          "Existing connector config has an unterminated block comment",
        );
      }
      i = end + 1;
      continue;
    }
    noComments += ch;
  }

  let cleaned = "";
  inString = false;
  for (let i = 0; i < noComments.length; i++) {
    const ch = noComments[i];
    if (inString) {
      cleaned += ch;
      if (ch === "\\" && i + 1 < noComments.length) {
        cleaned += noComments[i + 1];
        i++;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      cleaned += ch;
      continue;
    }
    if (ch === ",") {
      let j = i + 1;
      while (j < noComments.length && /\s/.test(noComments[j] ?? "")) j++;
      if (noComments[j] === "}" || noComments[j] === "]") {
        continue;
      }
    }
    cleaned += ch;
  }
  return cleaned;
}

/**
 * Merges a single MCP server entry into an existing JSON or JSONC config string without clobbering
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
      parsed = JSON.parse(stripJsonc(existingRaw));
    } catch (err) {
      if (err instanceof CorruptConfigError) throw err;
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

interface ConnectorWriteOptions {
  expectedRaw?: string | null;
  onBackupVerified?: (path: string) => void;
  backupSuffix?: string;
  platform?: NodeJS.Platform;
}

function prepareConnectorWrite(
  targetPath: string,
  opts: ConnectorWriteOptions,
) {
  const platform = opts.platform ?? process.platform;
  const backupSuffix = opts.backupSuffix ?? ".oa-backup";
  if (!/^\.[a-zA-Z0-9._-]+$/.test(backupSuffix))
    throw new Error("Invalid backup suffix");
  const oNoFollow = fsConstants.O_NOFOLLOW ?? 0;
  const verify = (path: string, expected: string | Buffer) => {
    const file = openSync(
      path,
      fsConstants.O_RDONLY | oNoFollow | fsConstants.O_NONBLOCK,
    );
    try {
      const st = fstatSync(file);
      return (
        st.isFile() &&
        st.nlink === 1 &&
        st.size === Buffer.byteLength(expected) &&
        readFileSync(file).equals(Buffer.from(expected))
      );
    } finally {
      closeSync(file);
    }
  };
  const targetStat = lstatOrNull(targetPath);
  if (targetStat?.isSymbolicLink()) {
    throw new SymlinkRefusedError(
      `Refusing to write connector config through symlink: ${targetPath}`,
    );
  }
  if (
    opts.expectedRaw !== undefined &&
    Boolean(targetStat) !== (opts.expectedRaw !== null)
  )
    throw new Error("Config changed");
  if (targetStat && (!targetStat.isFile() || targetStat.nlink !== 1)) {
    throw new Error(
      `Refusing to overwrite directory or unsafe file at connector config path: ${targetPath}`,
    );
  }

  const parent = dirname(targetPath);
  mkdirSync(parent, {
    recursive: true,
    ...(platform !== "win32" ? { mode: 0o700 } : {}),
  });

  const parentStat = lstatSync(parent);
  if (!parentStat.isDirectory())
    throw new SymlinkRefusedError("Unsafe connector directory");
  if (targetStat?.isFile()) {
    const backupPath = `${targetPath}${backupSuffix}`;
    const existingBackupStat = lstatOrNull(backupPath);
    if (existingBackupStat?.isSymbolicLink()) {
      throw new SymlinkRefusedError(
        `Refusing to use backup symlink: ${backupPath}`,
      );
    }
    if (existingBackupStat) {
      if (!existingBackupStat.isFile() || existingBackupStat.nlink !== 1)
        throw new Error("Unsafe backup");
      // Repeated toggles keep the very first snapshot. Destructive repair is
      // allowed only if that snapshot covers the exact reviewed bytes.
      if (opts.onBackupVerified) {
        if (opts.expectedRaw == null || !verify(backupPath, opts.expectedRaw))
          throw new Error("Backup collision");
        opts.onBackupVerified(backupPath);
      }
    }
    if (!existingBackupStat) {
      let srcFd: number | undefined;
      let originalBytes: Buffer;
      try {
        srcFd = openSync(targetPath, fsConstants.O_RDONLY | oNoFollow);
        const fdStat = fstatSync(srcFd);
        if (
          !fdStat.isFile() ||
          fdStat.nlink !== 1 ||
          fdStat.dev !== targetStat.dev ||
          fdStat.ino !== targetStat.ino ||
          fdStat.size !== targetStat.size
        ) {
          throw new Error(
            `Refusing to back up non-regular connector config: ${targetPath}`,
          );
        }
        originalBytes = readFileSync(srcFd);
        if (
          opts.expectedRaw !== undefined &&
          (opts.expectedRaw === null ||
            !originalBytes.equals(Buffer.from(opts.expectedRaw)))
        )
          throw new Error("Config changed");
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ELOOP") {
          throw new SymlinkRefusedError(
            `Refusing to read connector config through symlink: ${targetPath}`,
          );
        }
        throw err;
      } finally {
        if (srcFd !== undefined) closeSync(srcFd);
      }

      let backupFd: number | undefined;
      try {
        backupFd = openSync(
          backupPath,
          fsConstants.O_WRONLY |
            fsConstants.O_CREAT |
            fsConstants.O_EXCL |
            oNoFollow,
          platform !== "win32" ? 0o600 : 0o666,
        );
        writeFileSync(backupFd, originalBytes);
        fsyncSync(backupFd);
        if (opts.onBackupVerified) {
          const backup = lstatSync(backupPath);
          const opened = fstatSync(backupFd);
          if (
            !backup.isFile() ||
            backup.nlink !== 1 ||
            backup.ino !== opened.ino ||
            backup.dev !== opened.dev ||
            !verify(backupPath, originalBytes)
          )
            throw new Error("Backup verification failed");
          opts.onBackupVerified(backupPath);
        }
        if (platform !== "win32") fchmodSync(backupFd, 0o600);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (
          code === "ELOOP" ||
          (code === "EEXIST" && lstatOrNull(backupPath)?.isSymbolicLink())
        ) {
          throw new SymlinkRefusedError(
            `Refusing to use backup symlink: ${backupPath}`,
          );
        }
        if (code !== "EEXIST" || opts.expectedRaw !== undefined) throw err;
      } finally {
        if (backupFd !== undefined) closeSync(backupFd);
      }
    }
  }

  return {
    platform,
    backupSuffix,
    oNoFollow,
    verify,
    targetStat,
    parent,
    parentStat,
  };
}

/** Snapshot an existing settings file before the CLI's adapter performs
 * its own ownership-aware update. Never replace an earlier original. */
export function backupConnectorConfig(targetPath: string, expectedRaw: string) {
  prepareConnectorWrite(targetPath, {
    expectedRaw,
    backupSuffix: ".oa-backup.orig",
  });
}

/**
 * Atomically writes a connector config. Desktop supplies the expected bytes and a fixed backup suffix,
 * preserving the user's original pre-OA config via `O_NOFOLLOW` + `O_CREAT | O_EXCL` + `fchmodSync`,
 * fsyncing both backup and temp fds before atomic rename, and refusing symlinks or directories.
 */
export function writeConnectorConfigAtomic(
  targetPath: string,
  nextRaw: string,
  opts: ConnectorWriteOptions = {},
): void {
  const {
    platform,
    backupSuffix,
    oNoFollow,
    verify,
    targetStat,
    parent,
    parentStat,
  } = prepareConnectorWrite(targetPath, opts);
  const tmpPath = `${targetPath}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
  let fd: number | undefined;
  try {
    fd = openSync(
      tmpPath,
      fsConstants.O_WRONLY |
        fsConstants.O_CREAT |
        fsConstants.O_EXCL |
        oNoFollow,
      platform !== "win32" ? 0o600 : 0o666,
    );
    writeFileSync(fd, nextRaw, "utf8");
    fsyncSync(fd);
    if (platform !== "win32") fchmodSync(fd, 0o600);
    closeSync(fd);
    fd = undefined;
    const latestParent = lstatSync(parent);
    if (
      !latestParent.isDirectory() ||
      latestParent.dev !== parentStat.dev ||
      latestParent.ino !== parentStat.ino
    )
      throw new SymlinkRefusedError("Connector directory changed");
    const latest = lstatOrNull(targetPath);
    if (
      latest?.isSymbolicLink() ||
      latest?.dev !== targetStat?.dev ||
      latest?.ino !== targetStat?.ino ||
      latest?.ctimeMs !== targetStat?.ctimeMs
    ) {
      throw new SymlinkRefusedError(
        `Refusing to write connector config through symlink: ${targetPath}`,
      );
    }
    if (opts.expectedRaw != null) {
      if (
        opts.onBackupVerified &&
        !verify(targetPath + backupSuffix, opts.expectedRaw)
      )
        throw new Error("Backup verification failed");
      if (!verify(tmpPath, nextRaw) || !verify(targetPath, opts.expectedRaw))
        throw new Error("Config changed");
    }
    renameSync(tmpPath, targetPath);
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
