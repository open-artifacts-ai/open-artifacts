import { createHash, randomBytes } from "node:crypto";
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
} from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  enrolledProxyTargets,
  resolveT3CodeHome,
} from "@oa/bus-adapter-claude-code";
import { HERMES_PLUGIN } from "@oa/bus-adapter-hermes";
import {
  type Doc,
  jsoncValue,
  parseAgyMcp,
  parseJsonc,
  removeAgyIfEmpty,
  removeAgyMcp,
  removeIfEmpty,
  removeJsoncValue,
  removeMcpServer,
  removePlugin,
  upsertAgyMcp,
  upsertMcpServer,
  upsertOpencodeMcp,
  upsertPlugin,
} from "@oa/bus-adapter-mcp-json";
import {
  compareVersions,
  MIN_OPENCODE_V1_VERSION,
  OPENCODE_TUI_PLUGIN,
  OPENCODE_V1_ORIGIN_FILE,
  OPENCODE_V1_PLUGIN,
  opencodeVersion,
  supportsOpenCodeV1,
  supportsPromptId,
} from "@oa/bus-adapter-opencode";
import { PI_EXTENSION } from "@oa/bus-adapter-pi";
import {
  CODEX_OA_ENTRIES_FILE,
  CODEX_PROXY_ENTRY_FILE,
  codexBinFile,
  codexBinPin,
  readState,
  versionDir,
} from "@oa/bus-daemon";
import { habitsOff } from "@oa/bus-ipc";
import type { Harness } from "@oa/shared/harness-skills";
import { hostSlug } from "@oa/shared/secrets";
import { INSTALL_ORDER } from "../harness-table.ts";
import { requireHubOrigin } from "../machine.ts";
import { withAgyConfigLock } from "./agy-config-lock.ts";
import {
  type AgyEntryIo,
  type AgyTarget,
  installAgyEntries,
  restoreAgyEntries,
} from "./agy-proof.ts";
import {
  agySettingsFile,
  installAgyRule,
  uninstallAgyRule,
} from "./agy-rule.ts";
import {
  agyPluginFiles,
  agyPluginState,
  agyWatchCommand,
  discoverT3AgyMcpConfigs,
  discoverT3AgyProviders,
  installAgyPlugin,
  isAgyPluginOwnedBy,
  readRegularFileNonBlocking,
  readRegularNoFollow,
  uninstallAgyPlugin,
  writeRegularNoFollow,
} from "./antigravity.ts";
import {
  busStopped,
  claudeConfigFile,
  installProof,
  type ProofIo,
  type ProofResult,
  readRecord as readProofRecord,
  uninstallProof,
} from "./claude-proof.ts";
import {
  CODEX_HOOK_ENABLED,
  CODEX_HOOK_TRUST_LINE,
  codexConfig,
  codexEntry,
  codexEntryOf,
  codexHookCommand,
  codexHooks,
  entryIs,
  findCodexBin,
  hasCodex,
  installCodexHook,
  readToml,
  removeCodexEntry,
  uninstallCodexHook,
  upsertCodexEntry,
} from "./codex.ts";
import {
  CODEX_MIN_VERSION,
  type CxEntryIo,
  codexConnections,
  proxyProgramMissing as cxProxyProgramMissing,
  desktopCodexBin,
  installEntry as installCxEntry,
  pendingEntry as pendingCxEntry,
  recordEntries as recordCxEntries,
  restoreEntry as restoreCxEntry,
} from "./codex-proof.ts";
import { desktopBusServer } from "./desktop.ts";
import {
  freehandConfigFile,
  hasFreehand,
  installFreehand,
  isFreehandConfigured,
  uninstallFreehand,
} from "./freehand.ts";
import { agyServer, claudeServer, openCodeServer } from "./harness-server.ts";
import {
  HERMES_NO_CLI,
  hermesHome,
  hermesPluginDir,
  installHermes,
  pluginState,
  uninstallHermes,
  writeManagedPlugin,
} from "./hermes.ts";
import { isProxy, machineProxyOrigin } from "./machine-proxy.ts";
import {
  installOpenclaw,
  OPENCLAW_MARKER,
  OPENCLAW_NIX,
  OPENCLAW_NO_CLI,
  OPENCLAW_PLUGIN,
  openclawNix,
  openclawPluginDir,
  openclawPluginState,
  openclawStateDir,
  ownsOpenclawPlugin,
  uninstallOpenclaw,
} from "./openclaw.ts";
import {
  installEntry as installOcEntry,
  type OcEntryIo,
  OPENCODE_ENTRY_FILE,
  skippedNotes as ocSkippedNotes,
  proxyEntries,
  proxyProgramMissing,
  restoreEntry as restoreOcEntry,
} from "./opencode-proof.ts";
import {
  movedPiOrigin,
  moveEntry,
  OMP_ORIGIN_FILE,
  PI_ENTRY_FILE,
  PI_MIN_VERSION,
  type PiEntryIo,
  pendingEntry,
  restoreEntry,
} from "./pi-proof.ts";
import {
  installPluginProxy,
  pluginProxyConfigured,
  restorePluginProxy,
} from "./plugin-proxy.ts";
import {
  installStdio,
  isStdioHarness,
  stdioState,
  uninstallStdio,
} from "./stdio-harness.ts";
import {
  hasT3Code,
  installT3Code,
  isT3CodeConfigured,
  uninstallT3Code,
} from "./t3code.ts";

export { OMP_ORIGIN_FILE };

export type Exec = (
  cmd: string,
  args: string[],
  /** Extra environment for the command, on top of the CLI's own. */
  opts?: { env?: Record<string, string>; timeoutMs?: number },
) => Promise<{ code: number; stdout: string; stderr: string }>;

export type { Harness };

export type AdapterDeps = {
  /** The user's home: harness configs live under it. */
  home: string;
  /** Open Artifacts bus home; defaults to `<home>/.oa-bus`. */
  busHome?: string;
  /** CLAUDE_CONFIG_DIR, XDG_CONFIG_HOME, OPENCODE_CONFIG_DIR, CYBERSTRIKE_CONFIG_DIR, PI_CODING_AGENT_DIR, PI_CONFIG_DIR, OMP_PROFILE, PI_PROFILE, CODEX_HOME, PATH. */
  env?: Record<string, string | undefined>;
  /** The instance's origin: its user-scope Claude entry gets the proof helper (#1822). */
  hub?: string;
  /** The argv that runs the CLI: `[node, <OA_BUS_HOME>/bin/dist/index.js]`, or one executable. */
  busBin: string[];
  /** `pi` is the one extension file Pi and oh-my-pi both load. */
  assets: {
    pi: string;
    opencodePlugin: string;
    /** Shared OpenCode v1 / CyberStrike in-process plugin bundle (`oa-bus.js`). */
    opencodeV1Plugin?: string;
    hermes?: string;
    /** The built OpenClaw plugin folder. */
    openclaw?: string;
  };
  which: (cmd: string) => boolean;
  /** Optional resolved executable path lookup so detected `.cmd`/`.bat` shims carry their exact path. */
  findOnPath?: (cmd: string) => string | undefined;
  exec: Exec;
  /** Optional HTTP client seam (used by T3 Code token verification & OAuth fallback). */
  fetch?: typeof fetch;
  /** Optional interactive browser opener (used by T3 Code PKCE OAuth fallback). */
  openBrowser?: (url: string) => Promise<boolean>;
  /** Explicit user request to authorize T3 Code via interactive OAuth (for threads above approval-required). */
  t3codeOauth?: boolean;
  /** #4299: prints a line in the terminal (T3 Code's OAuth steps, before the browser opens). */
  print?: (line: string) => void;
  /**
   * HOME or the bus home is not the account's (a throwaway HOME, a review harness):
   * `opencode service restart` would hit the account-wide service, so it is never run.
   */
  isolated?: boolean;
  /** The Codex desktop app's bundle; undefined where there is none to look for. */
  codexApp?: string;
  /** Test seam for the Hermes staging sweep: the clock and the pid check. */
  staging?: { now?: number; alive?: (pid: number) => boolean };
};

type ProxyDeps = Pick<
  AdapterDeps,
  | "home"
  | "busHome"
  | "env"
  | "hub"
  | "busBin"
  | "exec"
  | "codexApp"
  | "isolated"
>;

export type Skipped = { harness: Harness; reason: string };
export type InstallResult = {
  installed: Harness[];
  absent: Harness[];
  skipped: Skipped[];
  notes: string[];
  /** OpenCode was configured via the v1 in-process plugin (sessions reload on restart). */
  opencodeV1: boolean;
  /** CyberStrike's in-process plugin was installed: running sessions load it on restart. */
  cyberstrikeRestart: boolean;
  /** OpenCode was configured and `opencode service restart` succeeded. */
  opencodeRestarted: boolean;
  /** OpenCode changed but this runs inside OpenCode: the user restarts it. */
  opencodeRestartByUser: boolean;
  /** ... because the install is isolated, not because it runs inside OpenCode. */
  opencodeIsolated: boolean;
  /** Pi and oh-my-pi resolve to this one extensions file (PI_CODING_AGENT_DIR): written once for both. */
  sharedPiFile?: string;
  /** Codex was configured, but no `codex` binary was found to wake its threads with. */
  codexNoWake: boolean;
  /** Hermes's plugin was installed: running Hermes processes load it only after a restart. */
  hermesRestart: boolean;
  /** OpenClaw's plugin was installed: a gateway that is not managed loads it only after `openclaw gateway restart`. */
  openclawRestart: boolean;
  /** OpenClaw is in Nix mode: its plugin commands are off, so nothing was done. */
  openclawNix: boolean;
  /** T3 Code token setup/auth failed (e.g. bearer rejection); other harnesses still ran. */
  t3codeAuthFailed?: string;
};
export type UninstallResult = {
  removed: Harness[];
  skipped: Skipped[];
  notes: string[];
  /** Only a plugin folder was left to remove; the harness's config had no entry. */
  folderOnly: Harness[];
  /** OpenCode was touched and `opencode service restart` succeeded. */
  opencodeRestarted: boolean;
  /** As for install: the restart is left to the user. */
  opencodeRestartByUser: boolean;
  opencodeIsolated: boolean;
  /** Hermes's plugin folder went with no `hermes` to run `plugins disable`. */
  hermesNoCli: boolean;
  /** OpenClaw's plugin folder went with no `openclaw` to run `plugins uninstall`. */
  openclawNoCli: boolean;
  /** OpenClaw is in Nix mode: its plugin was left alone. */
  openclawNix: boolean;
};

/** The harness entry (MCP server, OpenCode plugin) name. OpenBus uses `openbus`: both can be installed. */
export const HARNESS_ENTRY = "oa_bus";
const NAME = HARNESS_ENTRY;

/** CyberStrike's config root: $CYBERSTRIKE_CONFIG_DIR, else $XDG_CONFIG_HOME/cyberstrike, else ~/.config/cyberstrike. */
export const cyberstrikeConfigDir = (
  home: string,
  env: Record<string, string | undefined> = {},
) =>
  env.CYBERSTRIKE_CONFIG_DIR ??
  join(env.XDG_CONFIG_HOME ?? join(home, ".config"), "cyberstrike");

/** CyberStrike is on PATH or its config folder exists. */
export const hasCyberstrike = (
  deps: Pick<AdapterDeps, "home" | "which" | "env">,
) =>
  deps.which("cyberstrike") ||
  present(cyberstrikeConfigDir(deps.home, deps.env ?? {}));

/** Standalone agy is on PATH, or its folders are under ~/.gemini. */
export const hasStandaloneAgy = (deps: Pick<AdapterDeps, "home" | "which">) =>
  deps.which("agy") ||
  present(join(deps.home, ".gemini", "antigravity-cli")) ||
  present(join(deps.home, ".gemini", "antigravity"));

/** agy is on PATH, its folders are under ~/.gemini, or T3 Code has an isolated Antigravity provider directory. */
export const hasAgy = (deps: Pick<AdapterDeps, "home" | "which" | "env">) =>
  hasStandaloneAgy(deps) ||
  discoverT3AgyProviders(deps.home, deps.env).length > 0;

export { agyServer } from "./harness-server.ts";

/** The shipped Pi (and oh-my-pi) extension and OpenCode TUI plugin. */
export const readAssets = (): AdapterDeps["assets"] => ({
  pi: readFileSync(PI_EXTENSION, "utf8"),
  opencodePlugin: readFileSync(OPENCODE_TUI_PLUGIN, "utf8"),
  ...(existsSync(OPENCODE_V1_PLUGIN)
    ? { opencodeV1Plugin: readFileSync(OPENCODE_V1_PLUGIN, "utf8") }
    : {}),
  // A folder, not text: the plugin is several Python files.
  hermes: HERMES_PLUGIN,
  // Built from packages/bus-adapter-openclaw (the CLI's bundle step does it).
  openclaw: OPENCLAW_PLUGIN,
});

/** The bus home when it is not `<home>/.oa-bus`: the one value a harness entry must carry. */
const movedHome = (deps: Pick<AdapterDeps, "home" | "busHome">) => {
  if (deps.busHome === undefined) return undefined;
  const ob = resolve(deps.busHome);
  return ob === join(deps.home, ".oa-bus") ? undefined : ob;
};

/**
 * agy S2b: the bus home the agy plugin's hook pins, always (default home
 * too), so the agy process's own OA_BUS_HOME never moves its join off the
 * home that lists it at launch.
 */
const agyHookHome = (deps: Pick<AdapterDeps, "home" | "busHome">) =>
  movedHome(deps) ?? join(deps.home, ".oa-bus");

/**
 * Pi, oh-my-pi and OpenCode's TUI plugin run inside the harness, whose config
 * has no env to set: a moved home is set in the file's own first line, never
 * over an OA_BUS_HOME the user exported (#1443).
 */
// The `||=` line sets OA_BUS_HOME for the whole harness process; its children
// inherit it on purpose, so they find the same bus.
const homeLine = (ob: string) =>
  `process.env.OA_BUS_HOME ||= ${JSON.stringify(ob)};`;
const withHome = (text: string, ob: string | undefined) =>
  ob === undefined ? text : `${homeLine(ob)}\n${text}`;
const homed = (file: string, ob: string | undefined): boolean => {
  if (!existsSync(file)) return false;
  const first = readFileSync(file, "utf8").split("\n", 1)[0] ?? "";
  return ob === undefined
    ? !first.startsWith("process.env.OA_BUS_HOME ||=")
    : first === homeLine(ob);
};

const digest = (text: string) =>
  createHash("sha256").update(text).digest("hex");
const assetRecord = (busDir: string, file: string) =>
  join(busDir, "adapter-assets", digest(resolve(file)));
function writeAdapterAsset(busDir: string, file: string, text: string) {
  writeAtomic(file, text, 0o644);
  writeAtomic(assetRecord(busDir, file), digest(text), 0o600);
}

export const paths = (deps: Pick<AdapterDeps, "home" | "busHome" | "env">) => {
  const env = deps.env ?? {};
  const opencode =
    env.OPENCODE_CONFIG_DIR ??
    join(env.XDG_CONFIG_HOME ?? join(deps.home, ".config"), "opencode");
  const cyberstrike = cyberstrikeConfigDir(deps.home, env);
  const busDir = deps.busHome ?? join(deps.home, ".oa-bus");
  return {
    claude: claudeConfigFile(deps.home, env),
    // OpenCode reads both; edit the one the user has, else create .json.
    opencodeConfigs: [
      join(opencode, "opencode.json"),
      join(opencode, "opencode.jsonc"),
    ],
    opencodeCli: join(opencode, "cli.json"),
    // OpenCode v1 & CyberStrike auto-load `{plugin,plugins}/*.js`.
    opencodeV1Plugin: join(opencode, "plugins", "oa-bus.js"),
    cyberstrikePlugin: join(cyberstrike, "plugins", "oa-bus.js"),
    opencodeV1Origin: join(busDir, OPENCODE_V1_ORIGIN_FILE),
    record: join(busDir, "install.json"),
    // #1856: where install keeps the OpenCode entry it replaced with the proxy.
    opencodeEntry: join(busDir, OPENCODE_ENTRY_FILE),
    // #1856: Pi's own MCP config, and where install keeps the entry it moved.
    piMcp: join(
      agentDirEnv(deps.home, env) ?? join(deps.home, ".pi/agent"),
      "mcp.json",
    ),
    piEntry: join(busDir, PI_ENTRY_FILE),
    ompOrigin: join(busDir, OMP_ORIGIN_FILE),
    // OpenCode registers the folder that holds tui.js.
    opencodePlugin: join(busDir, "integrations/opencode", NAME),
    pi: join(
      agentDirEnv(deps.home, env) ?? join(deps.home, ".pi/agent"),
      "extensions/oa-bus.ts",
    ),
    omp: join(ompAgentDir(deps.home, env), "extensions/oa-bus.ts"),
    codex: codexConfig(deps.home, env),
    codexBin: codexBinFile(busDir),
    codexHookOwner: join(
      busDir,
      "codex-hooks",
      digest(codexHooks(deps.home, env)),
    ),
    // #1856: where install keeps the Codex entry it swapped for the proxy.
    codexEntry: join(busDir, CODEX_PROXY_ENTRY_FILE),
    // agy S5: the user's Antigravity pages entries, kept for uninstall (0600).
    agyPages: join(busDir, "agy-pages-entries.json"),
    // #3108: the Codex entries oa-bus leaves as they are, linked by the daemon's server check.
    codexOaEntries: join(busDir, CODEX_OA_ENTRIES_FILE),
    // agy 1.5's user-level MCP config (`agy mcp add` writes it; the older
    // ~/.gemini/antigravity/mcp_config.json is the legacy path it migrated from).
    agyMcp: join(deps.home, ".gemini", "config", "mcp_config.json"),
    busDir,
  };
};

/**
 * PI_CODING_AGENT_DIR as one absolute path for Pi and oh-my-pi alike (`~`
 * expanded as Pi does, then resolved), so a shared folder compares equal.
 */
export function agentDirEnv(
  home: string,
  env: Record<string, string | undefined>,
): string | undefined {
  const dir = env.PI_CODING_AGENT_DIR;
  if (!dir) return undefined;
  if (dir === "~") return home;
  return resolve(dir.startsWith("~/") ? join(home, dir.slice(2)) : dir);
}

/** `.omp`, or PI_CONFIG_DIR: oh-my-pi's config root under the home. */
const ompRoot = (home: string, env: Record<string, string | undefined>) =>
  join(home, env.PI_CONFIG_DIR || ".omp");

/** A profile name as oh-my-pi reads it; the default profile, or one it would refuse, is none. */
function ompProfile(env: Record<string, string | undefined>) {
  const name = (
    env.OMP_PROFILE !== undefined ? env.OMP_PROFILE : env.PI_PROFILE
  )?.trim();
  if (!name || name === "default" || name.endsWith(".")) return undefined;
  return /^[a-z0-9][a-z0-9._-]{0,63}$/.test(name) ? name : undefined;
}

/**
 * oh-my-pi's agent dir, as its pi-utils dirs.ts resolves it: a named profile
 * (OMP_PROFILE, else PI_PROFILE) is `<root>/profiles/<name>/agent` and ignores
 * PI_CODING_AGENT_DIR; otherwise PI_CODING_AGENT_DIR (shared with Pi), unless
 * it is PI_PROFILE's own dir, else `<root>/agent`. `omp --profile` is a flag
 * install cannot see.
 */
export function ompAgentDir(
  home: string,
  env: Record<string, string | undefined>,
): string {
  const root = ompRoot(home, env);
  const profile = ompProfile(env);
  if (profile) return join(root, "profiles", profile, "agent");
  const piProfile = ompProfile({ PI_PROFILE: env.PI_PROFILE });
  const dir = agentDirEnv(home, env);
  if (dir && !(piProfile && dir === join(root, "profiles", piProfile, "agent")))
    return dir;
  return join(root, "agent");
}

/** oh-my-pi is a bun global: on PATH, or its config root or bin is there. */
const hasOmp = (deps: Pick<AdapterDeps, "home" | "which" | "env">) =>
  deps.which("omp") ||
  present(ompRoot(deps.home, deps.env ?? {})) ||
  present(join(deps.home, ".bun/bin/omp"));

/** Pi's and oh-my-pi's extension files are one: the one file serves both. */
const sharedFile = (deps: Parameters<typeof paths>[0]) =>
  paths(deps).omp === paths(deps).pi;

/** A missing file is an empty document; anything but a JSON object is refused. */
function readDoc(path: string): Doc {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw e;
  }
  try {
    const doc: unknown = JSON.parse(text);
    if (typeof doc === "object" && doc !== null && !Array.isArray(doc))
      return doc as Doc;
  } catch {}
  throw new Error(`${path} is not a JSON object; left it untouched`);
}

/** True for anything at `path`, a dangling symlink included. */
function present(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Where a write to `path` lands: through symlinks, dangling ones included. A
 * link whose target directory is missing is refused, never replaced.
 */
function target(path: string): string {
  let p = path;
  for (let hops = 0; hops < 40; hops++) {
    if (!present(p) || !lstatSync(p).isSymbolicLink()) {
      if (p !== path && !existsSync(dirname(p)))
        throw new Error(
          `${path} is a dangling symlink to ${p}; left it untouched`,
        );
      return p;
    }
    p = resolve(dirname(p), readlinkSync(p));
  }
  throw new Error(`${path}: too many symlinks; left it untouched`);
}

/** Temp + rename beside the real file (through a symlink), keeping its mode. */
function writeAtomic(path: string, data: string, mode?: number) {
  const dest = target(path);
  mkdirSync(dirname(dest), {
    recursive: true,
    ...(mode === 0o600 ? { mode: 0o700 } : {}),
  });
  let m = mode ?? 0o644;
  if (mode === undefined)
    try {
      m = statSync(dest).mode & 0o777;
    } catch {}
  const tmp = `${dest}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, data, { mode: m, flag: "wx" });
    chmodSync(tmp, m);
    renameSync(tmp, dest);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

/** OpenCode's JSONC configs as text: missing is empty, unparsable throws. */
function readJsonc(path: string): string {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw e;
  }
  parseJsonc(text, path);
  return text;
}

/**
 * Writes `next` only when it differs; true if it did. The last guard against
 * a bad edit: `next` must parse cleanly and pass `ok`, or nothing is written.
 */
function saveText(
  path: string,
  before: string,
  next: string,
  ok: (doc: Doc) => boolean,
): boolean {
  if (next === before) return false;
  if (!ok(parseJsonc(next, path)))
    throw new Error(`editing ${path} went wrong; left it untouched`);
  writeAtomic(path, next);
  return true;
}

/** Containers install created per file, so uninstall can drop them if empty. */
type Created = Record<string, (string | number)[][]>;

function readRecord(path: string): Created {
  try {
    const v: unknown = JSON.parse(readFileSync(path, "utf8"));
    const c = (v as { created?: unknown } | null)?.created;
    if (typeof c === "object" && c !== null) return c as Created;
  } catch {}
  return {};
}

function writeRecord(path: string, before: Created, created: Created) {
  if (isDeepStrictEqual(before, created)) return;
  // The install command keeps its step records in the same file.
  let rest: Doc = {};
  try {
    const v: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (typeof v === "object" && v !== null && !Array.isArray(v))
      rest = v as Doc;
  } catch {}
  writeAtomic(path, json({ ...rest, created }), 0o600);
}

/** The containers among `paths` that `text` lacks: install will create them. */
const missing = (text: string, paths: (string | number)[][]) =>
  paths.filter((p) => jsoncValue(text, p) === undefined);

const servers = (doc: Doc) =>
  (doc.mcp as { servers?: Doc } | undefined)?.servers;
const listed = (doc: Doc, plugin: string) =>
  Array.isArray(doc.plugins) &&
  doc.plugins.some(
    (e) =>
      e === plugin ||
      (typeof e === "object" && e !== null && e.package === plugin),
  );

const json = (v: unknown) => `${JSON.stringify(v, null, 2)}\n`;

/** agy's mcp_config.json as text: missing is empty, unparsable or non-regular (e.g. FIFO) throws. */
function readAgy(path: string): string {
  let text: string;
  try {
    text = readRegularFileNonBlocking(path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw e;
  }
  parseAgyMcp(text, path);
  return text;
}

/** saveText for agy's file, whose text may start with a byte-order mark. */
function saveAgy(
  path: string,
  before: string,
  next: string,
  ok: (doc: Doc) => boolean,
): boolean {
  if (next === before) return false;
  if (!ok(parseAgyMcp(next, path)))
    throw new Error(`editing ${path} went wrong; left it untouched`);
  const dest = target(path);
  mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
  writeAtomic(path, next);
  return true;
}

/**
 * Strict parser for T3 Code isolated Antigravity `mcp_config.json`:
 * initializes ONLY a strictly 0-byte (`text.length === 0`) file as `{}`.
 * A non-empty whitespace-only file is treated as malformed JSON and fails
 * closed without overwriting.
 */
function parseT3AgyMcp(text: string, where: string): Doc {
  if (text.length === 0) return {};
  const body = text.startsWith("\uFEFF") ? text.slice(1) : text;
  if (body.trim() === "") {
    throw new Error(`${where} is not a JSON object; left it untouched`);
  }
  return parseAgyMcp(text, where);
}

/** Reads an isolated T3 Code Antigravity mcp_config.json with full trust-chain and no-symlink/no-FIFO checks. */
function readT3Agy(path: string, t3Home: string): string {
  const text = readRegularNoFollow(path, { rootDir: t3Home });
  parseT3AgyMcp(text, path);
  return text;
}

/** Atomically saves an isolated T3 Code Antigravity mcp_config.json with full trust-chain and no-symlink checks. */
function saveT3Agy(
  path: string,
  before: string,
  next: string,
  ok: (doc: Doc) => boolean,
  t3Home: string,
): boolean {
  if (next === before) return false;
  if (!ok(parseT3AgyMcp(next, path)))
    throw new Error(`editing ${path} went wrong; left it untouched`);
  writeRegularNoFollow(path, next, { rootDir: t3Home });
  return true;
}

/**
 * Extracts an explicit bus home pin (`--home` CLI flag or `env.OA_BUS_HOME`)
 * from an MCP server entry, if any. Matches `main.ts`: an explicit `--home`
 * CLI argument takes precedence over `env.OA_BUS_HOME`.
 */
function pinnedEntryHome(
  entry: Doc,
  opts: { envKey?: "env" | "environment"; argsKey?: "args" | "command" } = {},
): string | undefined {
  const argsKey = opts.argsKey ?? "args";
  const args = entry[argsKey];
  let argHome: string | undefined;
  if (Array.isArray(args)) {
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a === "--") break;
      if (
        a === "--home" &&
        typeof args[i + 1] === "string" &&
        (args[i + 1] as string).trim() !== ""
      ) {
        argHome = resolve(args[i + 1] as string);
        i++;
      } else if (
        typeof a === "string" &&
        a.startsWith("--home=") &&
        a.slice(7).trim() !== ""
      ) {
        argHome = resolve(a.slice(7));
      }
    }
  }
  if (argHome !== undefined) return argHome;
  const envKey = opts.envKey ?? "env";
  const env = entry[envKey];
  if (
    isObj(env) &&
    typeof env.OA_BUS_HOME === "string" &&
    env.OA_BUS_HOME.trim() !== ""
  ) {
    return resolve(env.OA_BUS_HOME);
  }
  return undefined;
}

/**
 * Whether an existing `oa_bus` MCP entry belongs to the bus home being uninstalled:
 * - An entry explicitly pinned (via `--home` or `OA_BUS_HOME`) to a DIFFERENT bus home is ALWAYS preserved.
 * - An entry pinned to THIS bus home IS removed.
 * - An unpinned legacy/default entry is removed ONLY when uninstalling the default bus home.
 */
function ownsMcpEntry(
  entry: Doc,
  deps: Pick<AdapterDeps, "home" | "busHome">,
  opts?: { envKey?: "env" | "environment"; argsKey?: "args" | "command" },
): boolean {
  const pinned = pinnedEntryHome(entry, opts);
  const thisHome = resolve(agyHookHome(deps));
  if (pinned !== undefined) return pinned === thisHome;
  return movedHome(deps) === undefined;
}

/** Whether remaining CLI args after the oa-bus binary/entrypoint run `mcp antigravity` (with optional `--home`). */
function isAgyMcpTail(tail: unknown[]): boolean {
  const rest: string[] = [];
  for (let i = 0; i < tail.length; i++) {
    const a = tail[i];
    if (typeof a !== "string") return false;
    if (a === "--home") {
      const next = tail[i + 1];
      if (typeof next !== "string" || next.trim() === "") return false;
      i++;
      continue;
    }
    if (a.startsWith("--home=")) {
      if (a.slice(7).trim() === "") return false;
      continue;
    }
    rest.push(a);
  }
  return rest.length === 2 && rest[0] === "mcp" && rest[1] === "antigravity";
}

/** Whether `(command, args)` invokes `oa-bus` itself running `mcp antigravity` (never an arbitrary custom binary). */
function isOurOaBusAgyInvocation(
  command: string,
  args: unknown[],
  deps: Pick<AdapterDeps, "home" | "busHome"> & { busBin?: string[] },
  pinnedHome?: string,
): boolean {
  if (deps.busBin && deps.busBin.length > 0 && command === deps.busBin[0]) {
    const prefix = deps.busBin.slice(1);
    if (
      args.length >= prefix.length &&
      prefix.every((part, idx) => args[idx] === part)
    ) {
      return isAgyMcpTail(args.slice(prefix.length));
    }
  }
  const cmdBase = basename(command).toLowerCase();
  if (
    cmdBase === "oa-bus" ||
    cmdBase === "oa-bus.exe" ||
    cmdBase === "oa-bus.cmd" ||
    cmdBase === "oa-bus.bat"
  ) {
    return isAgyMcpTail(args);
  }
  if (cmdBase === "npx" || cmdBase === "npx.cmd" || cmdBase === "npx.exe") {
    let idx = 0;
    while (idx < args.length && (args[idx] === "-y" || args[idx] === "--yes")) {
      idx++;
    }
    const pkg = args[idx];
    if (
      typeof pkg === "string" &&
      (pkg === "@open-artifacts/bus" || pkg.startsWith("@open-artifacts/bus@"))
    ) {
      return isAgyMcpTail(args.slice(idx + 1));
    }
    return false;
  }
  if (/^node(\d+)?(\.exe)?$/i.test(cmdBase)) {
    const script = args[0];
    if (typeof script !== "string" || script.trim() === "") return false;
    const norm = script.replaceAll("\\", "/");
    const scriptBase = basename(norm).toLowerCase();
    const thisHome = resolve(agyHookHome(deps));
    const defaultHome = resolve(join(deps.home, ".oa-bus"));
    const matchesBusBinScript =
      deps.busBin !== undefined &&
      deps.busBin.length >= 2 &&
      /^node(\d+)?(\.exe)?$/i.test(basename(deps.busBin[0] ?? "")) &&
      isAbsolute(script) &&
      isAbsolute(deps.busBin[1] ?? "") &&
      resolve(script) === resolve(deps.busBin[1] as string);
    const matchesManagedHome = (homeDir: string) =>
      isAbsolute(script) &&
      (resolve(script) === resolve(join(homeDir, "bin", "dist", "index.js")) ||
        resolve(script) === resolve(join(homeDir, "bin", "oa-bus.js")));
    const isOurScript =
      matchesBusBinScript ||
      scriptBase === "oa-bus.js" ||
      scriptBase === "oa-bus.mjs" ||
      scriptBase === "oa-bus.cjs" ||
      matchesManagedHome(thisHome) ||
      matchesManagedHome(defaultHome) ||
      (pinnedHome !== undefined && matchesManagedHome(pinnedHome)) ||
      /(^|\/)@open-artifacts\/bus\/dist\/index\.[cm]?js$/i.test(norm);
    return isOurScript && isAgyMcpTail(args.slice(1));
  }
  return false;
}

/** Our entry in agy's config runs this bus's server, for this bus home. */
function agyEntryIs(
  doc: Doc,
  server: { command: string; args: string[] } | undefined,
  home: string | undefined,
): boolean {
  const e = (doc.mcpServers as Doc | undefined)?.[NAME] as Doc | undefined;
  if (e === undefined || typeof e !== "object" || e === null) return false;
  const expectedHome = home === undefined ? undefined : resolve(home);
  if (pinnedEntryHome(e) !== expectedHome) return false;
  if (server !== undefined)
    return (
      e.command === server.command &&
      isDeepStrictEqual(e.args, server.args) &&
      e.url === undefined &&
      e.serverUrl === undefined
    );
  // The bus's argv unknown: only that it runs `mcp antigravity` (with optional `--home`).
  const args = e.args;
  if (
    typeof e.command !== "string" ||
    !Array.isArray(args) ||
    e.url !== undefined ||
    e.serverUrl !== undefined
  ) {
    return false;
  }
  const rest: unknown[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--home" && typeof args[i + 1] === "string") {
      i++;
      continue;
    }
    if (typeof a === "string" && a.startsWith("--home=")) {
      continue;
    }
    rest.push(a);
  }
  return isDeepStrictEqual(rest.slice(-2), ["mcp", "antigravity"]);
}

/**
 * Ownership check for Antigravity `oa_bus` uninstall:
 * - Always preserves any entry explicitly pinned (`env.OA_BUS_HOME` or `--home`) to a different bus home.
 * - Removes entries pinned to this bus home.
 * - On default-home standalone uninstall (`allowLegacyUnpinned: true`), also removes unpinned legacy
 *   `mcp antigravity` entries written by older default-home installs; on non-default homes, only
 *   entries belonging to that non-default home are removed.
 */
function agyEntryOwnedForUninstall(
  doc: Doc,
  deps: Pick<AdapterDeps, "home" | "busHome"> & { busBin?: string[] },
  allowLegacyUnpinned: boolean,
): boolean {
  const e = (doc.mcpServers as Doc | undefined)?.[NAME];
  if (!isObj(e)) return false;
  if (
    typeof e.command !== "string" ||
    !Array.isArray(e.args) ||
    e.url !== undefined ||
    e.serverUrl !== undefined
  ) {
    return false;
  }
  const pinned = pinnedEntryHome(e);
  if (!isOurOaBusAgyInvocation(e.command, e.args, deps, pinned)) {
    return false;
  }
  const thisHome = resolve(agyHookHome(deps));
  if (pinned !== undefined) return pinned === thisHome;
  return allowLegacyUnpinned && movedHome(deps) === undefined;
}

const signedOrigin = (deps: Pick<AdapterDeps, "home" | "busHome" | "hub">) =>
  machineProxyOrigin(deps.busHome ?? join(deps.home, ".oa-bus"), deps.hub);

type PluginHarness =
  | "opencode"
  | "cyberstrike"
  | "hermes"
  | "openclaw"
  | "pi"
  | "omp"
  | "freehand";
function pluginProxy(
  deps: Omit<ProxyDeps, "exec">,
  harness: PluginHarness,
  nested = false,
) {
  const p = paths(deps);
  const env = deps.env ?? {};
  const format =
    harness === "opencode"
      ? nested
        ? "nested"
        : "flat"
      : harness === "cyberstrike"
        ? "flat"
        : harness;
  const cyber = cyberstrikeConfigDir(deps.home, env);
  const files = {
    freehand: [freehandConfigFile(deps.home, env)],
    pi: [p.piMcp],
    omp: [join(ompAgentDir(deps.home, env), "mcp.json")],
    opencode: p.opencodeConfigs,
    cyberstrike: ["cyberstrike.json", "cyberstrike.jsonc", "config.json"].map(
      (f) => join(cyber, f),
    ),
    hermes: [join(hermesHome(deps.home, env), "config.yaml")],
    openclaw: [
      env.OPENCLAW_CONFIG_PATH ??
        join(openclawStateDir(deps.home, env), "openclaw.json"),
    ],
  }[harness];
  const existing = files.filter(present);
  const busHome = harness === "freehand" ? deps.busHome : movedHome(deps);
  const record = join(
    p.busDir,
    `${harness === "omp" && sharedFile(deps) ? "pi" : harness}-machine-proxy.json`,
  );
  return {
    configured: (origin: string) =>
      pluginProxyConfigured(existing, format, origin, busHome),
    install(defaultName?: string | false) {
      const origin = signedOrigin(deps);
      return origin
        ? installPluginProxy({
            files: existing.length ? existing : files.slice(0, 1),
            format,
            defaultName,
            record,
            write: writeAtomic,
            busBin: deps.busBin,
            busHome,
            origin,
          })
        : false;
    },
    restore: () => restorePluginProxy(record, format, writeAtomic),
  };
}
const isObj = (v: unknown): v is Doc =>
  typeof v === "object" && v !== null && !Array.isArray(v);
export function machineProxyStatus(
  h: Harness,
  deps: Pick<AdapterDeps, "home" | "busHome" | "env" | "hub" | "busBin">,
): "configured" | "missing" | "custom" | undefined {
  const origin = signedOrigin(deps);
  if (
    !origin ||
    h === "antigravity" ||
    h === "claude" ||
    h === "t3code" ||
    isStdioHarness(h)
  )
    return undefined;
  const d = deps as AdapterDeps;
  try {
    if (h === "codex") {
      const entries = codexConnections(
        readToml(paths(d).codex).doc,
        origin,
        machineProxyOrigin(paths(d).busDir) === origin,
        d.home,
        d.busHome,
      );
      if (entries.some(({ cred }) => cred?.machine)) return "configured";
      return entries.length ? "custom" : "missing";
    }
    return pluginProxy(d, h).configured(origin) ? "configured" : "missing";
  } catch {
    return "missing";
  }
}

/** #3393: what the Antigravity pages entries step reads and writes. */
export const agyEntryIo = (
  deps: Pick<AdapterDeps, "home" | "busHome" | "env" | "busBin" | "hub">,
): AgyEntryIo => {
  const p = paths(deps as AdapterDeps);
  const origin = signedOrigin(deps);
  return {
    machine: origin ? { origin, busBin: deps.busBin } : undefined,
    file: p.agyMcp,
    fileRoot: dirname(dirname(p.agyMcp)),
    createFileParentDir: true,
    settings: agySettingsFile(deps.home),
    moved: p.agyPages,
    movedRoot: p.busDir,
    write: (text) => {
      const dest = target(p.agyMcp);
      // Checked as it is read: a file that no longer parses is never written.
      parseAgyMcp(text, p.agyMcp);
      mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
      writeAtomic(p.agyMcp, text);
    },
    writeMoved: (data) => {
      mkdirSync(p.busDir, { recursive: true, mode: 0o700 });
      writeAtomic(p.agyPages, data, 0o600);
    },
    ...(movedHome(deps as AdapterDeps)
      ? { busHome: movedHome(deps as AdapterDeps) as string }
      : {}),
  };
};

/** #2688: AgyEntryIo for an isolated T3 Code Antigravity provider mcp_config.json (strict trust-chain & no-symlink/no-FIFO I/O). */
export const t3AgyEntryIo = (
  deps: Pick<AdapterDeps, "home" | "busHome" | "env" | "busBin" | "hub">,
  file: string,
): AgyEntryIo => {
  const p = paths(deps as AdapterDeps);
  const t3Home = resolveT3CodeHome(deps.env, deps.home);
  const origin = signedOrigin(deps);
  const movedDir = join(p.busDir, "t3-agy-pages-entries");
  const moved = join(movedDir, `${digest(file)}.json`);
  return {
    machine: origin ? { origin, busBin: deps.busBin } : undefined,
    file,
    fileRoot: t3Home,
    moved,
    movedRoot: p.busDir,
    read: () => readT3Agy(file, t3Home),
    write: (text) => {
      parseT3AgyMcp(text, file);
      writeRegularNoFollow(file, text, { rootDir: t3Home });
    },
    writeMoved: (data) => {
      mkdirSync(movedDir, { recursive: true, mode: 0o700 });
      if (process.platform !== "win32") {
        try {
          const st = lstatSync(movedDir);
          if (!st.isSymbolicLink() && st.isDirectory()) {
            chmodSync(movedDir, 0o700);
          }
        } catch {}
      }
      writeRegularNoFollow(moved, data, {
        rootDir: p.busDir,
      });
    },
    ...(movedHome(deps as AdapterDeps)
      ? { busHome: movedHome(deps as AdapterDeps) as string }
      : {}),
  };
};

/** Primary target, including legacy installs without a machine credential. */
export const agyTargets = (
  deps: Pick<AdapterDeps, "home" | "busHome" | "hub">,
): AgyTarget[] => {
  if (!deps.hub) return [];
  try {
    return [{ origin: requireHubOrigin(deps.hub) }];
  } catch {
    return [];
  }
};

/**
 * agy S5: the instance's pages entries in agy's config go through the proxy,
 * so a page an agy session publishes shows as that session. Never stops the install.
 */
function agyPagesStep(deps: AdapterDeps, notes: string[]) {
  try {
    notes.push(...installAgyEntries(agyEntryIo(deps), agyTargets(deps)).notes);
  } catch (e) {
    notes.push(
      `could not set up the Open Artifacts entry in Antigravity's config: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
}

/** Writes `next` only when it differs; true if it did. */
function save(path: string, before: Doc, next: Doc): boolean {
  if (JSON.stringify(before) === JSON.stringify(next)) return false;
  writeAtomic(path, json(next));
  return true;
}

async function run(
  deps: Pick<AdapterDeps, "exec">,
  cmd: string,
  args: string[],
) {
  try {
    return await deps.exec(cmd, args);
  } catch (e) {
    return {
      code: -1,
      stdout: "",
      stderr: e instanceof Error ? e.message : String(e),
    };
  }
}

/**
 * #3075: an added instance's entry may still carry the helper of the separate
 * bus that served it before #2793. Once that bus has stopped, this one takes
 * the entry. Main's entries keep today's rule: two buses may share one hub.
 */
const stoppedBus =
  (deps: Pick<AdapterDeps, "home">, retired: boolean) =>
  (owner: string | undefined) =>
    busStopped(owner, deps.home, { retired });

/**
 * The `--instance` helper for the Claude entries of each added instance.
 * `guard` is the unattended daemon's mode (see installProof).
 */
function instanceProofs(
  deps: Pick<AdapterDeps, "home" | "busHome" | "env" | "busBin">,
  opts: { guard?: boolean; file?: string } = {},
): ProofResult[] {
  const out: ProofResult[] = [];
  const bus = deps.busHome ?? join(deps.home, ".oa-bus");
  const io = proofIo(deps);
  for (const { origin, name } of enrolledProxyTargets(bus)) {
    if (!name) continue;
    out.push(
      installProof(
        opts.file ? { ...io, file: opts.file } : io,
        origin,
        deps.busBin,
        movedHome(deps),
        {
          instance: { name, hub: origin },
          // The daemon takes only a retired bus's entry; a person running
          // install also takes one whose daemon is not running.
          stopped: stoppedBus(deps, opts.guard === true),
          ...(opts.guard ? { guard: true } : {}),
        },
      ),
    );
  }
  return out;
}

/** The proof helper of the instance's Claude entry (#1822); never stops the install. */
function claudeProof(deps: AdapterDeps, notes: string[]) {
  if (deps.hub === undefined) return;
  try {
    notes.push(
      ...installProof(proofIo(deps), deps.hub, deps.busBin, movedHome(deps), {
        machine: !!signedOrigin(deps),
        configDir: deps.env?.CLAUDE_CONFIG_DIR,
      }).notes,
    );
  } catch (e) {
    notes.push(
      `could not add the proof helper to the Claude entry: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
}

const ocEntryIo = (
  deps: AdapterDeps,
  touched: { changed: boolean } = { changed: false },
): OcEntryIo => ({
  files: paths(deps).opencodeConfigs.filter(present),
  moved: paths(deps).opencodeEntry,
  read: readJsonc,
  save: (file, before, next, ok) => {
    target(file);
    if (saveText(file, before, next, ok)) touched.changed = true;
  },
  writeMoved: (data) => {
    writeAtomic(paths(deps).opencodeEntry, data, 0o600);
    touched.changed = true;
  },
  home: deps.home,
  busBin: deps.busBin,
  ...(movedHome(deps) ? { busHome: movedHome(deps) as string } : {}),
});

const cxEntryIo = (deps: Omit<ProxyDeps, "exec">): CxEntryIo => ({
  machine: signedOrigin(deps),
  file: paths(deps).codex,
  moved: paths(deps).codexEntry,
  write: (text) => writeAtomic(paths(deps).codex, text),
  writeMoved: (data, file = paths(deps).codexEntry) =>
    writeAtomic(file, data, 0o600),
  entries: paths(deps).codexOaEntries,
  writeEntries: (data) => writeAtomic(paths(deps).codexOaEntries, data, 0o600),
  busBin: deps.busBin,
  ...(movedHome(deps) ? { busHome: movedHome(deps) as string } : {}),
  // #2954: the PAT the connect guide tells people to save, so an entry that
  // signs in another way (Codex's own OAuth) can still reach the proxy.
  ...(deps.hub === undefined ? {} : { patFile: patTokenFile(deps) }),
});

/** `<home>/.open-artifacts/<host slug>-pat-token`, the path the guide names. */
const patTokenFile = (deps: Pick<AdapterDeps, "home" | "hub">): string => {
  const host = deps.hub === undefined ? "" : new URL(deps.hub).host;
  return join(deps.home, ".open-artifacts", `${hostSlug(host)}-pat-token`);
};

/**
 * #1856: the instance's /mcp entry in Codex's config.toml becomes the local
 * proxy, so each thread can prove which bus agent it is. Only for a Codex
 * that sends the thread id with each call (0.123 or later); an older or
 * unknown one keeps its entry. Never stops the install.
 */
async function codexEntryStep(
  deps: ProxyDeps,
  notes: string[],
  defaultName?: string | false,
) {
  if (deps.hub === undefined) return;
  try {
    const io = { ...cxEntryIo(deps), defaultName };
    if (defaultName !== undefined && !io.machine) return;
    const pending = pendingCxEntry(io, deps.hub);
    if (pending === undefined) {
      // Already ours, or none: bring an earlier proxy entry up to date.
      notes.push(...installCxEntry(io, deps.hub).notes);
      return;
    }
    if ("note" in pending) {
      notes.push(pending.note);
      return;
    }
    const bin = findCodexBin({ path: deps.env?.PATH, app: deps.codexApp });
    const r = await run(deps, bin ?? "codex", ["--version"]);
    const version = /(\d+\.\d+\.\d+\S*)/.exec(
      r.code === 0 ? r.stdout : "",
    )?.[1];
    if (version === undefined) {
      notes.push(
        pending.create
          ? "Couldn't add Open Artifacts because the Codex version is unknown."
          : `left the ${pending.name} entry in ${io.file} as it is: oa-bus couldn't read this Codex's version. Its tools still work.`,
      );
      return;
    }
    if ((compareVersions(version, CODEX_MIN_VERSION) ?? -1) < 0) {
      notes.push(
        pending.create
          ? `Update Codex to ${CODEX_MIN_VERSION} or later to add the Open Artifacts proxy.`
          : `left the ${pending.name} entry in ${io.file} as it is: Codex needs ${CODEX_MIN_VERSION.replace(/\.0$/, "")} or later to show as its own session on pages. Its tools still work.`,
      );
      return;
    }
    notes.push(...installCxEntry(io, deps.hub).notes);
  } catch (e) {
    notes.push(
      `could not set up the Open Artifacts entry in Codex's config: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
}

const piEntryIo = (deps: Parameters<typeof paths>[0]): PiEntryIo => ({
  file: paths(deps).piMcp,
  moved: paths(deps).piEntry,
  write: writeAtomic,
});

/**
 * #1856: the instance's /mcp entry leaves Pi's mcp.json, so the extension can
 * register it with the session's proof (Pi lets an mcp.json entry beat a
 * registered server). Only for a Pi that has `registerMcpServer`, so an older
 * one keeps its entry. Never stops the install.
 */
async function piEntry(deps: AdapterDeps, notes: string[]) {
  if (deps.hub === undefined) return;
  try {
    const io = piEntryIo(deps);
    const origin = requireHubOrigin(deps.hub);
    const name = pendingEntry(io, origin);
    if (name === undefined) return;
    // omp may read this same folder, and has no registerMcpServer: it would lose its tools.
    if (sharedFile(deps) && hasOmp(deps)) {
      notes.push(
        `left the ${name} entry in ${io.file} as it is: oh-my-pi reads the same file, and moving the entry would take its tools away. Pi won't show as its own session on pages.`,
      );
      return;
    }
    const r = await run(deps, "pi", ["--version"]);
    const version = r.code === 0 ? r.stdout.trim().split(/\s+/)[0] : undefined;
    if (
      version === undefined ||
      (compareVersions(version, PI_MIN_VERSION) ?? -1) < 0
    ) {
      notes.push(
        `left the ${name} entry in ${io.file} as it is: Pi needs ${PI_MIN_VERSION} or later to show as its own session on pages. Its tools still work.`,
      );
      return;
    }
    moveEntry(io, origin);
  } catch (e) {
    notes.push(
      `could not set up the Open Artifacts entry in Pi's mcp.json: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
}

/**
 * #1856: tells omp's extension which origin is the instance, so its fetch wrap
 * adds the proof header to that origin's /mcp and nothing else. Never stops the install.
 */
function ompOrigin(deps: AdapterDeps, notes: string[]) {
  if (deps.hub === undefined) return;
  try {
    writeAtomic(
      paths(deps).ompOrigin,
      `${JSON.stringify({ origin: requireHubOrigin(deps.hub) })}\n`,
      0o600,
    );
  } catch (e) {
    notes.push(
      `could not write ${paths(deps).ompOrigin}: ${e instanceof Error ? e.message : String(e)}. oh-my-pi will not show as its own session on pages; its tools still work.`,
    );
  }
}

export const proofIo = (
  deps: Pick<AdapterDeps, "home" | "busHome" | "env">,
): ProofIo => ({
  file: paths(deps as AdapterDeps).claude,
  record: paths(deps as AdapterDeps).record,
  write: writeAtomic,
});

const firstLine = (s: string) => s.trim().split("\n")[0] ?? "";

const RESTART_FAILED = "opencode service restart failed";
const CODEX_NO_BIN = "no codex binary found; Codex threads are not woken";

const codexHere = (
  deps: Pick<AdapterDeps, "home" | "env" | "which" | "codexApp">,
) =>
  hasCodex({
    home: deps.home,
    env: deps.env ?? {},
    which: deps.which,
    app: deps.codexApp,
  });

/** Notes that carry a state to the result; the commands print their own line for them. */
const OC_RESTARTED = "opencode service restarted";
const OC_MANUAL = "opencode restart left to the user: running inside OpenCode";
const OC_ISOLATED = "opencode restart left to the user: isolated install";
const OC_V1_INSTALLED = "opencode v1 in-process plugin installed";

/**
 * #3577: tells the shared OpenCode v1 / CyberStrike plugin which origin is the
 * approved instance so `_oa_agent_proof` only goes to that instance's MCP tools.
 */
function opencodeV1Origin(
  deps: Pick<AdapterDeps, "home" | "env" | "busHome" | "hub">,
  notes: string[],
) {
  const p = paths(deps);
  try {
    const targets = enrolledProxyTargets(p.busDir);
    const origin =
      targets.find((t) => !t.name)?.origin ??
      (deps.hub && requireHubOrigin(deps.hub));
    const origins = targets.map((t) => t.origin).filter((o) => o !== origin);
    if (!origin && !origins.length) return;
    writeAtomic(
      p.opencodeV1Origin,
      `${JSON.stringify({ origin, ...(origins.length ? { origins } : {}) })}\n`,
      0o600,
    );
  } catch (e) {
    notes.push(
      `could not write ${paths(deps).opencodeV1Origin}: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
}

/** Removes our managed v1 plugin file only when its digest still matches our receipt. */
function removeManagedV1Plugin(busDir: string, file: string): boolean {
  if (!present(file) || !lstatSync(file).isFile()) return false;
  const rec = assetRecord(busDir, file);
  if (!present(rec)) return false;
  try {
    if (readFileSync(rec, "utf8") !== digest(readFileSync(file, "utf8")))
      return false;
    rmSync(file, { force: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * True when this ran from a shell OpenCode started: agent tool shells set
 * OPENCODE=1 and OPENCODE_SESSION_ID, OpenCode terminals set OPENCODE_TERMINAL=1.
 * OpenCode's own process sets none of them.
 */
const insideOpencode = (deps: Pick<AdapterDeps, "env">) =>
  Boolean(
    deps.env?.OPENCODE ||
      deps.env?.OPENCODE_TERMINAL ||
      deps.env?.OPENCODE_SESSION_ID,
  );

/** The service is the account's; this install is not (a throwaway HOME or config folder). */
const isolatedInstall = (deps: ProxyDeps) => {
  if (deps.isolated) return true;
  const dir = deps.env?.OPENCODE_CONFIG_DIR;
  if (!dir) return false;
  const rel = relative(resolve(deps.home), resolve(dir));
  return rel.startsWith("..") || isAbsolute(rel);
};

/**
 * A restart drops running OpenCode sessions, so it runs only when the config or
 * plugin changed, never from inside an OpenCode session (that one would die),
 * and never for an isolated install (the service is the account's).
 */
export async function restartOpencode(
  deps: ProxyDeps,
  notes: string[],
  changed: boolean,
) {
  if (!changed) return;
  if (isolatedInstall(deps)) {
    notes.push(OC_ISOLATED);
    return;
  }
  if (insideOpencode(deps)) {
    notes.push(OC_MANUAL);
    return;
  }
  const r = await run(deps, "opencode", ["service", "restart"]);
  if (r.code !== 0) notes.push(`${RESTART_FAILED}: ${firstLine(r.stderr)}`);
  else notes.push(OC_RESTARTED);
}

/** `done` is the harnesses whose step already succeeded in this run. */
type Step = (
  deps: AdapterDeps,
  notes: string[],
  done: Harness[],
) => Promise<"done" | "opencode-restart" | "absent" | "none" | "folder">;

const install: Record<Harness, Step> = {
  async "kimi-work"(deps) {
    return installStdio(deps, "kimi-work");
  },
  async "gemini-cli"(deps) {
    return installStdio(deps, "gemini-cli");
  },
  // Claude rewrites ~/.claude.json while it runs, so its own CLI does the edit.
  async claude(deps, notes) {
    if (!deps.which("claude")) return "absent";
    await run(deps, "claude", ["mcp", "remove", "--scope", "user", NAME]);
    const moved = movedHome(deps);
    const claudeBin = deps.findOnPath?.("claude") ?? "claude";
    const add = await run(deps, claudeBin, [
      "mcp",
      "add",
      "--scope",
      "user",
      NAME,
      // Variadic: it must end at the `--` before the server's argv.
      ...(moved ? ["-e", `OA_BUS_HOME=${moved}`] : []),
      "--",
      ...deps.busBin,
      "mcp",
      "claude",
    ]);
    if (add.code === 0) {
      claudeProof(deps, notes);
      return "done";
    }
    const path = paths(deps).claude;
    const doc = readDoc(path);
    save(
      path,
      doc,
      upsertMcpServer(doc, NAME, claudeServer(deps.busBin, moved)),
    );
    notes.push(
      `claude mcp add failed (${firstLine(add.stderr)}); wrote ${path} directly`,
    );
    claudeProof(deps, notes);
    return "done";
  },

  async opencode(deps, notes) {
    const opencodeBin = deps.findOnPath?.("opencode");
    if (deps.findOnPath ? !opencodeBin : !deps.which("opencode"))
      return "absent";
    const version = await opencodeVersion((cmd, args) =>
      deps.exec(cmd === "opencode" && opencodeBin ? opencodeBin : cmd, args),
    );
    // Without a version the config shape is a guess; never write v2 blind.
    if (version === undefined)
      throw new Error(
        "could not read the OpenCode version from `opencode --version`; skipped OpenCode",
      );
    const p = paths(deps);
    if (!supportsPromptId(version)) {
      if (!supportsOpenCodeV1(version))
        throw new Error(
          `The bus needs OpenCode ${MIN_OPENCODE_V1_VERSION} or newer; found ${version}`,
        );
      if (deps.assets.opencodeV1Plugin === undefined)
        throw new Error("OpenCode v1 plugin asset is missing");
      writeAdapterAsset(
        p.busDir,
        p.opencodeV1Plugin,
        withHome(deps.assets.opencodeV1Plugin, movedHome(deps)),
      );
      opencodeV1Origin(deps, notes);
      pluginProxy(deps, "opencode").install();
      notes.push(OC_V1_INSTALLED);
      return "done";
    }
    // Upgrading OpenCode v1 -> v2: remove our old v1 plugin if unmodified so v2 doesn't double-load it.
    removeManagedV1Plugin(p.busDir, p.opencodeV1Plugin);
    const configPath =
      p.opencodeConfigs.find(present) ?? (p.opencodeConfigs[0] as string);
    const config = readJsonc(configPath);
    const cli = readJsonc(p.opencodeCli);
    const server = openCodeServer(deps.busBin, movedHome(deps));
    const nextConfig = upsertOpencodeMcp(config, NAME, server);
    const nextCli = upsertPlugin(cli, p.opencodePlugin);
    // Refuse a dangling link before writing anything.
    target(configPath);
    target(p.opencodeCli);
    const record = readRecord(p.record);
    const add = (file: string, made: (string | number)[][]) => {
      const all = [...(record[file] ?? []), ...made];
      return all.filter(
        (x, i) => all.findIndex((y) => isDeepStrictEqual(x, y)) === i,
      );
    };
    const created: Created = { ...record };
    const madeConfig = missing(config, [["mcp"], ["mcp", "servers"]]);
    const madeCli = missing(cli, [["plugins"]]);
    if (madeConfig.length > 0)
      created[configPath] = add(configPath, madeConfig);
    if (madeCli.length > 0)
      created[p.opencodeCli] = add(p.opencodeCli, madeCli);
    writeRecord(p.record, record, created);
    const pluginFile = join(p.opencodePlugin, "tui.js");
    const pluginText = withHome(deps.assets.opencodePlugin, movedHome(deps));
    let pluginBefore: string | undefined;
    try {
      pluginBefore = readFileSync(pluginFile, "utf8");
    } catch {}
    const touched = { changed: pluginBefore !== pluginText };
    writeAdapterAsset(p.busDir, pluginFile, pluginText);
    if (
      saveText(configPath, config, nextConfig, (d) =>
        isDeepStrictEqual(servers(d)?.[NAME], server),
      )
    )
      touched.changed = true;
    if (
      saveText(p.opencodeCli, cli, nextCli, (d) => listed(d, p.opencodePlugin))
    )
      touched.changed = true;
    // #1856: never stops the install; the entry just stays as it was.
    if (deps.hub !== undefined)
      try {
        if (signedOrigin(deps))
          touched.changed =
            pluginProxy(deps, "opencode", true).install() || touched.changed;
        else
          notes.push(
            ...installOcEntry(ocEntryIo(deps, touched), deps.hub).notes,
          );
      } catch (e) {
        notes.push(
          `could not set up the Open Artifacts entry in OpenCode's config: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
    return touched.changed ? "opencode-restart" : "done";
  },

  async cyberstrike(deps, notes) {
    if (!hasCyberstrike(deps)) return "absent";
    if (deps.assets.opencodeV1Plugin === undefined)
      throw new Error("OpenCode v1 plugin asset is missing");
    const p = paths(deps);
    writeAdapterAsset(
      p.busDir,
      p.cyberstrikePlugin,
      withHome(deps.assets.opencodeV1Plugin, movedHome(deps)),
    );
    opencodeV1Origin(deps, notes);
    pluginProxy(deps, "cyberstrike").install();
    return "done";
  },

  async pi(deps, notes) {
    if (!deps.which("pi")) return "absent";
    writeAdapterAsset(
      paths(deps).busDir,
      paths(deps).pi,
      withHome(deps.assets.pi, movedHome(deps)),
    );
    if (signedOrigin(deps)) {
      const io = piEntryIo(deps);
      const moved = movedPiOrigin(io);
      if (moved && signedOrigin({ ...deps, hub: moved })) restoreEntry(io);
      pluginProxy(deps, "pi").install();
    } else await piEntry(deps, notes);
    return "done";
  },

  async omp(deps, notes, done) {
    if (!hasOmp(deps)) return "absent";
    ompOrigin(deps, notes);
    if (!sharedFile(deps) || !done.includes("pi"))
      pluginProxy(deps, "omp").install();
    // Pi's step just wrote the one file both load.
    if (sharedFile(deps) && done.includes("pi")) return "done";
    writeAdapterAsset(
      paths(deps).busDir,
      paths(deps).omp,
      withHome(deps.assets.pi, movedHome(deps)),
    );
    return "done";
  },

  // config.toml is shared with the Codex app: only our table is edited.
  async codex(deps, notes) {
    if (!codexHere(deps)) return "absent";
    const p = paths(deps);
    const entry = codexEntry(deps.busBin, deps.home, p.busDir);
    const dest = target(p.codex);
    const { text, doc } = readToml(p.codex);
    const next = upsertCodexEntry(p.codex, text, doc, entry);
    if (next !== text) {
      const bak = `${p.codex}.oa-bus.bak`;
      if (text !== "" && !present(bak))
        writeAtomic(bak, text, statSync(dest).mode & 0o777);
      writeAtomic(p.codex, next);
    }
    // The daemon wakes idle threads with the user's own codex (C26d).
    const bin = findCodexBin({ path: deps.env?.PATH, app: deps.codexApp });
    if (bin) {
      const pin = codexBinPin(bin);
      let had = "";
      try {
        had = readFileSync(p.codexBin, "utf8");
      } catch {}
      if (had !== pin) writeAtomic(p.codexBin, pin, 0o600);
    } else {
      rmSync(p.codexBin, { force: true });
      notes.push(CODEX_NO_BIN);
    }
    await codexEntryStep(deps, notes);
    const hooksPath = codexHooks(deps.home, deps.env ?? {});
    if (habitsOff(p.busDir) || !CODEX_HOOK_ENABLED) {
      const hook = uninstallCodexHook(hooksPath, p.codexHookOwner);
      if (hook.note) notes.push(hook.note);
    } else {
      const hook = installCodexHook(
        hooksPath,
        codexHookCommand(deps.busBin, deps.home, p.busDir),
        p.codexHookOwner,
      );
      if (hook.note) notes.push(hook.note);
      if (hook.status === "added" || hook.status === "updated")
        notes.push(CODEX_HOOK_TRUST_LINE);
    }
    return "done";
  },

  // Hermes loads a Python plugin folder; its own CLI enables it.
  async hermes(deps) {
    const state = await installHermes(deps);
    if (state === "done") pluginProxy(deps, "hermes").install();
    return state;
  },

  // OpenClaw loads a native plugin folder; its own CLI installs and enables it.
  async openclaw(deps, notes) {
    const state = await installOpenclaw(deps, notes);
    if (state === "done") pluginProxy(deps, "openclaw").install();
    return state;
  },

  // agy's mcp_config.json is JSONC: only our entry is edited, the rest stays
  // byte for byte. `agy mcp add` would rewrite the whole file.
  async antigravity(deps, notes) {
    const p = paths(deps);
    const standalone = hasStandaloneAgy(deps);
    const t3Configs = discoverT3AgyMcpConfigs(deps.home, deps.env);
    if (!standalone && t3Configs.length === 0) return "absent";
    return withAgyConfigLock(deps.home, () => {
      const server = agyServer(deps.busBin);
      // agy S2b: pinned like the hook, default home too, so the oa_bus tools
      // read the conversation file the hook wrote, whatever agy's own env says.
      const home = agyHookHome(deps);
      if (standalone) {
        const text = readAgy(p.agyMcp);
        const next = upsertAgyMcp(text, NAME, server, home);
        target(p.agyMcp);
        const record = readRecord(p.record);
        const made = missing(text.replace(/^\uFEFF/, ""), [["mcpServers"]]);
        if (made.length > 0 && record[p.agyMcp] === undefined)
          writeRecord(p.record, record, { ...record, [p.agyMcp]: made });
        saveAgy(p.agyMcp, text, next, (d) => agyEntryIs(d, server, home));
        // agy S2: the plugin whose SessionStart hook joins each conversation.
        installAgyPlugin(
          deps.home,
          agyPluginFiles(deps.busBin, agyHookHome(deps)),
        );
        // agy S3: the one always-allow rule, for exactly the watcher's line.
        installAgyRule(
          deps.home,
          p.busDir,
          agyWatchCommand(deps.busBin, agyHookHome(deps)),
        );
        agyPagesStep(deps, notes);
      }
      const t3Home = resolveT3CodeHome(deps.env, deps.home);
      let t3Succeeded = false;
      const t3Errors: string[] = [];
      for (const file of t3Configs) {
        try {
          const text = readT3Agy(file, t3Home);
          const next = upsertAgyMcp(text, NAME, server, home);
          const record = readRecord(p.record);
          const made = missing(text.replace(/^\uFEFF/, ""), [["mcpServers"]]);
          if (made.length > 0 && record[file] === undefined)
            writeRecord(p.record, record, { ...record, [file]: made });
          saveT3Agy(
            file,
            text,
            next,
            (d) => agyEntryIs(d, server, home),
            t3Home,
          );
          t3Succeeded = true;
          try {
            notes.push(
              ...installAgyEntries(t3AgyEntryIo(deps, file), agyTargets(deps))
                .notes,
            );
          } catch (e) {
            notes.push(
              `could not set up the Open Artifacts entry in ${file}: ${e instanceof Error ? e.message : String(e)}`,
            );
          }
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          t3Errors.push(msg);
          notes.push(
            `could not configure T3 Code Antigravity config ${file}: ${msg}`,
          );
        }
      }
      if (!standalone && !t3Succeeded && t3Errors.length > 0) {
        throw new Error(t3Errors[0]);
      }
      return "done" as const;
    });
  },

  async freehand(deps, notes) {
    if (!hasFreehand(deps)) return "absent";
    const r = installFreehand({
      home: deps.home,
      busHome: deps.busHome,
      env: deps.env,
      busBin: deps.busBin,
      hub: signedOrigin(deps) ? undefined : deps.hub,
    });
    if (r.ok) pluginProxy(deps, "freehand").install();
    notes.push(...r.notes);
    if (!r.ok) throw new Error(r.notes[0] ?? "FreeHand config is malformed");
    return "done";
  },

  async t3code(deps, notes) {
    if (!deps.t3codeOauth && !hasT3Code(deps)) return "absent";
    const r = await installT3Code({
      home: deps.home,
      busHome: deps.busHome,
      env: deps.env,
      which: deps.which,
      exec: deps.exec,
      fetch: deps.fetch,
      openBrowser: deps.openBrowser,
      ...(deps.t3codeOauth ? { preferOAuth: true } : {}),
      ...(deps.print ? { print: deps.print } : {}),
    });
    if (!r.ok) {
      if (r.authFailed) notes.push(T3CODE_AUTH_FAILED);
      throw new Error(r.notes[0] ?? "Could not issue T3 Code token");
    }
    notes.push(...r.notes);
    return "done";
  },
};

// Uninstall works from the files, so it also cleans up after a harness the
// user removed first; the binaries are used only when present.
const uninstall: Record<Harness, Step> = {
  async "kimi-work"(deps) {
    return uninstallStdio(deps, "kimi-work");
  },
  async "gemini-cli"(deps) {
    return uninstallStdio(deps, "gemini-cli");
  },
  async claude(deps, notes) {
    // The user's entry goes back first; it is not the oa_bus entry below.
    try {
      uninstallProof(proofIo(deps), movedHome(deps));
    } catch (e) {
      notes.push(
        `could not take the proof helper off the Claude entry: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
    const path = paths(deps).claude;
    // Nothing to remove: say nothing was removed, whatever the CLI exits with.
    // A file that cannot be read is no proof of that: the CLI gets its turn.
    let claudeDoc: Doc | undefined;
    try {
      claudeDoc = readDoc(path);
    } catch {}
    if (claudeDoc !== undefined) {
      const entry = (claudeDoc.mcpServers as Doc | undefined)?.[NAME];
      if (entry === undefined) return "none";
      if (isObj(entry) && !ownsMcpEntry(entry, deps)) return "none";
    }
    if (deps.which("claude")) {
      const r = await run(deps, "claude", [
        "mcp",
        "remove",
        "--scope",
        "user",
        NAME,
      ]);
      if (r.code === 0) return "done";
    }
    // Always re-read after the CLI attempt so concurrent edits or re-pins to
    // another bus home made during a failed CLI call are never clobbered.
    const doc = readDoc(path);
    const entry = (doc.mcpServers as Doc | undefined)?.[NAME];
    if (entry === undefined) return "none";
    if (isObj(entry) && !ownsMcpEntry(entry, deps)) return "none";
    if (!save(path, doc, removeMcpServer(doc, NAME))) return "none";
    notes.push(`removed oa_bus from ${path} directly`);
    return "done";
  },

  async opencode(deps, notes) {
    const p = paths(deps);
    // The entry goes back first: it is the user's, and works without the proxy.
    let restored = false;
    try {
      restored = pluginProxy(deps, "opencode").restore();
      restored = restoreOcEntry(ocEntryIo(deps)) || restored;
    } catch (e) {
      // The moved file stays, so a second uninstall can put it back.
      notes.push(
        `Kept ${p.opencodeEntry}: could not put the Open Artifacts entry back in OpenCode's config (${e instanceof Error ? e.message : String(e)}). Fix that file, then run uninstall again.`,
      );
      throw new Error("kept the proxy, the entry is still moved");
    }
    const record = readRecord(p.record);
    // Drop what install created once it is empty again, deepest first.
    const prune = (file: string, text: string) =>
      [...(record[file] ?? [])]
        .sort((a, b) => b.length - a.length)
        .reduce(removeIfEmpty, text);
    const edits = [...p.opencodeConfigs.filter(present), p.opencodeCli].map(
      (file) => {
        const before = readJsonc(file);
        if (file === p.opencodeCli) {
          return {
            file,
            before,
            next: prune(file, removePlugin(before, p.opencodePlugin)),
            owned: true,
            removeNested: false,
            removeLegacy: false,
          };
        }
        const doc = parseJsonc(before, file);
        const mcp = doc.mcp;
        if (mcp !== undefined && !isObj(mcp)) {
          throw new Error("mcp is not an object");
        }
        const mcpServers = mcp?.servers;
        if (mcpServers !== undefined && !isObj(mcpServers)) {
          throw new Error("mcp.servers is not an object");
        }
        const ocOpts = {
          envKey: "environment" as const,
          argsKey: "command" as const,
        };
        const nested = mcpServers?.[NAME];
        const legacy = mcp?.[NAME];
        const removeNested =
          nested !== undefined &&
          (!isObj(nested) || ownsMcpEntry(nested, deps, ocOpts));
        const removeLegacy =
          legacy !== undefined &&
          (!isObj(legacy) || ownsMcpEntry(legacy, deps, ocOpts));
        const keptForeign =
          (nested !== undefined && !removeNested) ||
          (legacy !== undefined && !removeLegacy);
        let next = before;
        if (removeNested) {
          next = removeJsoncValue(next, ["mcp", "servers", NAME]);
        }
        if (removeLegacy) {
          next = removeJsoncValue(next, ["mcp", NAME]);
        }
        if (removeNested || removeLegacy || !keptForeign) {
          next = prune(file, next);
        }
        return {
          file,
          before,
          next,
          owned: removeNested || removeLegacy || !keptForeign,
          removeNested,
          removeLegacy,
        };
      },
    );
    // Configs first, the plugin folder last: a failed save must not leave
    // cli.json pointing at a folder that is gone.
    const saved = edits.map(
      ({ file, before, next, removeNested, removeLegacy }) =>
        saveText(file, before, next, (d) =>
          file === p.opencodeCli
            ? !listed(d, p.opencodePlugin)
            : (!removeNested || servers(d)?.[NAME] === undefined) &&
              (!removeLegacy ||
                (d.mcp as Doc | undefined)?.[NAME] === undefined),
        ),
    );
    const left = { ...record };
    for (const { file, owned } of edits) if (owned) delete left[file];
    writeRecord(p.record, record, left);
    const hadPlugin = existsSync(p.opencodePlugin);
    rmSync(p.opencodePlugin, { recursive: true, force: true });
    const hadV1 =
      existsSync(p.opencodeV1Plugin) &&
      homed(p.opencodeV1Plugin, movedHome(deps));
    if (hadV1) rmSync(p.opencodeV1Plugin, { force: true });
    const touchedV2 = saved.some(Boolean) || hadPlugin || restored;
    if (!touchedV2 && !hadV1) return "none";
    if (touchedV2 && deps.which("opencode"))
      await restartOpencode(deps, notes, true);
    // No config named Open Artifacts bus any more: only our v2 plugin folder was left.
    return saved.some(Boolean) || restored || hadV1 ? "done" : "folder";
  },

  async cyberstrike(deps) {
    pluginProxy(deps, "cyberstrike").restore();
    const path = paths(deps).cyberstrikePlugin;
    if (!existsSync(path) || !homed(path, movedHome(deps))) return "none";
    rmSync(path, { force: true });
    return "done";
  },

  async pi(deps, notes) {
    // The entry goes back first: it is the user's, and works without the extension.
    const io = piEntryIo(deps);
    let restored = false;
    try {
      restored = pluginProxy(deps, "pi").restore();
      restored = restoreEntry(io) || restored;
    } catch (e) {
      // The extension and the moved file stay, so Pi keeps its Open Artifacts tools.
      notes.push(
        `Kept the Pi extension and ${io.moved}: could not put the Open Artifacts entry back in ${io.file} (${e instanceof Error ? e.message : String(e)}). Fix that file, then run uninstall again.`,
      );
      throw new Error("kept the extension, the entry is still moved");
    }
    const path = paths(deps).pi;
    if (!existsSync(path) || !homed(path, movedHome(deps)))
      return restored ? "done" : "none";
    rmSync(path, { force: true });
    return "done";
  },

  async omp(deps, _notes, done) {
    pluginProxy(deps, "omp").restore();
    rmSync(paths(deps).ompOrigin, { force: true });
    // Pi's step removed the one file both loaded, or kept it for the entry it could not put back.
    if (sharedFile(deps) && done.includes("pi")) return "done";
    if (sharedFile(deps) && existsSync(paths(deps).piEntry)) return "none";
    const path = paths(deps).omp;
    if (!existsSync(path) || !homed(path, movedHome(deps))) return "none";
    rmSync(path, { force: true });
    return "done";
  },

  async codex(deps, notes) {
    const p = paths(deps);
    let saved = false;
    // The user's entry goes back first: it is theirs, and works without us.
    try {
      saved = restoreCxEntry(cxEntryIo(deps));
    } catch (e) {
      notes.push(
        `Kept ${p.codexEntry}: could not put the Open Artifacts entry back in ${p.codex} (${e instanceof Error ? e.message : String(e)}). Fix that file, then run uninstall again.`,
      );
      throw new Error("kept the entry, it is still swapped");
    }
    if (present(p.codex)) {
      const { text, doc } = readToml(p.codex);
      const entry = codexEntryOf(doc);
      if (isObj(entry) && ownsMcpEntry(entry, deps)) {
        const next = removeCodexEntry(p.codex, text, doc);
        if (next !== text) {
          writeAtomic(p.codex, next);
          saved = true;
        }
      }
    }
    const hook = uninstallCodexHook(
      codexHooks(deps.home, deps.env ?? {}),
      p.codexHookOwner,
    );
    if (hook.note) notes.push(hook.note);
    if (hook.removed) saved = true;
    // The config first: the pin goes only once the entry is gone.
    const pinned = present(p.codexBin);
    rmSync(p.codexBin, { force: true });
    return saved || pinned ? "done" : "none";
  },

  async hermes(deps, notes) {
    pluginProxy(deps, "hermes").restore();
    return uninstallHermes(deps, notes);
  },

  async openclaw(deps, notes) {
    pluginProxy(deps, "openclaw").restore();
    return uninstallOpenclaw(deps, notes);
  },

  async antigravity(deps, notes) {
    const p = paths(deps);
    return withAgyConfigLock(deps.home, (): "done" | "none" => {
      // Only our marked folder goes, and only when this bus home owns it (#3201).
      const folder = uninstallAgyPlugin(deps.home, agyHookHome(deps));
      // agy S5: the user's pages entries go back first, byte for byte.
      let put = false;
      try {
        const r = restoreAgyEntries(agyEntryIo(deps));
        put = r.restored.length > 0;
        notes.push(...r.notes);
      } catch (e) {
        notes.push(
          `could not put your Open Artifacts entry back in ${p.agyMcp}: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
      // agy S3: our rule, and only ours, leaves agy's settings.
      const rule = uninstallAgyRule(
        deps.home,
        p.busDir,
        agyWatchCommand(deps.busBin, agyHookHome(deps)),
      );
      const plugin = folder || rule;
      let saved = false;
      if (present(p.agyMcp)) {
        const before = readAgy(p.agyMcp);
        const doc = parseAgyMcp(before, p.agyMcp);
        const record = readRecord(p.record);
        if (agyEntryOwnedForUninstall(doc, deps, true)) {
          const next = (record[p.agyMcp] ?? []).reduce(
            removeAgyIfEmpty,
            removeAgyMcp(before, NAME),
          );
          saved = saveAgy(
            p.agyMcp,
            before,
            next,
            (d) => (d.mcpServers as Doc | undefined)?.[NAME] === undefined,
          );
          if (record[p.agyMcp] !== undefined) {
            const { [p.agyMcp]: _, ...left } = record;
            writeRecord(p.record, record, left);
          }
        } else if (put && record[p.agyMcp] !== undefined) {
          const next = (record[p.agyMcp] ?? []).reduce(
            removeAgyIfEmpty,
            before,
          );
          saved = saveAgy(p.agyMcp, before, next, () => true);
          const { [p.agyMcp]: _, ...left } = record;
          writeRecord(p.record, record, left);
        }
      }
      const t3Home = resolveT3CodeHome(deps.env, deps.home);
      let t3Changed = false;
      const t3Errors: string[] = [];
      for (const file of discoverT3AgyMcpConfigs(deps.home, deps.env)) {
        try {
          // Validate trust chain and JSON up front so a corrupt file fails once
          // and never aborts cleanup of healthy sibling providers.
          readT3Agy(file, t3Home);
          let restoredProxy = false;
          try {
            const r = restoreAgyEntries(t3AgyEntryIo(deps, file));
            if (r.restored.length > 0) {
              t3Changed = true;
              restoredProxy = true;
            }
            notes.push(...r.notes);
          } catch (e) {
            notes.push(
              `could not put your Open Artifacts entry back in ${file}: ${e instanceof Error ? e.message : String(e)}`,
            );
          }
          const before = readT3Agy(file, t3Home);
          const doc = parseT3AgyMcp(before, file);
          const record = readRecord(p.record);
          if (agyEntryOwnedForUninstall(doc, deps, false)) {
            const next = (record[file] ?? []).reduce(
              removeAgyIfEmpty,
              removeAgyMcp(before, NAME),
            );
            if (
              saveT3Agy(
                file,
                before,
                next,
                (d) => (d.mcpServers as Doc | undefined)?.[NAME] === undefined,
                t3Home,
              )
            ) {
              t3Changed = true;
            }
            if (record[file] !== undefined) {
              const { [file]: _, ...left } = record;
              writeRecord(p.record, record, left);
            }
          } else if (restoredProxy && record[file] !== undefined) {
            const next = (record[file] ?? []).reduce(removeAgyIfEmpty, before);
            if (saveT3Agy(file, before, next, () => true, t3Home)) {
              t3Changed = true;
            }
            const { [file]: _, ...left } = record;
            writeRecord(p.record, record, left);
          }
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          t3Errors.push(msg);
          notes.push(
            `could not clean up T3 Code Antigravity config ${file}: ${msg}`,
          );
        }
      }
      try {
        rmdirSync(join(p.busDir, "t3-agy-pages-entries"));
      } catch {}
      if (saved || put || plugin || t3Changed) return "done";
      if (t3Errors.length > 0) throw new Error(t3Errors[0]);
      return "none";
    });
  },

  async freehand(deps, notes) {
    pluginProxy(deps, "freehand").restore();
    const r = uninstallFreehand({
      home: deps.home,
      busHome: deps.busHome,
      busBin: deps.busBin,
      env: deps.env,
    });
    notes.push(...r.notes);
    return r.changed ? "done" : "none";
  },

  async t3code(deps, notes) {
    const r = uninstallT3Code({
      home: deps.home,
      busHome: deps.busHome,
    });
    notes.push(...r.notes);
    return r.changed ? "done" : "none";
  },
};

async function each(
  steps: Record<Harness, Step>,
  deps: AdapterDeps,
  notes: string[],
) {
  const done: Harness[] = [];
  const folder: Harness[] = [];
  const absent: Harness[] = [];
  const skipped: Skipped[] = [];
  let opencodeChanged = false;
  for (const h of INSTALL_ORDER) {
    try {
      const r = await steps[h](deps, notes, done);
      if (r === "opencode-restart") opencodeChanged = true;
      if (r === "done" || r === "opencode-restart") done.push(h);
      if (r === "folder") folder.push(h);
      if (r === "absent") absent.push(h);
    } catch (e) {
      skipped.push({
        harness: h,
        reason: e instanceof Error ? e.message : String(e),
      });
    }
  }
  return { done, folder, absent, skipped, opencodeChanged };
}

const T3CODE_AUTH_FAILED = "t3code-auth-failed";

/** Notes the commands do not already show with their own line (a flag of the result). */
export const unshownNotes = (notes: string[]) =>
  notes.filter(
    (n) =>
      n !== CODEX_NO_BIN &&
      n !== HERMES_NO_CLI &&
      n !== OPENCLAW_NO_CLI &&
      n !== OPENCLAW_NIX &&
      n !== T3CODE_AUTH_FAILED &&
      // The service line says it, and the removal is already in "Removed from".
      n !== OC_RESTARTED &&
      n !== OC_MANUAL &&
      n !== OC_ISOLATED &&
      n !== OC_V1_INSTALLED &&
      !n.startsWith(RESTART_FAILED) &&
      !n.startsWith("removed oa_bus from "),
  );

/** Wire the enrolled target. Returns whether the v2 OpenCode service needs a restart. */
export async function wireAddedProxy(
  deps: ProxyDeps,
  harnesses: Harness[],
  target: { origin: string; name: string },
  notes: string[],
) {
  const d = { ...deps, hub: target.origin };
  if (
    !enrolledProxyTargets(d.busHome ?? join(d.home, ".oa-bus")).some(
      (t) => t.origin === target.origin && t.name === target.name,
    )
  )
    return false;
  const defaultName = `open-artifacts-${target.name}`;
  let restart = false;
  for (const h of harnesses) {
    try {
      if (h === "claude") {
        const io = proofIo(d);
        io.file = readProofRecord(io.record).config ?? io.file;
        notes.push(
          ...installProof(io, target.origin, d.busBin, movedHome(d), {
            machine: true,
            defaultName,
            configDir: d.env?.CLAUDE_CONFIG_DIR,
            instance: { name: target.name, hub: target.origin },
            stopped: stoppedBus(d, false),
          }).notes,
        );
      } else if (h === "antigravity") {
        await withAgyConfigLock(d.home, () => {
          const t3Configs = discoverT3AgyMcpConfigs(d.home, d.env);
          if (present(paths(d).agyMcp) || t3Configs.length === 0) {
            const io = agyEntryIo(d);
            if (io.machine)
              notes.push(
                ...installAgyEntries(io, [{ ...target, create: true }]).notes,
              );
          }
          for (const file of t3Configs) {
            try {
              const io = t3AgyEntryIo(d, file);
              if (io.machine)
                notes.push(
                  ...installAgyEntries(io, [{ ...target, create: true }]).notes,
                );
            } catch (e) {
              notes.push(
                `antigravity: could not wire ${target.origin} in ${file}: ${e instanceof Error ? e.message : String(e)}`,
              );
            }
          }
        });
      } else if (h === "codex") {
        await codexEntryStep(d, notes, defaultName);
      } else if (h === "t3code" || isStdioHarness(h)) {
      } else {
        if (h === "omp" && sharedFile(d) && harnesses.includes("pi")) continue;
        if (h === "pi") {
          const io = piEntryIo(d);
          if (movedPiOrigin(io) === target.origin) restoreEntry(io);
        }
        const version =
          h === "opencode" ? await opencodeVersion(d.exec) : undefined;
        if (h === "opencode" && !version)
          throw new Error("could not read OpenCode version");
        const v2 = version !== undefined && supportsPromptId(version);
        if (h === "opencode" && !v2 && !supportsOpenCodeV1(version)) continue;
        if ((h === "opencode" && !v2) || h === "cyberstrike")
          opencodeV1Origin(deps, notes);
        if (pluginProxy(d, h, v2).install(defaultName) && v2) restart = true;
      }
    } catch (e) {
      notes.push(
        `${h}: could not wire ${target.origin}: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }
  return restart;
}

/** Registers Open Artifacts bus with every harness on PATH; a broken one is skipped, never clobbered. */
export async function installAdapters(
  deps: AdapterDeps,
): Promise<InstallResult> {
  const notes: string[] = [];
  const signed = machineProxyOrigin(deps.busHome ?? join(deps.home, ".oa-bus"));
  const { done, absent, skipped, opencodeChanged } = await each(
    install,
    deps.hub === undefined && signed ? { ...deps, hub: signed } : deps,
    notes,
  );
  let restart = opencodeChanged;
  for (const { origin, name } of enrolledProxyTargets(
    deps.busHome ?? join(deps.home, ".oa-bus"),
  )) {
    if (name && (await wireAddedProxy(deps, done, { origin, name }, notes)))
      restart = true;
  }
  await restartOpencode(deps, notes, restart);
  const t3codeFailure = skipped.find((s) => s.harness === "t3code");
  return {
    installed: done,
    absent,
    skipped,
    notes,
    opencodeV1: done.includes("opencode") && notes.includes(OC_V1_INSTALLED),
    cyberstrikeRestart: done.includes("cyberstrike"),
    opencodeRestarted: notes.includes(OC_RESTARTED),
    opencodeRestartByUser:
      notes.includes(OC_MANUAL) || notes.includes(OC_ISOLATED),
    opencodeIsolated: notes.includes(OC_ISOLATED),
    ...(done.includes("pi") && done.includes("omp") && sharedFile(deps)
      ? { sharedPiFile: paths(deps).pi }
      : {}),
    codexNoWake: done.includes("codex") && notes.includes(CODEX_NO_BIN),
    hermesRestart: done.includes("hermes"),
    openclawRestart: done.includes("openclaw"),
    openclawNix: notes.includes(OPENCLAW_NIX),
    ...(t3codeFailure &&
    (deps.t3codeOauth || notes.includes(T3CODE_AUTH_FAILED))
      ? { t3codeAuthFailed: t3codeFailure.reason }
      : {}),
  };
}

/** Removes exactly what install added: our entry names and our files. */
export async function uninstallAdapters(
  deps: AdapterDeps,
): Promise<UninstallResult> {
  const notes: string[] = [];
  const { done, folder, skipped } = await each(uninstall, deps, notes);
  return {
    removed: done,
    folderOnly: folder,
    skipped,
    notes,
    opencodeRestarted: notes.includes(OC_RESTARTED),
    opencodeRestartByUser:
      notes.includes(OC_MANUAL) || notes.includes(OC_ISOLATED),
    opencodeIsolated: notes.includes(OC_ISOLATED),
    hermesNoCli: notes.includes(HERMES_NO_CLI),
    openclawNoCli: notes.includes(OPENCLAW_NO_CLI),
    openclawNix: notes.includes(OPENCLAW_NIX),
  };
}

/**
 * Read-only (#1856): a proxy entry in OpenCode's config whose program is gone,
 * so the user's Open Artifacts tools in OpenCode would not start.
 */
export function opencodeProxyProblem(
  deps: Pick<AdapterDeps, "home" | "env" | "which"> & { busHome?: string },
): { name: string; missing: string } | undefined {
  const p = paths(deps as AdapterDeps);
  for (const f of p.opencodeConfigs.filter(present))
    try {
      for (const { name, entry } of proxyEntries(readFileSync(f, "utf8"))) {
        const missing = proxyProgramMissing(entry, undefined, deps.which);
        if (missing !== undefined) return { name, missing };
      }
    } catch {}
  return undefined;
}

export function opencodeV1Configured(
  deps: Pick<AdapterDeps, "home" | "busHome" | "env">,
): boolean {
  const p = paths(deps as AdapterDeps);
  return homed(p.opencodeV1Plugin, movedHome(deps));
}

export function opencodeV2Configured(
  deps: Pick<AdapterDeps, "home" | "busHome" | "env">,
): boolean {
  try {
    const p = paths(deps as AdapterDeps);
    const ob = movedHome(deps);
    const homeOf = (env: unknown): string | undefined =>
      typeof env === "object" && env !== null
        ? ((env as Doc).OA_BUS_HOME as string | undefined)
        : undefined;
    return (
      p.opencodeConfigs.filter(present).some((f) => {
        const d = parseJsonc(readFileSync(f, "utf8"), f);
        const e = (servers(d)?.[NAME] ?? (d.mcp as Doc | undefined)?.[NAME]) as
          | Doc
          | undefined;
        return e !== undefined && homeOf(e.environment) === ob;
      }) &&
      listed(
        parseJsonc(readFileSync(p.opencodeCli, "utf8"), p.opencodeCli),
        p.opencodePlugin,
      ) &&
      homed(join(p.opencodePlugin, "tui.js"), ob)
    );
  } catch {
    return false;
  }
}

export type AdapterState = "configured" | "missing" | "absent";

/** Read-only: whether each harness on PATH has Open Artifacts bus registered. Never execs. */
export function checkAdapters(
  deps: Pick<AdapterDeps, "home" | "busHome" | "env" | "which" | "codexApp"> & {
    /** The shipped Hermes plugin folder to compare with; the package's own by default. */
    hermesPlugin?: string;
    /** The shipped OpenClaw plugin folder to compare with; the package's own by default. */
    openclawPlugin?: string;
    /** The argv entries run, when known without writing: Codex's command is compared too. */
    busBin?: string[];
  },
): Record<Harness, AdapterState> {
  const p = paths(deps as AdapterDeps);
  const safely = (f: () => boolean) => {
    try {
      return f();
    } catch {
      return false;
    }
  };
  // The extension must set the home it was installed for, and only that.
  const homeOf = (env: unknown): string | undefined =>
    typeof env === "object" && env !== null
      ? ((env as Doc).OA_BUS_HOME as string | undefined)
      : undefined;
  const ob = movedHome(deps);
  const state = (h: Harness, ok: () => boolean): AdapterState =>
    !(h === "omp"
      ? hasOmp(deps)
      : h === "codex"
        ? codexHere(deps)
        : h === "cyberstrike"
          ? hasCyberstrike(deps)
          : h === "openclaw"
            ? // Plugin commands are off in Nix mode: nothing here to wire.
              deps.which(h) && !openclawNix(deps.env)
            : h === "antigravity"
              ? hasAgy(deps)
              : h === "freehand"
                ? hasFreehand(deps)
                : h === "t3code"
                  ? hasT3Code(deps)
                  : deps.which(h))
      ? "absent"
      : safely(ok)
        ? "configured"
        : "missing";
  return {
    claude: state("claude", () => {
      const e = (readDoc(p.claude).mcpServers as Doc | undefined)?.[NAME] as
        | Doc
        | undefined;
      return e !== undefined && homeOf(e.env) === movedHome(deps);
    }),
    opencode: state(
      "opencode",
      () =>
        homed(p.opencodeV1Plugin, ob) ||
        (p.opencodeConfigs.filter(present).some((f) => {
          const d = parseJsonc(readFileSync(f, "utf8"), f);
          const e = (servers(d)?.[NAME] ??
            (d.mcp as Doc | undefined)?.[NAME]) as Doc | undefined;
          return e !== undefined && homeOf(e.environment) === movedHome(deps);
        }) &&
          listed(
            parseJsonc(readFileSync(p.opencodeCli, "utf8"), p.opencodeCli),
            p.opencodePlugin,
          ) &&
          homed(join(p.opencodePlugin, "tui.js"), ob)),
    ),
    cyberstrike: state("cyberstrike", () => homed(p.cyberstrikePlugin, ob)),
    pi: state("pi", () => homed(p.pi, ob)),
    omp: state("omp", () => homed(p.omp, ob)),
    codex: state("codex", () => {
      const current = codexEntryOf(readToml(p.codex).doc);
      if (
        entryIs(
          current,
          codexEntry(
            // Unknown: only its place is compared.
            deps.busBin ?? ["oa-bus"],
            deps.home,
            p.busDir,
          ),
          deps.busBin !== undefined,
        )
      )
        return true;
      // Desktop pins both its own runtime and the default OA_BUS_HOME (#4850).
      const busBin = desktopCodexBin(p.busDir);
      return (
        isDeepStrictEqual(
          current,
          desktopBusServer("codex", {
            home: deps.home,
            busHome: p.busDir,
            busBin,
          }),
        ) && busBin.every(present)
      );
    }),
    // Files only (this never execs): whether Hermes enabled it is hermesEnabled's.
    hermes: state(
      "hermes",
      () =>
        pluginState(
          hermesPluginDir(deps.home, deps.env ?? {}),
          deps.hermesPlugin ?? HERMES_PLUGIN,
        ) === "current",
    ),
    // Files only: whether OpenClaw lists it as enabled and loaded is openclawVerify's.
    openclaw: state(
      "openclaw",
      () =>
        openclawPluginState(
          openclawPluginDir(deps.home, deps.env ?? {}),
          deps.openclawPlugin ?? OPENCLAW_PLUGIN,
        ) === "current",
    ),
    antigravity: state("antigravity", () => {
      const standaloneOk =
        !hasStandaloneAgy(deps) ||
        (agyEntryIs(
          parseAgyMcp(
            readRegularFileNonBlocking(p.agyMcp, { noFollow: true }),
            p.agyMcp,
          ),
          deps.busBin === undefined ? undefined : agyServer(deps.busBin),
          agyHookHome(deps),
        ) &&
          // agy S2: and the plugin whose hook joins each conversation.
          agyPluginState(
            deps.home,
            deps.busBin === undefined
              ? undefined
              : agyPluginFiles(deps.busBin, agyHookHome(deps)),
          ) === "current");
      return standaloneOk && t3AgyConfigsConfigured(deps);
    }),
    freehand: state("freehand", () =>
      isFreehandConfigured({
        home: deps.home,
        busHome: deps.busHome,
        ...(deps.busBin !== undefined ? { busBin: deps.busBin } : {}),
        env: deps.env,
      }),
    ),
    t3code: state(
      "t3code",
      () =>
        isT3CodeConfigured({
          home: deps.home,
          busHome: deps.busHome,
        }) && t3AgyConfigsConfigured(deps),
    ),
    "kimi-work": stdioState(deps, "kimi-work"),
    "gemini-cli": stdioState(deps, "gemini-cli"),
  };
}

export type T3AgyConfigProblem =
  | { file: string; problem: "missing-config" }
  | { file: string; problem: "untrusted"; reason: string }
  | { file: string; problem: "malformed" }
  | { file: string; problem: "disabled" }
  | { file: string; problem: "missing-oa-bus" }
  | { file: string; problem: "missing-proxy"; origin: string }
  | {
      file: string;
      problem: "missing-executable";
      name: string;
      missing: string;
    };

function t3ExecutableExists(
  part: string,
  isPrimaryCommand: boolean,
  which?: (cmd: string) => boolean,
): boolean {
  if (part.trim() === "") return false;
  if (isAbsolute(part)) {
    try {
      const st = statSync(part);
      if (!st.isFile()) return false;
      if (isPrimaryCommand && process.platform !== "win32") {
        accessSync(part, constants.X_OK);
      }
      return true;
    } catch {
      return false;
    }
  }
  return which ? which(part) : true;
}

function t3EntryMissingExecutable(
  entry: Doc,
  subcommandIdx: number,
  which?: (cmd: string) => boolean,
): string | undefined {
  if (typeof entry.command !== "string" || entry.command.trim() === "") {
    return "(empty command)";
  }
  if (!t3ExecutableExists(entry.command, true, which)) return entry.command;
  const args = Array.isArray(entry.args) ? (entry.args as unknown[]) : [];
  for (const part of args.slice(0, subcommandIdx)) {
    if (typeof part !== "string" || !part || part.startsWith("-")) continue;
    if (!t3ExecutableExists(part, false, which)) return part;
  }
  return undefined;
}

/**
 * Read-only, for checkAdapters and doctor: inspects all discovered T3 Code
 * isolated Antigravity provider directories and `mcp_config.json` files and
 * reports missing `config/mcp_config.json`, malformed JSON (including non-empty
 * whitespace-only files), missing `oa_bus`, disabled `oa_bus`, missing enrolled
 * `mcp-artifacts` proxy entries, and commands pointing to nonexistent executables.
 */
export function inspectT3AgyConfigs(
  deps: Pick<AdapterDeps, "home" | "busHome" | "env"> & {
    busBin?: string[];
    which?: (cmd: string) => boolean;
  },
): { configs: string[]; problems: T3AgyConfigProblem[] } {
  const providers = discoverT3AgyProviders(deps.home, deps.env);
  if (providers.length === 0) return { configs: [], problems: [] };
  const t3Home = resolveT3CodeHome(deps.env, deps.home);
  const p = paths(deps as AdapterDeps);
  const targets = enrolledProxyTargets(p.busDir);
  const server = deps.busBin === undefined ? undefined : agyServer(deps.busBin);
  const hookHome = agyHookHome(deps);
  const moved = movedHome(deps);
  const configs: string[] = [];
  const problems: T3AgyConfigProblem[] = [];

  for (const provider of providers) {
    if (provider.status === "missing-config") {
      problems.push({ file: provider.mcpFile, problem: "missing-config" });
      continue;
    }
    if (provider.status === "untrusted") {
      problems.push({
        file: provider.mcpFile,
        problem: "untrusted",
        reason: provider.reason,
      });
      continue;
    }
    const file = provider.mcpFile;
    configs.push(file);
    let doc: Doc;
    try {
      doc = parseT3AgyMcp(readRegularNoFollow(file, { rootDir: t3Home }), file);
    } catch {
      problems.push({ file, problem: "malformed" });
      continue;
    }
    const mcpServers = doc.mcpServers;
    if (
      mcpServers !== undefined &&
      (typeof mcpServers !== "object" ||
        mcpServers === null ||
        Array.isArray(mcpServers))
    ) {
      problems.push({ file, problem: "malformed" });
      continue;
    }
    const map = (mcpServers as Doc | undefined) ?? {};
    const oa = map[NAME] as Doc | undefined;
    if (oa !== undefined && !isObj(oa)) {
      problems.push({ file, problem: "malformed" });
      continue;
    }
    if (!agyEntryIs(doc, server, hookHome)) {
      problems.push({ file, problem: "missing-oa-bus" });
    } else if (oa?.disabled === true) {
      problems.push({ file, problem: "disabled" });
    } else if (oa) {
      const args = Array.isArray(oa.args) ? (oa.args as unknown[]) : [];
      const mcpIdx = args.lastIndexOf("mcp");
      const missingBin = t3EntryMissingExecutable(
        oa,
        mcpIdx >= 0 ? mcpIdx : 0,
        deps.which,
      );
      if (missingBin !== undefined) {
        problems.push({
          file,
          problem: "missing-executable",
          name: NAME,
          missing: missingBin,
        });
      }
    }
    for (const [name, e] of Object.entries(map)) {
      if (!isObj(e) || e.disabled === true) continue;
      if (!Array.isArray(e.args)) continue;
      const args = e.args as unknown[];
      const proxyIdx = Math.max(
        args.lastIndexOf("mcp-artifacts"),
        args.lastIndexOf("mcp-proxy"),
      );
      if (proxyIdx < 0) continue;
      const missingBin = t3EntryMissingExecutable(e, proxyIdx, deps.which);
      if (missingBin !== undefined) {
        problems.push({
          file,
          problem: "missing-executable",
          name,
          missing: missingBin,
        });
      }
    }
    for (const t of targets) {
      const hasProxy = Object.values(map).some(
        (e) =>
          isObj(e) &&
          isProxy(e, t.origin) &&
          e.disabled !== true &&
          (isObj(e.env) ? e.env.OA_BUS_HOME : undefined) === moved,
      );
      if (!hasProxy) {
        problems.push({ file, problem: "missing-proxy", origin: t.origin });
      }
    }
  }
  return { configs, problems };
}

function t3AgyConfigsConfigured(
  deps: Pick<AdapterDeps, "home" | "busHome" | "env"> & {
    busBin?: string[];
    which?: (cmd: string) => boolean;
  },
): boolean {
  const { problems } = inspectT3AgyConfigs(deps);
  return problems.length === 0;
}

/**
 * Returns `true` when standalone Antigravity or ANY discovered trusted T3 Code
 * Antigravity provider config is wired to this bus home (even if a sibling
 * provider config is corrupt, untrusted, or unwired). Used by `wiredTo()` so
 * `uninstall()` still runs `unwire()` and cleans healthy providers while
 * `doctor` continues reporting every broken sibling via `inspectT3AgyConfigs`.
 */
export function isAntigravityWired(
  deps: Pick<AdapterDeps, "home" | "busHome" | "env">,
): boolean {
  const p = paths(deps as AdapterDeps);
  const hookHome = agyHookHome(deps);
  const moved = movedHome(deps);
  const targets = enrolledProxyTargets(p.busDir);
  const hasHomeProxy = (map: Doc) =>
    targets.some((t) =>
      Object.values(map).some(
        (e) =>
          isObj(e) &&
          isProxy(e, t.origin) &&
          (isObj(e.env) ? e.env.OA_BUS_HOME : undefined) === moved,
      ),
    );

  if (present(p.agyMcp)) {
    try {
      const doc = parseAgyMcp(
        readRegularFileNonBlocking(p.agyMcp, { noFollow: true }),
        p.agyMcp,
      );
      if (agyEntryIs(doc, undefined, hookHome)) return true;
      const map = isObj(doc.mcpServers) ? doc.mcpServers : {};
      if (hasHomeProxy(map)) return true;
    } catch {}
  }

  // Even if standalone mcp_config.json is missing, unreadable, or a symlink,
  // a managed Antigravity plugin pinned to this bus home still requires cleanup on uninstall.
  if (isAgyPluginOwnedBy(deps.home, hookHome)) return true;

  const t3Home = resolveT3CodeHome(deps.env, deps.home);
  for (const file of discoverT3AgyMcpConfigs(deps.home, deps.env)) {
    try {
      const doc = parseT3AgyMcp(
        readRegularNoFollow(file, { rootDir: t3Home }),
        file,
      );
      if (agyEntryIs(doc, undefined, hookHome)) return true;
      const map = isObj(doc.mcpServers) ? doc.mcpServers : {};
      if (hasHomeProxy(map)) return true;
    } catch {}
  }
  return false;
}

/**
 * Read-only, for doctor: agy's config can't be read (not JSON, or mcpServers
 * is not an object), so install skips it; or our entry is there but turned off.
 */
export function agyProblem(
  deps: Pick<AdapterDeps, "home" | "busHome" | "env">,
): { file: string; problem: "malformed" | "disabled" } | undefined {
  const file = paths(deps as AdapterDeps).agyMcp;
  if (present(file)) {
    try {
      const doc = parseAgyMcp(readRegularFileNonBlocking(file), file);
      const servers = doc.mcpServers;
      if (
        servers !== undefined &&
        (typeof servers !== "object" ||
          servers === null ||
          Array.isArray(servers))
      )
        return { file, problem: "malformed" };
      const e = (servers as Doc | undefined)?.[NAME] as Doc | undefined;
      if (e !== undefined && (typeof e !== "object" || e === null))
        return { file, problem: "malformed" };
      if (e?.disabled === true) return { file, problem: "disabled" };
    } catch {
      return { file, problem: "malformed" };
    }
  }
  const t3 = inspectT3AgyConfigs(deps);
  const bad = t3.problems.find(
    (pr) => pr.problem === "malformed" || pr.problem === "disabled",
  );
  if (bad && (bad.problem === "malformed" || bad.problem === "disabled")) {
    return { file: bad.file, problem: bad.problem };
  }
  return undefined;
}

/** #1856: the Codex proxy entry's program is gone (oa-bus moved or removed). */
export function codexProxyProblem(
  deps: Pick<AdapterDeps, "home" | "env" | "which"> & { busHome?: string },
): { name: string; missing: string } | undefined {
  const p = paths(deps as AdapterDeps);
  if (!present(p.codex)) return undefined;
  try {
    return cxProxyProgramMissing(readToml(p.codex).doc, deps.which);
  } catch {
    return undefined;
  }
}

/**
 * Read-only: the Codex and OpenCode entries for the instance that the proxy
 * swap left as they are (OAuth or another sign-in the proxy can't pass on), so
 * those sessions don't show as themselves on pages.
 */
export function skippedProxyEntries(
  deps: Pick<AdapterDeps, "home" | "busHome" | "env"> & { hub: string },
): { harness: "Codex" | "OpenCode"; note: string }[] {
  const out: { harness: "Codex" | "OpenCode"; note: string }[] = [];
  const d = { ...deps, busBin: [] as string[] } as AdapterDeps;
  const p = paths(d);
  try {
    if (present(p.codex)) {
      const pending = pendingCxEntry(cxEntryIo(d), deps.hub);
      if (pending && "note" in pending)
        out.push({ harness: "Codex", note: pending.note });
    }
  } catch {}
  try {
    for (const note of ocSkippedNotes(
      p.opencodeConfigs.filter(present),
      readJsonc,
      deps.hub,
    ))
      out.push({ harness: "OpenCode", note });
  } catch {}
  return out;
}

export type RefreshResult = { refreshed: Harness[]; skipped: Skipped[] };

/**
 * #3174: on daemon start (so after every auto-update restart), brings the
 * wiring install copied up to this version: the Pi / oh-my-pi extension file,
 * OpenCode's TUI plugin file, the Codex SessionStart hook, and the Hermes and
 * OpenClaw plugin folders. Only what is already there and ours; never adds a
 * harness, never edits a harness config, never restarts a service, never
 * prompts. OpenCode's MCP entry runs `<busHome>/bin`, so it is new already.
 * Never throws.
 */
export async function refreshAdapters(
  deps: AdapterDeps,
): Promise<RefreshResult> {
  if (deps.busBin.length === 0) return { refreshed: [], skipped: [] };
  const refreshed: Harness[] = [];
  const skipped: Skipped[] = [];
  const p = paths(deps);
  const ob = movedHome(deps);
  const refreshFile = (file: string, text: string, asset: string): boolean => {
    if (!present(file) || !lstatSync(file).isFile()) return false;
    const before = readFileSync(file, "utf8");
    if (before === text) return false;
    const record = assetRecord(p.busDir, file);
    if (present(record)) {
      if (readFileSync(record, "utf8") !== digest(before)) return false;
    } else {
      // Pre-record installs retain the prior release bundle on a successful switch.
      const { current, previous } = readState(p.busDir);
      if (
        ![current, previous].some((version) => {
          if (!version) return false;
          const prior = join(versionDir(p.busDir, version), "assets", asset);
          return (
            existsSync(prior) &&
            withHome(readFileSync(prior, "utf8"), ob) === before
          );
        })
      )
        return false;
    }
    writeAdapterAsset(p.busDir, file, text);
    return true;
  };
  const step = async (
    harness: Harness,
    fn: () => Promise<boolean> | boolean,
  ) => {
    try {
      if (await fn()) refreshed.push(harness);
    } catch (e) {
      skipped.push({
        harness,
        reason: e instanceof Error ? e.message : String(e),
      });
    }
  };
  await step("opencode", () => {
    const v2 = refreshFile(
      join(p.opencodePlugin, "tui.js"),
      withHome(deps.assets.opencodePlugin, ob),
      "opencode-tui/tui.js",
    );
    const v1 =
      deps.assets.opencodeV1Plugin !== undefined &&
      refreshFile(
        p.opencodeV1Plugin,
        withHome(deps.assets.opencodeV1Plugin, ob),
        "opencode-v1/oa-bus.js",
      );
    return v2 || v1;
  });
  await step(
    "cyberstrike",
    () =>
      deps.assets.opencodeV1Plugin !== undefined &&
      refreshFile(
        p.cyberstrikePlugin,
        withHome(deps.assets.opencodeV1Plugin, ob),
        "opencode-v1/oa-bus.js",
      ),
  );
  await step("pi", () =>
    refreshFile(p.pi, withHome(deps.assets.pi, ob), "oa-bus.ts"),
  );
  if (p.omp !== p.pi)
    await step("omp", () =>
      refreshFile(p.omp, withHome(deps.assets.pi, ob), "oa-bus.ts"),
    );
  await step("codex", () => {
    if (!present(p.codex)) return false;
    if (
      !entryIs(
        codexEntryOf(readToml(p.codex).doc),
        codexEntry(deps.busBin, deps.home, p.busDir),
        true,
      )
    )
      return false;
    const hooksPath = codexHooks(deps.home, deps.env ?? {});
    if (habitsOff(p.busDir) || !CODEX_HOOK_ENABLED)
      return uninstallCodexHook(hooksPath, p.codexHookOwner).removed;
    const hook = installCodexHook(
      hooksPath,
      codexHookCommand(deps.busBin, deps.home, p.busDir),
      p.codexHookOwner,
    );
    return hook.status === "added" || hook.status === "updated";
  });
  await step(
    "hermes",
    async () =>
      deps.assets.hermes !== undefined &&
      (await installHermes(deps, "refresh")) === "done",
  );
  await step("openclaw", () => {
    if (!deps.which("openclaw") || openclawNix(deps.env)) return false;
    const dest = openclawPluginDir(deps.home, deps.env ?? {});
    const shipped = deps.assets.openclaw;
    if (
      !shipped ||
      !ownsOpenclawPlugin(deps, dest) ||
      openclawPluginState(dest, shipped) !== "stale"
    )
      return false;
    writeManagedPlugin(dest, shipped, OPENCLAW_MARKER, true, deps);
    return true;
  });
  return { refreshed, skipped };
}

/**
 * #3108: on daemon start, records the Codex entries that reach the instance
 * (names and origin only), so an install from before this existed, brought
 * forward by an update, links with no step from the user. Writes only the
 * bus home's own file, never Codex's config. Never throws.
 */
export function reapplyCodexEntries(
  deps: Pick<AdapterDeps, "home" | "busHome" | "env"> & { hub: string },
): void {
  try {
    const d = { ...deps, busBin: [] as string[] } as AdapterDeps;
    if (!present(paths(d).codex)) return;
    recordCxEntries(cxEntryIo(d), deps.hub);
  } catch {}
}

/**
 * #2688: on daemon start, adds or refreshes oa-bus's own helper on the
 * instance's Claude entries (user and local scope). It touches no other key or
 * entry, writes nothing when nothing changes, and skips a write when the
 * file changed since it was read. Never throws; `onWrite` hears each entry
 * (name and scope, never a value).
 */
export function reapplyClaudeProof(
  deps: Pick<AdapterDeps, "home" | "busHome" | "env" | "busBin"> & {
    hub: string;
    /** The Claude config install recorded: the only file this edits. */
    config: string;
  },
  onWrite: (entry: { entry: string; scope: string }) => void,
): void {
  try {
    if (deps.busBin.length === 0) return;
    const r = installProof(
      { ...proofIo(deps), file: deps.config },
      deps.hub,
      deps.busBin,
      movedHome(deps),
      { guard: true },
    );
    for (const c of r.changed) onWrite(c);
    // #3075: each added instance's entries too, so an update restart links
    // them with no step from the user. Same file, same guard.
    for (const ri of instanceProofs(deps, { guard: true, file: deps.config }))
      for (const c of ri.changed) onWrite(c);
  } catch {}
}

/**
 * #2688: for an install made before the config file was recorded, `oa-bus
 * update` records it and links the entries the way install does (this shell's
 * environment). Never throws; nothing is touched when a config is recorded.
 */
export function recordClaudeProof(
  deps: Pick<AdapterDeps, "home" | "busHome" | "env" | "busBin"> & {
    hub: string;
  },
): void {
  try {
    if (deps.busBin.length === 0) return;
    const io = proofIo(deps);
    if (readProofRecord(io.record).config !== undefined) return;
    installProof(io, deps.hub, deps.busBin, movedHome(deps));
  } catch {}
}
