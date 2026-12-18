import type { DaemonClient } from "@oa/bus-ipc";
import { Bus, type BusDeps } from "../src/bus.ts";
import type { Root } from "../src/roots.ts";

export type Msg = {
  id: string;
  from?: string;
  body?: string;
  meta?: Record<string, string>;
};

/** A stand-in for the daemon and hub: it keeps what is unacked and pushes it on every connect. */
export class Hub {
  unacked = new Map<string, Msg>();
  acks: string[] = [];
  connects: string[] = [];
  clients: FakeClient[] = [];
  down = false;
  /** What the daemon's welcome lists in `caps` (#1856: `link` takes a link_proof). */
  welcomeCaps: string[] | undefined = ["link", "link_origin"];
  /** How the daemon answers a link_proof: bound, not bound, or an error frame. */
  proofAnswer: "bound" | "unbound" | "error" | "hang" = "bound";
  /** Every link_proof the daemon got: which root's link, and the hash. */
  boundOrigin?: string;
  proofs: { ref: string; hash: string; origin?: string; client: FakeClient }[] =
    [];
  /** How the daemon answers `habits`: a string, null (opted out), "error", or "hang". */
  habitsAnswer: string | null | "error" | "hang" = "bus habits rules";
  /** Count of `habits` requests received by the fake daemon. */
  habitsRequests = 0;
  push(m: Msg): void {
    this.unacked.set(m.id, m);
    for (const c of this.clients) if (c.state === "open") c.deliver(m);
  }
  connect = async (root: Root): Promise<DaemonClient> => {
    this.connects.push(root.ref);
    if (this.down) throw new Error("the daemon is not reachable");
    const c = new FakeClient(this, root.ref);
    this.clients.push(c);
    return c as unknown as DaemonClient;
  };
}

export class FakeClient {
  state: "open" | "closed" = "open";
  welcome: Record<string, unknown> = {
    type: "welcome",
    bus_name: "openclaw-1",
    namespace: "ns",
    global: false,
  };
  private cb?: (f: unknown) => void;
  private ncb?: (t: string) => void;
  constructor(
    private hub: Hub,
    readonly ref = "",
  ) {
    if (hub.welcomeCaps) this.welcome.caps = hub.welcomeCaps;
  }
  deliver(m: Msg) {
    this.cb?.({
      v: 1,
      id: "d",
      type: "deliver",
      msg_id: m.id,
      from_name: m.from ?? "peer",
      namespace: "ns",
      body: m.body ?? `body of ${m.id}`,
      meta: m.meta,
    });
  }
  onDeliver(cb: (f: unknown) => void) {
    this.cb = cb;
    for (const m of this.hub.unacked.values()) this.deliver(m);
  }
  onNotice(cb: (t: string) => void) {
    this.ncb = cb;
  }
  private ccb?: () => void;
  /** #3593: while set, a link_proof reply waits until `settle` or `fail`. */
  hold = false;
  private deferred: { res: (v: unknown) => void; rej: (e: Error) => void }[] =
    [];
  settle(bound: boolean) {
    this.deferred.shift()?.res({ type: "link_proofed", bound });
  }
  fail() {
    this.deferred.shift()?.rej(new Error("closed"));
  }
  onClose(cb: () => void) {
    this.ccb = cb;
  }
  /** The daemon went away: the link closes and its close callback runs. */
  drop() {
    this.state = "closed";
    this.ccb?.();
  }
  notice(t: string) {
    this.ncb?.(t);
  }
  ack(id: string) {
    this.hub.acks.push(id);
    this.hub.unacked.delete(id);
  }
  async request(f: { type: string; hash?: string; origin?: string }) {
    if (f.type === "link_proof") {
      this.hub.proofs.push({
        ref: this.ref,
        hash: String(f.hash),
        origin: f.origin,
        client: this,
      });
      if (this.hold)
        return new Promise((res, rej) => this.deferred.push({ res, rej }));
      if (this.hub.proofAnswer === "hang") return new Promise<never>(() => {});
      if (this.hub.proofAnswer === "error")
        return { type: "error", code: "bad_frame", message: "no" };
      return {
        type: "link_proofed",
        bound:
          this.hub.proofAnswer === "bound" &&
          (!this.hub.boundOrigin || f.origin === this.hub.boundOrigin),
      };
    }
    if (f.type === "habits") {
      this.hub.habitsRequests++;
      if (this.hub.habitsAnswer === "hang") return new Promise<never>(() => {});
      if (this.hub.habitsAnswer === "error")
        return { type: "error", code: "bad_frame", message: "no" };
      return { type: "habits", rules: this.hub.habitsAnswer };
    }
    if (f.type === "self")
      return {
        type: "agent",
        agent: { name: "openclaw-1", namespace: "ns", global: false },
      };
    if (f.type === "list")
      return {
        type: "roster",
        agents: [
          {
            name: "peer",
            namespace: "ns",
            kind: "pi",
            live: true,
            global: false,
          },
        ],
      };
    return { type: "error", code: "bad_frame", message: "no" };
  }
  close() {
    if (this.state === "closed") return;
    this.state = "closed";
    this.ccb?.();
  }
}

/** Lets every pending promise settle: one turn of the event loop, no wall time. */
export const flush = () => new Promise<void>((r) => setImmediate(r));

export const caller = (over: Record<string, unknown> = {}) => ({
  agentId: "main",
  sessionKey: "agent:main:main",
  trigger: "user",
  runId: "run-1",
  ...over,
});

export function newBus(hub: Hub, over: Partial<BusDeps> = {}) {
  return new Bus({
    connect: hub.connect,
    stateDir: () => "/state/.openclaw",
    settleMs: 0,
    sweepMs: 0,
    // #3593: backoff timers never fire on their own in tests; a test injects `schedule`.
    schedule: () => () => {},
    ...over,
  });
}

/**
 * Connects the root (a first turn) and lets the hub's pushes land. By default
 * the root has also reported a model call, as an ordinary runtime does on its
 * first run, so mail flows; pass `proven: false` for a root that has not.
 */
export async function online(
  bus: Bus,
  c = caller({ runId: "warm" }),
  proven = true,
) {
  bus.buildPrompt(c);
  if (proven)
    bus.modelCallStarted(
      { agentId: c.agentId, sessionKey: c.sessionKey as string },
      { runId: c.runId },
    );
  await flush();
  return c;
}
