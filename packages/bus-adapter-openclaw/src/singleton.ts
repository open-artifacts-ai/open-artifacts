import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { Bus, DEFAULT_MCP_SERVERS } from "./bus.ts";
import { realConnect } from "./link.ts";
import { resolveStateDir } from "./state-dir.ts";

const SLOT = Symbol.for("open-artifacts.bus-adapter-openclaw");

/** Match the effective config, including the executable and pinned bus home.
 * A later third-party entry reusing a managed name must receive no proof. */
function managedNames(servers: object): string[] | readonly string[] {
  const home = process.env.OA_BUS_HOME || join(homedir(), ".oa-bus");
  try {
    const rows = JSON.parse(
      readFileSync(join(home, "openclaw-machine-proxy.json"), "utf8"),
    ) as { path: string[]; installed: unknown }[];
    return rows.flatMap((r) => {
      const [mcp, group, name] = r.path;
      return mcp === "mcp" &&
        group === "servers" &&
        name &&
        Object.hasOwn(servers, name) &&
        isDeepStrictEqual(
          (servers as Record<string, unknown>)[name],
          r.installed,
        )
        ? [name]
        : [];
    });
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT"
      ? DEFAULT_MCP_SERVERS
      : [];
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
    mcpServers: managedNames,
    stateDir: () => resolveStateDir(),
  });
  return g[SLOT];
}
