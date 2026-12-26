import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, relative, resolve, win32 } from "node:path";
import { parseJsonc } from "@oa/bus-adapter-mcp-json";
import { canonicalAddress, registeredWorktree } from "@oa/bus-daemon";
import {
  detectOrcaEnv,
  isOrcaInstalled,
  type OrcaEnvInfo,
  resolveOrcaUserDataDir,
} from "@oa/shared/connector-detection";
import type { Harness } from "@oa/shared/harness-skills";
import { parse as parseToml } from "smol-toml";
import { type Ctx, tilde } from "../context.ts";
import { HARNESS_LABEL } from "../copy.ts";
import { safeText } from "./claude-proof-check.ts";
import { codexConfig, codexEntryOf, type Doc } from "./codex.ts";

const MAX_READ_BYTES = 1024 * 1024;

export type OrcaCheck = {
  level: "pass" | "warn" | "info";
  lines: string[];
};

export type OrcaHostMcpMatch = {
  name: string;
  origin: string;
  agentsOff: readonly string[];
};

export type ProjectMcpMatch = {
  file: string;
  relFile: string;
  name: string;
  origin: string;
};

export type OrcaInspection = {
  detected: boolean;
  installed: boolean;
  env: OrcaEnvInfo;
  userDataDir: string;
  orcaYaml?: string;
  worktree?: { checkout: string; primary: string };
  hostMcpMatches: OrcaHostMcpMatch[];
  projectMcpMatches: ProjectMcpMatch[];
  checks: OrcaCheck[];
};

/** Maps oa-bus harness keys to Orca's agent IDs in `agentsOff`. */
const ORCA_AGENT_ID: Partial<Record<Harness, string>> = {
  claude: "claude",
  codex: "codex",
  opencode: "opencode",
  antigravity: "antigravity",
  pi: "pi",
  omp: "omp",
  "gemini-cli": "gemini",
};

const UNDERLYING_ORCA_HARNESSES: readonly Harness[] = [
  "claude",
  "codex",
  "opencode",
  "antigravity",
  "pi",
  "omp",
  "gemini-cli",
];

function osPlatform(platform: string): string {
  return platform.split(" ")[0] ?? platform;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Reads a regular, non-symlink file up to `MAX_READ_BYTES`; returns null otherwise. */
function readRegularText(file: string): string | null {
  try {
    const st = lstatSync(file);
    if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_READ_BYTES) {
      return null;
    }
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

/** Returns true only when `dir` exists as a real (non-symlink) directory. */
function isRealDir(dir: string): boolean {
  try {
    const st = lstatSync(dir);
    return !st.isSymbolicLink() && st.isDirectory();
  } catch {
    return false;
  }
}

/** Matches an HTTP MCP URL strictly against an instance origin's `/mcp` path. */
function matchOriginMcpUrl(
  rawUrl: unknown,
  origins: readonly string[],
): string | undefined {
  if (typeof rawUrl !== "string") return undefined;
  try {
    const parsed = new URL(rawUrl);
    if (
      (parsed.protocol !== "https:" && parsed.protocol !== "http:") ||
      parsed.username ||
      parsed.password
    ) {
      return undefined;
    }
  } catch {
    return undefined;
  }
  const got = canonicalAddress(rawUrl);
  if (!got) return undefined;
  for (const origin of origins) {
    const want = canonicalAddress(origin);
    if (want && got === `${want}/mcp`) return origin;
  }
  return undefined;
}

/**
 * Finds the git checkout root holding `cwd` (normal repo or linked worktree),
 * or `cwd` itself when outside a git repo. Never runs `git`.
 */
function findCheckoutRoot(cwd: string): string {
  const wt = registeredWorktree(cwd);
  if (wt) return wt.checkout;
  let cur = resolve(cwd);
  while (true) {
    if (existsSync(join(cur, ".git"))) return cur;
    const parent = dirname(cur);
    if (parent === cur) return resolve(cwd);
    cur = parent;
  }
}

/**
 * Read-only inspection of Orca's host MCP list (`<userData>/mcp-servers/.orca/bot-tools.json`).
 * Never writes to Orca's files and never reads or returns headers, tokens, or credentials.
 */
export function readOrcaHostMcpMatches(
  userDataDir: string,
  origins: readonly string[],
): OrcaHostMcpMatch[] {
  if (origins.length === 0) return [];
  const mcpDir = join(userDataDir, "mcp-servers");
  const orcaDir = join(mcpDir, ".orca");
  if (!isRealDir(userDataDir) || !isRealDir(mcpDir) || !isRealDir(orcaDir)) {
    return [];
  }
  const text = readRegularText(join(orcaDir, "bot-tools.json"));
  if (!text) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [];
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.servers)) return [];
  const matches: OrcaHostMcpMatch[] = [];
  for (const raw of parsed.servers) {
    if (!isRecord(raw) || typeof raw.name !== "string") continue;
    const origin = matchOriginMcpUrl(raw.url, origins);
    if (!origin) continue;
    const agentsOff = Array.isArray(raw.agentsOff)
      ? raw.agentsOff.filter((a): a is string => typeof a === "string")
      : [];
    matches.push({ name: raw.name, origin, agentsOff });
  }
  return matches;
}

/**
 * Read-only inspection of the repository MCP files Orca surfaces under
 * Settings -> Repository -> MCP servers (`.mcp.json` and `.cursor/mcp.json`).
 */
export function readProjectMcpMatches(
  checkoutRoot: string,
  origins: readonly string[],
): ProjectMcpMatch[] {
  if (origins.length === 0) return [];
  const cursorDir = join(checkoutRoot, ".cursor");
  const candidates = [
    { relFile: ".mcp.json", file: join(checkoutRoot, ".mcp.json") },
    ...(isRealDir(cursorDir)
      ? [
          {
            relFile: ".cursor/mcp.json",
            file: join(cursorDir, "mcp.json"),
          },
        ]
      : []),
  ];
  const matches: ProjectMcpMatch[] = [];
  for (const { relFile, file } of candidates) {
    const text = readRegularText(file);
    if (!text) continue;
    let doc: Record<string, unknown>;
    try {
      doc = parseJsonc(text, file);
    } catch {
      continue;
    }
    const servers = doc.mcpServers;
    if (!isRecord(servers)) continue;
    for (const [name, entry] of Object.entries(servers)) {
      if (!isRecord(entry)) continue;
      if (entry.type !== undefined && entry.type !== "http") continue;
      const origin = matchOriginMcpUrl(entry.url, origins);
      if (origin) matches.push({ file, relFile, name, origin });
    }
  }
  return matches;
}

/** Whether Orca (`orca.dev`) is installed or active for this CLI context. */
export function detectOrcaForCtx(
  ctx: Pick<
    Ctx,
    "platform" | "userHome" | "env" | "which" | "findOnPath" | "orcaApp"
  >,
): boolean {
  const plat = osPlatform(ctx.platform);
  const pathJoin = plat === "win32" ? win32.join : join;
  const findCommand = (cmd: string): string | undefined => {
    const found = ctx.findOnPath?.(cmd);
    if (!found) return undefined;
    try {
      return realpathSync(found);
    } catch {
      return found;
    }
  };
  return isOrcaInstalled({
    platform: plat,
    home: ctx.userHome,
    env: ctx.env,
    join: pathJoin,
    exists: existsSync,
    findCommand,
    hasCommand: ctx.which,
    applicationsDir:
      plat === "darwin" ? (ctx.orcaApp ? dirname(ctx.orcaApp) : null) : null,
    linuxPackageExe: plat === "linux" ? (ctx.orcaApp ?? null) : null,
  });
}

function hostLabel(origin: string): string {
  try {
    return new URL(origin).host;
  } catch {
    return origin;
  }
}

function harnessDisplay(h: Harness): string {
  return HARNESS_LABEL[h] ?? h;
}

function orcaCliName(platform: string): string {
  return osPlatform(platform) === "linux" ? "orca-ide" : "orca";
}

/**
 * Read-only Orca (`orca.dev`) diagnostics for `oa-bus doctor`:
 * - Detects active Orca terminals/chats, installed app/CLI, and repo `orca.yaml`
 * - Surfaces linked Git worktree primary checkout inheritance (#3239)
 * - Guards against duplicate Open Artifacts `/mcp` tools across Orca host MCP
 *   settings, project `.mcp.json` / `.cursor/mcp.json`, and wired underlying agents
 * - Warns when an Orca hot-swap `ORCA_CODEX_HOME` lacks `oa_bus` wiring
 */
export function inspectOrca(
  ctx: Pick<
    Ctx,
    | "platform"
    | "userHome"
    | "env"
    | "cwd"
    | "which"
    | "findOnPath"
    | "busCmd"
    | "orcaApp"
  >,
  opts: {
    origins: readonly string[];
    wiredHarnesses: readonly Harness[];
  },
): OrcaInspection {
  const plat = osPlatform(ctx.platform);
  const pathJoin = plat === "win32" ? win32.join : join;
  const env = detectOrcaEnv(ctx.env);
  const userDataDir = resolveOrcaUserDataDir({
    platform: plat,
    home: ctx.userHome,
    env: ctx.env,
    join: pathJoin,
  });
  const installed = detectOrcaForCtx(ctx);
  if (!installed) {
    return {
      detected: false,
      installed: false,
      env,
      userDataDir,
      hostMcpMatches: [],
      projectMcpMatches: [],
      checks: [],
    };
  }
  const worktree = registeredWorktree(ctx.cwd);
  const checkoutRoot = worktree?.checkout ?? findCheckoutRoot(ctx.cwd);
  const yamlAtCheckout = join(checkoutRoot, "orca.yaml");
  const yamlAtPrimary = worktree
    ? join(worktree.primary, "orca.yaml")
    : undefined;
  const orcaYaml =
    readRegularText(yamlAtCheckout) !== null
      ? yamlAtCheckout
      : yamlAtPrimary && readRegularText(yamlAtPrimary) !== null
        ? yamlAtPrimary
        : undefined;

  const uniqueOrigins = [...new Set(opts.origins)];
  const hostMcpMatches = readOrcaHostMcpMatches(userDataDir, uniqueOrigins);
  const projectMcpMatches = readProjectMcpMatches(checkoutRoot, uniqueOrigins);
  const wiredUnderlying = opts.wiredHarnesses.filter((h) =>
    UNDERLYING_ORCA_HARNESSES.includes(h),
  );
  const checks: OrcaCheck[] = [];

  // 1. Orca presence & worktree status
  if (env.active) {
    const mode = env.structuredSession ? "Chat UI session" : "terminal session";
    const wtNote = worktree
      ? `; worktree inherits mapping and namespace from ${safeText(tilde(ctx, worktree.primary), 120)}`
      : "";
    checks.push({
      level: "pass",
      lines: [`Orca: active ${mode} detected${wtNote}.`],
    });
  } else if (wiredUnderlying.length > 0) {
    const names = wiredUnderlying.map(harnessDisplay).join(", ");
    checks.push({
      level: "pass",
      lines: [
        `Orca: detected on this machine (wired underlying agents: ${names}).`,
      ],
    });
  } else {
    checks.push({
      level: "info",
      lines: [
        "Orca: detected on this machine (no underlying CLI agent wired yet).",
        `  Install Claude Code, Codex, or OpenCode and run ${ctx.busCmd} install for live comments, or add your workspace /mcp URL in Orca under Settings -> MCP servers.`,
      ],
    });
  }

  if (orcaYaml) {
    const relYaml = relative(checkoutRoot, orcaYaml) || "orca.yaml";
    checks.push({
      level: "info",
      lines: [`Orca: repo config ${safeText(relYaml, 80)} present.`],
    });
  }

  // 2. Duplicate MCP tool guard for Orca's Settings -> MCP servers
  for (const match of hostMcpMatches) {
    const host = safeText(hostLabel(match.origin), 80);
    const serverName = safeText(match.name, 80);
    const overlapping = wiredUnderlying.filter((h) => {
      const orcaId = ORCA_AGENT_ID[h];
      return orcaId !== undefined && !match.agentsOff.includes(orcaId);
    });
    if (overlapping.length > 0) {
      const list = overlapping.map(harnessDisplay).join(", ");
      checks.push({
        level: "warn",
        lines: [
          `Orca: host MCP server "${serverName}" points to ${host}/mcp alongside wired ${list}, which can expose duplicate Open Artifacts tools and bypass oa-bus session linking.`,
          `  In Orca, open Settings -> MCP servers -> ${serverName} -> Agents and switch off ${list} (or inspect with \`${orcaCliName(ctx.platform)} mcp list --json\`).`,
        ],
      });
    } else if (wiredUnderlying.length === 0) {
      checks.push({
        level: "info",
        lines: [
          `Orca: host MCP server "${serverName}" connects to ${host}/mcp for page tools. Wire an underlying agent (Claude Code, Codex, or OpenCode) with ${ctx.busCmd} install for live comments.`,
        ],
      });
    }
  }

  // 3. Duplicate MCP tool guard for project `.mcp.json` / `.cursor/mcp.json`
  for (const match of projectMcpMatches) {
    const host = safeText(hostLabel(match.origin), 80);
    const serverName = safeText(match.name, 80);
    const fileLabel = safeText(match.relFile, 80);
    // Only agents that actually read each project file can see duplicates from it:
    // `.mcp.json` is read by Claude Code; `.cursor/mcp.json` is read by Cursor.
    const readerAgent = match.relFile === ".mcp.json" ? "claude" : "cursor";
    const matchingWired =
      match.relFile === ".mcp.json"
        ? wiredUnderlying.filter((h) => h === "claude")
        : [];
    const hasHostMatch = hostMcpMatches.some(
      (h) => h.origin === match.origin && !h.agentsOff.includes(readerAgent),
    );
    const sources: string[] = [];
    if (matchingWired.length > 0) {
      sources.push(matchingWired.map(harnessDisplay).join(", "));
    }
    if (hasHostMatch) sources.push("Orca Settings -> MCP servers");
    if (sources.length > 0) {
      checks.push({
        level: "warn",
        lines: [
          `Orca: ${fileLabel} defines "${serverName}" for ${host}/mcp while ${sources.join(" and ")} also connect to ${host}, which can duplicate Open Artifacts tools.`,
          "  Keep one Open Artifacts connection per workspace host so tools appear once.",
        ],
      });
    }
  }

  // 4. Orca Codex hot-swap account home check (`ORCA_CODEX_HOME`)
  if (env.codexHome) {
    const defaultCodex = resolve(join(ctx.userHome, ".codex"));
    const activeCodex = resolve(env.codexHome);
    if (activeCodex !== defaultCodex) {
      const cfgPath = codexConfig(ctx.userHome, {
        ...ctx.env,
        CODEX_HOME: activeCodex,
      });
      let hasBus = false;
      const rawToml = isRealDir(activeCodex) ? readRegularText(cfgPath) : null;
      if (rawToml !== null) {
        try {
          hasBus = codexEntryOf(parseToml(rawToml) as Doc) !== undefined;
        } catch {
          hasBus = false;
        }
      }
      if (!hasBus) {
        checks.push({
          level: "warn",
          lines: [
            `Orca: this Codex account uses ${safeText(tilde(ctx, activeCodex), 120)} (ORCA_CODEX_HOME), which does not have oa_bus wired.`,
            `  Run ${ctx.busCmd} install inside this Orca terminal, or switch to Orca's System default Codex account.`,
          ],
        });
      }
    }
  }

  return {
    detected: true,
    installed,
    env,
    userDataDir,
    ...(orcaYaml ? { orcaYaml } : {}),
    ...(worktree ? { worktree } : {}),
    hostMcpMatches,
    projectMcpMatches,
    checks,
  };
}

/**
 * Concise post-install notes when Orca is present on the machine:
 * - If no CLI harness was found, guide the user instead of generic "no harness"
 * - If Orca's host MCP list duplicates an installed harness for the enrolled hub, warn once
 */
export function orcaInstallNotes(
  ctx: Pick<
    Ctx,
    | "platform"
    | "userHome"
    | "env"
    | "cwd"
    | "which"
    | "findOnPath"
    | "busCmd"
    | "orcaApp"
  >,
  opts: {
    installedHarnesses: readonly Harness[];
    origins: readonly string[];
  },
): { guidedFallback?: string; notes: string[] } {
  const installed = detectOrcaForCtx(ctx);
  if (!installed) return { notes: [] };
  if (opts.installedHarnesses.length === 0) {
    return {
      guidedFallback: `Orca detected: install an underlying agent CLI (such as Claude Code, Codex, or OpenCode) and rerun ${ctx.busCmd} install for live comments, or add your workspace /mcp URL in Orca under Settings -> MCP servers.`,
      notes: [],
    };
  }
  const plat = osPlatform(ctx.platform);
  const pathJoin = plat === "win32" ? win32.join : join;
  const userDataDir = resolveOrcaUserDataDir({
    platform: plat,
    home: ctx.userHome,
    env: ctx.env,
    join: pathJoin,
  });
  const wiredUnderlying = opts.installedHarnesses.filter((h) =>
    UNDERLYING_ORCA_HARNESSES.includes(h),
  );
  const hostMatches = readOrcaHostMcpMatches(userDataDir, opts.origins);
  const notes: string[] = [];
  for (const match of hostMatches) {
    const overlapping = wiredUnderlying.filter((h) => {
      const orcaId = ORCA_AGENT_ID[h];
      return orcaId !== undefined && !match.agentsOff.includes(orcaId);
    });
    if (overlapping.length > 0) {
      const list = overlapping.map(harnessDisplay).join(", ");
      const host = safeText(hostLabel(match.origin), 80);
      const name = safeText(match.name, 80);
      notes.push(
        `Orca: Settings -> MCP servers already has "${name}" for ${host}/mcp. Disable it for ${list} in Orca to avoid duplicate Open Artifacts tools.`,
      );
    }
  }
  return { notes };
}
