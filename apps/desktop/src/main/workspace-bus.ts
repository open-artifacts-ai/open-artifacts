import { createHash, randomBytes } from "node:crypto";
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
import {
  daemonSocketPath,
  readMachineCredential,
  socketDirProblem,
} from "@oa/bus-adapter-claude-code";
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
    (m.hub !== origin && m.hub !== `${origin}/`) ||
    typeof id !== "string" ||
    (!(local && id === "") && !/^[1-9A-HJ-NP-Za-km-z]{16}$/.test(id)) ||
    !isMachineToken(m.machine_token) ||
    typeof m.label !== "string" ||
    !m.label ||
    m.label.length > 128
  )
    return;
  return {
    hub: origin,
    machine_id: id,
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

// Older CLI enrollments have no id. Only accept that shape from the
// protected local profile, never from OAuth. The daemon reports "" for it.
function localMachine(home: string, origin: string) {
  const saved = readMachine(home) as Partial<Machine> | undefined;
  if (saved === undefined) return;
  const record = parseMachine(saved, origin, true);
  const credential = record && readMachineCredential(home);
  if (
    !record ||
    !credential ||
    credential.open ||
    credential.token !== record.machine_token ||
    credential.hub !== saved?.hub
  )
    throw new Error("Unusable enrollment");
  return {
    id: record.machine_id,
    label: record.label,
    fingerprint: createHash("sha256")
      .update(record.machine_token)
      .digest("hex"),
  };
}

type Reply = Awaited<ReturnType<typeof daemonStatus>>;

// IPC status can include remote, queued and secondary-workspace agents.
// Cross-check the signed-in user's live roster before trusting a session.
export function liveClients(reply: Reply, roster: unknown) {
  const clients = new Set<string>();
  if (
    reply.hub !== "connected" ||
    !roster ||
    typeof roster !== "object" ||
    !("live" in roster) ||
    roster.live !== true ||
    !("agents" in roster) ||
    !Array.isArray(roster.agents)
  )
    return clients;
  const same = roster.agents.filter(
    (a) => a?.state === "live" && a.machineLabel === reply.label,
  );
  if (!reply.machine_id && new Set(same.map((a) => a.machineId)).size !== 1)
    return clients;
  for (const agent of same) {
    if (
      agent.linked !== true ||
      typeof agent.kind !== "string" ||
      typeof agent.machineId !== "string" ||
      !agent.machineId ||
      (reply.machine_id && agent.machineId !== reply.machine_id)
    )
      continue;
    if (
      agent.kind === "claude-code" &&
      !reply.claude_sessions?.some(
        (c) => c.name === agent.name && c.state === "linked",
      )
    )
      continue;
    if (
      reply.namespaces.some(
        (ns) =>
          ns.namespace === agent.namespace &&
          ns.agents.some(
            (a) =>
              a.kind === agent.kind &&
              a.name === agent.name &&
              a.state === "live" &&
              a.machine === reply.label,
          ),
      )
    )
      clients.add(agent.kind);
  }
  return clients;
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
  if (socketDirProblem(home)) throw new Error("Unsafe bus socket directory");
  const secret =
    process.platform === "win32"
      ? (readPipeSecret(home) ?? undefined)
      : undefined;
  if (process.platform === "win32" && !secret) return null;
  const nonce = randomBytes(16).toString("hex");
  try {
    const path = daemonSocketPath(home, process.platform, secret);
    if (!secret) {
      const st = lstatSync(path);
      if (!st.isSocket() || st.uid !== process.getuid?.())
        throw new Error("Unsafe bus socket");
    }
    const reply = await daemonStatus({
      path,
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
  recheck?(): Promise<void>;
  subscribe?(notify: () => void): void;
  shouldEnroll?(): boolean;
  primaryOrigin?(): string | undefined;
  enrolledByDesktop?(origin: string): boolean;
  liveClients?(origin: string, roster: unknown): ReadonlySet<string>;
}

/** One shared CLI home. Only this process's child is ever signalled. */
export function createWorkspaceBus(
  home: string,
  processBus: BusSupervisor,
  inspect = probe,
): WorkspaceBus {
  let generation = 0;
  let attached: { origin: string; reply: Reply } | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let probeNow: (() => Promise<void>) | undefined;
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
    probeNow = undefined;
    attached = undefined;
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
    primaryOrigin: () =>
      status.state === "running" ? attached?.origin : undefined,
    enrolledByDesktop: (origin) =>
      owner?.origin === origin &&
      attached?.origin === origin &&
      status.hubConnected === true &&
      attached.reply.machine_id === owner.id,
    liveClients(origin, roster) {
      return attached?.origin === origin && status.hubConnected
        ? liveClients(attached.reply, roster)
        : new Set();
    },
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
    recheck: async () => probeNow?.(),
    stop,
    start(origin, machine, ownedId) {
      const id = ++generation;
      probeNow = undefined;
      clearTimeout(timer);
      set({ ...status, state: "starting", pid: null, hubConnected: false });
      let owned = false;
      attached = undefined;
      let expected: NonNullable<ReturnType<typeof localMachine>>;
      const sameDaemon = (reply: Reply) =>
        expected.id
          ? reply.machine_id === expected.id
          : reply.machine_id === "" && reply.label === expected.label;
      let attempts = 0;
      const matches = () => {
        const saved = localMachine(home, origin);
        return (
          saved?.id === expected.id &&
          saved.fingerprint === expected.fingerprint &&
          saved.label === expected.label
        );
      };
      processBus.onUnexpectedExit?.(() => {
        if (id === generation)
          set({ ...processBus.getStatus(), hubConnected: false });
      });
      // A manual check shares the scheduled probe and its identity checks.
      let pending: Promise<void> | undefined;
      function poll() {
        if (id !== generation) return Promise.resolve();
        if (pending) return pending;
        clearTimeout(timer);
        pending = check()
          .catch(unavailable)
          .finally(() => {
            pending = undefined;
          });
        return pending;
      }
      async function check() {
        if (id !== generation) return;
        const before = processBus.getStatus();
        if (!matches()) throw new Error("Enrollment changed");
        if (owned && (before.state === "error" || before.state === "stopped")) {
          probeNow = undefined;
          set({ ...before, hubConnected: false });
          return;
        }
        const reply = await inspect(home);
        if (id !== generation) return;
        const current = processBus.getStatus();
        if (
          owned &&
          (current.state === "error" || current.state === "stopped")
        ) {
          probeNow = undefined;
          set({ ...current, hubConnected: false });
          return;
        }
        if (
          reply &&
          sameDaemon(reply) &&
          matches() &&
          (!owned || reply.pid === current.pid)
        ) {
          attempts = 0;
          attached = { origin, reply };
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
          () => void poll(),
          status.state === "running" ? 5000 : 500,
        );
        timer.unref();
      }
      function unavailable() {
        if (id !== generation) return;
        if (owned || !attached) probeNow = undefined;
        if (owned) stopping = processBus.stop() || undefined;
        fail();
        // A shared daemon can briefly disappear during a CLI upgrade.
        // Re-probe it without signalling it or spawning a competing child.
        if (!owned && attached) {
          timer = setTimeout(() => void poll(), 5000);
          timer.unref();
        }
      }
      async function begin() {
        await stopping;
        if (id !== generation) return;

        const existing = localMachine(home, origin);
        const live = await inspect(home);
        if (id !== generation) return;
        if (existing) {
          expected = existing;
          if (ownedId && !machine && existing.id === ownedId)
            owner = { origin, id: ownedId };
        } else {
          const identity = machineForOrigin(machine, origin);
          if (!identity || live) throw new Error("Not enrolled");
          enroll(home, identity);
          const created = localMachine(home, origin);
          if (!created || created.id !== identity.machine_id)
            throw new Error("Enrollment changed");
          expected = created;
          owner = { origin, id: created.id };
        }
        if (!matches()) throw new Error("Enrollment changed");
        if (live) {
          if (!sameDaemon(live)) throw new Error("Different daemon");
        } else {
          owned = true;
          processBus.start(matches);
        }
        probeNow = poll;
        await poll();
      }
      void begin().catch(unavailable);
    },
  };
}
