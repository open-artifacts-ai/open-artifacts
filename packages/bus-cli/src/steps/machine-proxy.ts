import {
  enrolledProxyTargets,
  memoryMcpUrl,
} from "@oa/bus-adapter-claude-code";
import { originOf } from "../machine.ts";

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
    entry.args.at(-3) === "mcp-artifacts" &&
    entry.args.at(-2) === "--instance" &&
    entry.args.at(-1) === origin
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
    entry.args.at(-3) === "mcp-memory" &&
    entry.args.at(-2) === "--instance" &&
    entry.args.at(-1) === origin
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
