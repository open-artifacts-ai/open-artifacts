import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
} from "node:fs";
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
  let mode: bigint;
  let fd: number | undefined;
  try {
    const lsBefore = lstatSync(file, { bigint: true });
    if (lsBefore.isSymbolicLink() || !lsBefore.isFile() || lsBefore.ino === 0n)
      return { state: "bad" };
    fd = openSync(
      file,
      constants.O_RDONLY |
        (constants.O_NOFOLLOW ?? 0) |
        (constants.O_NONBLOCK ?? 0),
    );
    const st = fstatSync(fd, { bigint: true });
    if (
      !st.isFile() ||
      st.ino === 0n ||
      st.dev !== lsBefore.dev ||
      st.ino !== lsBefore.ino
    )
      return { state: "bad" };
    const lsAfter = lstatSync(file, { bigint: true });
    if (
      lsAfter.isSymbolicLink() ||
      !lsAfter.isFile() ||
      lsAfter.dev !== st.dev ||
      lsAfter.ino !== st.ino
    )
      return { state: "bad" };
    mode = st.mode;
    text = readFileSync(fd, "utf8");
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT"
      ? { state: "missing" }
      : { state: "bad" };
  } finally {
    if (fd !== undefined) closeSync(fd);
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
        open: process.platform !== "win32" && (mode & 0o077n) !== 0n,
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
