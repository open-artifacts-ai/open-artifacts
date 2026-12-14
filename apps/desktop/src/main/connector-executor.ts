import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  unlinkSync,
} from "node:fs";
import {
  dirname,
  isAbsolute,
  join,
  posix,
  relative,
  sep,
  win32,
} from "node:path";
import {
  assertNoPlaintextSecrets,
  CONNECTOR_REGISTRY,
  type ConnectorCategory,
  type ConnectorDefinition,
  type ConnectorId,
  type ConnectorPathEnv,
  CorruptConfigError,
  mergeJsonMcpConfig,
  resolveConnectorConfigPath,
  SymlinkRefusedError,
  writeConnectorConfigAtomic,
} from "@oa/desktop-core";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";

const SAFE_SERVER_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;
const RESERVED_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const MAX_CONFIG_READ_BYTES = 1024 * 1024;
const RESTART_REQUIRED_CONNECTORS = new Set<ConnectorId>(["claude-desktop"]);

const MAC_APP_BUNDLES: Readonly<Partial<Record<ConnectorId, string>>> = {
  "claude-desktop": "Claude.app",
  vscode: "Visual Studio Code.app",
  cursor: "Cursor.app",
  antigravity: "Antigravity.app",
};

/**
 * How one AI app spells a remote (URL) MCP server in its own config file.
 * `write` is null when the file cannot hold a URL server at all.
 */
interface RemoteEntryRule {
  readonly write: ((url: string) => Record<string, unknown>) | null;
  /** An entry already in the file is one the app loads as a URL server. */
  readonly loads: (entry: Record<string, unknown>) => boolean;
}

const hasUrl = (entry: Record<string, unknown>): boolean =>
  typeof entry.url === "string";

/**
 * Checked against the apps themselves (their CLIs and shipped code):
 * - Claude Desktop skips a URL entry ("need a command, not a URL").
 * - Claude Code skips a url that has no type; `claude mcp add --transport http`
 *   writes `{ type: "http", url }`.
 * - VS Code's schema is `{ type: "http", url }`; it also loads a bare url.
 * - Codex: `codex mcp add --url` writes `url = "..."`.
 * - Antigravity: `agy mcp add` writes `{ serverUrl }`; it also loads `url`.
 * Not checked against the app: Cursor, which gets the `{ url }` this project
 * already hands out for it (packages/shared/src/agent-clients.ts).
 */
const REMOTE_ENTRY_RULES: Readonly<
  Partial<Record<ConnectorId, RemoteEntryRule>>
> = {
  "claude-desktop": { write: null, loads: () => false },
  "claude-code": {
    write: (url) => ({ type: "http", url }),
    loads: (entry) => hasUrl(entry) && entry.type === "http",
  },
  vscode: { write: (url) => ({ type: "http", url }), loads: hasUrl },
  cursor: { write: (url) => ({ url }), loads: hasUrl },
  codex: { write: (url) => ({ url }), loads: hasUrl },
  antigravity: {
    write: (url) => ({ serverUrl: url }),
    loads: (entry) => typeof entry.serverUrl === "string" || hasUrl(entry),
  },
};

/**
 * Turns the host's entry into the one this app's config file accepts. A
 * `{ url }` entry is the remote form and is respelled per app; an entry that
 * starts a command is the same in every app and passes through. Returns null
 * when the app's file cannot hold the entry.
 */
function entryForConnector(
  id: ConnectorId,
  entry: Record<string, unknown>,
): Record<string, unknown> | null {
  const rule = REMOTE_ENTRY_RULES[id];
  if (!rule || typeof entry.url !== "string" || entry.command !== undefined) {
    return entry;
  }
  if (!rule.write) return null;
  const { url, type: _type, serverUrl: _serverUrl, ...rest } = entry;
  return { ...rule.write(url), ...rest };
}

/** The app would load this entry of its config file, not skip it. */
function connectorLoadsEntry(id: ConnectorId, value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const entry = value as Record<string, unknown>;
  if (
    entry.command !== undefined ||
    entry.disabled === true ||
    entry.enabled === false ||
    (entry.type !== undefined && entry.type !== "http")
  )
    return false;
  const rule = REMOTE_ENTRY_RULES[id];
  return rule ? rule.loads(entry) : hasUrl(entry);
}

// Recognize only the CLI's actual Pages proxy, never an adapter (mcp
// codex), memory server, arbitrary script, or a command with extra flags.
// Do not execute anything from a client config or follow a configured home.
export function proxyTarget(
  entry: Record<string, unknown>,
  opts: DetectConnectorsOptions,
) {
  const { command, args, env } = entry;
  if (
    typeof command !== "string" ||
    !Array.isArray(args) ||
    entry.url !== undefined ||
    entry.serverUrl !== undefined ||
    (entry.type !== undefined && entry.type !== "stdio") ||
    entry.disabled === true ||
    entry.enabled === false
  )
    return;
  const windows = (opts.platform ?? process.platform) === "win32";
  const path = windows ? win32 : posix;
  // Electron can return /var/... while the CLI sees /private/var/...
  // Canonicalize only the trusted home, never a path from the config.
  const profile = opts.env.homeDir;
  let canonical = profile;
  if ((opts.platform ?? process.platform) === "darwin") {
    try {
      canonical = realpathSync.native(profile);
    } catch {
      // A missing profile has no canonical alias. Keep exact path checks.
    }
  }
  const home = path.join(profile, ".oa-bus");
  const same = (a: unknown, b: string) =>
    typeof a === "string" &&
    (windows
      ? a.replaceAll("/", "\\").toLowerCase() === b.toLowerCase()
      : a === b ||
        (canonical !== profile &&
          b.startsWith(`${profile}/`) &&
          a === canonical + b.slice(profile.length)));
  if (
    env !== undefined &&
    (!env ||
      typeof env !== "object" ||
      Array.isArray(env) ||
      Object.keys(env).some(
        (k) =>
          !["OA_BUS_HOME", "OA_DESKTOP_SETUP", "OA_DESKTOP_CLIENT"].includes(k),
      ) ||
      ("OA_BUS_HOME" in env && !same(env.OA_BUS_HOME, home)))
  )
    return;
  const bin = path.join(home, "bin");
  let tail = args;
  if (
    same(command, path.join(bin, windows ? "node.exe" : "node")) &&
    same(args[0], path.join(bin, "dist", "index.js"))
  )
    tail = args.slice(1);
  else if (
    !["oa-bus", ...(windows ? ["oa-bus.exe", "oa-bus.cmd"] : [])].some(
      (name) =>
        same(command, name) ||
        same(command, path.join(bin, name)) ||
        same(command, path.join(opts.env.homeDir, ".local", "bin", name)),
    )
  )
    return;
  if (tail[0] === "mcp-artifacts") tail = tail.slice(1);
  else if (tail[0] === "mcp" && tail[1] === "open-artifacts")
    tail = tail.slice(2);
  else return;
  if (tail.length === 0) return "primary";
  if (
    tail.length !== 2 ||
    tail[0] !== "--instance" ||
    typeof tail[1] !== "string"
  )
    return;
  const target = URL.parse(tail[1]);
  if (target && (tail[1] === target.origin || tail[1] === `${target.origin}/`))
    return target.origin;
}

// A fresh Desktop enrollment can authenticate all six local stdio clients
// through the same pinned runtime. No machine secret goes into client files.
export function bundledProxy(id: ConnectorId, base: Record<string, unknown>) {
  if (id === "claude-desktop") return base;
  return {
    ...base,
    ...(id === "claude-code" || id === "vscode" ? { type: "stdio" } : {}),
    env: { ...(base.env as object), OA_DESKTOP_CLIENT: id },
  };
}

// A Desktop enrollment can serve new apps and reconnect its own proxies.
// Existing HTTP clients keep their own OAuth transport.
export function setupEntry(
  id: ConnectorId,
  item: DetectedConnector | undefined,
  opts: DetectConnectorsOptions,
  enrolledByDesktop: boolean,
  attempt: string,
) {
  const useProxy =
    id === "claude-desktop" ||
    (enrolledByDesktop &&
      (item?.status === "installed" || item?.desktopManaged));
  return withAttempt(
    useProxy && opts.desktopEntry
      ? bundledProxy(id, opts.desktopEntry)
      : { url: opts.mcpUrl },
    attempt,
  );
}

function setupMarker(entry: Record<string, unknown>) {
  const remote = entry?.serverUrl ?? entry?.url;
  const candidate =
    entry?.command !== undefined
      ? (entry?.env as Record<string, unknown>)?.OA_DESKTOP_SETUP
      : typeof remote === "string"
        ? URL.parse(remote)?.searchParams.get("oa_setup")
        : null;
  return typeof candidate === "string" &&
    /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(candidate)
    ? candidate
    : undefined;
}

// Only replace a command that Desktop itself could have written. A moved
// install must have a matching executable and runtime in the same package.
// Never follow paths from the file or accept extra flags, env or options.
function isDesktopProxy(
  id: ConnectorId,
  entry: Record<string, unknown>,
  opts: Pick<DetectConnectorsOptions, "platform" | "env" | "desktopEntry">,
) {
  const { command, args } = entry;
  if (typeof command !== "string" || !Array.isArray(args)) return false;
  const [script, , , , origin] = args;
  if (
    typeof origin !== "string" ||
    !/^https?:\/\//.test(origin) ||
    URL.parse(origin)?.origin !== origin
  )
    return false;
  const current = opts.desktopEntry;
  const windows = (opts.platform ?? process.platform) === "win32";
  const path = windows ? win32 : posix;
  if (
    command !== current?.command ||
    !Array.isArray(current.args) ||
    script !== current.args[0]
  ) {
    if (!path.isAbsolute(command)) return false;
    const dir = path.dirname(command);
    const root = windows ? dir : path.dirname(dir);
    if (
      (!windows && path.basename(root) !== "Contents") ||
      command !==
        (windows
          ? path.join(root, "Open Artifacts.exe")
          : path.join(root, "MacOS", "Open Artifacts")) ||
      script !==
        path.join(
          root,
          windows ? "resources" : "Resources",
          "runtime",
          "oa-bus.mjs",
        )
    )
      return false;
  }
  return deepEqualJson(
    entry,
    withAttempt(
      bundledProxy(id, {
        command,
        args: [script, "mcp", "open-artifacts", "--instance", origin],
        env: {
          ELECTRON_RUN_AS_NODE: "1",
          OA_BUS_HOME: path.join(opts.env.homeDir, ".oa-bus"),
        },
      }),
      setupMarker(entry),
    ),
  );
}

function matchingSetup(
  id: ConnectorId,
  entry: Record<string, unknown>,
  opts: DetectConnectorsOptions,
) {
  const marker = setupMarker(entry);
  const expectedUrl = marker
    ? `${opts.mcpUrl}?oa_setup=${marker}`
    : opts.mcpUrl;
  const proxy =
    entry?.command !== undefined ? proxyTarget(entry, opts) : undefined;
  const matches = proxy
    ? (proxy === "primary" ? opts.primaryOrigin : proxy) ===
      new URL(opts.mcpUrl).origin
    : entry?.command !== undefined
      ? !!opts.desktopEntry &&
        deepEqualJson(
          entry,
          withAttempt(bundledProxy(id, opts.desktopEntry), marker),
        )
      : connectorLoadsEntry(id, entry) &&
        (entry.serverUrl ?? entry.url) === expectedUrl &&
        (entry.url === undefined || entry.url === expectedUrl) &&
        entry.headers === undefined &&
        entry.http_headers === undefined &&
        entry.env_http_headers === undefined &&
        entry.token === undefined &&
        entry.auth === undefined &&
        entry.authorization === undefined &&
        entry.bearer_token_env_var === undefined;
  return matches ? { marker, proxy } : undefined;
}

// Show only the host of a recognizable OA connection. Never send config
// values, credentials, query strings or arbitrary command arguments to chrome.
function otherWorkspaceHost(
  entry: Record<string, unknown>,
  opts: DetectConnectorsOptions,
) {
  const proxy =
    entry?.command !== undefined ? proxyTarget(entry, opts) : undefined;
  const raw =
    proxy === "primary"
      ? opts.primaryOrigin
      : (proxy ?? entry?.serverUrl ?? entry?.url);
  if (typeof raw !== "string") return;
  const url = URL.parse(raw);
  if (
    !url ||
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    (!proxy && url.pathname !== "/mcp") ||
    url.origin === new URL(opts.mcpUrl).origin
  )
    return;
  return url.host;
}

export interface DetectedConnector {
  readonly workspaceHost?: string;
  readonly id: ConnectorId;
  readonly displayName: string;
  readonly category: ConnectorCategory;
  readonly detected: boolean;
  readonly attempt?: string;
  readonly desktopManaged?: true;
  readonly backup?: boolean;
  readonly status:
    | "settings_added"
    | "restart_needed"
    | "checking"
    | "auth"
    | "timeout"
    | "wrong"
    | "unreadable"
    | "installed"
    | "config_error"
    | "needs_reconnect"
    | "connected"
    | "not_installed"
    | "update_available"
    | "remote_only";
  readonly configPath: string | null;
}

export interface DetectConnectorsOptions {
  platform?: NodeJS.Platform;
  env: ConnectorPathEnv;
  mcpUrl: string;
  // The bundled stdio proxy pinned to this instance.
  desktopEntry?: Record<string, unknown>;
  liveClients?: ReadonlySet<string>;
  primaryOrigin?: string;
  applicationsDir?: string;
  installedAppPaths?: ReadonlySet<string>;
}

export interface MergeTomlMcpOptions {
  remove?: boolean;
  serverName: string;
  entry: Record<string, unknown>;
}

export interface ConnectConnectorOptions {
  desktopEntry?: Record<string, unknown>;
  platform?: NodeJS.Platform;
  env: ConnectorPathEnv;
  serverName?: string;
  /**
   * The server to add. Pass `{ url }` for the workspace's remote `/mcp`
   * endpoint: each app gets it in its own spelling, and an app whose file
   * takes no URL server fails without a write.
   */
  entry: Record<string, unknown>;
  /** Initial setup must never replace a config added during registration. */
  onlyIfAbsent?: boolean;
  // Check again may add a receipt marker, but never replace the transport.
  upgrade?: {
    options: DetectConnectorsOptions;
    attempt: string;
    previous?: string;
  };
  repair?: { digest: string; onBackup: (path: string) => void };
  verifyHandshake?: (
    id: ConnectorId,
    configPath: string | null,
  ) => Promise<{ ok: true } | { ok: false; error: string }>;
}

export type ConnectConnectorResult =
  | {
      ok: true;
      id: ConnectorId;
      status:
        | "connected"
        | "settings_added"
        | "restart_needed"
        | "disconnected";
      configPath: string | null;
      changed: boolean;
    }
  | {
      ok: false;
      id: ConnectorId;
      status: "failed" | "remote_only";
      configPath: string | null;
      error: string;
      manualSnippet: string;
    };

function deepEqualJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (
    a === null ||
    b === null ||
    typeof a !== "object" ||
    typeof b !== "object"
  ) {
    return false;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
      return false;
    }
    for (let i = 0; i < a.length; i++) {
      if (!deepEqualJson(a[i], b[i])) return false;
    }
    return true;
  }
  const objA = a as Record<string, unknown>;
  const objB = b as Record<string, unknown>;
  const keysA = Object.keys(objA);
  const keysB = Object.keys(objB);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (!Object.hasOwn(objB, key)) return false;
    if (!deepEqualJson(objA[key], objB[key])) return false;
  }
  return true;
}

function parseTomlHeaderSegments(rawHeader: string): string[] | null {
  const segments: string[] = [];
  let i = 0;
  const len = rawHeader.length;
  while (i < len) {
    while (i < len && (rawHeader[i] === " " || rawHeader[i] === "\t")) i++;
    if (i >= len) break;
    const ch = rawHeader[i];
    if (ch === '"') {
      let out = "";
      i++;
      while (i < len && rawHeader[i] !== '"') {
        if (rawHeader[i] === "\\" && i + 1 < len) {
          i++;
          out += rawHeader[i];
        } else {
          out += rawHeader[i];
        }
        i++;
      }
      if (i >= len) return null;
      i++;
      segments.push(out);
    } else if (ch === "'") {
      const end = rawHeader.indexOf("'", i + 1);
      if (end === -1) return null;
      segments.push(rawHeader.slice(i + 1, end));
      i = end + 1;
    } else {
      const start = i;
      while (
        i < len &&
        rawHeader[i] !== "." &&
        rawHeader[i] !== " " &&
        rawHeader[i] !== "\t"
      ) {
        i++;
      }
      if (i === start) return null;
      segments.push(rawHeader.slice(start, i));
    }
    while (i < len && (rawHeader[i] === " " || rawHeader[i] === "\t")) i++;
    if (i < len) {
      if (rawHeader[i] !== ".") return null;
      i++;
    }
  }
  return segments.length > 0 ? segments : null;
}

function updateTomlMultilineState(
  line: string,
  state: '"""' | "'''" | null,
): '"""' | "'''" | null {
  let cur = state;
  let i = 0;
  while (i < line.length) {
    if (cur === '"""') {
      if (line[i] === "\\" && i + 1 < line.length) {
        i += 2;
        continue;
      }
      if (line.startsWith('"""', i)) {
        cur = null;
        i += 3;
        continue;
      }
      i++;
      continue;
    }
    if (cur === "'''") {
      if (line.startsWith("'''", i)) {
        cur = null;
        i += 3;
        continue;
      }
      i++;
      continue;
    }
    const ch = line[i];
    if (ch === "#") break;
    if (line.startsWith('"""', i)) {
      cur = '"""';
      i += 3;
      continue;
    }
    if (line.startsWith("'''", i)) {
      cur = "'''";
      i += 3;
      continue;
    }
    if (ch === '"') {
      i++;
      while (i < line.length && line[i] !== '"') {
        if (line[i] === "\\" && i + 1 < line.length) i += 2;
        else i++;
      }
      i++;
      continue;
    }
    if (ch === "'") {
      const end = line.indexOf("'", i + 1);
      if (end === -1) break;
      i = end + 1;
      continue;
    }
    i++;
  }
  return cur;
}

function parseTomlHeaderLine(
  line: string,
): { isArrayTable: boolean; segments: string[] } | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("[")) return null;
  const isArrayTable = trimmed.startsWith("[[");
  const openLen = isArrayTable ? 2 : 1;
  const closeToken = isArrayTable ? "]]" : "]";
  let inDouble = false;
  let inSingle = false;
  let closeIdx = -1;
  for (let i = openLen; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (inDouble) {
      if (ch === "\\" && i + 1 < trimmed.length) {
        i++;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (trimmed.startsWith(closeToken, i)) {
      closeIdx = i;
      break;
    }
  }
  if (closeIdx === -1) return null;
  const trailing = trimmed.slice(closeIdx + closeToken.length).trim();
  if (trailing.length > 0 && !trailing.startsWith("#")) return null;
  const inner = trimmed.slice(openLen, closeIdx);
  const segments = parseTomlHeaderSegments(inner);
  if (!segments) return null;
  return { isArrayTable, segments };
}

/**
 * Merges a single `[mcp_servers.<serverName>]` table into an existing Codex `config.toml`
 * in place, preserving all `#` comments, whitespace, inline tables, unrelated tables, and
 * sibling MCP servers. Rejects corrupt TOML, prototype-polluting names, and plaintext secrets.
 */
export function mergeTomlMcpConfig(
  existingRaw: string | null,
  opts: MergeTomlMcpOptions,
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
      parsed = parseToml(existingRaw);
    } catch {
      throw new CorruptConfigError(
        "Existing Codex connector config is not valid TOML",
      );
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new CorruptConfigError(
        "Existing Codex connector config root must be a TOML table",
      );
    }
    root = { ...(parsed as Record<string, unknown>) };
  }

  const existingSection = root.mcp_servers;
  if (
    existingSection !== undefined &&
    (existingSection === null ||
      typeof existingSection !== "object" ||
      Array.isArray(existingSection))
  ) {
    throw new CorruptConfigError(
      'Existing "mcp_servers" section must be a TOML table',
    );
  }

  const section: Record<string, unknown> = existingSection
    ? { ...(existingSection as Record<string, unknown>) }
    : {};
  const previousEntry = Object.hasOwn(section, opts.serverName)
    ? section[opts.serverName]
    : undefined;

  if (
    !opts.remove &&
    existingRaw !== null &&
    previousEntry !== undefined &&
    deepEqualJson(previousEntry, opts.entry)
  ) {
    return { nextRaw: existingRaw, changed: false };
  }

  const entryBlock = opts.remove
    ? ""
    : stringifyToml({
        mcp_servers: { [opts.serverName]: opts.entry },
      }).trim();

  if (existingRaw === null || existingRaw.trim() === "") {
    return { nextRaw: `${entryBlock}\n`, changed: true };
  }

  const eol = existingRaw.includes("\r\n") ? "\r\n" : "\n";
  const normalizedBlock =
    eol === "\r\n" ? entryBlock.replaceAll("\n", "\r\n") : entryBlock;
  const lines = existingRaw.split(/\r?\n/);

  interface HeaderInfo {
    lineIdx: number;
    isTarget: boolean;
  }
  const headers: HeaderInfo[] = [];
  let mlState: '"""' | "'''" | null = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (mlState === null) {
      const hdr = parseTomlHeaderLine(line);
      if (hdr) {
        const isTarget =
          hdr.segments.length >= 2 &&
          hdr.segments[0] === "mcp_servers" &&
          hdr.segments[1] === opts.serverName;
        headers.push({ lineIdx: i, isTarget });
        continue;
      }
    }
    mlState = updateTomlMultilineState(line, mlState);
  }

  const removeRanges: Array<{ start: number; end: number }> = [];
  for (let h = 0; h < headers.length; h++) {
    const cur = headers[h] as HeaderInfo;
    if (!cur.isTarget) continue;
    const nextHeaderLine =
      h + 1 < headers.length
        ? (headers[h + 1] as HeaderInfo).lineIdx
        : lines.length;
    // Preserve comment lines/blank lines immediately preceding the next unrelated table header.
    let end = nextHeaderLine;
    if (h + 1 < headers.length && !(headers[h + 1] as HeaderInfo).isTarget) {
      while (end > cur.lineIdx + 1) {
        const prev = (lines[end - 1] ?? "").trim();
        if (prev === "" || prev.startsWith("#")) {
          end--;
        } else {
          break;
        }
      }
    }
    removeRanges.push({ start: cur.lineIdx, end });
  }

  let nextRaw: string;
  if (removeRanges.length > 0) {
    const outLines: string[] = [];
    const blockLines = normalizedBlock.split(eol);
    let inserted = false;
    let rangeIdx = 0;
    for (let i = 0; i < lines.length; ) {
      const r = removeRanges[rangeIdx];
      if (r && i === r.start) {
        if (!inserted && !opts.remove) {
          outLines.push(...blockLines);
          inserted = true;
        }
        i = r.end;
        rangeIdx++;
      } else {
        outLines.push(lines[i] ?? "");
        i++;
      }
    }
    nextRaw = `${outLines.join(eol).trimEnd()}${eol}`;
  } else {
    const trimmed = existingRaw.trimEnd();
    nextRaw = `${trimmed}${eol}${eol}${normalizedBlock}${eol}`;
  }

  // Re-parse patched TOML to guarantee comment-safe patching produced valid TOML with our exact entry.
  let reparsed: Record<string, unknown>;
  try {
    reparsed = parseToml(nextRaw) as Record<string, unknown>;
  } catch {
    throw new CorruptConfigError(
      "Could not safely patch Codex config.toml in place without losing structure",
    );
  }
  const reparsedSection = reparsed.mcp_servers as
    | Record<string, unknown>
    | undefined;
  if (opts.remove) {
    delete section[opts.serverName];
    const expected = { ...root, mcp_servers: section };
    if (
      !deepEqualJson(
        { ...reparsed, mcp_servers: reparsedSection ?? {} },
        expected,
      )
    )
      throw new CorruptConfigError(
        "Could not remove just the Open Artifacts table",
      );
    return { nextRaw, changed: true };
  }
  if (
    !reparsedSection ||
    !Object.hasOwn(reparsedSection, opts.serverName) ||
    !deepEqualJson(reparsedSection[opts.serverName], opts.entry)
  ) {
    throw new CorruptConfigError(
      "Patched Codex config.toml did not match expected MCP server entry",
    );
  }

  return { nextRaw, changed: existingRaw !== nextRaw };
}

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

interface JsoncPropSpan {
  key: string;
  keyStart: number;
  keyEnd: number;
  valueStart: number;
  valueEnd: number;
  valueNode: JsoncNode;
  commaPos: number | null;
}

interface JsoncNode {
  type: "object" | "array" | "other";
  start: number;
  end: number;
  props?: JsoncPropSpan[];
}

function skipJsoncTrivia(src: string, start: number): number {
  let i = start;
  while (i < src.length) {
    const ch = src[i];
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
      i++;
      continue;
    }
    if (ch === "/" && src[i + 1] === "/") {
      i += 2;
      while (i < src.length && src[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && src[i + 1] === "*") {
      const end = src.indexOf("*/", i + 2);
      if (end === -1) return -1;
      i = end + 2;
      continue;
    }
    break;
  }
  return i;
}

function scanJsoncString(
  src: string,
  start: number,
): { value: string; end: number } | null {
  if (src[start] !== '"') return null;
  let i = start + 1;
  while (i < src.length) {
    const ch = src[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === '"') {
      try {
        const value = JSON.parse(src.slice(start, i + 1)) as string;
        return { value, end: i + 1 };
      } catch {
        return null;
      }
    }
    i++;
  }
  return null;
}

function scanJsoncValue(src: string, start: number): JsoncNode | null {
  const pos = skipJsoncTrivia(src, start);
  if (pos < 0 || pos >= src.length) return null;
  const ch = src[pos];
  if (ch === "{") {
    return scanJsoncObject(src, pos);
  }
  if (ch === "[") {
    let i = skipJsoncTrivia(src, pos + 1);
    if (i < 0) return null;
    if (src[i] === "]") {
      return { type: "array", start: pos, end: i + 1 };
    }
    while (i < src.length) {
      const el = scanJsoncValue(src, i);
      if (!el) return null;
      i = skipJsoncTrivia(src, el.end);
      if (i < 0) return null;
      if (src[i] === ",") {
        i = skipJsoncTrivia(src, i + 1);
        if (i < 0) return null;
        if (src[i] === "]") {
          return { type: "array", start: pos, end: i + 1 };
        }
        continue;
      }
      if (src[i] === "]") {
        return { type: "array", start: pos, end: i + 1 };
      }
      return null;
    }
    return null;
  }
  if (ch === '"') {
    const str = scanJsoncString(src, pos);
    if (!str) return null;
    return { type: "other", start: pos, end: str.end };
  }
  let i = pos;
  while (i < src.length && !/[\s,}\]/]/.test(src[i] ?? "")) {
    i++;
  }
  if (i === pos) return null;
  return { type: "other", start: pos, end: i };
}

function scanJsoncObject(src: string, start: number): JsoncNode | null {
  if (src[start] !== "{") return null;
  const props: JsoncPropSpan[] = [];
  let i = skipJsoncTrivia(src, start + 1);
  if (i < 0) return null;
  if (src[i] === "}") {
    return { type: "object", start, end: i + 1, props };
  }
  while (i < src.length) {
    const keyStart = i;
    const keyStr = scanJsoncString(src, i);
    if (!keyStr) return null;
    const keyEnd = keyStr.end;
    i = skipJsoncTrivia(src, keyEnd);
    if (i < 0 || src[i] !== ":") return null;
    const valNode = scanJsoncValue(src, i + 1);
    if (!valNode) return null;
    i = skipJsoncTrivia(src, valNode.end);
    if (i < 0) return null;
    let commaPos: number | null = null;
    if (src[i] === ",") {
      commaPos = i;
      i = skipJsoncTrivia(src, i + 1);
      if (i < 0) return null;
      props.push({
        key: keyStr.value,
        keyStart,
        keyEnd,
        valueStart: valNode.start,
        valueEnd: valNode.end,
        valueNode: valNode,
        commaPos,
      });
      if (src[i] === "}") {
        return { type: "object", start, end: i + 1, props };
      }
      continue;
    }
    props.push({
      key: keyStr.value,
      keyStart,
      keyEnd,
      valueStart: valNode.start,
      valueEnd: valNode.end,
      valueNode: valNode,
      commaPos: null,
    });
    if (src[i] === "}") {
      return { type: "object", start, end: i + 1, props };
    }
    return null;
  }
  return null;
}

function lineIndentAt(src: string, pos: number): string {
  const lineStart = src.lastIndexOf("\n", Math.max(0, pos - 1)) + 1;
  let i = lineStart;
  while (i < src.length && (src[i] === " " || src[i] === "\t")) i++;
  return src.slice(lineStart, i);
}

function formatIndentedJson(
  value: unknown,
  baseIndent: string,
  eol: string,
): string {
  const raw = JSON.stringify(value, null, 2);
  const lines = raw.split("\n");
  return lines
    .map((line, idx) => (idx === 0 ? line : `${baseIndent}${line}`))
    .join(eol);
}

function mergeJsoncMcpConfigInPlace(
  existingRaw: string | null,
  opts: {
    rootKey: "mcpServers" | "servers";
    serverName: string;
    entry: Record<string, unknown>;
  },
): { nextRaw: string; changed: boolean } {
  assertNoPlaintextSecrets(opts.entry);
  if (
    !SAFE_SERVER_NAME_RE.test(opts.serverName) ||
    RESERVED_KEYS.has(opts.serverName)
  ) {
    throw new Error(`Invalid serverName: ${opts.serverName}`);
  }
  if (existingRaw === null || existingRaw.trim() === "") {
    return mergeJsonMcpConfig(null, opts);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(stripJsonc(existingRaw));
  } catch (err) {
    if (err instanceof CorruptConfigError) throw err;
    throw new CorruptConfigError("Existing connector config is not valid JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new CorruptConfigError(
      "Existing connector config root must be a JSON object",
    );
  }
  const parsedRoot = parsed as Record<string, unknown>;
  const existingSection = parsedRoot[opts.rootKey];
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
  if (
    existingSection &&
    Object.hasOwn(existingSection, opts.serverName) &&
    deepEqualJson(
      (existingSection as Record<string, unknown>)[opts.serverName],
      opts.entry,
    )
  ) {
    return { nextRaw: existingRaw, changed: false };
  }

  const rootNode = scanJsoncValue(existingRaw, 0);
  if (rootNode?.type !== "object" || !rootNode.props) {
    throw new CorruptConfigError(
      "Could not patch JSONC connector config in place without losing comments",
    );
  }

  const eol = existingRaw.includes("\r\n") ? "\r\n" : "\n";
  const rootProps = rootNode.props;
  const sectionProp = rootProps.find((p) => p.key === opts.rootKey);
  let nextRaw: string;

  if (sectionProp) {
    const secNode = sectionProp.valueNode;
    if (secNode.type !== "object" || !secNode.props) {
      throw new CorruptConfigError(
        `Existing "${opts.rootKey}" field must be a JSON object`,
      );
    }
    const secProps = secNode.props;
    const existingServerProp = secProps.find((p) => p.key === opts.serverName);
    if (existingServerProp) {
      const propIndent = lineIndentAt(existingRaw, existingServerProp.keyStart);
      const formatted = formatIndentedJson(opts.entry, propIndent, eol);
      nextRaw =
        existingRaw.slice(0, existingServerProp.valueStart) +
        formatted +
        existingRaw.slice(existingServerProp.valueEnd);
    } else if (secProps.length > 0) {
      const lastProp = secProps[secProps.length - 1] as JsoncPropSpan;
      const isSingleLine = !existingRaw
        .slice(secNode.start, secNode.end)
        .includes("\n");
      const entryIndent = isSingleLine
        ? `${lineIndentAt(existingRaw, sectionProp.keyStart)}  `
        : lineIndentAt(existingRaw, lastProp.keyStart);
      const formatted = formatIndentedJson(opts.entry, entryIndent, eol);
      if (lastProp.commaPos !== null) {
        const insertAt = lastProp.commaPos + 1;
        const insertion = isSingleLine
          ? ` ${JSON.stringify(opts.serverName)}: ${formatted}`
          : `${eol}${entryIndent}${JSON.stringify(opts.serverName)}: ${formatted},`;
        nextRaw =
          existingRaw.slice(0, insertAt) +
          insertion +
          existingRaw.slice(insertAt);
      } else {
        const insertAt = lastProp.valueEnd;
        const insertion = isSingleLine
          ? `, ${JSON.stringify(opts.serverName)}: ${formatted}`
          : `,${eol}${entryIndent}${JSON.stringify(opts.serverName)}: ${formatted}`;
        nextRaw =
          existingRaw.slice(0, insertAt) +
          insertion +
          existingRaw.slice(insertAt);
      }
    } else {
      const sectionIndent = lineIndentAt(existingRaw, sectionProp.keyStart);
      const entryIndent = `${sectionIndent}  `;
      const formatted = formatIndentedJson(opts.entry, entryIndent, eol);
      const closePos = secNode.end - 1;
      const insertion = `${eol}${entryIndent}${JSON.stringify(opts.serverName)}: ${formatted}${eol}${sectionIndent}`;
      nextRaw =
        existingRaw.slice(0, closePos) +
        insertion +
        existingRaw.slice(closePos);
    }
  } else {
    const closePos = rootNode.end - 1;
    const rootIndent = lineIndentAt(existingRaw, closePos);
    const propIndent =
      rootProps.length > 0
        ? lineIndentAt(existingRaw, (rootProps[0] as JsoncPropSpan).keyStart)
        : `${rootIndent}  `;
    const formattedSection = formatIndentedJson(
      { [opts.serverName]: opts.entry },
      propIndent,
      eol,
    );
    if (rootProps.length > 0) {
      const lastRootProp = rootProps[rootProps.length - 1] as JsoncPropSpan;
      if (lastRootProp.commaPos !== null) {
        const insertAt = lastRootProp.commaPos + 1;
        const insertion = `${eol}${propIndent}${JSON.stringify(opts.rootKey)}: ${formattedSection},`;
        nextRaw =
          existingRaw.slice(0, insertAt) +
          insertion +
          existingRaw.slice(insertAt);
      } else {
        const insertAt = lastRootProp.valueEnd;
        const insertion = `,${eol}${propIndent}${JSON.stringify(opts.rootKey)}: ${formattedSection}`;
        nextRaw =
          existingRaw.slice(0, insertAt) +
          insertion +
          existingRaw.slice(insertAt);
      }
    } else {
      const insertion = `${eol}${propIndent}${JSON.stringify(opts.rootKey)}: ${formattedSection}${eol}${rootIndent}`;
      nextRaw =
        existingRaw.slice(0, closePos) +
        insertion +
        existingRaw.slice(closePos);
    }
  }

  let verifyParsed: Record<string, unknown>;
  try {
    verifyParsed = JSON.parse(stripJsonc(nextRaw)) as Record<string, unknown>;
  } catch {
    throw new CorruptConfigError(
      "Could not safely patch JSONC connector config in place",
    );
  }
  const verifySection = verifyParsed[opts.rootKey] as
    | Record<string, unknown>
    | undefined;
  if (
    !verifySection ||
    !Object.hasOwn(verifySection, opts.serverName) ||
    !deepEqualJson(verifySection[opts.serverName], opts.entry)
  ) {
    throw new CorruptConfigError(
      "Patched JSONC connector config did not match expected MCP server entry",
    );
  }

  return { nextRaw, changed: existingRaw !== nextRaw };
}

const SERVER = "open-artifacts";

function parseServers(def: ConnectorDefinition, raw: string) {
  const toml = def.configFormat === "toml";
  const key = toml
    ? "mcp_servers"
    : def.configFormat === "json-servers"
      ? "servers"
      : "mcpServers";
  const root = toml ? parseToml(raw) : JSON.parse(stripJsonc(raw));
  if (!root || typeof root !== "object" || Array.isArray(root))
    throw new CorruptConfigError("Invalid root");
  const servers = root[key];
  if (
    servers !== undefined &&
    (!servers || typeof servers !== "object" || Array.isArray(servers))
  )
    throw new CorruptConfigError("Invalid servers");
  if (!toml) {
    const sections = scanJsoncValue(raw, 0)?.props?.filter(
      (p) => p.key === key,
    );
    if (
      !sections ||
      sections.length > 1 ||
      (sections[0]?.valueNode.props?.filter((p) => p.key === SERVER).length ??
        0) > 1
    )
      throw new CorruptConfigError("Ambiguous config");
  }
  return { root, key, servers: (servers ?? {}) as Record<string, unknown> };
}

function removeEntry(def: ConnectorDefinition, raw: string) {
  const { root, key, servers } = parseServers(def, raw);
  if (!Object.hasOwn(servers, SERVER)) return raw;
  if (def.configFormat === "toml")
    return mergeTomlMcpConfig(raw, {
      serverName: SERVER,
      entry: {},
      remove: true,
    }).nextRaw;
  const props = scanJsoncValue(raw, 0)?.props?.find((p) => p.key === key)
    ?.valueNode.props;
  const i = props?.findIndex((p) => p.key === SERVER) ?? -1;
  const prop = props?.[i];
  if (!prop) throw new CorruptConfigError("Ambiguous entry");
  const previousComma = props?.[i - 1]?.commaPos;
  let prefix = raw.slice(0, prop.keyStart);
  if (prop.commaPos === null && previousComma != null)
    prefix = prefix.slice(0, previousComma) + prefix.slice(previousComma + 1);
  const next =
    prefix +
    raw.slice(prop.commaPos === null ? prop.valueEnd : prop.commaPos + 1);
  delete servers[SERVER];
  if (!deepEqualJson(parseServers(def, next).root, root))
    throw new CorruptConfigError("Unsafe edit");
  return next;
}

// The root comes from Electron, never from IPC. Check each component even
// when the leaf is missing (a redirected parent could otherwise create it).
function checkParents(path: string, env: ConnectorPathEnv) {
  for (const base of [env.homeDir, env.appData]) {
    if (!base) continue;
    const rel = relative(base, path);
    if (!rel || isAbsolute(rel) || rel.split(sep).includes("..")) continue;
    let dir = base;
    for (const part of ["", ...dirname(rel).split(sep)]) {
      dir = join(dir, part);
      try {
        const st = lstatSync(dir);
        if (!st.isDirectory() || st.isSymbolicLink())
          throw new SymlinkRefusedError("Unsafe directory");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
        throw error;
      }
    }
    return;
  }
  throw new SymlinkRefusedError("Outside connector profile");
}

function commitConfig(
  path: string,
  env: ConnectorPathEnv,
  expectedRaw: string | null,
  nextRaw: string,
  onBackupVerified?: (path: string) => void,
) {
  checkParents(path, env);
  if (Buffer.byteLength(nextRaw) > MAX_CONFIG_READ_BYTES)
    throw new CorruptConfigError("Config too large");
  if (expectedRaw !== null && (lstatSync(path).mode & 0o222) === 0)
    throw new Error("Read-only");
  writeConnectorConfigAtomic(path, nextRaw, {
    expectedRaw,
    onBackupVerified,
    backupSuffix: `.oa-backup-${Date.now()}-${randomBytes(6).toString("hex")}`,
  });
}

function readRegularConfigNoFollow(configPath: string): string | null {
  let lstatRes: ReturnType<typeof lstatSync>;
  try {
    lstatRes = lstatSync(configPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
  if (lstatRes.isSymbolicLink()) {
    throw new SymlinkRefusedError(
      `Refusing to read connector config through symlink: ${configPath}`,
    );
  }
  if (!lstatRes.isFile() || (lstatRes.mode & 0o444) === 0) {
    throw new Error(
      `Connector config path is not a regular file: ${configPath}`,
    );
  }

  const flags =
    fsConstants.O_RDONLY |
    (fsConstants.O_NOFOLLOW ?? 0) |
    (fsConstants.O_NONBLOCK ?? 0);
  let fd: number | undefined;
  try {
    fd = openSync(configPath, flags);
    const st = fstatSync(fd);
    const afterLstat = lstatSync(configPath);
    if (
      !st.isFile() ||
      st.nlink !== 1 ||
      st.dev !== lstatRes.dev ||
      st.ino !== lstatRes.ino ||
      afterLstat.isSymbolicLink() ||
      !afterLstat.isFile() ||
      afterLstat.birthtimeMs !== st.birthtimeMs ||
      afterLstat.size !== st.size
    ) {
      throw new SymlinkRefusedError(
        `Connector config identity changed during open: ${configPath}`,
      );
    }
    if (st.size > MAX_CONFIG_READ_BYTES) {
      throw new CorruptConfigError(
        `Connector config exceeds ${MAX_CONFIG_READ_BYTES} bytes: ${configPath}`,
      );
    }
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      readFileSync(fd),
    );
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ELOOP") {
      throw new SymlinkRefusedError(
        `Refusing to read connector config through symlink: ${configPath}`,
      );
    }
    throw err;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function findConnectorDef(id: ConnectorId): ConnectorDefinition {
  const def = CONNECTOR_REGISTRY.find((c) => c.id === id);
  if (!def) throw new Error(`Unknown connectorId: ${id}`);
  return def;
}

function buildManualSnippet(
  def: ConnectorDefinition,
  serverName: string,
  entry: Record<string, unknown>,
): string {
  assertNoPlaintextSecrets(entry);
  if (def.configFormat === "toml") {
    return mergeTomlMcpConfig(null, { serverName, entry }).nextRaw;
  }
  const rootKey =
    def.configFormat === "json-servers" ? "servers" : "mcpServers";
  return mergeJsonMcpConfig(null, { rootKey, serverName, entry }).nextRaw;
}

/** Build from the signed-in origin, never renderer text or existing file contents. */
export function connectorClipboardText(
  url: string,
  id?: ConnectorId,
  desktopEntry?: Record<string, unknown>,
) {
  if (!id)
    return mergeJsonMcpConfig(null, {
      rootKey: "mcpServers",
      serverName: SERVER,
      entry: { url },
    }).nextRaw;
  const def = findConnectorDef(id);
  if (def.configFormat === "remote-mcp") return url;
  const entry =
    id === "claude-desktop" ? desktopEntry : entryForConnector(id, { url });
  if (!entry) throw new Error("Copy unavailable");
  return buildManualSnippet(def, SERVER, entry);
}

/**
 * Detects installed AI apps and editors using static per-OS config paths and known app locations.
 */
export function detectConnectors(
  opts: DetectConnectorsOptions,
): DetectedConnector[] {
  const platform = opts.platform ?? process.platform;
  const appSet = opts.installedAppPaths;

  return CONNECTOR_REGISTRY.map((def) => {
    const configPath = resolveConnectorConfigPath(def.id, platform, opts.env);
    if (def.configFormat === "remote-mcp") {
      return {
        id: def.id,
        displayName: def.displayName,
        category: def.category,
        detected: false,
        status: "remote_only",
        configPath: null,
      };
    }

    const bundle = platform === "darwin" ? MAC_APP_BUNDLES[def.id] : undefined;
    const macPath = bundle
      ? join(opts.applicationsDir ?? "/Applications", bundle)
      : undefined;
    const profile =
      def.id === "claude-code"
        ? join(opts.env.homeDir, ".claude")
        : def.id === "antigravity"
          ? join(opts.env.homeDir, ".gemini", "antigravity")
          : configPath
            ? dirname(configPath)
            : undefined;
    // A leftover ~/.cursor alone is common after removing the Mac app.
    const userBundle =
      bundle && !opts.applicationsDir
        ? join(opts.env.homeDir, "Applications", bundle)
        : undefined;
    const installed = [
      macPath,
      userBundle,
      def.id === "cursor" && bundle ? undefined : profile,
    ].some((path) => {
      if (!path) return false;
      if (appSet) return appSet.has(path);
      try {
        return lstatSync(path).isDirectory();
      } catch {
        return false;
      }
    });
    let attempt: string | undefined;
    let workspaceHost: string | undefined;
    let desktopManaged = false;
    let damaged = false;
    let status: DetectedConnector["status"] = installed
      ? "installed"
      : "not_installed";
    try {
      if (configPath) {
        checkParents(configPath, opts.env);
        const raw = readRegularConfigNoFollow(configPath);
        if (raw !== null) {
          damaged = (lstatSync(configPath).mode & 0o222) !== 0;
          const { servers } = parseServers(def, raw);
          damaged = false;
          status = "installed";
          if (Object.hasOwn(servers, SERVER)) {
            const entry = servers[SERVER] as Record<string, unknown>;
            const match = matchingSetup(def.id, entry, opts);
            attempt = match?.marker;
            if (entry?.command !== undefined)
              desktopManaged = isDesktopProxy(def.id, entry, opts);
            if (!match) {
              status = "needs_reconnect";
              workspaceHost = otherWorkspaceHost(entry, opts);
            } else if (
              !attempt &&
              (match.proxy || def.id === "claude-code") &&
              opts.liveClients?.has(def.id)
            )
              status = "connected";
            else
              status =
                def.id === "claude-desktop" && attempt
                  ? "restart_needed"
                  : "settings_added";
          }
        }
      }
    } catch {
      status = damaged ? "config_error" : "unreadable";
    }
    return {
      id: def.id,
      displayName: def.displayName,
      category: def.category,
      detected: status !== "not_installed",
      ...(attempt ? { attempt } : {}),
      ...(workspaceHost ? { workspaceHost } : {}),
      ...(desktopManaged ? { desktopManaged: true as const } : {}),
      status,
      configPath,
    };
  });
}

export async function disconnectConnector(
  id: ConnectorId,
  opts: Pick<ConnectConnectorOptions, "platform" | "env">,
  workspace?: DetectConnectorsOptions,
): Promise<ConnectConnectorResult> {
  const def = findConnectorDef(id);
  const configPath = resolveConnectorConfigPath(
    id,
    opts.platform ?? process.platform,
    opts.env,
  );
  try {
    if (!configPath) throw new Error("Unsupported connector");
    checkParents(configPath, opts.env);
    const raw = readRegularConfigNoFollow(configPath);
    if (raw !== null && workspace) {
      const entry = parseServers(def, raw).servers[SERVER] as
        | Record<string, unknown>
        | undefined;
      if (entry !== undefined && !matchingSetup(id, entry, workspace))
        throw new Error("Config changed");
    }
    const next = raw === null ? null : removeEntry(def, raw);
    if (next !== null && next !== raw)
      commitConfig(configPath, opts.env, raw, next);
    return {
      ok: true,
      id,
      status: "disconnected",
      configPath,
      changed: raw !== next,
    };
  } catch {
    return {
      ok: false,
      id,
      status: "failed",
      configPath,
      error: "Could not disconnect safely.",
      manualSnippet: "",
    };
  }
}

/** Verify the written config. The AI app performs its own OAuth at next use. */
export async function connectConnector(
  id: ConnectorId,
  opts: ConnectConnectorOptions,
): Promise<ConnectConnectorResult> {
  const platform = opts.platform ?? process.platform;
  const serverName = opts.serverName ?? "open-artifacts";
  const def = findConnectorDef(id);
  const configPath = resolveConnectorConfigPath(id, platform, opts.env);
  let entry = entryForConnector(id, opts.entry);
  if (entry === null) {
    // Nothing is written, so there is no file to name and no config to copy.
    assertNoPlaintextSecrets(opts.entry);
    return {
      ok: false,
      id,
      status: "failed",
      configPath: null,
      error: `${def.displayName} only loads servers that start a command from its config file, not a URL`,
      manualSnippet: "",
    };
  }
  const manualSnippet = buildManualSnippet(def, serverName, entry);

  if (def.configFormat === "remote-mcp") {
    return {
      ok: false,
      id,
      status: "remote_only",
      configPath: null,
      error: `${def.displayName} connects via your remote /mcp URL`,
      manualSnippet,
    };
  }

  let changed = false;
  let written: string | null = null;
  let existingRaw: string | null = null;
  if (!configPath)
    return {
      ok: false,
      id,
      status: "failed",
      configPath,
      error: "Unsupported platform",
      manualSnippet: "",
    };
  try {
    checkParents(configPath, opts.env);
    existingRaw = readRegularConfigNoFollow(configPath);
    if (
      opts.repair &&
      (existingRaw === null ||
        digest(configPath, existingRaw) !== opts.repair.digest)
    )
      throw new Error("Config changed");
    const source = opts.repair ? null : existingRaw;
    if (source !== null) {
      const current = parseServers(def, source).servers[serverName] as
        | Record<string, unknown>
        | undefined;
      if (opts.onlyIfAbsent && current !== undefined)
        throw new Error("Config changed");
      // Guard the bytes we actually merge, including edits made while a
      // receipt was being registered. Never replace a user's stdio command.
      if (opts.upgrade) {
        const { options, attempt, previous } = opts.upgrade;
        const match = current && matchingSetup(id, current, options);
        if (!current || !match || match.marker !== previous)
          throw new Error("Config changed");
        // Preserve the exact command, arguments and all app-specific options.
        // Never include these bytes in a fallback snippet or an IPC reply.
        if (current.command !== undefined) {
          entry = withAttempt(current, attempt);
          if (match.proxy && id !== "claude-desktop")
            entry.env = { ...(entry.env as object), OA_DESKTOP_CLIENT: id };
        } else {
          const url = `${options.mcpUrl}?oa_setup=${attempt}`;
          entry = {
            ...current,
            ...(current.url !== undefined ? { url } : {}),
            ...(current.serverUrl !== undefined ? { serverUrl: url } : {}),
          };
        }
        assertNoPlaintextSecrets(entry);
      } else if (
        current?.command !== undefined &&
        !deepEqualJson(current, entry) &&
        !isDesktopProxy(id, current, opts)
      ) {
        throw new Error("Existing command");
      }
    }
    if (source === null && opts.upgrade) throw new Error("Config changed");
    const merged =
      def.configFormat === "toml"
        ? mergeTomlMcpConfig(source, { serverName, entry })
        : mergeJsoncMcpConfigInPlace(source, {
            rootKey:
              def.configFormat === "json-servers" ? "servers" : "mcpServers",
            serverName,
            entry,
          });
    if (
      opts.repair &&
      !deepEqualJson(
        parseServers(def, merged.nextRaw).servers[serverName],
        entry,
      )
    )
      throw new Error("Invalid replacement");
    changed = merged.changed;
    if (changed || existingRaw === null) {
      commitConfig(
        configPath,
        opts.env,
        existingRaw,
        merged.nextRaw,
        opts.repair?.onBackup,
      );
      written = merged.nextRaw;
    }
  } catch (err) {
    return {
      ok: false,
      id,
      status: "failed",
      configPath,
      error: opts.repair
        ? reviewDamage(id, opts) !== opts.repair.digest
          ? "changed"
          : "copyfail"
        : err instanceof Error &&
            (err.message === "Read-only" ||
              ["EACCES", "EPERM", "EROFS"].includes(
                (err as NodeJS.ErrnoException).code ?? "",
              ))
          ? "Config is read-only."
          : "Failed to update config",
      manualSnippet,
    };
  }

  try {
    checkParents(configPath, opts.env);
    const raw = readRegularConfigNoFollow(configPath);
    if (
      raw === null ||
      !deepEqualJson(parseServers(def, raw).servers[serverName], entry)
    )
      throw new Error("Config verification failed");
  } catch {
    let restored = false;
    if (written !== null) {
      try {
        checkParents(configPath, opts.env);
        if (readRegularConfigNoFollow(configPath) !== written)
          throw new Error("Concurrent change");
        if (existingRaw !== null) {
          commitConfig(configPath, opts.env, written, existingRaw);
          restored = readRegularConfigNoFollow(configPath) === existingRaw;
        } else {
          const st = lstatSync(configPath);
          if (!st.isSymbolicLink() && st.isFile()) {
            unlinkSync(configPath);
          }
        }
      } catch {
        // Best-effort rollback; report a restore only after read-back.
      }
    }
    return {
      ok: false,
      id,
      status: "failed",
      configPath,
      error: opts.repair
        ? restored
          ? "restored"
          : "restorefail"
        : "Could not verify the connection.",
      manualSnippet,
    };
  }

  // A missing reply never undoes a successful write. The client may
  // not even be open yet. Detection checks the same receipt on relaunch.
  const verified = await opts
    .verifyHandshake?.(id, configPath)
    .catch(() => null);
  return {
    ok: true,
    id,
    status: verified?.ok
      ? "connected"
      : RESTART_REQUIRED_CONNECTORS.has(id)
        ? "restart_needed"
        : "settings_added",
    configPath,
    changed,
  };
}

export function withAttempt(entry: Record<string, unknown>, attempt?: string) {
  if (!attempt) return entry;
  if (typeof entry.url === "string")
    return { ...entry, url: `${entry.url}?oa_setup=${attempt}` };
  return {
    ...entry,
    env: { ...(entry.env as object), OA_DESKTOP_SETUP: attempt },
  };
}

function digest(path: string, raw: string) {
  const { dev, ino, ctimeNs } = lstatSync(path, { bigint: true });
  return createHash("sha256")
    .update(`${dev}:${ino}:${ctimeNs}:`)
    .update(raw)
    .digest("hex");
}

// Only a readable, writable file which fails parsing can be reviewed.
// Keep the fingerprint in main, never pass config bytes to the renderer.
export function reviewDamage(
  id: ConnectorId,
  opts: Pick<ConnectConnectorOptions, "platform" | "env">,
) {
  try {
    const path = resolveConnectorConfigPath(
      id,
      opts.platform ?? process.platform,
      opts.env,
    );
    if (!path) return;
    checkParents(path, opts.env);
    const raw = readRegularConfigNoFollow(path);
    if (raw === null || (lstatSync(path).mode & 0o222) === 0) return;
    const def = findConnectorDef(id);
    try {
      parseServers(def, raw);
    } catch {
      return digest(path, raw);
    }
  } catch {
    /* Unreadable files are retry-only. */
  }
}
