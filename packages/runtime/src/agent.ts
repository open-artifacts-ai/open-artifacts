import {
  AGENT_RUN_LIMIT,
  AGENT_UNAVAILABLE,
  type AgentActionRequest,
  type AgentRun,
  type AgentStatus,
  agentRunDone,
} from "@oa/shared";
import { type Bridge, RuntimeError } from "./bridge.js";

export interface AgentRunHandle {
  readonly runId: string;
  readonly snapshot: AgentRun;
  onUpdate(cb: (run: AgentRun) => void): () => void;
  readonly done: Promise<AgentRun>;
  cancel(): Promise<AgentRun>;
}

export interface Agent {
  status(): Promise<AgentStatus>;
  onStatus(cb: (status: AgentStatus) => void): () => void;
  /** Propose an action to the parent. Only the trusted host can confirm it. */
  request(request: AgentActionRequest): Promise<AgentRunHandle>;
  recentRuns(): Promise<AgentRun[]>;
}

function notify<T>(listeners: Set<(v: T) => void>, value: T) {
  for (const listener of [...listeners]) {
    try {
      listener(value);
    } catch (e) {
      console.error(e);
    }
  }
}

// Closing the host dialog can restore focus only as far as the iframe.
// Finish the handoff inside it, leaving any new focus choice alone.
async function review(result: Promise<AgentRun>) {
  const trigger = document.activeElement;
  try {
    return await result;
  } finally {
    if (
      trigger instanceof HTMLElement &&
      trigger !== document.body &&
      trigger.isConnected &&
      document.hasFocus() &&
      document.activeElement === document.body
    )
      trigger.focus({ preventScroll: true });
  }
}

export function createAgent(bridge: Bridge): Agent {
  const status = new Set<(s: AgentStatus) => void>();
  const updates = new Map<string, Set<(s: AgentRun) => void>>();
  // A socket event can beat the response to request(). Keep only a bounded
  // window of such events and never regress an already settled handle.
  const latest = new Map<string, AgentRun>();
  const receive = (run: AgentRun) => {
    const id = run.runId;
    const prev = latest.get(id);
    if (
      prev &&
      (agentRunDone(prev) ||
        prev.updatedAt > run.updatedAt ||
        (prev.updatedAt === run.updatedAt &&
          (prev.state === run.state || run.state === "queued")))
    )
      return prev;
    latest.set(id, run);
    if (latest.size > AGENT_RUN_LIMIT)
      latest.delete(latest.keys().next().value as string);
    const listeners = updates.get(id);
    if (listeners) notify(listeners, run);
    if (agentRunDone(run)) updates.delete(id);
    return run;
  };
  bridge.on((m, origin) => {
    if (
      m.type !== "event" ||
      !bridge.agentEnabled() ||
      origin !== bridge.appOrigin
    )
      return;
    if (m.event === "agent.status") notify(status, m.status);
    if (m.event === "agent.run") receive(m.run);
  });
  const check = () => {
    if (!bridge.agentEnabled())
      throw new RuntimeError("capability_denied", "Agent actions unavailable");
  };
  return {
    async status() {
      if (!bridge.agentEnabled()) return { ...AGENT_UNAVAILABLE };
      return bridge.call("agent.status", {});
    },
    onStatus(cb) {
      status.add(cb);
      return () => status.delete(cb);
    },
    async recentRuns() {
      if (!bridge.agentEnabled()) return [];
      return (await bridge.call("agent.recent", {})).map(receive);
    },
    async request(request) {
      if (!bridge.agentEnabled()) {
        bridge.agentAttempt();
        throw new RuntimeError(
          "capability_denied",
          "Agent actions unavailable",
        );
      }
      let snapshot = receive(
        await review(bridge.call("agent.request", request)),
      );
      const { runId } = snapshot;
      const listeners = new Set<(s: AgentRun) => void>();
      const done = new Promise<AgentRun>((resolve) => {
        if (agentRunDone(snapshot)) return resolve(snapshot);
        const set = updates.get(runId) ?? new Set();
        updates.set(runId, set);
        set.add((run) => {
          if (run.updatedAt < snapshot.updatedAt) return;
          snapshot = run;
          notify(listeners, run);
          if (agentRunDone(run)) {
            resolve(run);
            listeners.clear();
          }
        });
      });
      return {
        runId,
        get snapshot() {
          return snapshot;
        },
        done,
        onUpdate(cb) {
          if (!agentRunDone(snapshot)) listeners.add(cb);
          return () => listeners.delete(cb);
        },
        async cancel() {
          if (agentRunDone(snapshot)) return snapshot;
          check();
          const result = await review(bridge.call("agent.cancel", { runId }));
          if (result.runId !== runId)
            throw new RuntimeError("internal", "invalid cancellation receipt");
          return receive(result);
        },
      };
    },
  };
}
