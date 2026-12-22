import { lstatSync, mkdirSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { kimiCodeHome } from "@oa/bus-adapter-claude-code/kimi-code";
import {
  jsoncServers,
  removeIfEmpty,
  removeJsoncValue,
  setJsoncValue,
  stripJsonComments,
} from "@oa/bus-adapter-mcp-json";
import type { Harness } from "@oa/shared/harness-skills";
import type { AdapterDeps, AdapterState } from "./adapters.ts";
import {
  readRegularNoFollow,
  verifyTrustedDirChain,
  writeRegularNoFollow,
} from "./antigravity.ts";
import { readInstallFile, updateInstallFile } from "./step.ts";

type Kind = "kimi-work" | "kimi-code" | "gemini-cli";
export const isStdioHarness = (kind: Harness): kind is Kind =>
  kind === "kimi-work" || kind === "kimi-code" || kind === "gemini-cli";
type Home = Pick<AdapterDeps, "home" | "env">;
type Deps = Home &
  Pick<AdapterDeps, "which" | "busHome"> & { busBin?: string[] };
const key = ["mcpServers", "oa_bus"];
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Kimi desktop's daimon uses a private Kimi Code home. Neither a standalone
 * kimi binary nor ~/.kimi-code identifies Work. Gemini CLI resolves its home
 * override *before* appending .gemini, which it shares with Antigravity.
 */
export function stdioPaths({ home, env }: Home, kind: Kind) {
  if (kind === "kimi-code") {
    const set = env?.KIMI_CODE_HOME?.trim();
    const valid = !set || isAbsolute(set);
    const dir = kimiCodeHome(env ?? {}, home);
    return {
      valid,
      rootDir: valid && set ? dir : home,
      dir,
      config: join(dir, "mcp.json"),
      skills: join(dir, "skills"),
    };
  }
  const kimi = kind === "kimi-work";
  const override = kimi ? env?.KIMI_SHARE_DIR?.trim() : env?.GEMINI_CLI_HOME;
  const valid = !override || isAbsolute(override);
  const rootDir = valid && override ? resolve(override) : home;
  const dir = kimi
    ? join(
        override && valid
          ? rootDir
          : join(home, "Library/Application Support/kimi-desktop/daimon-share"),
        "daimon",
      )
    : join(rootDir, ".gemini");
  const config = join(
    dir,
    kimi ? "runtime/kimi-code/home/mcp.json" : "settings.json",
  );
  return { valid, rootDir, dir, config, skills: join(dir, "skills") };
}

type Profile = ReturnType<typeof stdioPaths>;

function detected(deps: Deps, kind: Kind, profile: Profile) {
  if (!profile.valid) return false;
  if (kind === "gemini-cli") return deps.which("gemini");
  const exists =
    lstatSync(profile.dir, { throwIfNoEntry: false })?.isDirectory() === true;
  if (kind === "kimi-work" || exists) return exists;
  // The older kimi-cli also installs `kimi`; it keeps its data in ~/.kimi.
  return (
    deps.which("kimi-code") ||
    (deps.which("kimi") &&
      !lstatSync(join(deps.home, ".kimi"), { throwIfNoEntry: false }))
  );
}

// Check every existing component before creating missing subdirectories.
export function checkStdioDir(profile: Profile, target: string) {
  if (!profile.valid) throw new Error("The harness home must be absolute");
  try {
    verifyTrustedDirChain(profile.rootDir, target);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
}

// Both Kimis use strict JSON. Gemini strips comments before JSON.parse, so the
// generic JSONC editor's tolerance for trailing commas is too permissive.
// Never include parser excerpts in an error (the file can contain secrets).
function validated(text: string, kind: Kind, config: string) {
  try {
    JSON.parse(kind === "gemini-cli" ? stripJsonComments(text, " ") : text);
  } catch {
    throw new Error(
      `${config} is not valid JSON for ${kind}. Left it untouched.`,
    );
  }
  return text;
}

function read(profile: Profile, kind: Kind) {
  const { config, rootDir } = profile;
  checkStdioDir(profile, dirname(config));
  const file = lstatSync(config, { throwIfNoEntry: false });
  if (file && !file.isFile())
    throw new Error(`${config} is not a regular file`);
  const text = file ? readRegularNoFollow(config, { rootDir }) : "{}\n";
  validated(text, kind, config);
  // An editor sees the first matching key, a parser can see the last.
  // Never claim or overwrite a server in an ambiguous section.
  const doc = jsoncServers(text, []);
  const servers = jsoncServers(text, ["mcpServers"]);
  const excluded =
    kind === "gemini-cli" && jsoncServers(text, ["mcp"]).excluded;
  return {
    text,
    current: servers.oa_bus,
    hasServers: doc.mcpServers !== undefined,
    excluded:
      Array.isArray(excluded) &&
      (excluded.includes("*") || excluded.includes("oa_bus")),
  };
}

// Pin the bus home even for app launchers with a different inherited HOME.
function entry(deps: Deps, kind: Kind, bin: string[]) {
  const [command, ...args] = bin;
  if (!command) throw new Error("Missing bus command");
  return {
    command,
    args: [...args, "mcp", kind],
    env: { OA_BUS_HOME: resolve(deps.busHome ?? join(deps.home, ".oa-bus")) },
  };
}

/** Keep only our previous argv and whether we created the container. Never
 * record a user's MCP settings or use a path from the record as a write target. */
function receipt(deps: Deps, profile: Profile) {
  const path = join(deps.busHome ?? join(deps.home, ".oa-bus"), "install.json");
  const id = `stdio:${profile.config}`;
  const value = readInstallFile(path)[id];
  const saved =
    isObject(value) &&
    Array.isArray(value.bin) &&
    value.bin.length &&
    value.bin.every((s) => typeof s === "string")
      ? { bin: value.bin as string[], madeServers: value.madeServers === true }
      : undefined;
  return {
    saved,
    save: (next?: typeof saved) => updateInstallFile(path, { [id]: next }),
  };
}

export function stdioState(deps: Deps, kind: Kind): AdapterState {
  const profile = stdioPaths(deps, kind);
  try {
    if (!detected(deps, kind, profile)) return "absent";
    const { current, excluded } = read(profile, kind);
    const bin = deps.busBin ?? receipt(deps, profile).saved?.bin;
    if (!excluded && bin && isDeepStrictEqual(current, entry(deps, kind, bin)))
      return "configured";
  } catch {
    // doctor and skill --check are read-only even on broken configurations.
  }
  return "missing";
}

export function installStdio(deps: AdapterDeps, kind: Kind) {
  const profile = stdioPaths(deps, kind);
  if (!detected(deps, kind, profile)) return "absent";
  const { config, rootDir } = profile;
  const { text, current, hasServers, excluded } = read(profile, kind);
  if (excluded)
    throw new Error(`oa_bus is excluded by ${config}. Left it untouched.`);
  const { saved, save } = receipt(deps, profile);
  const want = entry(deps, kind, deps.busBin);
  if (isDeepStrictEqual(current, want)) return "done";
  if (
    current !== undefined &&
    (!saved || !isDeepStrictEqual(current, entry(deps, kind, saved.bin)))
  )
    throw new Error(
      `${config} already has a custom or disabled oa_bus. Left it untouched.`,
    );
  const next = validated(
    setJsoncValue(text, key, want, { allowTrailingComma: false }),
    kind,
    config,
  );
  mkdirSync(dirname(config), { recursive: true, mode: 0o700 });
  writeRegularNoFollow(config, next, { rootDir });
  save({
    bin: deps.busBin,
    madeServers:
      current === undefined ? !hasServers : saved?.madeServers === true,
  });
  return "done";
}

export function uninstallStdio(deps: AdapterDeps, kind: Kind) {
  const profile = stdioPaths(deps, kind);
  if (!profile.valid) return "none";
  const { saved, save } = receipt(deps, profile);
  if (!saved) return "none";
  const { text, current } = read(profile, kind);
  if (current === undefined) {
    save();
    return "none";
  }
  if (!isDeepStrictEqual(current, entry(deps, kind, saved.bin)))
    throw new Error(
      `oa_bus was edited in ${profile.config}. Left it untouched.`,
    );
  const next = removeJsoncValue(text, key);
  const final = saved.madeServers ? removeIfEmpty(next, ["mcpServers"]) : next;
  writeRegularNoFollow(profile.config, validated(final, kind, profile.config), {
    rootDir: profile.rootDir,
  });
  save();
  return "done";
}
