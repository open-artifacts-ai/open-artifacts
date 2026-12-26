import { parseArgs } from "node:util";
import { BUS_CMD } from "@oa/bus-protocol";
import { KNOWN_HARNESSES } from "@oa/local-scan";
import type { ScanCommand } from "./commands/scan.ts";
import { parseSshTargets } from "./commands/ssh-install.ts";

export type Harness =
  | "claude"
  | "opencode"
  | "codex"
  | "pi"
  | "antigravity"
  | "freehand"
  | "t3code"
  | "kimi-work"
  | "kimi-code"
  | "gemini-cli";
export type Command = (
  | {
      cmd: "install";
      hub?: string;
      yes: boolean;
      check: boolean;
      noOpen: boolean;
      noService: boolean;
      alongside: boolean;
      habits?: "yes" | "no" | "show";
      menubar?: boolean;
      ssh?: string[];
      t3codeOauth?: boolean;
      json?: boolean;
    }
  | { cmd: "login"; hub?: string; noOpen: boolean }
  | { cmd: "add"; address: string; name?: string; noOpen: boolean }
  | { cmd: "use"; name?: string; none: boolean }
  | {
      cmd: "skill";
      hub?: string;
      check: boolean;
      json?: boolean;
      refresh?: boolean;
    }
  | { cmd: "daemon"; hub?: string; home?: string }
  | { cmd: "mcp"; harness: Harness }
  | { cmd: "mcp-artifacts"; hub?: string }
  | { cmd: "mcp-memory"; hub?: string }
  | { cmd: "rules"; sub: "codex-hook" }
  | { cmd: "mcp-proof"; tokenFile?: string; instance?: string }
  | { cmd: "agy-call" }
  | { cmd: "agy-hello" }
  | { cmd: "agy-turn" }
  | { cmd: "freehand-hello" }
  | { cmd: "agy-watch" }
  | { cmd: "waiting-hook" }
  | { cmd: "hook"; harness: "kimi-code" }
  | {
      cmd: "mcp-proxy";
      hub: string;
      /** Legacy Antigravity added-instance flag (kept for binary-only upgrades, #3393). */
      name?: string;
      tokenFile?: string;
      /** The environment variable that holds the token (Codex or legacy agy passes it by name). */
      tokenEnv?: string;
      /** Which harness runs the proxy; OpenCode when absent. */
      for?: "opencode" | "codex" | "antigravity";
    }
  | {
      cmd: "status";
      agents?: boolean;
      messages?: boolean;
      instances?: boolean;
      links?: boolean;
      json?: boolean;
    }
  | { cmd: "logs" }
  | { cmd: "doctor" }
  | { cmd: "uninstall"; purge: boolean }
  | { cmd: "global"; sub: "add" | "rm"; dir: string }
  | { cmd: "global"; sub: "list" }
  | { cmd: "namespace"; sub: "approve"; dir: string; yes: boolean }
  | { cmd: "namespace"; sub: "revoke"; dir: string }
  | { cmd: "namespace"; sub: "list" }
  | { cmd: "link"; sub: "add" | "rm"; dirs: [string, string] }
  | { cmd: "link"; sub: "list" }
  | { cmd: "leads"; sub: "check"; name?: string }
  | { cmd: "auto-update"; sub: "off" | "on" | "status" }
  | { cmd: "update" }
  | {
      cmd: "upgrade";
      version?: string;
      allowFailed: boolean;
      menubar?: boolean;
    }
  | { cmd: "restore" }
  | {
      cmd: "start";
      name?: string;
      app?: string;
      dir?: string;
      message?: string;
    }
  | { cmd: "menubar"; sub: "on" | "off" | "status" | "run" }
  | {
      cmd: "stream";
      name: string;
      run: string;
      hub?: string;
      keyFile?: string;
      allowActions: string[];
      allowConfig?: string;
    }
  | {
      cmd: "keys";
      scope: string;
      name: string;
      label?: string;
      keyFile?: string;
    }
  | ScanCommand
  | { cmd: "version" }
  | { cmd: "help" }
) & {
  noColor: boolean;
  /** OA_BUS_HOME for the whole run. */
  home?: string;
};

const COMMANDS = new Set([
  "install",
  "login",
  "add",
  "use",
  "skill",
  "daemon",
  "mcp",
  "mcp-artifacts",
  "mcp-memory",
  "rules",
  "mcp-proof",
  "agy-call",
  "agy-hello",
  "agy-turn",
  "freehand-hello",
  "agy-watch",
  "waiting-hook",
  "hook",
  "mcp-proxy",
  "status",
  "logs",
  "doctor",
  "uninstall",
  "global",
  "namespace",
  "link",
  "unlink",
  "leads",
  "auto-update",
  "update",
  "upgrade",
  "restore",
  "start",
  "menubar",
  "stream",
  "keys",
  "scan",
  "version",
]);
const HARNESSES = [
  "claude",
  "opencode",
  "codex",
  "pi",
  "antigravity",
  "freehand",
  "t3code",
  "kimi-work",
  "kimi-code",
  "gemini-cli",
];
const GLOBAL_USAGE = `usage: ${BUS_CMD} global <add|rm> <dir>, or global list`;
const LINK_USAGE = `usage: ${BUS_CMD} link <dir> <dir>, ${BUS_CMD} unlink <dir> <dir>, or link list`;
const LEADS_USAGE = `usage: ${BUS_CMD} leads check [name]`;
const RULES_USAGE = `usage: ${BUS_CMD} rules codex-hook`;
const AUTO_UPDATE_USAGE = `usage: ${BUS_CMD} auto-update <off|on|status>`;
const KEYS_USAGE = `usage: ${BUS_CMD} keys create --scope stream --name <stream> [--label <text>] [--key-file <file>]`;
const STREAM_USAGE = `usage: ${BUS_CMD} stream <name> --run "<command>" [--allow-action <id>=<command>]... [--allow-config <file>] [--key-file <file>] [--instance <url>]`;
const SCAN_USAGE = `usage: ${BUS_CMD} scan --artifacts [dir] or ${BUS_CMD} scan --memories [--since 90d]`;
const MENUBAR_USAGE = `usage: ${BUS_CMD} menubar <on|off|status|run>`;
const NAMESPACE_USAGE = `usage: ${BUS_CMD} namespace approve [dir], namespace revoke <dir>, or namespace list`;
/** Flags every command takes. */
const COMMON = new Set(["no-color", "version", "home"]);
/** Each command's own flags. */
const FLAGS: Record<string, string[]> = {
  install: [
    "instance",
    "no-open",
    "yes",
    "check",
    "no-service",
    "alongside",
    "habits",
    "no-habits",
    "show-habits",
    "menubar",
    "no-menubar",
    "ssh",
    "t3code-oauth",
    "json",
  ],
  login: ["instance", "no-open"],
  add: ["name", "no-open"],
  use: ["none"],
  skill: ["instance", "check", "json", "refresh"],
  status: ["agents", "messages", "instances", "links", "json"],
  daemon: ["instance"],
  uninstall: ["purge"],
  mcp: ["instance"],
  "mcp-artifacts": ["instance"],
  "mcp-memory": ["instance"],
  "mcp-proof": ["token-file", "instance"],
  "mcp-proxy": ["instance", "name", "token-file", "token-env", "for"],
  namespace: ["yes"],
  upgrade: ["allow-failed", "menubar", "no-menubar"],
  restore: [],
  start: ["name", "role", "app", "dir", "message"],
  menubar: [],
  stream: ["run", "allow-action", "allow-config", "key-file", "instance"],
  keys: ["scope", "name", "label", "key-file"],
  scan: [
    "artifacts",
    "memories",
    "since",
    "workspace",
    "harnesses",
    "transcripts-only",
    "out",
    "max-files",
    "json",
  ],
};

export { main } from "./main.ts";

export function parse(argv: string[]): Command {
  // Help wins over everything else on the line, even a flag parseArgs would refuse.
  const end = argv.indexOf("--");
  const own = end === -1 ? argv : argv.slice(0, end);
  const help =
    own.includes("--help") || own.includes("-h") || argv[0] === "help";
  // scan explains its own flags (#5643).
  if (help && (own[0] === "scan" || (own[0] === "help" && own[1] === "scan")))
    return { cmd: "scan", mode: "help", noColor: own.includes("--no-color") };
  if (help) return { cmd: "help", noColor: own.includes("--no-color") };
  // Flags may come before or after the subcommand: it is the first positional.
  const { values, positionals, tokens } = parseArgs({
    args: argv,
    allowPositionals: true,
    tokens: true,
    options: {
      instance: { type: "string" },
      name: { type: "string" },
      role: { type: "string" },
      app: { type: "string" },
      dir: { type: "string" },
      message: { type: "string" },
      ssh: { type: "string" },
      home: { type: "string" },
      "token-file": { type: "string" },
      "token-env": { type: "string" },
      for: { type: "string" },
      run: { type: "string" },
      "key-file": { type: "string" },
      scope: { type: "string" },
      label: { type: "string" },
      artifacts: { type: "boolean", default: false },
      memories: { type: "boolean", default: false },
      since: { type: "string" },
      workspace: { type: "string" },
      harnesses: { type: "string" },
      "transcripts-only": { type: "boolean", default: false },
      out: { type: "string" },
      "max-files": { type: "string" },
      "allow-config": { type: "string" },
      "allow-action": { type: "string", multiple: true },
      "no-open": { type: "boolean", default: false },
      none: { type: "boolean", default: false },
      yes: { type: "boolean", short: "y", default: false },
      check: { type: "boolean", default: false },
      refresh: { type: "boolean", default: false },
      "no-service": { type: "boolean", default: false },
      alongside: { type: "boolean", default: false },
      habits: { type: "boolean", default: false },
      "no-habits": { type: "boolean", default: false },
      "show-habits": { type: "boolean", default: false },
      menubar: { type: "boolean", default: false },
      "no-menubar": { type: "boolean", default: false },
      "t3code-oauth": { type: "boolean", default: false },
      agents: { type: "boolean", default: false },
      messages: { type: "boolean", default: false },
      instances: { type: "boolean", default: false },
      links: { type: "boolean", default: false },
      json: { type: "boolean", default: false },
      purge: { type: "boolean", default: false },
      "allow-failed": { type: "boolean", default: false },
      version: { type: "boolean", short: "v", default: false },
      help: { type: "boolean", short: "h", default: false },
      "no-color": { type: "boolean", default: false },
    },
  });
  const [head, ...rest] = positionals;
  // Help wins over everything else on the line, so it never fails on a flag.
  if (values.help || head === "help")
    return { cmd: "help", noColor: values["no-color"] };
  const cmd = head ?? "install";
  if (!COMMANDS.has(cmd)) throw new Error(`unknown command: ${cmd}`);
  const tokenFile = values["token-file"];
  // The recovery command `daemon start` runs the same foreground daemon.
  const takes =
    cmd === "mcp" ||
    cmd === "add" ||
    cmd === "use" ||
    (cmd === "daemon" && rest[0] === "start")
      ? 1
      : cmd === "global"
        ? rest[0] === "list"
          ? 1
          : 2
        : 0;
  if (cmd === "mcp" && rest.length === 0)
    throw new Error(
      `usage: ${BUS_CMD} mcp <claude|opencode|codex|pi|antigravity|freehand|t3code|kimi-work|kimi-code|gemini-cli|open-artifacts>`,
    );
  if (cmd === "add" && rest.length === 0)
    throw new Error(`usage: ${BUS_CMD} add <address> [--name <name>]`);
  if (cmd === "use" && rest[0] !== undefined && values.none)
    throw new Error(`usage: ${BUS_CMD} use [name], or ${BUS_CMD} use --none`);
  if (cmd === "global" && rest.length < takes) throw new Error(GLOBAL_USAGE);
  if (cmd === "namespace") {
    const sub = rest[0];
    const max = sub === "list" ? 1 : sub === "approve" ? 2 : 2;
    const min = sub === "revoke" ? 2 : 1;
    if (!["approve", "revoke", "list"].includes(sub ?? "") || rest.length < min)
      throw new Error(NAMESPACE_USAGE);
    if (rest[max] !== undefined)
      throw new Error(`unexpected argument: ${rest[max]}`);
  }
  if (cmd === "leads") {
    if (rest[0] !== "check") throw new Error(LEADS_USAGE);
    if (rest[2] !== undefined)
      throw new Error(`unexpected argument: ${rest[2]}`);
  }
  if (cmd === "rules") {
    if (rest[0] !== "codex-hook") throw new Error(RULES_USAGE);
    if (rest[1] !== undefined)
      throw new Error(`unexpected argument: ${rest[1]}`);
  }
  if (cmd === "auto-update") {
    if (!["off", "on", "status"].includes(rest[0] ?? ""))
      throw new Error(AUTO_UPDATE_USAGE);
    if (rest[1] !== undefined)
      throw new Error(`unexpected argument: ${rest[1]}`);
  }
  if (cmd === "menubar") {
    if (!["on", "off", "status", "run"].includes(rest[0] ?? ""))
      throw new Error(MENUBAR_USAGE);
    if (rest[1] !== undefined)
      throw new Error(`unexpected argument: ${rest[1]}`);
  }
  if (cmd === "upgrade") {
    if (rest[1] !== undefined)
      throw new Error(`unexpected argument: ${rest[1]}`);
    if (
      rest[0] !== undefined &&
      !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(rest[0])
    )
      throw new Error(`usage: ${BUS_CMD} upgrade [x.y.z]`);
  }
  if (cmd === "stream") {
    if (rest.length < 1 || !values.run) throw new Error(STREAM_USAGE);
    if (rest[1] !== undefined)
      throw new Error(`unexpected argument: ${rest[1]}`);
  }
  if (cmd === "scan") {
    const max = values.artifacts ? 1 : 0;
    if (rest[max] !== undefined)
      throw new Error(`unexpected argument: ${rest[max]}`);
  }
  if (cmd === "keys") {
    if (rest[0] !== "create" || values.scope === undefined || !values.name)
      throw new Error(KEYS_USAGE);
    if (rest[1] !== undefined)
      throw new Error(`unexpected argument: ${rest[1]}`);
  }
  if (cmd === "link" || cmd === "unlink") {
    const n = cmd === "link" && rest[0] === "list" ? 1 : 2;
    if (rest.length < n) throw new Error(LINK_USAGE);
    if (rest[n] !== undefined)
      throw new Error(`unexpected argument: ${rest[n]}`);
  }
  const extra =
    cmd === "namespace" ||
    cmd === "link" ||
    cmd === "unlink" ||
    cmd === "leads" ||
    cmd === "rules" ||
    cmd === "upgrade" ||
    cmd === "auto-update" ||
    cmd === "stream" ||
    cmd === "keys" ||
    cmd === "scan" ||
    cmd === "menubar" ||
    cmd === "hook"
      ? undefined
      : rest[takes];
  if (extra !== undefined) throw new Error(`unexpected argument: ${extra}`);
  // An empty path or URL must not fall back to the default home or instance.
  for (const name of [
    "home",
    "instance",
    "name",
    "app",
    "dir",
    "message",
    "ssh",
    "run",
    "key-file",
    "allow-config",
  ] as const)
    if (values[name] === "") throw new Error(`--${name} needs a value`);
  // A flag the command ignores would run it on something the user did not mean.
  for (const t of tokens) {
    if (t.kind !== "option" || COMMON.has(t.name)) continue;
    if (FLAGS[cmd]?.includes(t.name)) continue;
    throw new Error(`--${t.name} does not apply to oa-bus ${cmd}`);
  }
  const noColor = values["no-color"];
  const home = values.home;
  if (values.version)
    return { cmd: "version", noColor, ...(home ? { home } : {}) };
  if (cmd === "mcp-proxy" && !values.instance)
    throw new Error(
      `usage: ${BUS_CMD} mcp-proxy --instance <url> [--for codex] [--token-file <path> | --token-env <name>]`,
    );
  if (cmd === "mcp-proxy") {
    const f = values.for;
    if (
      f !== undefined &&
      f !== "opencode" &&
      f !== "codex" &&
      f !== "antigravity"
    )
      throw new Error("--for takes opencode, codex, or antigravity");
    if (values.name !== undefined && f !== "antigravity")
      throw new Error("--name needs --for antigravity");
    if (
      values["token-env"] !== undefined &&
      f !== "codex" &&
      f !== "antigravity"
    )
      throw new Error("--token-env needs --for codex or antigravity");
    if (values["token-env"] !== undefined && tokenFile)
      throw new Error("give --token-file or --token-env, not both");
  }
  const parsed =
    cmd === "mcp-proof"
      ? {
          cmd,
          ...(tokenFile ? { tokenFile } : {}),
          ...(values.instance !== undefined
            ? { instance: values.instance }
            : {}),
        }
      : cmd === "mcp-proxy"
        ? {
            cmd,
            hub: values.instance as string,
            ...(values.name ? { name: values.name } : {}),
            ...(tokenFile ? { tokenFile } : {}),
            ...(values["token-env"] ? { tokenEnv: values["token-env"] } : {}),
            ...(values.for
              ? { for: values.for as "opencode" | "codex" | "antigravity" }
              : {}),
          }
        : route(cmd, values, rest);
  return { ...parsed, noColor, ...(home ? { home } : {}) } as Command;
}

type Values = {
  instance?: string;
  name?: string;
  role?: string;
  app?: string;
  dir?: string;
  message?: string;
  ssh?: string;
  home?: string;
  "token-file"?: string;
  run?: string;
  "key-file"?: string;
  scope?: string;
  label?: string;
  "allow-config"?: string;
  "allow-action"?: string[];
  "no-open": boolean;
  none: boolean;
  yes: boolean;
  check: boolean;
  refresh: boolean;
  "no-service": boolean;
  alongside: boolean;
  habits: boolean;
  "no-habits": boolean;
  "show-habits": boolean;
  menubar: boolean;
  "no-menubar": boolean;
  "t3code-oauth": boolean;
  agents: boolean;
  messages: boolean;
  instances: boolean;
  links: boolean;
  json: boolean;
  purge: boolean;
  "allow-failed": boolean;
  artifacts: boolean;
  memories: boolean;
  since?: string;
  workspace?: string;
  harnesses?: string;
  "transcripts-only": boolean;
  out?: string;
  "max-files"?: string;
};

function route(cmd: string, values: Values, positionals: string[]) {
  switch (cmd) {
    case "login":
      return { cmd, hub: values.instance, noOpen: values["no-open"] };
    case "add":
      return {
        cmd,
        address: positionals[0] as string,
        ...(values.name ? { name: values.name } : {}),
        noOpen: values["no-open"],
      };
    case "use":
      return {
        cmd,
        ...(positionals[0] !== undefined ? { name: positionals[0] } : {}),
        none: values.none,
      };
    case "skill":
      return {
        cmd,
        hub: values.instance,
        check: values.check,
        ...(values.json ? { json: true } : {}),
        ...(values.refresh ? { refresh: true } : {}),
      };
    case "daemon":
      return { cmd, hub: values.instance };
    case "agy-call":
    case "agy-hello":
    case "agy-turn":
    case "freehand-hello":
    case "agy-watch":
    case "waiting-hook":
      return { cmd };
    case "mcp-artifacts":
    case "mcp-memory":
      return {
        cmd,
        ...(values.instance ? { hub: values.instance } : {}),
      };
    case "hook":
      if (positionals.length !== 1 || positionals[0] !== "kimi-code")
        throw new Error(`usage: ${BUS_CMD} hook kimi-code`);
      return { cmd, harness: "kimi-code" };
    case "mcp": {
      const harness = positionals[0] ?? "";
      if (harness === "open-artifacts") {
        return {
          cmd: "mcp-artifacts" as const,
          ...(values.instance ? { hub: values.instance } : {}),
        };
      }
      if (harness === "open-artifacts-memory") {
        return {
          cmd: "mcp-memory" as const,
          ...(values.instance ? { hub: values.instance } : {}),
        };
      }
      if (values.instance !== undefined)
        throw new Error(
          "--instance only applies to oa-bus mcp open-artifacts or open-artifacts-memory",
        );
      if (!HARNESSES.includes(harness))
        throw new Error(
          `usage: ${BUS_CMD} mcp <claude|opencode|codex|pi|antigravity|freehand|t3code|kimi-work|kimi-code|gemini-cli|open-artifacts|open-artifacts-memory>`,
        );
      return { cmd, harness: harness as Harness };
    }
    case "uninstall":
      return { cmd, purge: values.purge };
    case "global": {
      const [sub, dir] = positionals;
      if (sub === "list") return { cmd, sub };
      if ((sub === "add" || sub === "rm") && dir) return { cmd, sub, dir };
      throw new Error(GLOBAL_USAGE);
    }
    case "namespace": {
      const [sub, dir] = positionals;
      if (sub === "list") return { cmd, sub };
      if (sub === "revoke" && dir) return { cmd, sub, dir };
      if (sub === "approve")
        return { cmd, sub, dir: dir ?? ".", yes: values.yes };
      throw new Error(NAMESPACE_USAGE);
    }
    case "leads": {
      const name = positionals[1];
      return { cmd, sub: "check" as const, ...(name ? { name } : {}) };
    }
    case "rules":
      return { cmd, sub: "codex-hook" as const };
    case "auto-update":
      return { cmd, sub: positionals[0] as "off" | "on" | "status" };
    case "menubar":
      return {
        cmd,
        sub: positionals[0] as "on" | "off" | "status" | "run",
      };
    case "upgrade":
      return {
        cmd,
        allowFailed: values["allow-failed"],
        ...menubarFlag(values),
        ...(positionals[0] ? { version: positionals[0] } : {}),
      };
    case "link":
    case "unlink": {
      if (cmd === "link" && positionals[0] === "list")
        return { cmd: "link", sub: "list" };
      const [a, b] = positionals;
      if (!a || !b) throw new Error(LINK_USAGE);
      return {
        cmd: "link",
        sub: cmd === "link" ? "add" : "rm",
        dirs: [a, b],
      };
    }
    case "scan":
      return scanCommand(values, positionals[0]);
    case "keys":
      return {
        cmd,
        scope: values.scope as string,
        name: values.name as string,
        ...(values.label ? { label: values.label } : {}),
        ...(values["key-file"] ? { keyFile: values["key-file"] } : {}),
      };
    case "stream":
      return {
        cmd,
        name: positionals[0] as string,
        run: values.run as string,
        ...(values.instance ? { hub: values.instance } : {}),
        ...(values["key-file"] ? { keyFile: values["key-file"] } : {}),
        allowActions: values["allow-action"] ?? [],
        ...(values["allow-config"]
          ? { allowConfig: values["allow-config"] }
          : {}),
      };
    case "install":
      return {
        cmd,
        hub: values.instance,
        yes: values.yes,
        check: values.check,
        noOpen: values["no-open"],
        noService: values["no-service"],
        alongside: values.alongside,
        ...habitsMode(values),
        ...menubarFlag(values),
        ...(values.ssh !== undefined
          ? { ssh: parseSshTargets(values.ssh) }
          : {}),
        ...(values["t3code-oauth"] ? { t3codeOauth: true } : {}),
        ...(values.json ? { json: true } : {}),
      };
    case "status":
      return {
        cmd,
        ...(values.agents ? { agents: true } : {}),
        ...(values.messages ? { messages: true } : {}),
        ...(values.instances ? { instances: true } : {}),
        ...(values.links ? { links: true } : {}),
        ...(values.json ? { json: true } : {}),
      };
    case "restore":
      return { cmd };
    case "start":
      return {
        cmd,
        // #3933: --name is the session name. --role is accepted today only
        // as an alias for it (the session starts under that name); proposing
        // the role and the browser-confirm handover is a follow-up.
        ...(values.name !== undefined
          ? { name: values.name }
          : values.role !== undefined
            ? { name: values.role }
            : {}),
        ...(values.app !== undefined ? { app: values.app } : {}),
        ...(values.dir !== undefined ? { dir: values.dir } : {}),
        ...(values.message !== undefined ? { message: values.message } : {}),
      };
    case "logs":
    case "doctor":
    case "update":
    case "version":
      return { cmd };
    default:
      throw new Error(`unknown command: ${cmd}`);
  }
}

/** A whole number from 1 to `most`; the flag's usage when it is not. */
function whole(value: string, most: number): number {
  const n = /^[1-9]\d{0,5}$/.test(value) ? Number(value) : 0;
  if (!n || n > most) throw new Error(SCAN_USAGE);
  return n;
}

const KNOWN_HARNESS_SET: ReadonlySet<string> = new Set(KNOWN_HARNESSES);

function parseHarnesses(raw: string): string[] {
  const names = raw
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (!names.length) throw new Error(SCAN_USAGE);
  for (const name of names) {
    if (!KNOWN_HARNESS_SET.has(name)) {
      throw new Error(
        `unknown harness: ${name} (known: ${KNOWN_HARNESSES.join(", ")})`,
      );
    }
  }
  return [...new Set(names)];
}

/** Exactly one of --artifacts and --memories, each with its own flags. */
function scanCommand(v: Values, dir: string | undefined) {
  const memoryOnly =
    v.since !== undefined ||
    v.workspace !== undefined ||
    v.harnesses !== undefined ||
    v["transcripts-only"];
  if (v.artifacts === v.memories) throw new Error(SCAN_USAGE);
  if (v.artifacts ? memoryOnly : v["max-files"] !== undefined)
    throw new Error(SCAN_USAGE);
  return {
    cmd: "scan" as const,
    mode: v.artifacts ? ("artifacts" as const) : ("memories" as const),
    ...(dir !== undefined ? { dir } : {}),
    ...(v.workspace ? { workspace: v.workspace } : {}),
    ...(v.harnesses !== undefined
      ? { harnesses: parseHarnesses(v.harnesses) }
      : {}),
    ...(v["transcripts-only"] ? { transcriptsOnly: true } : {}),
    ...(v.since !== undefined
      ? { sinceDays: whole(v.since.replace(/d$/, ""), 365) }
      : {}),
    ...(v["max-files"] !== undefined
      ? { maxFiles: whole(v["max-files"], 5000) }
      : {}),
    ...(v.out ? { out: v.out } : {}),
    ...(v.json ? { json: true } : {}),
  };
}

/** At most one of --habits, --no-habits, --show-habits. */
function habitsMode(v: Values): {
  habits?: "yes" | "no" | "show";
} {
  const asked = [
    v.habits && "yes",
    v["no-habits"] && "no",
    v["show-habits"] && "show",
  ].filter(Boolean) as ("yes" | "no" | "show")[];
  if (asked.length > 1)
    throw new Error("use only one of --habits, --no-habits, --show-habits");
  return asked[0] ? { habits: asked[0] } : {};
}

/** At most one of --menubar, --no-menubar. */
function menubarFlag(v: Values): { menubar?: boolean } {
  if (v.menubar && v["no-menubar"])
    throw new Error("use only one of --menubar, --no-menubar");
  if (v.menubar) return { menubar: true };
  if (v["no-menubar"]) return { menubar: false };
  return {};
}
