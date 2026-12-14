import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { daemonSocketPath } from "@oa/bus-adapter-claude-code";
import {
  daemonStatus,
  isMachineToken,
  readPipeSecret,
  verifyPipeStatusProof,
} from "@oa/bus-ipc";
import type { BusSupervisor, BusSupervisorStatus } from "./bus-supervisor.ts";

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
  const m = value as Partial<Machine> | null;
  if (
    !m ||
    (m.hub !== origin && m.hub !== `${origin}/`) ||
    typeof m.machine_id !== "string" ||
    !/^[1-9A-HJ-NP-Za-km-z]{16}$/.test(m.machine_id) ||
    !isMachineToken(m.machine_token) ||
    typeof m.label !== "string" ||
    !m.label ||
    m.label.length > 128
  )
    return;
  return {
    hub: origin,
    machine_id: m.machine_id,
    label: m.label,
    machine_token: m.machine_token,
  };
}

function privateFile(path: string, dir = false) {
  const st = lstatSync(path);
  if (
    (dir ? !st.isDirectory() : !st.isFile() || st.nlink !== 1) ||
    (process.platform !== "win32" &&
      (st.uid !== process.getuid?.() ||
        (st.mode & (dir ? 0o022 : 0o077)) !== 0))
  )
    throw new Error("Unsafe bus profile");
  return st;
}

function readMachine(home: string): unknown {
  try {
    privateFile(home, true);
    const path = join(home, "machine.json");
    const st = privateFile(path);
    const fd = openSync(
      path,
      constants.O_RDONLY |
        (constants.O_NOFOLLOW ?? 0) |
        (constants.O_NONBLOCK ?? 0),
    );
    try {
      const file = fstatSync(fd);
      if (
        file.dev !== st.dev ||
        file.ino !== st.ino ||
        !file.isFile() ||
        file.size > 16384
      )
        throw new Error("Unsafe machine record");
      return JSON.parse(readFileSync(fd, "utf8")) ?? {};
    } finally {
      closeSync(fd);
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error("Unreadable bus profile");
  }
}

// Publish a complete, private file only if no CLI enrollment won the race.
// Never back up a machine token or keep a second copy in Desktop's profile.
function enroll(home: string, machine: Machine) {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  privateFile(home, true);
  const tmp = join(home, `.desktop-${randomBytes(12).toString("hex")}`);
  const fd = openSync(tmp, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, JSON.stringify(machine));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    linkSync(tmp, join(home, "machine.json"));
  } finally {
    unlinkSync(tmp);
  }
}

async function probe(home: string) {
  const secret =
    process.platform === "win32"
      ? (readPipeSecret(home) ?? undefined)
      : undefined;
  if (process.platform === "win32" && !secret) return null;
  const nonce = randomBytes(16).toString("hex");
  try {
    const reply = await daemonStatus({
      path: daemonSocketPath(home, process.platform, secret),
      nonce,
      timeoutMs: 1500,
    });
    if (secret && !verifyPipeStatusProof(secret, nonce, reply.proof))
      throw new Error("Unverified bus");
    return reply;
  } catch (error) {
    if (
      ["ENOENT", "ECONNREFUSED"].includes(
        (error as NodeJS.ErrnoException).code ?? "",
      )
    )
      return null;
    throw error;
  }
}

export interface WorkspaceBus {
  start(origin: string, machine?: Machine, ownedId?: string): void;
  stop(forget?: boolean): void | Promise<void>;
  getStatus(): BusSupervisorStatus & { hubConnected?: boolean };
  subscribe?(notify: () => void): void;
  shouldEnroll?(): boolean;
}

/** One shared CLI home. Only this process's child is ever signalled. */
export function createWorkspaceBus(
  home: string,
  processBus: BusSupervisor,
  inspect = probe,
): WorkspaceBus {
  let generation = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let notify = () => {};
  let owner: { origin: string; id: string } | undefined;
  let stopping: Promise<void> | undefined;
  let status: ReturnType<WorkspaceBus["getStatus"]> = {
    state: "stopped",
    pid: null,
    lastError: null,
    lastExitCode: null,
    restarts: 0,
  };
  function set(next: typeof status) {
    if (JSON.stringify(next) === JSON.stringify(status)) return;
    status = next;
    notify();
  }
  function fail() {
    set({
      ...status,
      state: "error",
      hubConnected: false,
      pid: null,
      lastError:
        "Bus offline. Check this computer’s enrollment and sign in again.",
    });
  }
  function stop(forget = false) {
    generation++;
    clearTimeout(timer);
    const done = processBus.stop();
    if (done) stopping = done;
    set({
      state: "stopped",
      pid: null,
      lastError: null,
      lastExitCode: null,
      restarts: 0,
    });
    if (forget && owner) {
      try {
        if (
          machineForOrigin(readMachine(home), owner.origin)?.machine_id ===
          owner.id
        )
          unlinkSync(join(home, "machine.json"));
      } catch {
        fail();
      }
      owner = undefined;
    }
    return stopping;
  }
  return {
    shouldEnroll() {
      try {
        return readMachine(home) === undefined || !!owner;
      } catch {
        return false;
      }
    },
    subscribe(fn) {
      notify = fn;
    },
    getStatus: () => status,
    stop,
    start(origin, machine, ownedId) {
      const id = ++generation;
      clearTimeout(timer);
      set({ ...status, state: "starting", pid: null, hubConnected: false });
      let owned = false;
      let expected: string;
      let attempts = 0;
      const matches = () =>
        machineForOrigin(readMachine(home), origin)?.machine_id === expected;
      processBus.onUnexpectedExit?.(() => {
        if (id === generation)
          set({ ...processBus.getStatus(), hubConnected: false });
      });
      async function check() {
        if (id !== generation) return;
        const before = processBus.getStatus();
        if (!matches()) throw new Error("Enrollment changed");
        if (owned && before.state === "error") {
          set(before);
          return;
        }
        const reply = await inspect(home);
        if (id !== generation) return;
        const current = processBus.getStatus();
        if (owned && current.state === "error") {
          set(current);
          return;
        }
        if (
          reply &&
          reply.machine_id === expected &&
          (!owned || reply.pid === current.pid)
        ) {
          attempts = 0;
          set({
            ...current,
            pid: reply.pid,
            state: "running",
            hubConnected: reply.hub === "connected",
          });
        } else if (!owned || (current.pid !== null && ++attempts >= 40)) {
          throw new Error("Bus unavailable");
        } else {
          set({ ...current, state: "starting", hubConnected: false });
        }
        timer = setTimeout(
          () => void check().catch(unavailable),
          status.state === "running" ? 5000 : 500,
        );
        timer.unref();
      }
      function unavailable() {
        if (id !== generation) return;
        if (owned) stopping = processBus.stop() || undefined;
        fail();
      }
      async function begin() {
        await stopping;
        if (id !== generation) return;
        if (ownedId) owner = { origin, id: ownedId };
        const saved = readMachine(home);
        const existing = machineForOrigin(saved, origin);
        if (saved !== undefined && !existing)
          throw new Error("Different bus workspace");
        const identity = existing ?? machineForOrigin(machine, origin);
        if (!identity) throw new Error("Not enrolled");
        expected = identity.machine_id;
        const live = await inspect(home);
        if (id !== generation) return;
        if (live) {
          if (!existing || live.machine_id !== expected)
            throw new Error("Different daemon");
        } else {
          if (!existing) enroll(home, identity);
          if (!matches()) throw new Error("Enrollment changed");
          owned = true;
          processBus.start(matches);
        }
        await check();
      }
      void begin().catch(unavailable);
    },
  };
}
