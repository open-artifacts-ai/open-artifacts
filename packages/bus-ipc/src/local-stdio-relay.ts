import {
  type ChildProcess,
  spawn as nodeSpawn,
  type SpawnOptions,
} from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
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
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve as pathResolve } from "node:path";
import {
  canonicalWorkspaceOrigin,
  classifyMcpToolAccess,
  isBlockedLocalStdioExecutable,
  LOCAL_STDIO_LIMITS,
  LOCAL_STDIO_REGISTRY_FILENAME,
  type LocalStdioAdvertisedConnector,
  LocalStdioConnectorIdSchema,
  type LocalStdioConnectorRecord,
  type LocalStdioErrorCode,
  LocalStdioPolicyError,
  type LocalStdioRegistryFile,
  LocalStdioRegistryFileSchema,
  type LocalStdioRequestFrame,
  type LocalStdioResponseFrame,
  LocalStdioSlugSchema,
  LocalStdioToolNameSchema,
  type LocalStdioWireTool,
  type LocalStdioWritePolicy,
  newId,
  normalizeExecutableBaseName,
  sanitizeLocalStdioEnv,
  toAdvertisedLocalStdioConnector,
  utf8Exceeds,
  validateLocalStdioArgs,
  validateLocalStdioCommand,
  validateLocalStdioCwd,
  validateLocalStdioEnv,
} from "@oa/bus-protocol";

const MAX_REGISTRY_FILE_BYTES = 512 * 1024;
const MCP_PROTOCOL_VERSION = "2024-11-05";
const DEFAULT_CLIENT_NAME = "open-artifacts-desktop-relay";
const DEFAULT_CLIENT_VERSION = "1.0.0";

export type LocalStdioResponsePayload = Omit<
  LocalStdioResponseFrame,
  "v" | "id" | "type" | "re"
>;

export class LocalStdioRelayError extends Error {
  readonly code: LocalStdioErrorCode;
  constructor(code: LocalStdioErrorCode, message: string) {
    super(message);
    this.name = "LocalStdioRelayError";
    this.code = code;
  }
}

export interface UpsertLocalStdioConnectorInput {
  readonly id?: string;
  readonly slug?: string;
  readonly name: string;
  readonly command: string;
  readonly args?: readonly string[];
  readonly cwd?: string;
  readonly env?: Record<string, string>;
  readonly writePolicy?: LocalStdioWritePolicy;
  readonly enabled?: boolean;
}

export interface LocalStdioStoreOptions {
  readonly platform?: NodeJS.Platform;
  readonly allowDevHttp?: boolean;
  readonly now?: () => Date;
}

function lstatOrNull(path: string) {
  try {
    return lstatSync(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

function slugifyName(name: string): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64)
    .replace(/-+$/, "");
  return base.length > 0 ? base : "local-mcp";
}

function sanitizePublicError(err: unknown, fallback: string): string {
  if (
    err instanceof LocalStdioRelayError ||
    err instanceof LocalStdioPolicyError
  ) {
    return err.message.slice(0, LOCAL_STDIO_LIMITS.maxErrorChars);
  }
  return fallback;
}

/**
 * Atomic, symlink-refused (`O_NOFOLLOW`, `0o600`) local registry for
 * user-configured stdio MCP connectors, strictly scoped per canonical workspace origin.
 */
export class LocalStdioConnectorStore {
  readonly filePath: string;
  readonly #platform: NodeJS.Platform;
  readonly #allowDevHttp: boolean;
  readonly #now: () => Date;

  constructor(busHome: string, opts: LocalStdioStoreOptions = {}) {
    if (!busHome || typeof busHome !== "string") {
      throw new LocalStdioPolicyError("invalid_config", "busHome is required");
    }
    this.filePath = join(busHome, LOCAL_STDIO_REGISTRY_FILENAME);
    this.#platform = opts.platform ?? process.platform;
    this.#allowDevHttp = opts.allowDevHttp === true;
    this.#now = opts.now ?? (() => new Date());
  }

  #canonicalOrigin(origin: string): string {
    return canonicalWorkspaceOrigin(origin, {
      allowDevHttp: this.#allowDevHttp,
    });
  }

  readAll(): LocalStdioRegistryFile {
    const st = lstatOrNull(this.filePath);
    if (!st) return { version: 1, connectors: [] };
    if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1) {
      throw new LocalStdioPolicyError(
        "invalid_config",
        "Refusing to read local stdio registry through symlink or unsafe file",
      );
    }
    if (st.size > MAX_REGISTRY_FILE_BYTES) {
      throw new LocalStdioPolicyError(
        "invalid_config",
        "Local stdio connector registry exceeds maximum size",
      );
    }
    const oNoFollow = fsConstants.O_NOFOLLOW ?? 0;
    let fd: number | undefined;
    try {
      fd = openSync(this.filePath, fsConstants.O_RDONLY | oNoFollow);
      const fdStat = fstatSync(fd);
      if (
        !fdStat.isFile() ||
        fdStat.nlink !== 1 ||
        fdStat.size > MAX_REGISTRY_FILE_BYTES
      ) {
        throw new LocalStdioPolicyError(
          "invalid_config",
          "Refusing to read unsafe local stdio connector registry",
        );
      }
      if (this.#platform !== "win32") {
        if (
          typeof process.getuid === "function" &&
          fdStat.uid !== process.getuid()
        ) {
          throw new LocalStdioPolicyError(
            "invalid_config",
            "Refusing to read local stdio registry owned by another user",
          );
        }
        if ((fdStat.mode & 0o077) !== 0) {
          throw new LocalStdioPolicyError(
            "invalid_config",
            "Refusing to read group- or world-accessible local stdio registry",
          );
        }
      }
      const raw = readFileSync(fd, "utf8");
      if (!raw.trim()) return { version: 1, connectors: [] };
      const parsedJson: unknown = JSON.parse(raw);
      const parsed = LocalStdioRegistryFileSchema.safeParse(parsedJson);
      if (!parsed.success) {
        throw new LocalStdioPolicyError(
          "invalid_config",
          "Local stdio connector registry is corrupt",
        );
      }
      return parsed.data;
    } catch (err) {
      if (err instanceof LocalStdioPolicyError) throw err;
      throw new LocalStdioPolicyError(
        "invalid_config",
        "Failed to parse local stdio connector registry",
      );
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }

  #writeAll(data: LocalStdioRegistryFile): void {
    const parent = dirname(this.filePath);
    mkdirSync(parent, {
      recursive: true,
      ...(this.#platform !== "win32" ? { mode: 0o700 } : {}),
    });
    const parentStat = lstatSync(parent);
    if (!parentStat.isDirectory() || parentStat.isSymbolicLink()) {
      throw new LocalStdioPolicyError(
        "invalid_config",
        "Refusing to write local stdio registry into unsafe directory",
      );
    }
    const existing = lstatOrNull(this.filePath);
    if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
      throw new LocalStdioPolicyError(
        "invalid_config",
        "Refusing to overwrite symlink or directory at local stdio registry path",
      );
    }
    const serialized = `${JSON.stringify(data, null, 2)}\n`;
    if (Buffer.byteLength(serialized, "utf8") > MAX_REGISTRY_FILE_BYTES) {
      throw new LocalStdioPolicyError(
        "invalid_config",
        "Local stdio connector registry exceeds maximum size",
      );
    }
    const oNoFollow = fsConstants.O_NOFOLLOW ?? 0;
    const tmpPath = `${this.filePath}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
    let fd: number | undefined;
    try {
      fd = openSync(
        tmpPath,
        fsConstants.O_WRONLY |
          fsConstants.O_CREAT |
          fsConstants.O_EXCL |
          oNoFollow,
        this.#platform !== "win32" ? 0o600 : 0o666,
      );
      writeFileSync(fd, serialized, "utf8");
      fsyncSync(fd);
      if (this.#platform !== "win32") fchmodSync(fd, 0o600);
      closeSync(fd);
      fd = undefined;
      renameSync(tmpPath, this.filePath);
    } catch (err) {
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch {
          // Preserve original error.
        }
      }
      try {
        unlinkSync(tmpPath);
      } catch {
        // Preserve original error.
      }
      throw err;
    }
  }

  listForInstance(instanceOrigin: string): LocalStdioConnectorRecord[] {
    const origin = this.#canonicalOrigin(instanceOrigin);
    return this.readAll().connectors.filter((c) => {
      try {
        return this.#canonicalOrigin(c.instanceOrigin) === origin;
      } catch {
        return false;
      }
    });
  }

  getForInstance(
    instanceOrigin: string,
    connectorId: string,
  ): LocalStdioConnectorRecord | null {
    return (
      this.listForInstance(instanceOrigin).find((c) => c.id === connectorId) ??
      null
    );
  }

  upsertForInstance(
    instanceOrigin: string,
    input: UpsertLocalStdioConnectorInput,
  ): LocalStdioConnectorRecord {
    const origin = this.#canonicalOrigin(instanceOrigin);
    const { command } = validateLocalStdioCommand(
      input.command,
      this.#platform,
    );
    const args = validateLocalStdioArgs(
      command,
      input.args ?? [],
      this.#platform,
    );
    const cwd = validateLocalStdioCwd(input.cwd, this.#platform);
    const env =
      input.env !== undefined ? validateLocalStdioEnv(input.env) : undefined;
    const name = input.name.trim();
    if (!name || name.length > 80 || /[\r\n]/.test(name)) {
      throw new LocalStdioPolicyError(
        "invalid_config",
        "Connector name must be 1..80 characters on a single line",
      );
    }
    if (
      input.id !== undefined &&
      !LocalStdioConnectorIdSchema.safeParse(input.id).success
    ) {
      throw new LocalStdioPolicyError(
        "invalid_config",
        "Connector id must match /^[A-Za-z0-9_-]{1,64}$/",
      );
    }
    const slug = (input.slug?.trim() || slugifyName(name)).toLowerCase();
    if (!LocalStdioSlugSchema.safeParse(slug).success) {
      throw new LocalStdioPolicyError(
        "invalid_config",
        "Connector slug must be lowercase alphanumeric with hyphens",
      );
    }

    const current = this.readAll();
    const existingIdx = input.id
      ? current.connectors.findIndex(
          (c) =>
            c.id === input.id &&
            (() => {
              try {
                return this.#canonicalOrigin(c.instanceOrigin) === origin;
              } catch {
                return false;
              }
            })(),
        )
      : -1;

    // Cross-workspace ID hijacking guard: if an id belongs to another workspace, refuse.
    if (
      input.id &&
      existingIdx === -1 &&
      current.connectors.some((c) => c.id === input.id)
    ) {
      throw new LocalStdioPolicyError(
        "invalid_config",
        "Connector id already belongs to another workspace",
      );
    }

    const sameWorkspace = current.connectors.filter((c, i) => {
      if (i === existingIdx) return false;
      try {
        return this.#canonicalOrigin(c.instanceOrigin) === origin;
      } catch {
        return false;
      }
    });
    if (sameWorkspace.some((c) => c.slug === slug)) {
      throw new LocalStdioPolicyError(
        "invalid_config",
        `A local stdio connector with slug "${slug}" already exists for this workspace`,
      );
    }
    if (
      existingIdx === -1 &&
      sameWorkspace.length >= LOCAL_STDIO_LIMITS.maxConnectorsPerWorkspace
    ) {
      throw new LocalStdioPolicyError(
        "invalid_config",
        `Workspace connector limit reached (${LOCAL_STDIO_LIMITS.maxConnectorsPerWorkspace})`,
      );
    }
    if (
      existingIdx === -1 &&
      current.connectors.length >= LOCAL_STDIO_LIMITS.maxConnectorsTotal
    ) {
      throw new LocalStdioPolicyError(
        "invalid_config",
        `Total local stdio connector limit reached (${LOCAL_STDIO_LIMITS.maxConnectorsTotal})`,
      );
    }

    const iso = this.#now().toISOString();
    const prev = existingIdx >= 0 ? current.connectors[existingIdx] : undefined;
    const nextRecord: LocalStdioConnectorRecord = {
      id: prev?.id ?? input.id ?? newId(),
      slug,
      name,
      instanceOrigin: origin,
      command,
      args,
      ...(cwd !== undefined ? { cwd } : {}),
      ...(env && Object.keys(env).length > 0 ? { env } : {}),
      writePolicy: input.writePolicy ?? prev?.writePolicy ?? "ask_to_write",
      enabled: input.enabled ?? prev?.enabled ?? true,
      createdAt: prev?.createdAt ?? iso,
      updatedAt: iso,
    };

    const nextConnectors = [...current.connectors];
    if (existingIdx >= 0) nextConnectors[existingIdx] = nextRecord;
    else nextConnectors.push(nextRecord);
    this.#writeAll({ version: 1, connectors: nextConnectors });
    return nextRecord;
  }

  removeForInstance(instanceOrigin: string, connectorId: string): boolean {
    const origin = this.#canonicalOrigin(instanceOrigin);
    const current = this.readAll();
    const next = current.connectors.filter((c) => {
      if (c.id !== connectorId) return true;
      try {
        return this.#canonicalOrigin(c.instanceOrigin) !== origin;
      } catch {
        return true;
      }
    });
    if (next.length === current.connectors.length) return false;
    this.#writeAll({ version: 1, connectors: next });
    return true;
  }

  removeAllForInstance(instanceOrigin: string): number {
    const origin = this.#canonicalOrigin(instanceOrigin);
    const current = this.readAll();
    const next = current.connectors.filter((c) => {
      try {
        return this.#canonicalOrigin(c.instanceOrigin) !== origin;
      } catch {
        return true;
      }
    });
    const removed = current.connectors.length - next.length;
    if (removed > 0) this.#writeAll({ version: 1, connectors: next });
    return removed;
  }
}

/**
 * Resolves a bare executable name against the sanitized `PATH` (without invoking
 * any shell), returning the first existing file candidate.
 */
function resolveBareOnPath(
  command: string,
  env: Record<string, string>,
  platform: NodeJS.Platform,
): string | null {
  const pathKey =
    platform === "win32"
      ? Object.keys(env).find((k) => k.toLowerCase() === "path")
      : "PATH";
  const pathValue = pathKey ? env[pathKey] : undefined;
  if (!pathValue) return null;

  const sep = platform === "win32" ? ";" : ":";
  const dirs = pathValue.split(sep).filter((d) => d.length > 0);
  const candidates =
    platform === "win32" && !command.toLowerCase().endsWith(".exe")
      ? [command, `${command}.exe`]
      : [command];

  for (const dir of dirs) {
    for (const name of candidates) {
      const full = join(dir, name);
      const st = lstatOrNull(full);
      if (st && (st.isFile() || st.isSymbolicLink())) {
        return full;
      }
    }
  }
  return null;
}

/**
 * Resolves and verifies the executable path (both absolute AND bare PATH-resolved)
 * and optional cwd on disk before spawn:
 * - Resolves symlinks via `realpathSync.native`, verifies regular file, and
 *   re-runs `validateLocalStdioCommand` + `validateLocalStdioArgs` against the
 *   RESOLVED realpath basename (blocking symlink-to-shell and symlink-to-runtime
 *   flag bypasses).
 * - Verifies `realpath(cwd) === resolvedCwd` (blocking ancestor symlinks).
 * - Returns the verified `realExec` path so `spawn` executes it directly.
 */
export function verifyLocalStdioPathsOnDisk(
  command: string,
  isAbsolute: boolean,
  cwd: string | undefined,
  realpathFn: (p: string) => string = realpathSync.native,
  opts: {
    readonly args?: readonly string[];
    readonly env?: Record<string, string>;
    readonly platform?: NodeJS.Platform;
  } = {},
): { execPath: string; cwd?: string } {
  const platform = opts.platform ?? process.platform;
  const candidate = isAbsolute
    ? command
    : resolveBareOnPath(command, opts.env ?? {}, platform);
  if (!candidate) {
    throw new LocalStdioRelayError(
      "spawn_failed",
      "Configured executable was not found on PATH",
    );
  }

  let realExec: string;
  try {
    realExec = realpathFn(candidate);
  } catch {
    throw new LocalStdioRelayError(
      "spawn_failed",
      "Configured executable does not exist",
    );
  }
  const realBase = normalizeExecutableBaseName(realExec);
  if (isBlockedLocalStdioExecutable(realBase)) {
    throw new LocalStdioRelayError(
      "invalid_command",
      "Configured executable resolves to a blocked shell or system wrapper",
    );
  }
  try {
    validateLocalStdioCommand(realExec, platform);
    if (opts.args) validateLocalStdioArgs(realExec, opts.args, platform);
  } catch (err) {
    throw new LocalStdioRelayError(
      "invalid_command",
      sanitizePublicError(
        err,
        "Resolved executable failed local stdio command policy",
      ),
    );
  }
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(realExec);
  } catch {
    throw new LocalStdioRelayError(
      "spawn_failed",
      "Configured executable could not be inspected",
    );
  }
  if (!st.isFile()) {
    throw new LocalStdioRelayError(
      "invalid_command",
      "Configured executable must be a regular file",
    );
  }

  let verifiedCwd: string | undefined;
  if (cwd !== undefined) {
    const resolvedCwd = pathResolve(cwd);
    const cwdStat = lstatOrNull(resolvedCwd);
    if (!cwdStat || cwdStat.isSymbolicLink() || !cwdStat.isDirectory()) {
      throw new LocalStdioRelayError(
        "invalid_command",
        "Configured working directory must be an existing non-symlink directory",
      );
    }
    let realCwd: string;
    try {
      realCwd = realpathFn(resolvedCwd);
    } catch {
      throw new LocalStdioRelayError(
        "invalid_command",
        "Configured working directory could not be resolved",
      );
    }
    if (realCwd !== resolvedCwd) {
      throw new LocalStdioRelayError(
        "invalid_command",
        "Configured working directory must not traverse symlinks",
      );
    }
    verifiedCwd = realCwd;
  }

  return { execPath: realExec, ...(verifiedCwd ? { cwd: verifiedCwd } : {}) };
}

/**
 * Strictly bounded newline-delimited UTF-8 JSON-RPC 2.0 framer for stdio stdout.
 * Refuses any line exceeding `maxLineBytes` before accumulating unbounded memory.
 */
export class JsonRpcLineFramer {
  #chunks: Buffer[] = [];
  #bufferedBytes = 0;
  readonly #maxLineBytes: number;

  constructor(maxLineBytes: number = LOCAL_STDIO_LIMITS.maxStdioLineBytes) {
    this.#maxLineBytes = maxLineBytes;
  }

  push(chunk: Buffer): { lines: string[]; overflow: boolean } {
    const lines: string[] = [];
    let offset = 0;

    while (offset < chunk.length) {
      const nl = chunk.indexOf(0x0a, offset);
      if (nl === -1) {
        const tail = chunk.subarray(offset);
        if (this.#bufferedBytes + tail.length > this.#maxLineBytes) {
          this.reset();
          return { lines, overflow: true };
        }
        // Copy tail so we do not retain a full underlying stdout Buffer slab.
        this.#chunks.push(Buffer.from(tail));
        this.#bufferedBytes += tail.length;
        break;
      }

      const part = chunk.subarray(offset, nl);
      const lineBytes = this.#bufferedBytes + part.length;
      if (lineBytes > this.#maxLineBytes) {
        this.reset();
        return { lines, overflow: true };
      }

      const combined =
        this.#chunks.length === 0
          ? part
          : Buffer.concat([...this.#chunks, part], lineBytes);
      this.#chunks = [];
      this.#bufferedBytes = 0;

      const trimmed =
        combined.length > 0 && combined[combined.length - 1] === 0x0d
          ? combined.subarray(0, combined.length - 1)
          : combined;
      if (trimmed.length > 0) {
        lines.push(trimmed.toString("utf8"));
      }
      offset = nl + 1;
    }

    return { lines, overflow: false };
  }

  reset(): void {
    this.#chunks = [];
    this.#bufferedBytes = 0;
  }
}

export type SpawnLocalStdioFn = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => ChildProcess;

export interface LocalStdioProcessOptions {
  readonly spawn?: SpawnLocalStdioFn;
  readonly parentEnv?: Record<string, string | undefined>;
  readonly platform?: NodeJS.Platform;
  readonly verifyPathsOnDisk?: boolean;
  readonly realpath?: (p: string) => string;
  readonly maxLineBytes?: number;
  readonly maxStderrBytes?: number;
  readonly killGraceMs?: number;
  readonly clientName?: string;
  readonly clientVersion?: string;
  readonly setTimeoutFn?: typeof setTimeout;
  readonly clearTimeoutFn?: typeof clearTimeout;
  readonly onExit?: () => void;
}

type PendingRpc = {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

/**
 * Supervises a single sandboxed local stdio MCP child process with bounded
 * JSON-RPC 2.0 framing, MCP initialization handshake, per-call timeouts,
 * bounded in-flight concurrency, and deterministic SIGTERM -> SIGKILL teardown.
 */
export class LocalStdioMcpProcess {
  readonly #child: ChildProcess;
  readonly #framer: JsonRpcLineFramer;
  readonly #pending = new Map<number, PendingRpc>();
  readonly #maxStderrBytes: number;
  readonly #killGraceMs: number;
  readonly #detachedGroup: boolean;
  readonly #setTimeout: typeof setTimeout;
  readonly #clearTimeout: typeof clearTimeout;
  readonly #onExit?: () => void;

  #nextId = 1;
  #stderrBytes = 0;
  #stderrChunks: string[] = [];
  #closed = false;
  #exited = false;
  #closingPromise?: Promise<void>;
  #initialized = false;
  #initPromise?: Promise<void>;

  constructor(
    record: LocalStdioConnectorRecord,
    opts: LocalStdioProcessOptions = {},
  ) {
    const platform = opts.platform ?? process.platform;
    const { command, isAbsolute } = validateLocalStdioCommand(
      record.command,
      platform,
    );
    const args = validateLocalStdioArgs(command, record.args, platform);
    const cwd = validateLocalStdioCwd(record.cwd, platform);
    const env = sanitizeLocalStdioEnv(
      opts.parentEnv ?? process.env,
      record.env,
      platform,
    );
    let execCommand = command;
    let execCwd = cwd;
    if (opts.verifyPathsOnDisk !== false) {
      const verified = verifyLocalStdioPathsOnDisk(
        command,
        isAbsolute,
        cwd,
        opts.realpath,
        { args, env, platform },
      );
      execCommand = verified.execPath;
      execCwd = verified.cwd;
    }

    this.#framer = new JsonRpcLineFramer(
      opts.maxLineBytes ?? LOCAL_STDIO_LIMITS.maxStdioLineBytes,
    );
    this.#maxStderrBytes =
      opts.maxStderrBytes ?? LOCAL_STDIO_LIMITS.maxStderrBytes;
    this.#killGraceMs =
      opts.killGraceMs ?? LOCAL_STDIO_LIMITS.defaultKillGraceMs;
    this.#detachedGroup = platform !== "win32" && !opts.spawn;
    this.#setTimeout = opts.setTimeoutFn ?? setTimeout;
    this.#clearTimeout = opts.clearTimeoutFn ?? clearTimeout;
    this.#onExit = opts.onExit;

    const spawnImpl = opts.spawn ?? nodeSpawn;
    try {
      this.#child = spawnImpl(execCommand, args, {
        cwd: execCwd,
        env,
        shell: false,
        detached: this.#detachedGroup,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch {
      throw new LocalStdioRelayError(
        "spawn_failed",
        "Could not start local stdio MCP server",
      );
    }

    if (!this.#child.stdin || !this.#child.stdout) {
      void this.close();
      throw new LocalStdioRelayError(
        "spawn_failed",
        "Local stdio MCP server did not expose stdio pipes",
      );
    }

    this.#child.stdout.on("data", (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
      const { lines, overflow } = this.#framer.push(buf);
      if (overflow) {
        this.#failAll(
          new LocalStdioRelayError(
            "protocol_error",
            "Local MCP server exceeded maximum stdio frame size",
          ),
        );
        void this.close();
        return;
      }
      for (const line of lines) this.#handleLine(line);
    });

    this.#child.stderr?.on("data", (chunk: Buffer | string) => {
      if (this.#stderrBytes >= this.#maxStderrBytes) return;
      const text = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : chunk;
      const remaining = this.#maxStderrBytes - this.#stderrBytes;
      const slice = text.slice(0, remaining);
      this.#stderrChunks.push(slice);
      this.#stderrBytes += Buffer.byteLength(slice, "utf8");
    });

    this.#child.on("error", () => {
      this.#exited = true;
      this.#failAll(
        new LocalStdioRelayError(
          "spawn_failed",
          "Local stdio MCP server failed to run",
        ),
      );
      this.#closed = true;
      this.#onExit?.();
    });

    this.#child.on("exit", () => {
      this.#exited = true;
      this.#closed = true;
      this.#failAll(
        new LocalStdioRelayError(
          "protocol_error",
          "Local stdio MCP server exited unexpectedly",
        ),
      );
      this.#onExit?.();
    });

    // Prevent unhandled 'error' events on broken stdin pipes.
    this.#child.stdin.on("error", () => {
      this.#failAll(
        new LocalStdioRelayError(
          "protocol_error",
          "Local stdio MCP server closed stdin",
        ),
      );
    });
  }

  get closed(): boolean {
    return this.#closed || this.#exited;
  }

  get inFlightCount(): number {
    return this.#pending.size;
  }

  get stderrPreview(): string {
    return this.#stderrChunks.join("");
  }

  #failAll(err: Error): void {
    for (const [id, entry] of this.#pending) {
      this.#clearTimeout(entry.timer);
      this.#pending.delete(id);
      entry.reject(err);
    }
  }

  #handleLine(line: string): void {
    let msg: unknown;
    try {
      msg = JSON.parse(line);
    } catch {
      // Non-JSON stdout noise violates MCP stdio framing: fail closed and tear down.
      this.#failAll(
        new LocalStdioRelayError(
          "protocol_error",
          "Local MCP server emitted malformed JSON on stdout",
        ),
      );
      void this.close();
      return;
    }
    if (!msg || typeof msg !== "object" || Array.isArray(msg)) return;
    const rec = msg as {
      jsonrpc?: unknown;
      id?: unknown;
      result?: unknown;
      error?: { code?: unknown; message?: unknown };
    };
    if (rec.jsonrpc !== "2.0") return;
    if (typeof rec.id !== "number") {
      // Server-initiated notification or unknown id type; ignore safely.
      return;
    }
    const waiter = this.#pending.get(rec.id);
    if (!waiter) return;
    this.#clearTimeout(waiter.timer);
    this.#pending.delete(rec.id);
    if (rec.error && typeof rec.error === "object") {
      const msgText =
        typeof rec.error.message === "string" && rec.error.message.trim()
          ? rec.error.message.trim().slice(0, LOCAL_STDIO_LIMITS.maxErrorChars)
          : "Local MCP server returned an error";
      waiter.reject(new LocalStdioRelayError("tool_error", msgText));
      return;
    }
    waiter.resolve(rec.result);
  }

  #writeJson(payload: Record<string, unknown>): void {
    if (this.closed || !this.#child.stdin || this.#child.stdin.destroyed) {
      throw new LocalStdioRelayError(
        "protocol_error",
        "Local stdio MCP server is not running",
      );
    }
    const line = `${JSON.stringify(payload)}\n`;
    if (utf8Exceeds(line, LOCAL_STDIO_LIMITS.maxStdioLineBytes)) {
      throw new LocalStdioRelayError(
        "invalid_request",
        "Request exceeds maximum stdio frame size",
      );
    }
    this.#child.stdin.write(line, "utf8");
  }

  #request(
    method: string,
    params: Record<string, unknown> | undefined,
    timeoutMs: number,
  ): Promise<unknown> {
    if (this.closed) {
      return Promise.reject(
        new LocalStdioRelayError(
          "protocol_error",
          "Local stdio MCP server is closed",
        ),
      );
    }
    if (this.#pending.size >= LOCAL_STDIO_LIMITS.maxInFlightPerProcess) {
      return Promise.reject(
        new LocalStdioRelayError(
          "busy",
          "Local stdio MCP server has too many concurrent requests",
        ),
      );
    }
    const id = this.#nextId++;
    return new Promise<unknown>((resolve, reject) => {
      const timer = this.#setTimeout(() => {
        if (!this.#pending.has(id)) return;
        this.#pending.delete(id);
        reject(
          new LocalStdioRelayError(
            "timeout",
            `Local MCP request "${method}" timed out`,
          ),
        );
      }, timeoutMs);
      if (typeof timer === "object" && timer !== null && "unref" in timer) {
        (timer as NodeJS.Timeout).unref();
      }
      this.#pending.set(id, { resolve, reject, timer });
      try {
        this.#writeJson({
          jsonrpc: "2.0",
          id,
          method,
          ...(params !== undefined ? { params } : {}),
        });
      } catch (err) {
        this.#clearTimeout(timer);
        this.#pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async ensureInitialized(
    timeoutMs: number = LOCAL_STDIO_LIMITS.defaultTimeoutMs,
    clientName = DEFAULT_CLIENT_NAME,
    clientVersion = DEFAULT_CLIENT_VERSION,
  ): Promise<void> {
    if (this.#initialized) return;
    if (this.#initPromise) return this.#initPromise;
    this.#initPromise = (async () => {
      await this.#request(
        "initialize",
        {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: clientName, version: clientVersion },
        },
        timeoutMs,
      );
      this.#writeJson({
        jsonrpc: "2.0",
        method: "notifications/initialized",
        params: {},
      });
      this.#initialized = true;
    })().finally(() => {
      this.#initPromise = undefined;
    });
    return this.#initPromise;
  }

  async listTools(
    timeoutMs: number = LOCAL_STDIO_LIMITS.defaultTimeoutMs,
  ): Promise<LocalStdioWireTool[]> {
    await this.ensureInitialized(timeoutMs);
    const raw = (await this.#request("tools/list", {}, timeoutMs)) as {
      tools?: unknown;
    } | null;
    if (!raw || typeof raw !== "object" || !Array.isArray(raw.tools)) {
      throw new LocalStdioRelayError(
        "protocol_error",
        "Local MCP server returned invalid tools/list response",
      );
    }
    const out: LocalStdioWireTool[] = [];
    const seen = new Set<string>();
    let catalogBytes = 0;
    for (const item of raw.tools) {
      if (out.length >= LOCAL_STDIO_LIMITS.maxToolsCount) {
        throw new LocalStdioRelayError(
          "protocol_error",
          "Local MCP server exceeded maximum tool count",
        );
      }
      if (!item || typeof item !== "object") continue;
      const t = item as {
        name?: unknown;
        description?: unknown;
        inputSchema?: unknown;
        annotations?: unknown;
      };
      if (
        typeof t.name !== "string" ||
        !LocalStdioToolNameSchema.safeParse(t.name).success ||
        seen.has(t.name)
      ) {
        throw new LocalStdioRelayError(
          "protocol_error",
          "Local MCP server advertised an invalid or duplicate tool name",
        );
      }
      seen.add(t.name);
      const schemaObj =
        t.inputSchema &&
        typeof t.inputSchema === "object" &&
        !Array.isArray(t.inputSchema)
          ? t.inputSchema
          : { type: "object", properties: {} };
      const inputSchemaJson = JSON.stringify(schemaObj);
      if (utf8Exceeds(inputSchemaJson, LOCAL_STDIO_LIMITS.maxToolSchemaBytes)) {
        throw new LocalStdioRelayError(
          "protocol_error",
          `Tool "${t.name}" schema exceeds maximum size`,
        );
      }
      catalogBytes += inputSchemaJson.length + t.name.length;
      if (catalogBytes > LOCAL_STDIO_LIMITS.maxToolsCatalogBytes) {
        throw new LocalStdioRelayError(
          "protocol_error",
          "Local MCP tool catalog exceeds maximum size",
        );
      }
      out.push({
        name: t.name,
        ...(typeof t.description === "string" && t.description.length > 0
          ? { description: t.description.slice(0, 512) }
          : {}),
        access: classifyMcpToolAccess(t.annotations),
        input_schema_json: inputSchemaJson,
      });
    }
    return out;
  }

  async callTool(
    toolName: string,
    args: Record<string, unknown>,
    timeoutMs: number = LOCAL_STDIO_LIMITS.defaultTimeoutMs,
  ): Promise<string> {
    if (!LocalStdioToolNameSchema.safeParse(toolName).success) {
      throw new LocalStdioRelayError("invalid_request", "Invalid tool name");
    }
    await this.ensureInitialized(timeoutMs);
    const result = await this.#request(
      "tools/call",
      { name: toolName, arguments: args },
      timeoutMs,
    );
    const resultJson = JSON.stringify(result ?? null);
    if (utf8Exceeds(resultJson, LOCAL_STDIO_LIMITS.maxResponseResultBytes)) {
      throw new LocalStdioRelayError(
        "protocol_error",
        "Local MCP tool result exceeded maximum allowed size",
      );
    }
    return resultJson;
  }

  #signalChild(signal: NodeJS.Signals): void {
    if (
      this.#detachedGroup &&
      typeof this.#child.pid === "number" &&
      this.#child.pid > 0
    ) {
      try {
        process.kill(-this.#child.pid, signal);
        return;
      } catch {
        // Fall through to direct child kill if group is already gone.
      }
    }
    this.#child.kill(signal);
  }

  async close(): Promise<void> {
    if (this.#closingPromise) return this.#closingPromise;
    this.#closed = true;
    this.#failAll(
      new LocalStdioRelayError(
        "protocol_error",
        "Local stdio MCP server was shut down",
      ),
    );
    if (this.#exited) return;
    this.#closingPromise = new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        this.#clearTimeout(killTimer);
        resolve();
      };
      const killTimer = this.#setTimeout(() => {
        if (!this.#exited) {
          try {
            this.#signalChild("SIGKILL");
          } catch {
            // Process may already have exited.
          }
        }
        finish();
      }, this.#killGraceMs);
      if (
        typeof killTimer === "object" &&
        killTimer !== null &&
        "unref" in killTimer
      ) {
        (killTimer as NodeJS.Timeout).unref();
      }
      this.#child.once("exit", finish);
      this.#child.once("close", finish);
      try {
        this.#child.stdin?.end();
      } catch {
        // Ignore broken stdin on shutdown.
      }
      try {
        this.#signalChild("SIGTERM");
      } catch {
        finish();
      }
    });
    return this.#closingPromise;
  }
}

export interface LocalStdioRelaySupervisorOptions
  extends Omit<LocalStdioProcessOptions, "onExit"> {
  readonly allowDevHttp?: boolean;
  readonly maxConcurrentProcesses?: number;
  readonly idleTtlMs?: number;
  readonly now?: () => number;
}

type SupervisedEntry = {
  readonly key: string;
  readonly origin: string;
  readonly connectorId: string;
  readonly fingerprint: string;
  readonly proc: LocalStdioMcpProcess;
  lastUsedAt: number;
  idleTimer?: ReturnType<typeof setTimeout>;
};

function configFingerprint(record: LocalStdioConnectorRecord): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        command: record.command,
        args: record.args,
        cwd: record.cwd ?? null,
        env: record.env ?? null,
        enabled: record.enabled,
      }),
    )
    .digest("hex");
}

/**
 * Supervises per-workspace local stdio MCP processes for both `oa-bus` daemon
 * and Open Artifacts Desktop main process. Enforces single-flight startup,
 * config-change invalidation, concurrency caps with idle LRU eviction, idle TTL
 * auto-teardown, and clean shutdown on workspace removal or app exit.
 */
type StartingEntry = {
  readonly key: string;
  readonly origin: string;
  readonly connectorId: string;
  readonly promise: Promise<SupervisedEntry>;
  proc?: LocalStdioMcpProcess;
  cancelled: boolean;
};

export class LocalStdioRelaySupervisor {
  readonly store: LocalStdioConnectorStore;
  readonly #opts: LocalStdioRelaySupervisorOptions;
  readonly #maxProcs: number;
  readonly #idleTtlMs: number;
  readonly #now: () => number;
  readonly #setTimeout: typeof setTimeout;
  readonly #clearTimeout: typeof clearTimeout;
  readonly #entries = new Map<string, SupervisedEntry>();
  readonly #starting = new Map<string, StartingEntry>();

  constructor(
    store: LocalStdioConnectorStore,
    opts: LocalStdioRelaySupervisorOptions = {},
  ) {
    this.store = store;
    this.#opts = opts;
    this.#maxProcs =
      opts.maxConcurrentProcesses ?? LOCAL_STDIO_LIMITS.maxConcurrentProcesses;
    this.#idleTtlMs = opts.idleTtlMs ?? LOCAL_STDIO_LIMITS.defaultIdleTtlMs;
    this.#now = opts.now ?? (() => Date.now());
    this.#setTimeout = opts.setTimeoutFn ?? setTimeout;
    this.#clearTimeout = opts.clearTimeoutFn ?? clearTimeout;
  }

  get activeProcessCount(): number {
    return this.#entries.size;
  }

  #key(origin: string, connectorId: string): string {
    return `${origin}\0${connectorId}`;
  }

  #canonicalOrigin(origin: string): string {
    return canonicalWorkspaceOrigin(origin, {
      allowDevHttp: this.#opts.allowDevHttp === true,
    });
  }

  #touchIdle(entry: SupervisedEntry): void {
    entry.lastUsedAt = this.#now();
    if (entry.idleTimer !== undefined) {
      this.#clearTimeout(entry.idleTimer);
      entry.idleTimer = undefined;
    }
    if (this.#idleTtlMs <= 0) return;
    entry.idleTimer = this.#setTimeout(() => {
      if (this.#entries.get(entry.key) !== entry) return;
      if (entry.proc.inFlightCount > 0) {
        this.#touchIdle(entry);
        return;
      }
      this.#entries.delete(entry.key);
      void entry.proc.close();
    }, this.#idleTtlMs);
    if (
      typeof entry.idleTimer === "object" &&
      entry.idleTimer !== null &&
      "unref" in entry.idleTimer
    ) {
      (entry.idleTimer as NodeJS.Timeout).unref();
    }
  }

  async #evictIfNeeded(): Promise<void> {
    // Count both live entries and in-flight startups (#starting already includes the caller).
    while (this.#entries.size + this.#starting.size > this.#maxProcs) {
      let oldest: SupervisedEntry | undefined;
      for (const entry of this.#entries.values()) {
        if (entry.proc.inFlightCount > 0) continue;
        if (!oldest || entry.lastUsedAt < oldest.lastUsedAt) oldest = entry;
      }
      if (!oldest) {
        throw new LocalStdioRelayError(
          "busy",
          "Maximum concurrent local stdio MCP servers reached",
        );
      }
      if (oldest.idleTimer !== undefined) this.#clearTimeout(oldest.idleTimer);
      this.#entries.delete(oldest.key);
      await oldest.proc.close();
    }
  }

  async #acquire(
    origin: string,
    record: LocalStdioConnectorRecord,
    timeoutMs: number,
  ): Promise<SupervisedEntry> {
    const key = this.#key(origin, record.id);
    const fp = configFingerprint(record);

    const existing = this.#entries.get(key);
    if (existing) {
      if (!existing.proc.closed && existing.fingerprint === fp) {
        this.#touchIdle(existing);
        return existing;
      }
      if (existing.idleTimer !== undefined)
        this.#clearTimeout(existing.idleTimer);
      this.#entries.delete(key);
      await existing.proc.close();
    }

    const inflight = this.#starting.get(key);
    if (inflight && !inflight.cancelled) return inflight.promise;

    // Synchronously reserve a startup slot before any await so concurrent
    // acquisitions cannot bypass maxConcurrentProcesses or race with shutdown.
    let resolveStart!: (entry: SupervisedEntry) => void;
    let rejectStart!: (err: unknown) => void;
    const promise = new Promise<SupervisedEntry>((resolve, reject) => {
      resolveStart = resolve;
      rejectStart = reject;
    });
    const state: StartingEntry = {
      key,
      origin,
      connectorId: record.id,
      promise,
      cancelled: false,
    };
    this.#starting.set(key, state);

    void (async () => {
      try {
        await this.#evictIfNeeded();
        if (state.cancelled) {
          throw new LocalStdioRelayError(
            "protocol_error",
            "Local stdio MCP server was shut down",
          );
        }
        const proc = new LocalStdioMcpProcess(record, {
          ...this.#opts,
          onExit: () => {
            const cur = this.#entries.get(key);
            if (cur && cur.proc === proc) {
              if (cur.idleTimer !== undefined)
                this.#clearTimeout(cur.idleTimer);
              this.#entries.delete(key);
            }
          },
        });
        state.proc = proc;
        if (state.cancelled) {
          await proc.close();
          throw new LocalStdioRelayError(
            "protocol_error",
            "Local stdio MCP server was shut down",
          );
        }
        try {
          await proc.ensureInitialized(
            timeoutMs,
            this.#opts.clientName,
            this.#opts.clientVersion,
          );
        } catch (err) {
          await proc.close();
          throw err;
        }
        if (state.cancelled) {
          await proc.close();
          throw new LocalStdioRelayError(
            "protocol_error",
            "Local stdio MCP server was shut down",
          );
        }
        const entry: SupervisedEntry = {
          key,
          origin,
          connectorId: record.id,
          fingerprint: fp,
          proc,
          lastUsedAt: this.#now(),
        };
        this.#entries.set(key, entry);
        this.#touchIdle(entry);
        resolveStart(entry);
      } catch (err) {
        rejectStart(err);
      } finally {
        if (this.#starting.get(key) === state) {
          this.#starting.delete(key);
        }
      }
    })();

    return promise;
  }

  /**
   * Handles a `local_stdio_request` for a single authenticated workspace origin.
   * Never trusts any command/args/cwd/env from the wire (the wire frame carries
   * none) and strictly isolates lookups to `rawOrigin`.
   */
  async handleRequest(
    rawOrigin: string,
    req: Pick<
      LocalStdioRequestFrame,
      "op" | "connector_id" | "tool" | "arguments_json" | "timeout_ms"
    >,
  ): Promise<LocalStdioResponsePayload> {
    let origin: string;
    try {
      origin = this.#canonicalOrigin(rawOrigin);
    } catch (err) {
      return {
        ok: false,
        error_code: "forbidden",
        error: sanitizePublicError(err, "Invalid workspace origin"),
      };
    }

    const platform = this.#opts.platform ?? process.platform;
    const timeoutMs = Math.min(
      Math.max(
        req.timeout_ms ?? LOCAL_STDIO_LIMITS.defaultTimeoutMs,
        LOCAL_STDIO_LIMITS.minTimeoutMs,
      ),
      LOCAL_STDIO_LIMITS.maxTimeoutMs,
    );

    if (req.op === "list_connectors") {
      try {
        const records = this.store.listForInstance(origin);
        const connectors: LocalStdioAdvertisedConnector[] = records.map(
          (rec) => {
            let policyOk = true;
            try {
              const { command } = validateLocalStdioCommand(
                rec.command,
                platform,
              );
              validateLocalStdioArgs(command, rec.args, platform);
              validateLocalStdioCwd(rec.cwd, platform);
              validateLocalStdioEnv(rec.env);
            } catch {
              policyOk = false;
            }
            return toAdvertisedLocalStdioConnector(rec, policyOk);
          },
        );
        return { ok: true, connectors };
      } catch (err) {
        return {
          ok: false,
          error_code: "protocol_error",
          error: sanitizePublicError(
            err,
            "Could not read local stdio connector registry",
          ),
        };
      }
    }

    const connectorId = req.connector_id;
    if (!connectorId) {
      return {
        ok: false,
        error_code: "invalid_request",
        error: "connector_id is required",
      };
    }

    let record: LocalStdioConnectorRecord | null;
    try {
      record = this.store.getForInstance(origin, connectorId);
    } catch (err) {
      return {
        ok: false,
        error_code: "protocol_error",
        error: sanitizePublicError(
          err,
          "Could not read local stdio connector registry",
        ),
      };
    }

    if (!record) {
      await this.shutdownConnector(origin, connectorId);
      return {
        ok: false,
        error_code: "not_found",
        error: "Local stdio connector not found for this workspace",
      };
    }
    if (!record.enabled) {
      await this.shutdownConnector(origin, connectorId);
      return {
        ok: false,
        error_code: "disabled",
        error: "Local stdio connector is disabled",
      };
    }

    try {
      const entry = await this.#acquire(origin, record, timeoutMs);
      if (req.op === "list_tools") {
        const tools = await entry.proc.listTools(timeoutMs);
        this.#touchIdle(entry);
        return { ok: true, tools };
      }

      if (!req.tool) {
        return {
          ok: false,
          error_code: "invalid_request",
          error: "tool is required",
        };
      }

      let args: Record<string, unknown> = {};
      if (req.arguments_json !== undefined) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(req.arguments_json);
        } catch {
          return {
            ok: false,
            error_code: "invalid_request",
            error: "arguments_json must be valid JSON",
          };
        }
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          return {
            ok: false,
            error_code: "invalid_request",
            error: "arguments_json must decode to a JSON object",
          };
        }
        args = parsed as Record<string, unknown>;
      }

      // Defense-in-depth on the local machine: refuse write tools locally whenever
      // writePolicy is not explicitly "allow_writes" (blocking both "read_only" and
      // "ask_to_write" since Slice 1 carries no cryptographic Ask-card approval proof).
      if (record.writePolicy !== "allow_writes") {
        const tools = await entry.proc.listTools(timeoutMs);
        const match = tools.find((t) => t.name === req.tool);
        if (!match) {
          return {
            ok: false,
            error_code: "not_found",
            error: "Tool not found on local stdio connector",
          };
        }
        if (match.access === "write") {
          return {
            ok: false,
            error_code: "forbidden",
            error:
              record.writePolicy === "read_only"
                ? "Writes are disabled for this local stdio connector"
                : "Write tools on ask_to_write local stdio connectors require explicit approval",
          };
        }
      }

      const resultJson = await entry.proc.callTool(req.tool, args, timeoutMs);
      this.#touchIdle(entry);
      return { ok: true, result_json: resultJson };
    } catch (err) {
      if (err instanceof LocalStdioPolicyError) {
        return {
          ok: false,
          error_code: "invalid_command",
          error: sanitizePublicError(err, "Connector policy rejected"),
        };
      }
      if (err instanceof LocalStdioRelayError) {
        return {
          ok: false,
          error_code: err.code,
          error: sanitizePublicError(err, "Local stdio relay failed"),
        };
      }
      return {
        ok: false,
        error_code: "protocol_error",
        error: "Local stdio relay failed",
      };
    }
  }

  async shutdownConnector(
    rawOrigin: string,
    connectorId: string,
  ): Promise<void> {
    let origin: string;
    try {
      origin = this.#canonicalOrigin(rawOrigin);
    } catch {
      return;
    }
    const key = this.#key(origin, connectorId);
    const pending = this.#starting.get(key);
    if (pending) {
      pending.cancelled = true;
      this.#starting.delete(key);
      await pending.proc?.close();
    }
    const entry = this.#entries.get(key);
    if (!entry) return;
    if (entry.idleTimer !== undefined) this.#clearTimeout(entry.idleTimer);
    this.#entries.delete(key);
    await entry.proc.close();
  }

  async shutdownInstance(rawOrigin: string): Promise<void> {
    let origin: string;
    try {
      origin = this.#canonicalOrigin(rawOrigin);
    } catch {
      return;
    }
    const matchingStarting = [...this.#starting.values()].filter(
      (s) => s.origin === origin,
    );
    for (const s of matchingStarting) {
      s.cancelled = true;
      this.#starting.delete(s.key);
    }
    const matching = [...this.#entries.values()].filter(
      (e) => e.origin === origin,
    );
    await Promise.all([
      ...matchingStarting.map(async (s) => {
        await s.proc?.close();
      }),
      ...matching.map(async (entry) => {
        if (entry.idleTimer !== undefined) this.#clearTimeout(entry.idleTimer);
        this.#entries.delete(entry.key);
        await entry.proc.close();
      }),
    ]);
  }

  async shutdownAll(): Promise<void> {
    const allStarting = [...this.#starting.values()];
    this.#starting.clear();
    for (const s of allStarting) s.cancelled = true;
    const all = [...this.#entries.values()];
    this.#entries.clear();
    await Promise.all([
      ...allStarting.map(async (s) => {
        await s.proc?.close();
      }),
      ...all.map(async (entry) => {
        if (entry.idleTimer !== undefined) this.#clearTimeout(entry.idleTimer);
        await entry.proc.close();
      }),
    ]);
  }
}
