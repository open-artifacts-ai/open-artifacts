import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { revokedFor } from "@oa/bus-daemon";
import { isMachineToken } from "@oa/bus-protocol";

export type Machine =
  | { state: "missing" }
  | { state: "bad" }
  | {
      state: "ok";
      hub: string;
      label: string;
      token: string;
      /** Readable by group or others. */
      open: boolean;
      /** The daemon's revoked marker names this token: the hub refused it. */
      revoked: boolean;
    };

/** machine.json as the commands need it; callers never print `token`. */
export function readMachine(home: string): Machine {
  const file = join(home, "machine.json");
  let text: string;
  let mode: number;
  try {
    mode = statSync(file).mode;
    text = readFileSync(file, "utf8");
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT"
      ? { state: "missing" }
      : { state: "bad" };
  }
  try {
    const m = JSON.parse(text) as Record<string, unknown>;
    if (
      typeof m.hub === "string" &&
      typeof m.label === "string" &&
      isMachineToken(m.machine_token)
    )
      return {
        state: "ok",
        hub: m.hub,
        label: m.label,
        token: m.machine_token as string,
        open: process.platform !== "win32" && (mode & 0o077) !== 0,
        revoked: revokedFor(m.machine_token as string, home),
      };
  } catch {}
  return { state: "bad" };
}

/** Canonical HTTP origin for an HTTP(S) or WebSocket bus address. */
export function requireHubOrigin(hub: string): string {
  const url = new URL(hub);
  if (!["http:", "https:", "ws:", "wss:"].includes(url.protocol))
    throw new Error("Expected an HTTP(S) or WS(S) hub address");
  return url.origin.replace(/^ws(s?):/, "http$1:");
}

/** A hub address as its origin (a ws or wss one as http or https); the address itself when it is not a URL. */
export const originOf = (hub: string): string => {
  try {
    return requireHubOrigin(hub);
  } catch {
    return hub;
  }
};
