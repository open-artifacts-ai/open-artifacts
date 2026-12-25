import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { Bus, directTargets, type ProofTarget } from "./bus.ts";
import { realConnect } from "./link.ts";
import { resolveStateDir } from "./state-dir.ts";

const SLOT = Symbol.for("open-artifacts.bus-adapter-openclaw");

/** Match the effective config, including the executable and pinned bus home.
 * A later third-party entry reusing a managed name must receive no proof. */
export function managedTargets(
  servers: Record<string, unknown>,
): Map<string, ProofTarget> {
  const targets = new Map<string, ProofTarget>();
  const home = resolve(process.env.OA_BUS_HOME || join(homedir(), ".oa-bus"));
  try {
    const rows = JSON.parse(
      readFileSync(join(home, "openclaw-machine-proxy.json"), "utf8"),
    ) as { path: string[]; installed: unknown }[];
    for (const r of rows) {
      const [mcp, group, name] = r.path;
      const entry = r.installed as { args?: unknown } | null;
      const args = entry?.args;
      const origin = Array.isArray(args) ? args.at(-1) : undefined;
      if (
        r.path.length === 3 &&
        mcp === "mcp" &&
        group === "servers" &&
        name &&
        Object.hasOwn(servers, name) &&
        isDeepStrictEqual(servers[name], entry) &&
        Array.isArray(args) &&
        args.at(-3) === "mcp-artifacts" &&
        args.at(-2) === "--instance" &&
        typeof origin === "string" &&
        origin
      ) {
        targets.set(name, { origin, local: true });
      }
    }
    return targets;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT"
      ? directTargets(servers)
      : new Map();
  }
}

/**
 * One Bus per process, however many times OpenClaw loads or registers this
 * plugin: the slot lives on globalThis, not in module state.
 */
export function processBus(): Bus {
  const g = globalThis as { [SLOT]?: Bus };
  g[SLOT] ??= new Bus({
    connect: realConnect(),
    mcpServers: managedTargets,
    stateDir: () => resolveStateDir(),
  });
  return g[SLOT];
}
