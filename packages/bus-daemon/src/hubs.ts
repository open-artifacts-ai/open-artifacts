import { BUS_CAPS, type ClientFrame } from "@oa/bus-protocol";
import type { Config } from "./config.ts";
import type { HubConnection } from "./hub.ts";
import { MAIN_INSTANCE } from "./instances.ts";
import { Resends } from "./resend.ts";

/**
 * One hub link and what the daemon has learned on it (#2793 S3). Main is the
 * machine.json instance; the others are added instances. Everything here is
 * per link: a drop or a revoke on one never touches another.
 */
export class Lane {
  /** Set once, right after the connection is built. */
  hub!: HubConnection;
  /** This link has had its hello_ok (reset when the link drops). */
  helloed = false;
  version?: string;
  ids = false;
  mailbox = false;
  nameChosen = false;
  sessionName = false;
  follow = false;
  link = false;
  linkArg = false;
  ackConfirm = false;
  waiting = false;
  waitingQuery = false;
  runCap = false;
  /** #2793 S3b: this hub listed the guest cap: proof_seen and guest deliveries come, guest_up goes. */
  guest = false;
  /** #3208: this hub listed sessions_gone: sessions frames may carry gone refs. */
  sessionsGone = false;
  /** #3108: this hub listed the codex check cap: codex_call_check frames come. */
  codexCheck = false;
  /** #3363: this hub listed waiting_permission: daemon may send `agent_waiting` frames. */
  waitingPermission = false;
  /** #3539: this hub listed delivery_meta: daemon may send `replace_key` and `deliver_queued`. */
  deliveryMeta = false;
  /** #5309: this hub listed local_stdio_mcp: daemon may handle `local_stdio_request` frames. */
  localStdioMcp = false;
  childCheck = false;
  /** #3661: this hub listed native_check: native_check frames come. */
  nativeCheck = false;
  /** #4179: this hub listed turn_state: daemon may send `agent_turn` frames. */
  turnState = false;
  ever = false;
  droppedAt?: number;
  /** The hub refused this instance's token; its link stays closed. */
  revoked = false;
  /** agent_up ids awaiting the hub's answer, to their agent_ref and the kind sent; cleared with the link. */
  readonly upIds = new Map<string, { ref: string; kind: string }>();
  /** rename ids awaiting the hub's answer, to their agent_ref; cleared with the link. */
  readonly renameIds = new Map<string, { ref: string; prevSent?: string }>();
  /** #3938: the id of the last `sessions` frame sent; an error on it is logged, never dropped silently. */
  sessionsId?: string;

  constructor(
    readonly name: string,
    readonly cfg: Config,
  ) {}

  get main(): boolean {
    return this.name === MAIN_INSTANCE;
  }

  /** What a hello_ok says this hub supports. */
  applyHello(caps: readonly string[] | undefined, serverVersion: string): void {
    const has = (c: string) => caps?.includes(c) ?? false;
    this.version = serverVersion;
    this.ids = has(BUS_CAPS.ids);
    this.mailbox = has(BUS_CAPS.mailbox);
    this.nameChosen = has(BUS_CAPS.nameChosen);
    this.sessionName = has(BUS_CAPS.sessionName);
    this.follow = has(BUS_CAPS.follow);
    this.waiting = has(BUS_CAPS.waiting);
    this.waitingQuery = has(BUS_CAPS.waitingQuery);
    this.link = has(BUS_CAPS.link);
    this.linkArg = has(BUS_CAPS.linkArg);
    this.ackConfirm = has(BUS_CAPS.ackConfirm);
    this.runCap = has(BUS_CAPS.runVersion);
    this.guest = has(BUS_CAPS.guest);
    this.sessionsGone = has(BUS_CAPS.sessionsGone);
    this.codexCheck = has(BUS_CAPS.codexCheck);
    this.waitingPermission = has(BUS_CAPS.waitingPermission);
    this.deliveryMeta = has(BUS_CAPS.deliveryMeta);
    this.localStdioMcp = has(BUS_CAPS.localStdioMcp);
    this.childCheck = has(BUS_CAPS.childCheck);
    this.nativeCheck = has(BUS_CAPS.nativeCheck);
    this.turnState = has(BUS_CAPS.turnState);
    this.helloed = true;
  }

  /** The link dropped: the next hello_ok says again which hub this is. */
  resetLink(): void {
    this.upIds.clear();
    this.renameIds.clear();
    this.sessionsId = undefined;
    this.version = undefined;
    this.ids = false;
    // A replay before the next hello_ok must not carry `replaces`.
    this.mailbox = false;
    this.nameChosen = false;
    this.sessionName = false;
    this.follow = false;
    this.link = false;
    this.linkArg = false;
    this.ackConfirm = false;
    this.waitingQuery = false;
    this.helloed = false;
    this.runCap = false;
    this.guest = false;
    this.sessionsGone = false;
    this.codexCheck = false;
    this.waitingPermission = false;
    this.deliveryMeta = false;
    this.localStdioMcp = false;
    this.childCheck = false;
    this.nativeCheck = false;
    this.turnState = false;
  }
}

/** Every link of this daemon, including newly enrolled Desktop instances. */
export class Lanes {
  readonly #by = new Map<string, Lane>();
  add(lane: Lane): void {
    this.#by.set(lane.name, lane);
  }
  get(name: string | undefined): Lane | undefined {
    return name === undefined ? undefined : this.#by.get(name);
  }
  all(): Lane[] {
    return [...this.#by.values()];
  }
  /** More than one link: frames are then routed by (instance, agent). */
  get multi(): boolean {
    return this.#by.size > 1;
  }
}

/** A map that forgets its oldest entries past `max`. */
export class BoundedMap<K, V> {
  readonly #m = new Map<K, V>();
  constructor(private readonly max: number) {}
  set(k: K, v: V): void {
    this.#m.delete(k);
    this.#m.set(k, v);
    while (this.#m.size > this.max)
      this.#m.delete(this.#m.keys().next().value as K);
  }
  get(k: K): V | undefined {
    return this.#m.get(k);
  }
}

/** Frames carry at most one agent: the sender, or the agent the frame is about. */
export function refOf(f: ClientFrame): string | undefined {
  if ("from_ref" in f) return f.from_ref;
  if ("agent_ref" in f) return f.agent_ref;
  return undefined;
}

type ResendOpts = ConstructorParameters<typeof Resends>[0];

/**
 * One Resends per link, so a link that drops only touches the sends that went
 * out on it. With a single link this is that one Resends.
 */
export class ResendSet {
  readonly #by = new Map<string, Resends>();
  readonly #options: (lane: Lane) => ResendOpts;
  constructor(mk: (lane: Lane) => ResendOpts, lanes: Lane[]) {
    this.#options = mk;
    for (const l of lanes) this.add(l);
  }
  add(lane: Lane): void {
    this.#by.get(lane.name)?.stop();
    this.#by.set(lane.name, new Resends(this.#options(lane)));
  }
  #of(lane: Lane): Resends {
    return this.#by.get(lane.name) as Resends;
  }
  #each<T>(fn: (r: Resends) => T | undefined): T | undefined {
    for (const r of this.#by.values()) {
      const v = fn(r);
      if (v) return v;
    }
    return undefined;
  }
  track(lane: Lane, frame: Parameters<Resends["track"]>[0], native: boolean) {
    this.#of(lane).track(frame, native);
  }
  untrack(id: string): void {
    for (const r of this.#by.values()) r.untrack(id);
  }
  frame(id: string) {
    return this.#each((r) => r.frame(id));
  }
  held(id: string): boolean {
    return this.#each((r) => (r.held(id) ? true : undefined)) ?? false;
  }
  dropped(lane: Lane): void {
    this.#of(lane).dropped();
  }
  up(lane: Lane, ref: string): void {
    this.#of(lane).up(ref);
  }
  limited(id: string): boolean {
    return this.#each((r) => (r.limited(id) ? true : undefined)) ?? false;
  }
  stop(): void {
    for (const r of this.#by.values()) r.stop();
  }
}
