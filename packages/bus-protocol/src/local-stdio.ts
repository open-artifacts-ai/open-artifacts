import { z } from "zod";
import { utf8Exceeds } from "./limits.ts";

/**
 * #5309: Local stdio MCP connector relay protocol & security policy.
 *
 * Security invariants:
 * 1. Wire frames (`local_stdio_request`) NEVER carry commands, args, cwd, or env.
 *    Only opaque user-configured `connector_id`s and MCP tool names/arguments cross
 *    the authenticated bus WebSocket.
 * 2. Every local stdio connector is strictly scoped to a single canonical workspace
 *    `instanceOrigin` on the user's machine. Cross-workspace lookups fail closed.
 * 3. Execution is strictly shell-free (`shell: false`), allowlisted, and rejects
 *    shell interpreters, privilege-escalation wrappers, inline eval flags, and
 *    environment-injection variables (`LD_*`, `DYLD_*`, `NODE_OPTIONS`, etc.).
 * 4. JSON payloads (`arguments_json`, `input_schema_json`, `result_json`) are
 *    transported as bounded JSON strings so bus WebSocket frames remain shallow
 *    (depth <= 3) and respect the bus decoder's DoS pre-scan limits.
 */

export const LOCAL_STDIO_REGISTRY_FILENAME =
  "local-stdio-connectors.json" as const;

export const LOCAL_STDIO_LIMITS = {
  maxConnectorsPerWorkspace: 25,
  maxConnectorsTotal: 100,
  maxArgs: 64,
  maxArgChars: 4096,
  maxEnvEntries: 32,
  maxEnvValueChars: 4096,
  maxRequestArgsBytes: 64 * 1024,
  maxResponseResultBytes: 256 * 1024,
  maxToolSchemaBytes: 32 * 1024,
  maxToolsCount: 128,
  maxToolsCatalogBytes: 256 * 1024,
  maxErrorChars: 512,
  maxStdioLineBytes: 1024 * 1024,
  maxStderrBytes: 16 * 1024,
  maxConcurrentProcesses: 8,
  maxInFlightPerProcess: 4,
  minTimeoutMs: 1_000,
  defaultTimeoutMs: 15_000,
  maxTimeoutMs: 60_000,
  defaultIdleTtlMs: 5 * 60_000,
  defaultKillGraceMs: 3_000,
} as const;

export const LOCAL_STDIO_ERROR_CODES = [
  "disabled",
  "not_found",
  "forbidden",
  "invalid_request",
  "invalid_command",
  "spawn_failed",
  "protocol_error",
  "timeout",
  "busy",
  "tool_error",
] as const;

export const LocalStdioErrorCodeSchema = z.enum(LOCAL_STDIO_ERROR_CODES);
export type LocalStdioErrorCode = z.infer<typeof LocalStdioErrorCodeSchema>;

export const LocalStdioWritePolicySchema = z.enum([
  "read_only",
  "ask_to_write",
  "allow_writes",
]);
export type LocalStdioWritePolicy = z.infer<typeof LocalStdioWritePolicySchema>;

export const LocalStdioConnectorStatusSchema = z.enum([
  "ready",
  "disabled",
  "error",
]);
export type LocalStdioConnectorStatus = z.infer<
  typeof LocalStdioConnectorStatusSchema
>;

export const LocalStdioConnectorIdSchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]{1,64}$/);
export const LocalStdioSlugSchema = z
  .string()
  .regex(/^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/);
export const LocalStdioToolNameSchema = z
  .string()
  .regex(/^[-a-zA-Z0-9_.]{1,128}$/);

const isWellFormed = (s: string): boolean =>
  (s as string & { isWellFormed(): boolean }).isWellFormed();

const WellFormedString = z
  .string()
  .refine(isWellFormed, "not well-formed Unicode");

export const LocalStdioAdvertisedConnectorSchema = z.strictObject({
  id: LocalStdioConnectorIdSchema,
  slug: LocalStdioSlugSchema,
  name: WellFormedString.pipe(z.string().min(1).max(80)),
  write_policy: LocalStdioWritePolicySchema,
  status: LocalStdioConnectorStatusSchema,
});
export type LocalStdioAdvertisedConnector = z.infer<
  typeof LocalStdioAdvertisedConnectorSchema
>;

export const LocalStdioWireToolSchema = z.strictObject({
  name: LocalStdioToolNameSchema,
  description: WellFormedString.pipe(z.string().max(512)).optional(),
  access: z.enum(["read", "write"]),
  input_schema_json: WellFormedString.refine(
    (s) => !utf8Exceeds(s, LOCAL_STDIO_LIMITS.maxToolSchemaBytes),
    "tool schema too large",
  ),
});
export type LocalStdioWireTool = z.infer<typeof LocalStdioWireToolSchema>;

export const LocalStdioOpSchema = z.enum([
  "list_connectors",
  "list_tools",
  "call_tool",
]);
export type LocalStdioOp = z.infer<typeof LocalStdioOpSchema>;

export const LocalStdioRequestFields = {
  op: LocalStdioOpSchema,
  connector_id: LocalStdioConnectorIdSchema.optional(),
  tool: LocalStdioToolNameSchema.optional(),
  arguments_json: WellFormedString.refine(
    (s) => !utf8Exceeds(s, LOCAL_STDIO_LIMITS.maxRequestArgsBytes),
    "arguments_json too large",
  ).optional(),
  timeout_ms: z
    .number()
    .int()
    .min(LOCAL_STDIO_LIMITS.minTimeoutMs)
    .max(LOCAL_STDIO_LIMITS.maxTimeoutMs)
    .optional(),
} as const;

export function localStdioRequestValid(f: {
  op: LocalStdioOp;
  connector_id?: string;
  tool?: string;
  arguments_json?: string;
}): boolean {
  if (f.op === "list_connectors") {
    return (
      f.connector_id === undefined &&
      f.tool === undefined &&
      f.arguments_json === undefined
    );
  }
  if (f.op === "list_tools") {
    return (
      f.connector_id !== undefined &&
      f.tool === undefined &&
      f.arguments_json === undefined
    );
  }
  return f.connector_id !== undefined && f.tool !== undefined;
}

export const LocalStdioResponseFields = {
  re: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  ok: z.boolean(),
  connectors: z
    .array(LocalStdioAdvertisedConnectorSchema)
    .max(LOCAL_STDIO_LIMITS.maxConnectorsPerWorkspace)
    .optional(),
  tools: z
    .array(LocalStdioWireToolSchema)
    .max(LOCAL_STDIO_LIMITS.maxToolsCount)
    .optional(),
  result_json: WellFormedString.refine(
    (s) => !utf8Exceeds(s, LOCAL_STDIO_LIMITS.maxResponseResultBytes),
    "result_json too large",
  ).optional(),
  error_code: LocalStdioErrorCodeSchema.optional(),
  error: WellFormedString.pipe(
    z.string().max(LOCAL_STDIO_LIMITS.maxErrorChars),
  ).optional(),
} as const;

export function localStdioResponseValid(f: {
  ok: boolean;
  connectors?: readonly LocalStdioAdvertisedConnector[];
  tools?: readonly LocalStdioWireTool[];
  result_json?: string;
  error_code?: LocalStdioErrorCode;
  error?: string;
}): boolean {
  if (f.ok) {
    if (f.error_code !== undefined || f.error !== undefined) return false;
    if (f.tools !== undefined) {
      let total = 0;
      const seen = new Set<string>();
      for (const t of f.tools) {
        if (seen.has(t.name)) return false;
        seen.add(t.name);
        total += t.input_schema_json.length + t.name.length;
        if (total > LOCAL_STDIO_LIMITS.maxToolsCatalogBytes) return false;
      }
    }
    return true;
  }
  return (
    f.error_code !== undefined &&
    f.connectors === undefined &&
    f.tools === undefined &&
    f.result_json === undefined
  );
}

// --- Strict command, argument, cwd, and environment validation policy ---

export type LocalStdioPolicyErrorCode =
  | "invalid_command"
  | "invalid_args"
  | "invalid_env"
  | "invalid_cwd"
  | "invalid_config";

export class LocalStdioPolicyError extends Error {
  readonly code: LocalStdioPolicyErrorCode;
  constructor(code: LocalStdioPolicyErrorCode, message: string) {
    super(message);
    this.name = "LocalStdioPolicyError";
    this.code = code;
  }
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: rejects NUL and control characters in command/args/env/cwd
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const SHELL_META_RE = /[;&|`$<>!{}()[\]*?~'"\\]/;
const WINDOWS_ABS_RE = /^[A-Za-z]:[/\\]/;
const SAFE_BARE_MCP_RE =
  /^(?:mcp-server-[A-Za-z0-9._-]+|[A-Za-z0-9._-]+-mcp(?:-server)?)$/i;
const SAFE_ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const RESERVED_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/**
 * Shell interpreters, script hosts, network fetchers, and privilege-escalation
 * wrappers that may NEVER be spawned as a local stdio MCP server.
 */
export const BLOCKED_LOCAL_STDIO_EXECUTABLES: ReadonlySet<string> = new Set([
  "sh",
  "bash",
  "zsh",
  "dash",
  "fish",
  "csh",
  "tcsh",
  "ksh",
  "ash",
  "busybox",
  "cmd",
  "command",
  "powershell",
  "pwsh",
  "wsl",
  "env",
  "sudo",
  "su",
  "doas",
  "pkexec",
  "osascript",
  "wscript",
  "cscript",
  "mshta",
  "rundll32",
  "regsvr32",
  "certutil",
  "curl",
  "wget",
  "nc",
  "ncat",
  "netcat",
  "socat",
  "ssh",
  "scp",
  "sftp",
  "telnet",
  "xargs",
  "nohup",
  "setsid",
  "script",
  "expect",
  "pythonw",
  "eval",
  "exec",
  // Additional interpreters, package managers, and command-execution wrappers (#5309 R2).
  "perl",
  "ruby",
  "php",
  "lua",
  "awk",
  "gawk",
  "mawk",
  "nawk",
  "tclsh",
  "find",
  "git",
  "make",
  "npm",
  "pnpm",
  "yarn",
  "tsx",
  "ts-node",
  "uv",
  "pip",
  "pip3",
  "pipx",
  "nice",
  "timeout",
  "stdbuf",
  "chroot",
  "unshare",
  "nsenter",
  "strace",
  "gdb",
  "lldb",
  "rsync",
  "tar",
  "launchctl",
  "systemd-run",
  "open",
  "xdg-open",
  "screen",
  "tmux",
  "msiexec",
  "forfiles",
  "schtasks",
  "wmic",
  "msbuild",
  "conhost",
  "wt",
]);

const VERSIONED_BLOCKED_INTERPRETER_RE =
  /^(?:perl|ruby|php|lua|pip|pythonw|tclsh)\d*(?:\.\d+)*$/;

const WINDOWS_SCRIPT_EXT_RE =
  /\.(?:cmd|bat|ps1|vbs|js|jse|wsf|com|msi|msc|hta)\.*$/i;

/**
 * Bare executable names permitted without an absolute path. Everything else
 * must either match `SAFE_BARE_MCP_RE` or be an explicit absolute path to a
 * non-blocked binary.
 */
export const ALLOWED_BARE_LOCAL_STDIO_EXECUTABLES: ReadonlySet<string> =
  new Set([
    "npx",
    "uvx",
    "node",
    "python3",
    "python",
    "deno",
    "bun",
    "bunx",
    "docker",
    "podman",
  ]);

const PARENT_COMMON_ENV_KEYS = [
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

const PARENT_POSIX_ENV_KEYS = [
  "TMPDIR",
  "USER",
  "LOGNAME",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
] as const;

const PARENT_WIN32_ENV_KEYS = [
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "PATHEXT",
  "SystemRoot",
  "TEMP",
  "TMP",
  "USERNAME",
  "HOMEDRIVE",
  "HOMEPATH",
] as const;

const PARENT_WIN32_ALLOWED_LOWER = new Set<string>(
  [...PARENT_COMMON_ENV_KEYS, ...PARENT_WIN32_ENV_KEYS].map((k) =>
    k.toLowerCase(),
  ),
);

const BLOCKED_CONNECTOR_ENV_EXACT = new Set([
  "path",
  "pathext",
  "comspec",
  "shell",
  "home",
  "userprofile",
  "xdg_config_home",
  "appdata",
  "localappdata",
  "node_options",
  "node_debug",
  "node_extra_ca_certs",
  "node_path",
  "node_tls_reject_unauthorized",
  "npm_execpath",
  "pythonstartup",
  "pythonpath",
  "pythonhome",
  "pythonuserbase",
  "pythoninspect",
  "pythonbreakpoint",
  "pythonexecutable",
  "rubyopt",
  "rubylib",
  "perl5opt",
  "perl5lib",
  "perl5db",
  "perl5shell",
  "lua_init",
  "bash_env",
  "env",
  "cdpath",
  "ifs",
  "shellopts",
  "bashopts",
  "ps4",
  "prompt_command",
  "zdotdir",
  "ld_preload",
  "ld_library_path",
  "ld_audit",
  "ld_debug",
  "gconv_path",
  "hostaliases",
  "localdomain",
  "res_options",
  "glibc_tunables",
  "sslkeylogfile",
  "ssl_cert_file",
  "ssl_cert_dir",
  "requests_ca_bundle",
  "curl_ca_bundle",
  "ssh_askpass",
  "sudo_askpass",
  "java_tool_options",
  "_java_options",
  "jdk_java_options",
  "dotnet_startup_hooks",
  "container_host",
]);

const BLOCKED_CONNECTOR_ENV_PREFIXES = [
  "ld_",
  "dyld_",
  "electron_",
  "oa_bus_",
  "oa_desktop_",
  "bash_func_",
  "git_",
  "npm_config_",
  "uv_",
  "pip_",
  "python",
  "deno_",
  "bun_",
  "docker_",
  "lua_init",
] as const;

export function normalizeExecutableBaseName(command: string): string {
  const parts = command.split(/[/\\]/);
  let last = (parts[parts.length - 1] ?? "").trim().toLowerCase();
  // Strip trailing dots/spaces (e.g. "cmd.exe.") before stripping extensions.
  last = last.replace(/[.\s]+$/g, "");
  last = last.replace(
    /\.(?:exe|cmd|bat|com|msi|ps1|sh|vbs|js|jse|wsf|msc|hta)$/i,
    "",
  );
  return last.replace(/[.\s]+$/g, "");
}

export function isBlockedLocalStdioExecutable(baseName: string): boolean {
  return (
    BLOCKED_LOCAL_STDIO_EXECUTABLES.has(baseName) ||
    VERSIONED_BLOCKED_INTERPRETER_RE.test(baseName)
  );
}

type RuntimeFamily =
  | "node"
  | "python"
  | "deno"
  | "bun"
  | "bunx"
  | "npx"
  | "uvx"
  | "container"
  | "other";

export function canonicalRuntimeFamily(baseName: string): RuntimeFamily {
  const b = baseName.toLowerCase();
  if (/^node(?:-?v?\d+(?:\.\d+)*)?$/.test(b)) return "node";
  if (/^python(?:\d+(?:\.\d+)*)?$/.test(b)) return "python";
  if (/^deno(?:-?\d+(?:\.\d+)*)?$/.test(b)) return "deno";
  if (/^bun(?:-?\d+(?:\.\d+)*)?$/.test(b)) return "bun";
  if (/^bunx(?:-?\d+(?:\.\d+)*)?$/.test(b)) return "bunx";
  if (/^npx(?:-?\d+(?:\.\d+)*)?$/.test(b)) return "npx";
  if (/^uvx(?:-?\d+(?:\.\d+)*)?$/.test(b)) return "uvx";
  if (b === "docker" || b === "podman") return "container";
  return "other";
}

function isAbsoluteForPlatform(
  value: string,
  platform: "linux" | "darwin" | "win32" | string,
): boolean {
  if (platform === "win32") return WINDOWS_ABS_RE.test(value);
  return value.startsWith("/");
}

function hasPathTraversal(value: string): boolean {
  return value.split(/[/\\]/).some((seg) => seg === "..");
}

/**
 * Validates a user-configured local stdio MCP server command.
 * Rejects shells, script hosts, privilege-escalation tools, control chars,
 * path traversal, and unallowlisted bare executables.
 */
export function validateLocalStdioCommand(
  rawCommand: string,
  platform: string = "linux",
): { command: string; baseName: string; isAbsolute: boolean } {
  if (typeof rawCommand !== "string") {
    throw new LocalStdioPolicyError(
      "invalid_command",
      "Command must be a string",
    );
  }
  const command = rawCommand.trim();
  if (command.length === 0 || command.length > 1024) {
    throw new LocalStdioPolicyError(
      "invalid_command",
      "Command must be between 1 and 1024 characters",
    );
  }
  if (CONTROL_CHAR_RE.test(command)) {
    throw new LocalStdioPolicyError(
      "invalid_command",
      "Command contains forbidden control characters",
    );
  }
  if (hasPathTraversal(command)) {
    throw new LocalStdioPolicyError(
      "invalid_command",
      "Command must not contain parent directory traversal",
    );
  }
  // Reject Windows UNC paths and command-line spaces in bare names.
  if (command.startsWith("\\\\") || command.startsWith("//")) {
    throw new LocalStdioPolicyError(
      "invalid_command",
      "Network UNC paths are not allowed",
    );
  }

  // Reject trailing dots on executable paths (Windows alias evasion like "cmd.exe.").
  if (/\.$/.test(command)) {
    throw new LocalStdioPolicyError(
      "invalid_command",
      "Command must not end with a trailing dot",
    );
  }
  // Reject Windows shell/script extensions on BOTH bare and absolute commands.
  if (platform === "win32" && WINDOWS_SCRIPT_EXT_RE.test(command)) {
    throw new LocalStdioPolicyError(
      "invalid_command",
      "Shell/script file extensions are not allowed on Windows",
    );
  }

  const isAbs = isAbsoluteForPlatform(command, platform);
  const hasSeparator = command.includes("/") || command.includes("\\");
  if (hasSeparator && !isAbs) {
    throw new LocalStdioPolicyError(
      "invalid_command",
      "Relative executable paths are not allowed; use an allowlisted binary name or an absolute path",
    );
  }

  const baseName = normalizeExecutableBaseName(command);
  if (!baseName) {
    throw new LocalStdioPolicyError(
      "invalid_command",
      "Command has no executable name",
    );
  }
  if (isBlockedLocalStdioExecutable(baseName)) {
    throw new LocalStdioPolicyError(
      "invalid_command",
      `Executable "${baseName}" is blocked for local stdio MCP connectors`,
    );
  }

  if (isAbs) {
    if (/[;&|`$<>!{}[\]*?~'"]/.test(command)) {
      throw new LocalStdioPolicyError(
        "invalid_command",
        "Absolute command path contains forbidden metacharacters",
      );
    }
    return { command, baseName, isAbsolute: true };
  }

  // Bare executable name: reject spaces and shell metacharacters, enforce allowlist.
  if (/\s/.test(command) || SHELL_META_RE.test(command)) {
    throw new LocalStdioPolicyError(
      "invalid_command",
      "Bare command name must not contain whitespace or shell metacharacters",
    );
  }
  if (
    !ALLOWED_BARE_LOCAL_STDIO_EXECUTABLES.has(baseName) &&
    !SAFE_BARE_MCP_RE.test(baseName)
  ) {
    throw new LocalStdioPolicyError(
      "invalid_command",
      `Bare executable "${baseName}" is not in the allowlist; configure an explicit absolute path or an allowlisted MCP launcher`,
    );
  }
  return { command, baseName, isAbsolute: false };
}

/**
 * Validates user-configured arguments for a local stdio MCP command.
 * Rejects control chars, excessive length/count, inline arbitrary eval flags
 * on script runtimes, and dangerous container privilege escalation flags.
 */
export function validateLocalStdioArgs(
  rawCommand: string,
  args: readonly string[],
  platform: string = "linux",
): string[] {
  const { baseName } = validateLocalStdioCommand(rawCommand, platform);
  if (!Array.isArray(args)) {
    throw new LocalStdioPolicyError("invalid_args", "Args must be an array");
  }
  if (args.length > LOCAL_STDIO_LIMITS.maxArgs) {
    throw new LocalStdioPolicyError(
      "invalid_args",
      `Too many arguments (max ${LOCAL_STDIO_LIMITS.maxArgs})`,
    );
  }

  const out: string[] = [];
  for (const arg of args) {
    if (typeof arg !== "string") {
      throw new LocalStdioPolicyError(
        "invalid_args",
        "Every argument must be a string",
      );
    }
    if (arg.length > LOCAL_STDIO_LIMITS.maxArgChars) {
      throw new LocalStdioPolicyError(
        "invalid_args",
        `Argument exceeds ${LOCAL_STDIO_LIMITS.maxArgChars} characters`,
      );
    }
    if (CONTROL_CHAR_RE.test(arg)) {
      throw new LocalStdioPolicyError(
        "invalid_args",
        "Arguments must not contain control characters",
      );
    }
    out.push(arg);
  }

  const hasShortFlagChar = (arg: string, chars: string): boolean => {
    if (!/^-[A-Za-z]+(?:=.*)?$/.test(arg)) return false;
    const eq = arg.indexOf("=");
    const letters = eq === -1 ? arg.slice(1) : arg.slice(1, eq);
    for (const ch of chars) {
      if (letters.includes(ch)) return true;
    }
    return false;
  };

  const matchesLongFlag = (arg: string, names: readonly string[]): boolean => {
    const lower = arg.toLowerCase();
    for (const name of names) {
      if (lower === name || lower.startsWith(`${name}=`)) return true;
    }
    return false;
  };

  const isForbiddenBindSource = (rawHost: string): boolean => {
    const trimmed = rawHost.trim().replaceAll("\\", "/");
    if (!trimmed) return true;
    if (hasPathTraversal(trimmed)) return true;
    if (/^[A-Za-z]:\/?$/.test(trimmed)) return true;
    const norm = trimmed.replace(/\/+/g, "/").replace(/\/+$/, "") || "/";
    const lower = norm.toLowerCase();
    const blockedPrefixes = [
      "/",
      "/etc",
      "/private/etc",
      "/root",
      "/home",
      "/users",
      "/var/run",
      "/private/var/run",
      "/run",
      "/proc",
      "/sys",
      "/dev",
      "/boot",
      "/sbin",
      "/usr",
      "/bin",
      "/lib",
      "/lib64",
      "/system",
      "/library",
    ];
    for (const prefix of blockedPrefixes) {
      if (prefix === "/") {
        if (lower === "/") return true;
      } else if (lower === prefix || lower.startsWith(`${prefix}/`)) {
        return true;
      }
    }
    return false;
  };

  // Runtime-specific inline code execution & privilege-escalation guardrails.
  const family = canonicalRuntimeFamily(baseName);
  if (family === "node") {
    for (const arg of out) {
      if (
        arg === "-" ||
        hasShortFlagChar(arg, "epr") ||
        /^-[cehiprv]*[epr]/.test(arg) ||
        matchesLongFlag(arg, [
          "--eval",
          "--print",
          "--require",
          "--import",
          "--loader",
          "--experimental-loader",
          "--inspect",
          "--inspect-brk",
          "--inspect-wait",
          "--inspect-port",
          "--env-file",
          "--env-file-if-exists",
          "--run",
          "--test",
        ])
      ) {
        throw new LocalStdioPolicyError(
          "invalid_args",
          `Flag "${arg}" is forbidden for node local stdio connectors`,
        );
      }
    }
  } else if (family === "python") {
    for (const arg of out) {
      if (
        arg === "-" ||
        /^-[bBdEhiIOqPsSuvVx]*[cim]/.test(arg) ||
        matchesLongFlag(arg, ["--command"])
      ) {
        throw new LocalStdioPolicyError(
          "invalid_args",
          `Flag "${arg}" is forbidden for python local stdio connectors`,
        );
      }
    }
  } else if (family === "deno") {
    const blockedSubs = new Set([
      "eval",
      "repl",
      "install",
      "task",
      "test",
      "compile",
      "jupyter",
      "x",
    ]);
    let seenSub = false;
    for (const arg of out) {
      if (arg === "--") break;
      if (
        matchesLongFlag(arg, [
          "--eval",
          "--inspect",
          "--inspect-brk",
          "--inspect-wait",
          "--env-file",
        ])
      ) {
        throw new LocalStdioPolicyError(
          "invalid_args",
          `Flag "${arg}" is forbidden for deno local stdio connectors`,
        );
      }
      if (!seenSub && !arg.startsWith("-")) {
        seenSub = true;
        if (blockedSubs.has(arg.toLowerCase())) {
          throw new LocalStdioPolicyError(
            "invalid_args",
            `Subcommand "${arg}" is forbidden for deno local stdio connectors`,
          );
        }
      }
    }
  } else if (family === "bun") {
    const blockedSubs = new Set(["eval", "exec", "repl", "x"]);
    let seenSub = false;
    for (const arg of out) {
      if (arg === "--") break;
      if (
        arg === "-" ||
        hasShortFlagChar(arg, "epr") ||
        /^-[bcehiprv]*[epr]/.test(arg) ||
        matchesLongFlag(arg, [
          "--eval",
          "--print",
          "--preload",
          "--inspect",
          "--inspect-brk",
          "--inspect-wait",
          "--env-file",
        ])
      ) {
        throw new LocalStdioPolicyError(
          "invalid_args",
          `Flag "${arg}" is forbidden for bun local stdio connectors`,
        );
      }
      if (!seenSub && !arg.startsWith("-")) {
        seenSub = true;
        if (blockedSubs.has(arg.toLowerCase())) {
          throw new LocalStdioPolicyError(
            "invalid_args",
            `Subcommand "${arg}" is forbidden for bun local stdio connectors`,
          );
        }
      }
    }
  } else if (family === "npx" || family === "bunx") {
    for (const arg of out) {
      if (
        hasShortFlagChar(arg, "cps") ||
        /^-[ynqob]*[cps]/.test(arg) ||
        matchesLongFlag(arg, [
          "--call",
          "--shell",
          "--package",
          "--node-options",
          "--userconfig",
          "--registry",
        ])
      ) {
        throw new LocalStdioPolicyError(
          "invalid_args",
          `Flag "${arg}" is forbidden for ${baseName} local stdio connectors`,
        );
      }
    }
  } else if (family === "uvx") {
    for (const arg of out) {
      if (
        hasShortFlagChar(arg, "cpws") ||
        /^-[nqv]*[cpws]/.test(arg) ||
        matchesLongFlag(arg, [
          "--call",
          "--shell",
          "--with",
          "--with-editable",
          "--with-requirements",
          "--from",
          "--index-url",
          "--extra-index-url",
          "--default-index",
          "--index",
          "--python",
          "--config-file",
        ])
      ) {
        throw new LocalStdioPolicyError(
          "invalid_args",
          `Flag "${arg}" is forbidden for uvx local stdio connectors`,
        );
      }
    }
  } else if (family === "container") {
    let subcommand: string | undefined;
    for (let i = 0; i < out.length; i++) {
      const arg = out[i] ?? "";
      const lower = arg.toLowerCase();
      if (
        lower.startsWith("-h") ||
        /^-[D]*H/.test(arg) ||
        matchesLongFlag(arg, [
          "--host",
          "--context",
          "--config",
          "--privileged",
          "--cap-add",
          "--device",
          "--security-opt",
          "--volumes-from",
          "--mount",
        ])
      ) {
        throw new LocalStdioPolicyError(
          "invalid_args",
          `Flag "${arg}" is forbidden for ${baseName} local stdio connectors`,
        );
      }
      if (!subcommand && !arg.startsWith("-")) {
        subcommand = lower;
        if (subcommand !== "run") {
          throw new LocalStdioPolicyError(
            "invalid_args",
            `Only "${baseName} run" is permitted for container local stdio connectors`,
          );
        }
      }
      if (
        matchesLongFlag(arg, [
          "--net",
          "--network",
          "--pid",
          "--ipc",
          "--userns",
          "--uts",
          "--cgroupns",
        ])
      ) {
        const eq = lower.indexOf("=");
        const val =
          eq === -1 ? (out[i + 1] ?? "").toLowerCase() : lower.slice(eq + 1);
        if (val === "host" || val.startsWith("container:")) {
          throw new LocalStdioPolicyError(
            "invalid_args",
            `Host/shared namespace "${arg} ${eq === -1 ? val : ""}" is forbidden for ${baseName} local stdio connectors`.trim(),
          );
        }
      }
      const clusteredVol = /^-[itdPq]+v(.*)$/.exec(arg);
      if (
        lower === "-v" ||
        lower === "--volume" ||
        lower.startsWith("-v=") ||
        lower.startsWith("--volume=") ||
        (lower.startsWith("-v") && arg.length > 2) ||
        clusteredVol !== null
      ) {
        let spec: string;
        if (lower.startsWith("-v=")) {
          spec = arg.slice(3);
        } else if (lower.startsWith("--volume=")) {
          spec = arg.slice(9);
        } else if (lower === "-v" || lower === "--volume") {
          spec = out[i + 1] ?? "";
        } else if (clusteredVol !== null) {
          const rest = clusteredVol[1] ?? "";
          spec = rest.startsWith("=")
            ? rest.slice(1)
            : rest.length > 0
              ? rest
              : (out[i + 1] ?? "");
        } else {
          spec = arg.slice(2);
        }
        const splitIdx = WINDOWS_ABS_RE.test(spec)
          ? spec.indexOf(":", 2)
          : spec.indexOf(":");
        const hostSide = splitIdx === -1 ? spec : spec.slice(0, splitIdx);
        if (isForbiddenBindSource(hostSide)) {
          throw new LocalStdioPolicyError(
            "invalid_args",
            `Volume mount "${spec}" is forbidden for ${baseName} local stdio connectors`,
          );
        }
      }
    }
    if (subcommand !== "run") {
      throw new LocalStdioPolicyError(
        "invalid_args",
        `Container local stdio connectors must invoke "${baseName} run"`,
      );
    }
  }

  return out;
}

export function validateLocalStdioCwd(
  cwd: string | undefined,
  platform: string = "linux",
): string | undefined {
  if (cwd === undefined) return undefined;
  if (typeof cwd !== "string") {
    throw new LocalStdioPolicyError("invalid_cwd", "cwd must be a string");
  }
  const trimmed = cwd.trim();
  if (trimmed.length === 0 || trimmed.length > 2048) {
    throw new LocalStdioPolicyError(
      "invalid_cwd",
      "cwd must be between 1 and 2048 characters",
    );
  }
  if (CONTROL_CHAR_RE.test(trimmed)) {
    throw new LocalStdioPolicyError(
      "invalid_cwd",
      "cwd contains forbidden control characters",
    );
  }
  if (hasPathTraversal(trimmed)) {
    throw new LocalStdioPolicyError(
      "invalid_cwd",
      "cwd must not contain parent directory traversal",
    );
  }
  if (!isAbsoluteForPlatform(trimmed, platform)) {
    throw new LocalStdioPolicyError(
      "invalid_cwd",
      `cwd must be an absolute path for ${platform}`,
    );
  }
  return trimmed;
}

export function isBlockedLocalStdioEnvKey(key: string): boolean {
  const lower = key.toLowerCase();
  if (RESERVED_KEYS.has(key) || BLOCKED_CONNECTOR_ENV_EXACT.has(lower)) {
    return true;
  }
  return BLOCKED_CONNECTOR_ENV_PREFIXES.some((prefix) =>
    lower.startsWith(prefix),
  );
}

export function validateLocalStdioEnv(
  env: Record<string, string> | undefined,
): Record<string, string> {
  if (env === undefined) return {};
  if (!env || typeof env !== "object" || Array.isArray(env)) {
    throw new LocalStdioPolicyError(
      "invalid_env",
      "env must be a plain object",
    );
  }
  const entries = Object.entries(env);
  if (entries.length > LOCAL_STDIO_LIMITS.maxEnvEntries) {
    throw new LocalStdioPolicyError(
      "invalid_env",
      `Too many environment variables (max ${LOCAL_STDIO_LIMITS.maxEnvEntries})`,
    );
  }
  const out: Record<string, string> = {};
  const seenLower = new Set<string>();
  for (const [key, value] of entries) {
    if (!SAFE_ENV_KEY_RE.test(key) || isBlockedLocalStdioEnvKey(key)) {
      throw new LocalStdioPolicyError(
        "invalid_env",
        `Environment variable "${key}" is not allowed for local stdio connectors`,
      );
    }
    const lower = key.toLowerCase();
    if (seenLower.has(lower)) {
      throw new LocalStdioPolicyError(
        "invalid_env",
        `Duplicate case-colliding environment variable "${key}"`,
      );
    }
    seenLower.add(lower);
    if (
      typeof value !== "string" ||
      value.length > LOCAL_STDIO_LIMITS.maxEnvValueChars ||
      CONTROL_CHAR_RE.test(value)
    ) {
      throw new LocalStdioPolicyError(
        "invalid_env",
        `Invalid value for environment variable "${key}"`,
      );
    }
    out[key] = value;
  }
  return out;
}

/**
 * Builds a strict minimal child process environment for a local stdio MCP server.
 * Strips Electron/Node/loader injection variables and Open Artifacts tokens from
 * the parent process, then overlays validated user-configured connector env vars.
 */
export function sanitizeLocalStdioEnv(
  parentEnv: Record<string, string | undefined>,
  connectorEnv: Record<string, string> | undefined,
  platform: string = "linux",
): Record<string, string> {
  const validatedUserEnv = validateLocalStdioEnv(connectorEnv);
  const out: Record<string, string> = {};

  if (platform === "win32") {
    const winIndex = new Map<string, string>();
    for (const [key, val] of Object.entries(parentEnv)) {
      if (
        typeof val === "string" &&
        val.length > 0 &&
        !CONTROL_CHAR_RE.test(val) &&
        PARENT_WIN32_ALLOWED_LOWER.has(key.toLowerCase())
      ) {
        const lower = key.toLowerCase();
        const prev = winIndex.get(lower);
        if (prev && prev !== key) delete out[prev];
        winIndex.set(lower, key);
        out[key] = val;
      }
    }
    for (const [key, val] of Object.entries(validatedUserEnv)) {
      const lower = key.toLowerCase();
      const prev = winIndex.get(lower);
      if (prev && prev !== key) delete out[prev];
      winIndex.set(lower, key);
      out[key] = val;
    }
    return out;
  }

  const allowedKeys: readonly string[] = [
    ...PARENT_COMMON_ENV_KEYS,
    ...PARENT_POSIX_ENV_KEYS,
  ];
  for (const key of allowedKeys) {
    const val = parentEnv[key];
    if (
      typeof val === "string" &&
      val.length > 0 &&
      !CONTROL_CHAR_RE.test(val)
    ) {
      out[key] = val;
    }
  }

  for (const [key, val] of Object.entries(validatedUserEnv)) {
    out[key] = val;
  }
  return out;
}

/**
 * Normalizes a workspace origin to a canonical scheme+host(+non-default port)
 * for per-workspace scoping of local stdio connectors.
 */
export function canonicalWorkspaceOrigin(
  rawOrigin: string,
  opts: { allowDevHttp?: boolean } = {},
): string {
  let parsed: URL;
  try {
    parsed = new URL(rawOrigin);
  } catch {
    throw new LocalStdioPolicyError(
      "invalid_config",
      "Invalid workspace instance origin",
    );
  }
  if (parsed.username || parsed.password) {
    throw new LocalStdioPolicyError(
      "invalid_config",
      "Workspace origin must not contain credentials",
    );
  }
  const proto = parsed.protocol.toLowerCase();
  const host = parsed.hostname.toLowerCase();
  const isLoopback =
    host === "localhost" || host === "127.0.0.1" || host === "[::1]";
  if (proto === "https:") {
    // Allowed everywhere.
  } else if (proto === "http:" && opts.allowDevHttp && isLoopback) {
    // Allowed only in explicit local dev/test loopback mode.
  } else {
    throw new LocalStdioPolicyError(
      "invalid_config",
      "Workspace origin must use https (or loopback http in dev mode)",
    );
  }
  const defaultPort = proto === "https:" ? "443" : "80";
  const port =
    parsed.port && parsed.port !== defaultPort ? `:${parsed.port}` : "";
  return `${proto}//${host}${port}`;
}

export const LocalStdioConnectorRecordSchema = z.strictObject({
  id: LocalStdioConnectorIdSchema,
  slug: LocalStdioSlugSchema,
  name: WellFormedString.pipe(z.string().trim().min(1).max(80)),
  instanceOrigin: z.string().min(1).max(2048),
  command: z.string().min(1).max(1024),
  args: z
    .array(z.string().max(LOCAL_STDIO_LIMITS.maxArgChars))
    .max(LOCAL_STDIO_LIMITS.maxArgs),
  cwd: z.string().min(1).max(2048).optional(),
  env: z.record(z.string(), z.string()).optional(),
  writePolicy: LocalStdioWritePolicySchema.default("ask_to_write"),
  enabled: z.boolean().default(true),
  createdAt: z.string().min(1).max(64),
  updatedAt: z.string().min(1).max(64),
});
export type LocalStdioConnectorRecord = z.infer<
  typeof LocalStdioConnectorRecordSchema
>;

export const LocalStdioRegistryFileSchema = z.strictObject({
  version: z.literal(1),
  connectors: z
    .array(LocalStdioConnectorRecordSchema)
    .max(LOCAL_STDIO_LIMITS.maxConnectorsTotal),
});
export type LocalStdioRegistryFile = z.infer<
  typeof LocalStdioRegistryFileSchema
>;

/**
 * Redacts a local connector record into its wire-safe advertised summary.
 * Never leaks local command, args, cwd, or env over the bus.
 */
export function toAdvertisedLocalStdioConnector(
  record: Pick<
    LocalStdioConnectorRecord,
    "id" | "slug" | "name" | "writePolicy" | "enabled"
  >,
  policyValid = true,
): LocalStdioAdvertisedConnector {
  return {
    id: record.id,
    slug: record.slug,
    name: record.name,
    write_policy: record.writePolicy,
    status: !record.enabled ? "disabled" : policyValid ? "ready" : "error",
  };
}

/**
 * Conservative MCP tool classification matching remote connectors:
 * only tools explicitly declaring `readOnlyHint: true` (and not `destructiveHint: true`)
 * are classified as `"read"`. Everything else defaults safely to `"write"`.
 */
export function classifyMcpToolAccess(annotations: unknown): "read" | "write" {
  if (!annotations || typeof annotations !== "object") return "write";
  const a = annotations as {
    readOnlyHint?: unknown;
    destructiveHint?: unknown;
  };
  return a.readOnlyHint === true && a.destructiveHint !== true
    ? "read"
    : "write";
}
