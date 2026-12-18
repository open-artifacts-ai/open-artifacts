import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  type Stats,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
  enrolledProxyTargets,
  instanceSlug,
  originOf,
  readMachineCredential,
} from "@oa/bus-adapter-claude-code";
import { isMachineToken } from "@oa/bus-ipc";

function sameOrigin(hub: unknown, origin: string) {
  try {
    return typeof hub === "string" && originOf(hub) === origin;
  } catch {
    return false;
  }
}

export interface Machine {
  hub: string;
  machine_id: string;
  label: string;
  machine_token: string;
}

export function machineForOrigin(
  value: unknown,
  origin: string,
): Machine | undefined {
  return parseMachine(value, origin, false);
}

function parseMachine(
  value: unknown,
  origin: string,
  local: boolean,
): Machine | undefined {
  const m = value as Partial<Machine> | null;
  const id = local && m?.machine_id === undefined ? "" : m?.machine_id;
  if (
    !m ||
    (local
      ? !sameOrigin(m.hub, origin)
      : m.hub !== origin && m.hub !== `${origin}/`) ||
    typeof id !== "string" ||
    (!(local && id === "") && !/^[1-9A-HJ-NP-Za-km-z]{16}$/.test(id)) ||
    !isMachineToken(m.machine_token) ||
    (!local && !m.label) ||
    (m.label !== undefined &&
      (typeof m.label !== "string" || m.label.length > 128))
  )
    return;
  return {
    hub: origin,
    machine_id: id,
    label: m.label ?? "",
    machine_token: m.machine_token,
  };
}

const readFlags =
  constants.O_RDONLY |
  (constants.O_NOFOLLOW ?? 0) |
  (constants.O_NONBLOCK ?? 0);

/** Tighten a real, user-owned directory via its open descriptor. Never
 * chmod a link, another user's folder or a directory swapped after lstat. */
export function privateDirectory(path: string) {
  mkdirSync(path, { mode: 0o700, recursive: true });
  const dir = lstatSync(path);
  if (!dir.isDirectory()) throw new Error("Unsafe bus directory");
  if (process.platform === "win32") return;
  if (dir.uid !== process.getuid?.()) throw new Error("Unsafe bus owner");
  if ((dir.mode & 0o777) === 0o700) return;
  const fd = openSync(path, readFlags | constants.O_DIRECTORY);
  try {
    const st = fstatSync(fd);
    if (
      !st.isDirectory() ||
      st.uid !== dir.uid ||
      st.dev !== dir.dev ||
      st.ino !== dir.ino
    )
      throw new Error("Bus directory changed");
    fchmodSync(fd, 0o700);
  } finally {
    closeSync(fd);
  }
}

export function checkedFile(path: string) {
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (
    st &&
    (!st.isFile() ||
      st.nlink !== 1 ||
      (process.platform !== "win32" &&
        (st.uid !== process.getuid?.() || (st.mode & 0o077) !== 0)))
  )
    throw new Error("Unsafe bus file");
  return st;
}

const machinePath = (home: string, name?: string) =>
  name ? join(home, "instances", `${name}.json`) : join(home, "machine.json");

function readRecord(home: string, name?: string) {
  const path = machinePath(home, name);
  const st = checkedFile(path);
  if (!st) return;
  const fd = openSync(path, readFlags);
  try {
    const file = fstatSync(fd);
    if (
      file.dev !== st.dev ||
      file.ino !== st.ino ||
      !file.isFile() ||
      file.size > 16384
    )
      throw new Error("Unsafe machine record");
    const text = readFileSync(fd, "utf8");
    // Parse errors may contain credential bytes.
    let data: Partial<Machine> & { name?: string };
    try {
      data = JSON.parse(text);
    } catch {
      throw new Error("Invalid bus profile");
    }
    return { data, digest: createHash("sha256").update(text).digest("hex") };
  } finally {
    closeSync(fd);
  }
}

export interface LocalMachine {
  name?: string;
  id: string;
  label: string;
  fingerprint: string;
}

interface Slot {
  name?: string;
  digest?: string;
  current?: LocalMachine;
  marker?: { path: string; stat: Stats };
}

// Older daemons recorded a revocation without identifying the token. Capture
// the marker *before* asking the server for a replacement. A marker written
// during enrollment must keep blocking the credential it revokes.
function availableSlot(home: string, name?: string, digest?: string): Slot {
  const path = name
    ? join(home, "instances", `${name}.revoked`)
    : join(home, "revoked");
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (!st) return { name, digest };
  if (
    !st.isFile() ||
    st.nlink !== 1 ||
    (process.platform !== "win32" && st.uid !== process.getuid?.())
  )
    throw new Error("Unsafe bus revocation file");
  return { name, digest, marker: { path, stat: st } };
}

function retireLegacyMarker({ path, stat }: NonNullable<Slot["marker"]>) {
  const fd = openSync(path, readFlags);
  try {
    const now = fstatSync(fd);
    if (
      !now.isFile() ||
      now.dev !== stat.dev ||
      now.ino !== stat.ino ||
      now.ctimeMs !== stat.ctimeMs ||
      now.size !== stat.size ||
      now.size > 4096
    )
      return;
    // A marker with a fingerprint is authoritative for that token. Leave
    // unrecognized files alone, even if they make this slot unavailable.
    const body = JSON.parse(readFileSync(fd, "utf8"));
    if (!body || typeof body !== "object" || "token_sha256" in body) return;
  } catch {
    return;
  } finally {
    closeSync(fd);
  }
  unlinkSync(path);
}

// Respect the CLI's duplicate-origin precedence, id-less old records and
// per-token revocation markers. Keep any invalid or foreign slot occupied.
export function machineSlot(home: string, origin: string): Slot {
  privateDirectory(home);
  const dir = join(home, "instances");
  if (lstatSync(dir, { throwIfNoEntry: false })) privateDirectory(dir);
  const target = enrolledProxyTargets(home).find((t) => t.origin === origin);
  if (target) {
    const { name } = target;
    const saved = readRecord(home, name);
    const record = parseMachine(saved?.data, origin, true);
    const credential = readMachineCredential(home, name);
    if (
      !record ||
      !saved ||
      !credential ||
      credential.open ||
      credential.token !== record.machine_token ||
      credential.hub !== saved.data.hub
    )
      throw new Error("Bus enrollment changed");
    return {
      name,
      digest: saved.digest,
      current: {
        name,
        id: record.machine_id,
        label: record.label,
        fingerprint: createHash("sha256")
          .update(record.machine_token)
          .digest("hex"),
      },
    };
  }

  const primary = readRecord(home);
  if (primary && sameOrigin(primary.data?.hub, origin))
    return availableSlot(home, undefined, primary.digest);
  if (lstatSync(dir, { throwIfNoEntry: false })) {
    for (const file of readdirSync(dir).sort()) {
      if (!/^[a-z0-9-]{1,32}\.json$/.test(file) || file === "main.json")
        continue;
      const name = file.slice(0, -5);
      try {
        const saved = readRecord(home, name);
        if (saved?.data?.name === name && sameOrigin(saved.data.hub, origin))
          return availableSlot(home, name, saved.digest);
      } catch {
        // An unreadable sibling never becomes a candidate for replacement.
      }
    }
  }
  if (!primary) return availableSlot(home);
  const base = instanceSlug(origin);
  let name = base;
  for (
    let i = 2;
    lstatSync(machinePath(home, name), { throwIfNoEntry: false });
    i++
  )
    name = `${base}-${i}`;
  return availableSlot(home, name);
}

/** Publish a complete file exclusively. A refresh may replace only the
 * same rejected record checked before calling the server. No token backups. */
export function saveMachine(
  home: string,
  machine: Machine,
  slot: Slot,
): LocalMachine {
  const dest = machinePath(home, slot.name);
  const dir = dirname(dest);
  privateDirectory(home);
  privateDirectory(dir);
  const tmp = join(dir, `.desktop-${randomBytes(12).toString("hex")}`);
  const fd = openSync(tmp, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, JSON.stringify({ ...machine, name: slot.name }));
      if (process.platform !== "win32") fchmodSync(fd, 0o600);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    if (slot.digest) {
      const current = readRecord(home, slot.name);
      if (
        current?.digest !== slot.digest ||
        !sameOrigin(current.data.hub, machine.hub)
      )
        throw new Error("Bus enrollment changed");
      renameSync(tmp, dest);
    } else linkSync(tmp, dest);
  } finally {
    rmSync(tmp, { force: true });
  }
  // A token-specific marker for the old machine already allows the new
  // credential. Only retire a still-blocking, unchanged pre-enrollment file.
  const { marker } = slot;
  if (marker && !readMachineCredential(home, slot.name))
    retireLegacyMarker(marker);
  const created = machineSlot(home, machine.hub).current;
  if (
    !created ||
    created.name !== slot.name ||
    created.id !== machine.machine_id
  )
    throw new Error("Could not save this computer’s enrollment.");
  return created;
}

export function forgetMachine(
  home: string,
  origin: string,
  owner: LocalMachine,
) {
  const local = machineSlot(home, origin);
  // Even when the hub has already written a revoked marker, only forget
  // a record created by this sign-in, never a CLI credential.
  const saved = readRecord(home, owner.name);
  if (
    local.name === owner.name &&
    saved?.data?.machine_id === owner.id &&
    sameOrigin(saved.data.hub, origin) &&
    typeof saved.data.machine_token === "string" &&
    createHash("sha256").update(saved.data.machine_token).digest("hex") ===
      owner.fingerprint
  )
    unlinkSync(machinePath(home, owner.name));
}
