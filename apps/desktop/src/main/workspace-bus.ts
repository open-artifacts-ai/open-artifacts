import { randomBytes } from "node:crypto";
import { lstatSync } from "node:fs";
import {
  daemonSocketPath,
  enrolledProxyTargets,
  socketDirProblem,
} from "@oa/bus-adapter-claude-code";
import {
  DaemonSilentError,
  daemonStatus,
  readPipeSecret,
  verifyPipeStatusProof,
} from "@oa/bus-ipc";
import {
  forgetMachine,
  type LocalMachine,
  type Machine,
  machineForOrigin,
  machineSlot,
  saveMachine,
} from "./bus-profile.ts";
import type { BusSupervisor, BusSupervisorStatus } from "./bus-supervisor.ts";
import { logBus, logDesktop } from "./desktop-logs.ts";

export { type Machine, machineForOrigin } from "./bus-profile.ts";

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

export async function probeWorkspaceDaemon(
  home: string,
  attachInstance?: string,
) {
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
      attachInstance,
      nonce,
      // Cold Windows named pipes and the first roster refresh can exceed the
      // Unix status budget. No connector or stdio probe waits on this call.
      timeoutMs: process.platform === "win32" ? 5000 : 1500,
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

type Enroll = (origin: string, fingerprint?: string) => Promise<unknown>;

export interface WorkspaceBus {
  setEnrollmentHandler?(handler: Enroll): void;
  ensureEnrollment?(origin: string): Promise<{ name?: string }>;

  start(origin: string, machine?: Machine, ownedId?: string): void;
  stop(forget?: boolean): void | Promise<void>;
  getStatus(): BusSupervisorStatus & { hubConnected?: boolean };
  recheck?(): Promise<void>;
  subscribe?(notify: () => void): void;
  primaryOrigin?(): string | undefined;
  enrolledByDesktop?(origin: string): boolean;
  liveClients?(origin: string, roster: unknown): ReadonlySet<string>;
}

/** One shared CLI home. Only this process's child is ever signalled.
 * Enrollment is the sole prerequisite for stdio. The socket and the hub
 * are observed separately and never enter the setup promise. */
export function createWorkspaceBus(
  home: string,
  processBus: BusSupervisor,
  inspect = probeWorkspaceDaemon,
): WorkspaceBus {
  let generation = 0;
  let active: string | undefined;
  let attached: { origin: string; reply: Reply } | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let probeNow: (() => Promise<void>) | undefined;
  let notify = () => {};
  let enroll: Enroll | undefined;
  let preparing: Promise<LocalMachine> | undefined;
  let owner: { origin: string; machine: LocalMachine } | undefined;
  let monitoring: LocalMachine | undefined;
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
    logDesktop(
      home,
      `bus ${next.state} restarts=${next.restarts} hub=${next.hubConnected ? "connected" : "offline"}`,
    );
    notify();
  }
  function fail() {
    set({
      ...status,
      state: "error",
      hubConnected: false,
      pid: null,
      lastError:
        "The helper is offline. Re-check to retry live comment delivery.",
    });
  }
  function reset() {
    generation++;
    probeNow = undefined;
    attached = undefined;
    monitoring = undefined;
    preparing = undefined;
    clearTimeout(timer);
  }
  function stop(forget = false) {
    reset();
    active = undefined;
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
        forgetMachine(home, owner.origin, owner.machine);
      } catch {
        fail();
      }
      owner = undefined;
    }
    return stopping;
  }
  const mainOrigin = () => {
    try {
      return enrolledProxyTargets(home).find((t) => !t.name)?.origin;
    } catch {
      return;
    }
  };

  function monitor(origin: string, expected: LocalMachine) {
    if (monitoring?.fingerprint === expected.fingerprint && probeNow) return;
    if (monitoring && monitoring.fingerprint !== expected.fingerprint) {
      const done = processBus.stop();
      if (done) stopping = done;
    }
    const id = ++generation;
    monitoring = expected;
    attached = undefined;
    clearTimeout(timer);
    let attempts = 0;
    let owned = false;
    let pending: Promise<void> | undefined;
    const primary = expected.name ? mainOrigin() : origin;
    const identity =
      primary && primary !== origin
        ? machineSlot(home, primary).current
        : expected;
    const matches = () => {
      const saved = machineSlot(home, origin).current;
      return (
        saved?.id === expected.id &&
        saved.fingerprint === expected.fingerprint &&
        saved.label === expected.label &&
        saved.name === expected.name &&
        (!expected.name ||
          (!!primary &&
            machineSlot(home, primary).current?.fingerprint ===
              identity?.fingerprint))
      );
    };
    const sameDaemon = (reply: Reply) =>
      !!identity &&
      (identity.id
        ? reply.machine_id === identity.id
        : reply.machine_id === "" && reply.label === identity.label);
    processBus.onUnexpectedExit?.(() => {
      if (id === generation)
        set({ ...processBus.getStatus(), hubConnected: false });
    });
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
    function childStopped() {
      const current = processBus.getStatus();
      if (!owned || (current.state !== "error" && current.state !== "stopped"))
        return false;
      probeNow = undefined;
      set({ ...current, hubConnected: false });
      return true;
    }
    // A listener accepted the request. A delayed response must not start a
    // competing daemon or kill a healthy one while its hub is reconnecting.
    // Retry with fresh status challenges. Never retry a failed identity check.
    async function readStatus(name?: string) {
      for (let attempt = 0; ; attempt++) {
        try {
          return await inspect(home, name);
        } catch (error) {
          if (
            !(error instanceof DaemonSilentError) ||
            attempt >= 2 ||
            id !== generation ||
            !matches()
          )
            throw error;
          set({ ...status, state: "starting", hubConnected: false });
        }
      }
    }
    async function check() {
      if (id !== generation || childStopped()) return;
      if (!matches()) throw new Error("Enrollment changed");
      const reply = await readStatus(expected.name);
      if (id !== generation || childStopped()) return;
      const current = processBus.getStatus();
      if (
        reply &&
        sameDaemon(reply) &&
        matches() &&
        (!owned || reply.pid === current.pid)
      ) {
        attempts = 0;
        // A shared daemon identifies itself by the primary machine. Never
        // present its primary hub's state as the selected instance's link.
        const lane = reply.instances?.find((row) => row.name === expected.name);
        const connected = expected.name
          ? !!lane &&
            !lane.revoked &&
            (!lane.machine_id || lane.machine_id === expected.id) &&
            lane.link === "connected"
          : reply.hub === "connected";
        if (!owned && !attached)
          logBus(
            home,
            `${new Date().toISOString()} Attached to existing helper.\n`,
          );
        attached = {
          origin,
          reply: expected.name
            ? {
                ...reply,
                label: expected.label,
                machine_id: expected.id,
                hub: connected ? "connected" : "connecting",
              }
            : reply,
        };
        set({
          ...current,
          pid: reply.pid,
          state: "running",
          hubConnected: connected,
        });
      } else if (
        reply ||
        !owned ||
        (current.pid !== null && ++attempts >= 40)
      ) {
        // Only a missing listener can still be starting. A reply for another
        // machine or process is a failed identity check on the first attempt.
        throw new Error("Bus unavailable");
      } else set({ ...current, state: "starting", hubConnected: false });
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
      if (!owned && attached) {
        timer = setTimeout(() => void poll(), 5000);
        timer.unref();
      }
    }
    async function begin() {
      await stopping;
      if (id !== generation) return;
      const live = await readStatus();
      if (id !== generation) return;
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
  }

  async function prepare(origin: string, initial?: Machine, ownedId?: string) {
    if (origin !== active) throw new Error("Workspace changed.");
    const id = generation;
    const slot = machineSlot(home, origin);
    let current = slot.current;
    let machine = !current && machineForOrigin(initial, origin);
    let ours = !!current && current.id === ownedId;
    if (!machine && enroll) {
      const answer = (await enroll(origin, current?.fingerprint)) as
        | {
            unsupported?: boolean;
            current?: boolean;
            hub?: string;
            machine_id?: string;
            owned?: boolean;
            bus_machine?: unknown;
          }
        | undefined;
      if (id !== generation || origin !== active)
        throw new Error("Workspace changed.");
      if (answer?.unsupported === true) {
        if (!current)
          throw new Error(
            "This workspace needs an update before Desktop can connect AI apps automatically.",
          );
        if (
          machineSlot(home, origin).current?.fingerprint !== current.fingerprint
        )
          throw new Error("Enrollment changed. Re-check this app.");
        ours = false;
      } else if (
        current &&
        answer?.current === true &&
        answer.hub === origin &&
        (!current.id || answer.machine_id === current.id)
      ) {
        if (
          machineSlot(home, origin).current?.fingerprint !== current.fingerprint
        )
          throw new Error("Enrollment changed. Re-check this app.");
        ours = answer.owned === true;
      } else {
        machine = machineForOrigin(answer?.bus_machine, origin);
        if (!machine)
          throw new Error("The workspace could not verify this computer.");
      }
    }
    if (machine) {
      current = saveMachine(home, machine, slot);
      ours = true;
    }
    if (!current)
      throw new Error("This computer needs an enrollment. Re-check this app.");
    if (ours) owner = { origin, machine: current };
    // A daemon failure must never reject a successful machine enrollment.
    try {
      monitor(origin, current);
    } catch {
      fail();
    }
    return current;
  }
  function ensure(origin: string, initial?: Machine, ownedId?: string) {
    if (origin !== active)
      return Promise.reject(new Error("Workspace changed."));
    if (preparing) return preparing;
    const task = prepare(origin, initial, ownedId).finally(() => {
      if (preparing === task) preparing = undefined;
    });
    preparing = task;
    return task;
  }
  return {
    primaryOrigin: mainOrigin,
    enrolledByDesktop: (origin) => owner?.origin === origin,
    setEnrollmentHandler(handler) {
      enroll = handler;
    },
    async ensureEnrollment(origin) {
      const { name } = await ensure(origin);
      return { name };
    },
    liveClients(origin, roster) {
      return attached?.origin === origin && status.hubConnected
        ? liveClients(attached.reply, roster)
        : new Set();
    },
    subscribe(fn) {
      notify = fn;
    },
    getStatus: () => status,
    recheck: async () => probeNow?.(),
    stop,
    start(origin, machine, ownedId) {
      if (active && active !== origin) stop();
      reset();
      active = origin;
      const id = generation;
      set({ ...status, state: "starting", pid: null, hubConnected: false });
      void ensure(origin, machine, ownedId).catch(() => {
        if (id === generation) fail();
      });
    },
  };
}
