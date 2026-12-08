import { mcpUrl, readMachineCredential } from "@oa/bus-adapter-claude-code";
import { originOf } from "../machine.ts";

/** The proxy will only accept a private machine credential for this origin. */
export function machineProxyOrigin(
  home: string,
  hub?: string,
): string | undefined {
  const credential = readMachineCredential(home);
  if (!credential || credential.open) return undefined;
  try {
    const origin = originOf(credential.hub);
    const target = mcpUrl(origin).origin;
    return !hub || target === originOf(hub) ? target : undefined;
  } catch {
    return undefined;
  }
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
