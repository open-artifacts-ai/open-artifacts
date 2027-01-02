import { resolve } from "node:path";
import {
  enrolledProxyTargets,
  memoryMcpUrl,
} from "@oa/bus-adapter-claude-code";
import { originOf } from "../machine.ts";

export type ProxyKind = "artifacts" | "memory";

export type ParsedProxyArgs = {
  /** Index of the proxy subcommand (`mcp-artifacts`, `mcp-memory`, or `mcp`). */
  start: number;
  /** Index where launcher executable/script tokens end (before leading flags or subcommand). */
  launcherEnd: number;
  /** Normalized HTTP(S) origin from `--instance`, when present. */
  origin?: string;
  /** Explicit `--home` flag value, when present. */
  home?: string;
};

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function normalizeProxyOrigin(value: string): string | undefined {
  const u = URL.parse(value);
  if (
    !u ||
    (u.protocol !== "http:" && u.protocol !== "https:") ||
    u.username ||
    u.password ||
    u.search ||
    u.hash ||
    u.pathname !== "/"
  )
    return undefined;
  return u.origin;
}

/**
 * Parses CLI (`mcp-artifacts` / `mcp-memory`) and Desktop (`mcp open-artifacts`
 * / `mcp open-artifacts-memory`) proxy argument vectors, including `--instance`
 * (normalized origin), `--home`, and `--no-color`. Rejects unknown flags or
 * extra positional arguments.
 */
export function parseProxyArgs(
  args: readonly unknown[],
  kind: ProxyKind = "artifacts",
): ParsedProxyArgs | undefined {
  if (!args.every((a): a is string => typeof a === "string")) return undefined;
  const flat = kind === "artifacts" ? "mcp-artifacts" : "mcp-memory";
  const nested =
    kind === "artifacts" ? "open-artifacts" : "open-artifacts-memory";

  for (let i = args.length - 1; i >= 0; i--) {
    let cmdLen = 0;
    if (args[i] === flat) cmdLen = 1;
    else if (args[i] === "mcp" && args[i + 1] === nested) cmdLen = 2;
    else continue;

    if (i > 0 && (args[i - 1] === "--home" || args[i - 1] === "--instance"))
      continue;

    let launcherEnd = i;
    const beforeFlags: string[] = [];
    while (launcherEnd > 0) {
      const prev = args[launcherEnd - 1] as string;
      if (
        prev === "--no-color" ||
        prev.startsWith("--instance=") ||
        prev.startsWith("--home=")
      ) {
        beforeFlags.unshift(prev);
        launcherEnd -= 1;
      } else if (
        launcherEnd >= 2 &&
        (args[launcherEnd - 2] === "--instance" ||
          args[launcherEnd - 2] === "--home")
      ) {
        beforeFlags.unshift(args[launcherEnd - 2] as string, prev);
        launcherEnd -= 2;
      } else {
        break;
      }
    }

    const flagTokens = [...beforeFlags, ...args.slice(i + cmdLen)];
    let rawOrigin: string | undefined;
    let home: string | undefined;
    let ok = true;
    for (let j = 0; j < flagTokens.length; j++) {
      const tok = flagTokens[j] as string;
      if (tok === "--no-color") continue;
      if (tok === "--instance") {
        const val = flagTokens[j + 1];
        if (!val) {
          ok = false;
          break;
        }
        rawOrigin = val;
        j++;
      } else if (tok.startsWith("--instance=")) {
        const val = tok.slice("--instance=".length);
        if (!val) {
          ok = false;
          break;
        }
        rawOrigin = val;
      } else if (tok === "--home") {
        const val = flagTokens[j + 1];
        if (!val) {
          ok = false;
          break;
        }
        home = val;
        j++;
      } else if (tok.startsWith("--home=")) {
        const val = tok.slice("--home=".length);
        if (!val) {
          ok = false;
          break;
        }
        home = val;
      } else {
        ok = false;
        break;
      }
    }
    if (!ok) continue;

    let origin: string | undefined;
    if (rawOrigin !== undefined) {
      origin = normalizeProxyOrigin(rawOrigin);
      if (origin === undefined) continue;
    }

    return {
      start: i,
      launcherEnd,
      ...(origin !== undefined ? { origin } : {}),
      ...(home !== undefined ? { home } : {}),
    };
  }
  return undefined;
}

export function isProxyArgs(args: readonly unknown[], origin: string): boolean {
  const want = originOf(origin);
  return parseProxyArgs(args, "artifacts")?.origin === want;
}

export function isMemoryProxyArgs(
  args: readonly unknown[],
  origin: string,
): boolean {
  const want = originOf(origin);
  return parseProxyArgs(args, "memory")?.origin === want;
}

/**
 * Extracts a proxy entry's pinned bus home from a `--home` flag or from
 * `env.OA_BUS_HOME` / `environment.OA_BUS_HOME`. Returns `null` when an
 * explicit `OA_BUS_HOME` env value is present but invalid (non-string or empty).
 */
export function proxyOwner(
  entry: Record<string, unknown>,
): string | null | undefined {
  const argv = Array.isArray(entry.command)
    ? entry.command
    : Array.isArray(entry.args)
      ? entry.args
      : undefined;
  if (argv) {
    const parsed =
      parseProxyArgs(argv, "artifacts") ?? parseProxyArgs(argv, "memory");
    if (parsed?.home) return parsed.home;
  }
  const env = entry.environment ?? entry.env;
  if (isRecord(env) && "OA_BUS_HOME" in env && env.OA_BUS_HOME !== undefined) {
    return typeof env.OA_BUS_HOME === "string" && env.OA_BUS_HOME.length > 0
      ? env.OA_BUS_HOME
      : null;
  }
  return undefined;
}

/**
 * Whether a proxy entry belongs to `busHome`.
 * CLI omits `OA_BUS_HOME` for the default home (`<userHome>/.oa-bus`), while
 * Desktop always pins `OA_BUS_HOME` explicitly, even for the default home.
 */
export function proxyOwnedBy(
  entry: Record<string, unknown>,
  busHome: string | undefined,
  defaultBusHome?: string,
): boolean {
  const owner = proxyOwner(entry);
  if (owner === null) return false;
  if (defaultBusHome !== undefined) {
    const want = resolve(busHome ?? defaultBusHome);
    const got = owner === undefined ? resolve(defaultBusHome) : resolve(owner);
    return got === want;
  }
  if (busHome === undefined) return owner === undefined;
  return owner !== undefined && resolve(owner) === resolve(busHome);
}

/** The proxy will only accept a private machine credential for this origin. */
export function machineProxyOrigin(
  home: string,
  hub?: string,
): string | undefined {
  return enrolledProxyTargets(home).find((t) =>
    hub ? t.origin === originOf(hub) : !t.name,
  )?.origin;
}

export function proxyCommand(
  busBin: string[],
  origin: string,
  busHome?: string,
) {
  return {
    command: busBin[0] as string,
    args: [...busBin.slice(1), "mcp-artifacts", "--instance", origin],
    ...(busHome ? { env: { OA_BUS_HOME: busHome } } : {}),
  };
}

export function isProxy(entry: Record<string, unknown>, origin: string) {
  return (
    typeof entry.command === "string" &&
    Array.isArray(entry.args) &&
    isProxyArgs(entry.args, origin)
  );
}

/** Local stdio proxy command for `/memory/mcp` (`open-artifacts-memory`, #1218). */
export function memoryProxyCommand(
  busBin: string[],
  origin: string,
  busHome?: string,
) {
  return {
    command: busBin[0] as string,
    args: [...busBin.slice(1), "mcp-memory", "--instance", origin],
    ...(busHome ? { env: { OA_BUS_HOME: busHome } } : {}),
  };
}

export function isMemoryProxy(entry: Record<string, unknown>, origin: string) {
  return (
    typeof entry.command === "string" &&
    Array.isArray(entry.args) &&
    isMemoryProxyArgs(entry.args, origin)
  );
}

/** Use only the approved origin, never an address or command supplied by a response. */
export function memorySetupHint(
  hub: string,
  maxUrlLength = Infinity,
): string | undefined {
  try {
    const origin = memoryMcpUrl(hub.replace(/^ws(s?):/, "http$1:")).origin;
    const url = new URL("/mcp", origin);
    // A clipped URL in the status screen would not be usable.
    const address =
      url.href.length <= maxUrlLength ? url.href : "/mcp on this instance";
    return `For Private Memory, connect open-artifacts at ${address} with OAuth. Check for load_memory and save_memory.`;
  } catch {
    return undefined;
  }
}
