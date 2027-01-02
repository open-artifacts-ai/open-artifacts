import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { Bus, directTargets, type ProofTarget } from "./bus.ts";
import { realConnect } from "./link.ts";
import { resolveStateDir } from "./state-dir.ts";

const SLOT = Symbol.for("open-artifacts.bus-adapter-openclaw");

function proxyOrigin(args: unknown): string | undefined {
  if (
    !Array.isArray(args) ||
    !args.every((a): a is string => typeof a === "string")
  )
    return undefined;
  for (let i = args.length - 1; i >= 0; i--) {
    const cmdLen =
      args[i] === "mcp-artifacts"
        ? 1
        : args[i] === "mcp" && args[i + 1] === "open-artifacts"
          ? 2
          : 0;
    if (!cmdLen) continue;
    if (i > 0 && (args[i - 1] === "--home" || args[i - 1] === "--instance"))
      continue;
    let raw: string | undefined;
    let ok = true;
    for (let j = i + cmdLen; j < args.length; j++) {
      const tok = args[j] as string;
      if (tok === "--no-color") continue;
      if (tok === "--instance" && args[j + 1]) {
        raw = args[++j];
      } else if (tok.startsWith("--instance=") && tok.length > 11) {
        raw = tok.slice(11);
      } else if (tok === "--home" && args[j + 1]) {
        j++;
      } else if (tok.startsWith("--home=") && tok.length > 7) {
      } else {
        ok = false;
        break;
      }
    }
    if (!ok || !raw) continue;
    const u = URL.parse(raw);
    if (
      u &&
      (u.protocol === "http:" || u.protocol === "https:") &&
      !u.username &&
      !u.password &&
      !u.search &&
      !u.hash &&
      u.pathname === "/"
    )
      return u.origin;
  }
  return undefined;
}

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
      const origin = proxyOrigin(entry?.args);
      if (
        r.path.length === 3 &&
        mcp === "mcp" &&
        group === "servers" &&
        name &&
        Object.hasOwn(servers, name) &&
        isDeepStrictEqual(servers[name], entry) &&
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
