import {
  closeSync,
  existsSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
} from "node:fs";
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

const STATIC_MAC_APP_PATHS: Readonly<Partial<Record<ConnectorId, string>>> = {
  "claude-desktop": "/Applications/Claude.app",
  vscode: "/Applications/Visual Studio Code.app",
  cursor: "/Applications/Cursor.app",
  antigravity: "/Applications/Antigravity.app",
};

export interface DetectedConnector {
  readonly id: ConnectorId;
  readonly displayName: string;
  readonly category: ConnectorCategory;
  readonly detected: boolean;
  readonly status:
    | "connected"
    | "not_installed"
    | "update_available"
    | "remote_only";
  readonly configPath: string | null;
}

export interface DetectConnectorsOptions {
  platform?: NodeJS.Platform;
  env: ConnectorPathEnv;
  installedAppPaths?: ReadonlySet<string>;
}

export interface MergeTomlMcpOptions {
  serverName: string;
  entry: Record<string, unknown>;
}

export interface ConnectConnectorOptions {
  platform?: NodeJS.Platform;
  env: ConnectorPathEnv;
  serverName?: string;
  entry: Record<string, unknown>;
  verifyHandshake: (
    id: ConnectorId,
    configPath: string | null,
  ) => Promise<{ ok: true } | { ok: false; error: string }>;
}

export type ConnectConnectorResult =
  | {
      ok: true;
      id: ConnectorId;
      status: "connected" | "restart_needed";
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

/**
 * Merges a single `[mcp_servers.<serverName>]` table into an existing Codex `config.toml`
 * preserving all unrelated keys/tables and sibling MCP servers. Rejects corrupt TOML,
 * prototype-polluting names, and plaintext secrets.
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
  const prevSerialized =
    previousEntry !== undefined ? JSON.stringify(previousEntry) : undefined;
  const nextSerialized = JSON.stringify(opts.entry);

  section[opts.serverName] = opts.entry;
  const nextRoot: Record<string, unknown> = {
    ...root,
    mcp_servers: section,
  };
  const nextRaw = `${stringifyToml(nextRoot).trimEnd()}\n`;
  const changed = prevSerialized !== nextSerialized || existingRaw !== nextRaw;
  return { nextRaw, changed };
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
  if (!lstatRes.isFile()) {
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
    return readFileSync(fd, "utf8");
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

    const configExists = configPath !== null && existsSync(configPath);
    const macAppPath =
      platform === "darwin" ? STATIC_MAC_APP_PATHS[def.id] : undefined;
    const appInstalled =
      macAppPath !== undefined &&
      (appSet ? appSet.has(macAppPath) : existsSync(macAppPath));
    const detected = configExists || appInstalled;

    let status: DetectedConnector["status"] = "not_installed";
    if (configExists && configPath) {
      try {
        const raw = readRegularConfigNoFollow(configPath);
        if (raw?.includes("open-artifacts")) {
          status = "connected";
        }
      } catch {
        // Leave not_installed / retryable if corrupt or unreadable.
      }
    }

    return {
      id: def.id,
      displayName: def.displayName,
      category: def.category,
      detected,
      status,
      configPath,
    };
  });
}

/**
 * Performs 1-click backup-first atomic config merge for a known AI app connector and
 * verifies live connectivity via `verifyHandshake` before reporting connected status.
 */
export async function connectConnector(
  id: ConnectorId,
  opts: ConnectConnectorOptions,
): Promise<ConnectConnectorResult> {
  const platform = opts.platform ?? process.platform;
  const serverName = opts.serverName ?? "open-artifacts";
  const def = findConnectorDef(id);
  const configPath = resolveConnectorConfigPath(id, platform, opts.env);
  const manualSnippet = buildManualSnippet(def, serverName, opts.entry);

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
  if (configPath !== null) {
    try {
      const existingRaw = readRegularConfigNoFollow(configPath);
      const merged =
        def.configFormat === "toml"
          ? mergeTomlMcpConfig(existingRaw, { serverName, entry: opts.entry })
          : mergeJsonMcpConfig(existingRaw, {
              rootKey:
                def.configFormat === "json-servers" ? "servers" : "mcpServers",
              serverName,
              entry: opts.entry,
            });
      changed = merged.changed;
      if (changed || existingRaw === null) {
        writeConnectorConfigAtomic(configPath, merged.nextRaw, { platform });
      }
    } catch (err) {
      return {
        ok: false,
        id,
        status: "failed",
        configPath,
        error: err instanceof Error ? err.message : "Failed to update config",
        manualSnippet,
      };
    }
  }

  const probe = await opts.verifyHandshake(id, configPath);
  if (!probe.ok) {
    return {
      ok: false,
      id,
      status: "failed",
      configPath,
      error: probe.error,
      manualSnippet,
    };
  }

  return {
    ok: true,
    id,
    status: RESTART_REQUIRED_CONNECTORS.has(id)
      ? "restart_needed"
      : "connected",
    configPath,
    changed,
  };
}
