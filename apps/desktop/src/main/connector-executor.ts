import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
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
import { isDeepStrictEqual as deepEqualJson } from "node:util";
import { instanceSlug } from "@oa/bus-adapter-claude-code";
import {
  assertNoPlaintextSecrets,
  backupConnectorConfig,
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
import { type ConnectorFailureStage, installedConnector } from "@oa/shared";
import type { OpenCodePlugin } from "@open-artifacts/bus/src/steps/opencode.ts";
import { desktopMemoryEntry } from "./bus-launcher.ts";
import {
  editServer,
  mergeTomlMcpConfig,
  parseServers,
} from "./connector-config.ts";
import type { ServiceChecks } from "./connector-self-test.ts";

export {
  type MergeTomlMcpOptions,
  mergeTomlMcpConfig,
} from "./connector-config.ts";

const MAX_CONFIG_READ_BYTES = 1024 * 1024;
const MAX_PLUGIN_BYTES = 4 * MAX_CONFIG_READ_BYTES;
const RESTART_REQUIRED_CONNECTORS = new Set<ConnectorId>(["claude-desktop"]);

const MAC_APP_BUNDLES: Readonly<Partial<Record<ConnectorId, string>>> = {
  "claude-desktop": "Claude.app",
  vscode: "Visual Studio Code.app",
  cursor: "Cursor.app",
  antigravity: "Antigravity.app",
  codex: "Codex.app",
  opencode: "OpenCode.app",
  windsurf: "Windsurf.app",
};

// Recognize only the CLI's actual Pages proxy, never an adapter (mcp
// codex), memory server, arbitrary script, or a command with extra flags.
// Do not execute anything from a client config or follow a configured home.
export function proxyTarget(
  entry: Record<string, unknown>,
  opts: DetectConnectorsOptions,
) {
  const { command, args, env } = normalized(entry);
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
    (same(
      command,
      path.join(home, "runtime", "desktop", windows ? "node.exe" : "node"),
    ) &&
      same(args[0], path.join(home, "runtime", "desktop", "oa-bus.mjs"))) ||
    (same(command, path.join(bin, windows ? "node.exe" : "node")) &&
      same(args[0], path.join(bin, "dist", "index.js")))
  )
    tail = args.slice(1);
  else if (
    !["oa-bus", ...(windows ? ["oa-bus.exe", "oa-bus.cmd"] : [])].some(
      (name) =>
        (path.isAbsolute(command) && same(path.basename(command), name)) ||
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

// Both local proxies use the same pinned launcher.
// OpenCode stores the executable and its arguments in one array.
export function bundledProxy(
  id: ConnectorId,
  base: Record<string, unknown>,
): Record<string, unknown> {
  const env = {
    ...(base.env as object),
    ...(id === "claude-desktop" ? {} : { OA_DESKTOP_CLIENT: id }),
  };
  if (id === "opencode")
    return {
      type: "local",
      command: [base.command, ...(base.args as string[])],
      environment: env,
    };
  return {
    ...base,
    ...(id === "claude-code" || id === "vscode" ? { type: "stdio" } : {}),
    env,
  };
}

export function setupEntry(
  id: ConnectorId,
  opts: DetectConnectorsOptions,
  attempt: string,
) {
  if (!opts.desktopEntry)
    throw new Error("The Desktop launcher is unavailable.");
  return withAttempt(bundledProxy(id, opts.desktopEntry), attempt);
}

function normalized(entry: Record<string, unknown>): Record<string, unknown> {
  if (entry.type === "local" && Array.isArray(entry.command))
    return {
      ...entry,
      type: "stdio",
      command: entry.command[0],
      args: entry.command.slice(1),
      env: entry.environment,
    };
  return entry;
}

function setupMarker(entry: Record<string, unknown>) {
  entry = normalized(entry);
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
  const { command, args } = normalized(entry);
  if (typeof command !== "string" || !Array.isArray(args)) return false;
  const [script, , , , origin] = args;
  if (
    typeof origin !== "string" ||
    !/^https?:\/\//.test(origin) ||
    URL.parse(origin)?.origin !== origin
  )
    return false;
  const current = opts.desktopEntry;
  if (
    current &&
    Array.isArray(current.args) &&
    deepEqualJson(
      entry,
      withAttempt(
        bundledProxy(id, {
          ...current,
          args: [
            current.args[0],
            "mcp",
            "open-artifacts",
            "--instance",
            origin,
          ],
        }),
        setupMarker(entry),
      ),
    )
  )
    return true;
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

const SERVER = "open-artifacts";
const MEMORY = "open-artifacts-memory";
const BUS = "oa_bus";
type Entry = Record<string, unknown>;

function freeName(
  servers: Entry,
  key: string,
  origin: string,
  reserved?: string,
) {
  const taken = (name: string) =>
    name === reserved || Object.hasOwn(servers, name);
  if (!taken(key)) return key;
  const base = `${key}-${instanceSlug(origin)}`;
  let name = base;
  for (let i = 2; taken(name); i++) name = `${base}-${i}`;
  return name;
}

// Only Desktop's exact origin-pinned launch is ours. A CLI install, a
// hand-edited command, a remote Memory URL or a sibling keeps its own key.
function ownedMemory(
  id: ConnectorId,
  entry: Entry,
  origin: string,
  opts: DetectConnectorsOptions,
) {
  const env = normalized(entry).env as Entry | undefined;
  const profile = env?.OA_DESKTOP_MEMORY;
  const instance = env?.OA_DESKTOP_MEMORY_INSTANCE;
  if (typeof profile !== "string" || !/^[a-f0-9]{64}$/.test(profile))
    return false;
  if (
    instance !== undefined &&
    (typeof instance !== "string" || !/^[a-z0-9-]{1,32}$/.test(instance))
  )
    return false;
  const launch = desktopMemoryEntry(
    join(opts.env.homeDir, ".oa-bus"),
    origin,
    profile,
    opts.platform,
    instance,
  );
  return deepEqualJson(entry, bundledProxy(id, launch));
}
// A CLI-installed oa_bus is shared by all workspaces. Leave it and its
// hook ownership alone. Never execute it to test the workspace proxy.
function cliAdapter(
  id: ConnectorId,
  value: unknown,
  opts: DetectConnectorsOptions,
) {
  if (!value || typeof value !== "object") return false;
  const entry = normalized(value as Entry);
  const { args, command, env } = entry;
  if (
    !Array.isArray(args) ||
    typeof command !== "string" ||
    entry.disabled === true ||
    entry.enabled === false ||
    args.at(-2) !== "mcp" ||
    args.at(-1) !== (id === "claude-code" ? "claude" : id)
  )
    return false;
  const path = (opts.platform ?? process.platform) === "win32" ? win32 : posix;
  const home = path.join(opts.env.homeDir, ".oa-bus");
  if (
    env &&
    (typeof env !== "object" ||
      ("OA_BUS_HOME" in env && env.OA_BUS_HOME !== home))
  )
    return false;
  return (
    (args.length === 2 &&
      /^oa-bus(?:\.exe|\.cmd)?$/i.test(path.basename(command))) ||
    (args.length === 3 &&
      command ===
        path.join(home, "bin", path === win32 ? "node.exe" : "node") &&
      args[0] === path.join(home, "bin", "dist", "index.js"))
  );
}

function workspaceEntries(
  id: ConnectorId,
  servers: Entry,
  opts: DetectConnectorsOptions,
) {
  const origin = new URL(opts.mcpUrl).origin;
  const matches: {
    name: string;
    marker?: string;
    managed: boolean;
    exact: boolean;
  }[] = [];
  const memory: string[] = [];
  let sibling: string | undefined;
  for (const [name, value] of Object.entries(servers)) {
    if (
      name === BUS ||
      !value ||
      typeof value !== "object" ||
      Array.isArray(value)
    )
      continue;
    const entry = value as Entry;
    if (ownedMemory(id, entry, origin, opts)) {
      memory.push(name);
      continue;
    }
    const marker = setupMarker(entry);
    const managed = isDesktopProxy(id, entry, opts);
    const proxy = managed
      ? (normalized(entry).args as string[])[4]
      : proxyTarget(entry, opts);
    const raw =
      proxy === "primary"
        ? opts.primaryOrigin
        : (proxy ?? entry.serverUrl ?? entry.url);
    if (typeof raw !== "string") continue;
    const url = URL.parse(raw);
    if (
      !url ||
      !["http:", "https:"].includes(url.protocol) ||
      url.username ||
      url.password
    )
      continue;
    if (!proxy) {
      // Only a bare workspace MCP endpoint or one of our old setup links.
      // Never replace a custom command, credentials, or an arbitrary URL.
      if (
        entry.command !== undefined ||
        url.pathname !== "/mcp" ||
        url.hash ||
        (url.search && (!marker || url.search !== `?oa_setup=${marker}`)) ||
        (entry.url !== undefined && entry.url !== raw) ||
        Object.keys(entry).some((k) => /headers|token|auth|secret/i.test(k))
      )
        continue;
    }
    if (url.origin !== origin) {
      if (proxy || marker || name === SERVER || name.startsWith(`${SERVER}-`))
        sibling ??= url.host;
      continue;
    }
    const exact =
      !!opts.desktopEntry &&
      deepEqualJson(
        entry,
        withAttempt(bundledProxy(id, opts.desktopEntry), marker),
      );
    matches.push({ name, marker, managed, exact });
  }
  const current =
    matches.find((m) => m.exact) ??
    matches.find((m) => m.managed) ??
    matches[0];
  // Verify the pair across asynchronous enrollment, consent and both probes.
  const keys = current ? [current.name, ...memory] : memory;
  if (current && id === "opencode") keys.push(BUS);
  const stamp = keys.length
    ? createHash("sha256")
        .update(JSON.stringify(keys.map((key) => [key, servers[key]])))
        .digest("hex")
    : undefined;
  const name = current?.name ?? freeName(servers, SERVER, origin);
  return {
    current,
    matches,
    sibling,
    name,
    stamp,
    memory,
    memoryName: memory[0] ?? freeName(servers, MEMORY, origin, name),
  };
}

export interface DetectedConnector {
  readonly workspaceHost?: string;
  readonly id: ConnectorId;
  readonly displayName: string;
  readonly category: ConnectorCategory;
  readonly detected: boolean;
  readonly attempt?: string;
  readonly desktopManaged?: true;
  /** Main-only. Checked against the actual entry after enrollment. */
  readonly stamp?: string;
  readonly sharedAdapter?: boolean;
  readonly exact?: boolean;
  readonly error?: string;
  readonly configured?: boolean;
  readonly localVerified?: boolean;
  readonly memoryFailed?: boolean;
  readonly canRestart?: boolean;
  readonly services?: ServiceChecks;
  readonly proof?: { artifactId?: string; delivered: boolean };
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
  openCodeBin?: string;
  openCodePlugin?: OpenCodePlugin;
  mcpUrl: string;
  // The bundled stdio proxy pinned to this instance.
  desktopEntry?: Record<string, unknown>;
  harnessEntry?: (id: ConnectorId) => Entry | undefined;
  primaryOrigin?: string;
  applicationsDir?: string;
  installedAppPaths?: ReadonlySet<string>;
}

type HandshakeResult = ({ ok: true } | { ok: false; error: string }) & {
  services?: ServiceChecks;
};

export interface ConnectConnectorOptions {
  desktopEntry?: Record<string, unknown>;
  platform?: NodeJS.Platform;
  env: ConnectorPathEnv;
  serverName?: string;
  /** Generated stdio launch. Local setup cannot silently downgrade to a URL. */
  entry: Record<string, unknown>;
  /** null removes Desktop's Memory companion when the capability is off. */
  memoryEntry?: Entry | null;
  /** Initial setup must never replace a config added during registration. */
  onlyIfAbsent?: boolean;
  workspace?: DetectConnectorsOptions;
  expectedStamp?: string;
  repair?: { digest: string; onBackup: (path: string) => void };
  verifyHandshake?: (
    id: ConnectorId,
    configPath: string | null,
  ) => Promise<HandshakeResult>;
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
      memoryFailed?: boolean;
      services?: ServiceChecks;
    }
  | {
      ok: false;
      id: ConnectorId;
      status: "failed" | "remote_only";
      configPath: string | null;
      error: string;
      manualSnippet: string;
      services?: ServiceChecks;
      /** Setup failure before the verifier could return per-service results. */
      failureStage?: ConnectorFailureStage;
    };

function configFor(
  id: ConnectorId,
  platform: NodeJS.Platform,
  env: ConnectorPathEnv,
) {
  const file = resolveConnectorConfigPath(id, platform, env);
  if (id !== "opencode" || !file) return file;
  try {
    checkParents(file, env);
    if (
      !lstatSync(file, { throwIfNoEntry: false }) &&
      lstatSync(`${file}c`, { throwIfNoEntry: false })
    )
      return `${file}c`;
  } catch {
    /* The caller checks the path again before use. */
  }
  return file;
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
  limit = MAX_CONFIG_READ_BYTES,
) {
  checkParents(path, env);
  if (Buffer.byteLength(nextRaw) > limit)
    throw new CorruptConfigError("Config too large");
  if (expectedRaw !== null && (lstatSync(path).mode & 0o222) === 0)
    throw new Error("Read-only");
  writeConnectorConfigAtomic(path, nextRaw, {
    expectedRaw,
    onBackupVerified,
    backupSuffix: ".oa-backup.orig",
  });
}

function readRegularConfigNoFollow(
  configPath: string,
  limit = MAX_CONFIG_READ_BYTES,
): string | null {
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
    if (st.size > limit) {
      throw new CorruptConfigError(
        `Connector config exceeds ${limit} bytes: ${configPath}`,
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

export function adapterFiles(env: ConnectorPathEnv, active: () => boolean) {
  // Only the standalone plugin bundle can exceed the 1 MiB settings limit.
  const limit = (path: string) =>
    path.endsWith(".js") ? MAX_PLUGIN_BYTES : MAX_CONFIG_READ_BYTES;
  const read = (path: string) => {
    if (!active()) throw new Error("Workspace changed.");
    checkParents(path, env);
    return readRegularConfigNoFollow(path, limit(path));
  };
  return {
    read,
    check: (path: string) => {
      read(path);
    },
    backup: (path: string) => {
      const before = read(path);
      if (before === null) return;
      if ((lstatSync(path).mode & 0o222) === 0)
        throw new Error("Check write access to this app’s settings.");
      backupConnectorConfig(path, before);
    },
    edit: (path: string, update: (raw: string) => string) => {
      const before = read(path);
      const next = update(before ?? "");
      if (next !== (before ?? ""))
        commitConfig(path, env, before, next, undefined, limit(path));
    },
  };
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
  if (def.configFormat === "json-opencode")
    return editServer(def, null, serverName, entry);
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
  const entry = desktopEntry ? bundledProxy(id, desktopEntry) : undefined;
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
  const windows = platform === "win32";
  const pathJoin = windows ? win32.join : join;
  const probes = {
    windows,
    join: pathJoin,
    home: opts.env.homeDir,
    path: opts.env.path ?? (appSet ? undefined : process.env.PATH),
    local:
      opts.env.localAppData ??
      (appSet ? undefined : process.env.LOCALAPPDATA) ??
      pathJoin(opts.env.homeDir, "AppData", "Local"),
    exists: (file: string) => (appSet ? appSet.has(file) : existsSync(file)),
    entries: (dir: string) => {
      if (appSet)
        return [...appSet]
          .filter((p) => win32.dirname(p) === dir)
          .map((p) => win32.basename(p));
      try {
        return readdirSync(dir);
      } catch {
        return [];
      }
    },
  };

  return CONNECTOR_REGISTRY.map((def) => {
    const configPath = configFor(def.id, platform, opts.env);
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
    const installed =
      installedConnector(def.id, probes) ||
      (def.id === "opencode" && !!opts.openCodeBin) ||
      [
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
    let stamp: string | undefined;
    let exact: boolean | undefined;
    let sharedAdapter = false;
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
          const servers = parseServers(def, raw);
          damaged = false;
          status = "installed";
          sharedAdapter = cliAdapter(def.id, servers[BUS], opts);
          const scan = workspaceEntries(def.id, servers, opts);
          const { current, sibling } = scan;
          workspaceHost = sibling;
          stamp = scan.stamp;
          if (current) {
            attempt = current.marker;
            desktopManaged = current.managed;
            const harness = opts.harnessEntry?.(def.id);
            // Before the first probe we can still recognize a Desktop-owned
            // v1 entry for disconnect and keep its existing setup receipt.
            const inProcess =
              def.id === "opencode" &&
              (opts.openCodePlugin === "v1" ||
                (!opts.openCodePlugin && !Object.hasOwn(servers, BUS)));
            exact =
              current.exact &&
              (inProcess
                ? !Object.hasOwn(servers, BUS)
                : !harness ||
                  sharedAdapter ||
                  deepEqualJson(servers[BUS], harness));
            status = "settings_added";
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
      ...(stamp ? { stamp, exact } : {}),
      ...(sharedAdapter ? { sharedAdapter } : {}),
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
  const configPath = configFor(id, opts.platform ?? process.platform, opts.env);
  try {
    if (!configPath) throw new Error("Unsupported connector");
    checkParents(configPath, opts.env);
    const raw = readRegularConfigNoFollow(configPath);
    let next = raw;
    if (raw !== null) {
      const servers = parseServers(def, raw);
      if (workspace) {
        const { matches, sibling, memory } = workspaceEntries(
          id,
          servers,
          workspace,
        );
        if (!matches.length && !memory.length)
          throw new Error("Config changed");
        for (const match of matches) next = editServer(def, next, match.name);
        for (const key of memory) next = editServer(def, next, key);
        const harness = workspace.harnessEntry?.(id);
        if (
          matches.length &&
          harness &&
          !sibling &&
          deepEqualJson(servers[BUS], harness)
        )
          next = editServer(def, next, BUS);
      } else if (Object.hasOwn(servers, SERVER))
        next = editServer(def, raw, SERVER);
    }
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

/** Merge and read back the exact launch entry before any process starts. */
export async function connectConnector(
  id: ConnectorId,
  opts: ConnectConnectorOptions,
): Promise<ConnectConnectorResult> {
  const platform = opts.platform ?? process.platform;
  let serverName = opts.serverName ?? "open-artifacts";
  const def = findConnectorDef(id);
  const configPath = configFor(id, platform, opts.env);
  const entry = opts.entry;
  if (
    def.configFormat !== "remote-mcp" &&
    (typeof normalized(entry).command !== "string" ||
      entry.url !== undefined ||
      entry.serverUrl !== undefined)
  ) {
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

  const plugin = id === "opencode" ? opts.workspace?.openCodePlugin : undefined;
  const harness = opts.workspace?.harnessEntry?.(id);
  let busEntry: Entry | undefined = plugin === "v1" ? undefined : harness;
  let memoryName: string | undefined;
  let removeMemory: string[] = [];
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
    const servers = source === null ? {} : parseServers(def, source);
    // Both files load. An oa_bus in the other file can still mask the v1
    // tools, even if the primary file passes the read-back below.
    if (plugin === "v1" && configPath.endsWith(".json")) {
      const overlay = readRegularConfigNoFollow(`${configPath}c`);
      if (overlay !== null && Object.hasOwn(parseServers(def, overlay), BUS))
        throw new Error("Bus collision");
    }
    if (opts.workspace) {
      const scan = workspaceEntries(id, servers, opts.workspace);
      if (scan.stamp !== opts.expectedStamp) throw new Error("Config changed");
      serverName = scan.name;
      if (opts.memoryEntry !== undefined) {
        if (opts.memoryEntry) {
          if (
            !ownedMemory(
              id,
              opts.memoryEntry,
              new URL(opts.workspace.mcpUrl).origin,
              opts.workspace,
            )
          )
            throw new Error("Invalid Memory proxy");
          memoryName = scan.memoryName;
        }
        removeMemory = scan.memory.filter((key) => key !== memoryName);
      }
    } else {
      const current = servers[serverName] as Entry | undefined;
      if (opts.onlyIfAbsent && current !== undefined)
        throw new Error("Config changed");
      if (
        current?.command !== undefined &&
        !deepEqualJson(current, entry) &&
        !isDesktopProxy(id, current, opts)
      )
        throw new Error("Existing command");
    }
    let nextRaw = editServer(def, source, serverName, entry, plugin);
    for (const key of removeMemory) nextRaw = editServer(def, nextRaw, key);
    if (memoryName && opts.memoryEntry)
      nextRaw = editServer(def, nextRaw, memoryName, opts.memoryEntry, plugin);
    if (plugin === "v1" && Object.hasOwn(servers, BUS)) {
      // A v2 stdio server masks the v1 plugin's oa_bus_* tools. Only
      // retire the exact launcher Desktop wrote for this profile.
      if (!harness || !deepEqualJson(servers[BUS], harness))
        throw new Error("Bus collision");
      nextRaw = editServer(def, nextRaw, BUS);
    } else if (
      busEntry &&
      opts.workspace &&
      cliAdapter(id, servers[BUS], opts.workspace)
    )
      busEntry = servers[BUS] as Entry;
    else if (busEntry) {
      if (Object.hasOwn(servers, BUS) && !deepEqualJson(servers[BUS], busEntry))
        throw new Error("Bus collision");
      nextRaw = editServer(def, nextRaw, BUS, busEntry);
    }
    changed = source !== nextRaw;
    if (changed || existingRaw === null) {
      commitConfig(
        configPath,
        opts.env,
        existingRaw,
        nextRaw,
        opts.repair?.onBackup,
      );
      written = nextRaw;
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
        : err instanceof Error && err.message === "Bus collision"
          ? "The oa_bus name is in use by another command. Check this app’s MCP settings."
          : err instanceof Error && err.message === "Config changed"
            ? "The config changed. Refresh and retry."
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
    const saved = raw === null ? {} : parseServers(def, raw);
    if (
      !deepEqualJson(saved[serverName], entry) ||
      (plugin === "v1" && Object.hasOwn(saved, BUS)) ||
      (busEntry && !deepEqualJson(saved[BUS], busEntry)) ||
      (memoryName && !deepEqualJson(saved[memoryName], opts.memoryEntry)) ||
      removeMemory.some((key) => Object.hasOwn(saved, key))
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

  // Keep the entry on failure so a transient network failure can be retried.
  const verified = await opts.verifyHandshake?.(id, configPath).catch(
    (): HandshakeResult => ({
      ok: false,
      error: "Could not start the MCP helper.",
    }),
  );
  if (verified && !verified.ok)
    return {
      ok: false,
      id,
      status: "failed",
      configPath,
      error: verified.error,
      services: verified.services,
      manualSnippet: "",
    };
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
    services: verified?.services,
  };
}

export function withAttempt(entry: Record<string, unknown>, attempt?: string) {
  if (!attempt) return entry;
  if (entry.type === "local" && Array.isArray(entry.command))
    return {
      ...entry,
      environment: {
        ...(entry.environment as object),
        OA_DESKTOP_SETUP: attempt,
      },
    };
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
    const path = configFor(id, opts.platform ?? process.platform, opts.env);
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
