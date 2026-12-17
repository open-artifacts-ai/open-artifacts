import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
} from "node:fs";
import { join } from "node:path";
import { isMachineToken } from "@oa/bus-ipc";

export type MachineCredential = {
  hub: string;
  label: string;
  token: string;
  /** True when the file is readable by group or others (not 0600). */
  open: boolean;
};

export function privateInstanceDir(dir: string): boolean {
  try {
    const st = lstatSync(dir);
    return (
      st.isDirectory() &&
      (!process.getuid ||
        (st.uid === process.getuid() && (st.mode & 0o777) === 0o700))
    );
  } catch {
    return false;
  }
}

const readFlags =
  constants.O_RDONLY |
  (constants.O_NONBLOCK ?? 0) |
  (constants.O_NOFOLLOW ?? 0);

function tokenRevoked(marker: string, token: string): boolean {
  let fd: number;
  try {
    fd = openSync(marker, readFlags);
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== "ENOENT";
  }
  try {
    if (!fstatSync(fd).isFile()) return true;
    const hash = JSON.parse(readFileSync(fd, "utf8")).token_sha256;
    return (
      typeof hash !== "string" ||
      !/^[0-9a-f]{64}$/.test(hash) ||
      hash === createHash("sha256").update(token).digest("hex")
    );
  } catch {
    return true;
  } finally {
    closeSync(fd);
  }
}

/** Read one enrollment and its per-token revocation marker from the same home. */
export function inspectMachineCredential(
  home: string,
  name?: string,
): MachineCredential | "revoked" | undefined {
  const dir = join(home, "instances");
  if (
    name &&
    (!/^[a-z0-9-]{1,32}$/.test(name) ||
      name === "main" ||
      !privateInstanceDir(dir))
  )
    return undefined;
  const file = name ? join(dir, `${name}.json`) : join(home, "machine.json");
  let text: string;
  let mode: number;
  try {
    const fd = openSync(file, readFlags);
    try {
      const st = fstatSync(fd);
      if (!st.isFile() || (process.getuid && st.uid !== process.getuid()))
        return undefined;
      mode = st.mode;
      text = readFileSync(fd, "utf8");
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
  try {
    const m = JSON.parse(text) as Record<string, unknown>;
    if (
      typeof m.hub === "string" &&
      (!name || m.name === name) &&
      (name !== undefined || typeof m.label === "string") &&
      isMachineToken(m.machine_token)
    ) {
      const marker = name
        ? join(dir, `${name}.revoked`)
        : join(home, "revoked");
      if (tokenRevoked(marker, m.machine_token)) return "revoked";
      return {
        hub: m.hub,
        label: typeof m.label === "string" ? m.label : "",
        token: m.machine_token,
        open: process.platform !== "win32" && (mode & 0o777) !== 0o600,
      };
    }
  } catch {}
  return undefined;
}
