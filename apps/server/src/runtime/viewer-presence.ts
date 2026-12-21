// The viewer roster belongs to the artifact DO. Socket attachments survive
// hibernation. SQLite holds the grace period, anonymous slots and agent leases.
import {
  AGENT_PRESENT_MS,
  type AgentTouch,
  PRESENCE_COALESCE_MS,
  PRESENCE_GRACE_MS,
  PRESENCE_KEY_RE,
  PRESENCE_PING,
  PRESENCE_PONG,
  PRESENCE_STALE_MS,
  PRESENCE_SWEEP_MS,
  type PresenceEntry,
} from "@oa/shared";
import { z } from "zod";
import {
  AGENTS_PER_OWNER,
  type AgentRow,
  buildRoster,
  fnv1a,
  freeAnimalSlot,
  type PresenceIdentity,
  type SeatRow,
  verifiedAgent,
} from "./roster.js";

export const VIEWER_PRESENCE_HEADER = "X-OA-Viewer-Presence";
export const EVENTS_PING_HEADER = "X-OA-Ping";
export const VIEWER_TAG = "~vp";
const identitySchema = z.object({
  key: z.string().regex(PRESENCE_KEY_RE),
  kind: z.enum(["person", "anon"]),
  name: z.string().max(160).nullable(),
  guest: z.boolean(),
});

/** Headers must be Latin-1. Escape each UTF-16 code unit, including surrogate pairs. */
export const viewerPresenceHeader = (id: PresenceIdentity): string =>
  JSON.stringify(id).replace(
    /[\u007f-\uffff]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );

export function parseViewer(raw: string): PresenceIdentity | null {
  try {
    return identitySchema.parse(JSON.parse(raw));
  } catch {
    return null;
  }
}

export const VIEWER_SCHEMA = `
create table if not exists viewer_presence_left (
  key text primary key, actor text, seat text not null, until integer not null
) without rowid;
create table if not exists viewer_presence_animal (
  key text primary key, slot integer not null, until integer not null
) without rowid;
create index if not exists animal_expiry on viewer_presence_animal(until);
create table if not exists viewer_presence_agent (
  key text primary key, ownerActor text not null, owner text not null,
  product text, label text, activity text, since integer not null,
  seen integer not null, lastWrite integer, assignedName text, verified text
) without rowid;
create index if not exists agents_by_owner on viewer_presence_agent(ownerActor, seen);
`;

type Seat = {
  viewer: SeatRow;
  actor: string | null;
  ping: boolean;
  hash?: number;
};

export type LivePresentFlagMeta = {
  id: string;
  role: "owner" | "admin" | "member" | "guest";
  emailDomain: string;
};

export type SocketMeta = {
  t: number;
  named?: boolean;
  creditMember?: string;
  lp?: true;
  lpVc?: number;
  lpUser?: LivePresentFlagMeta;
  p?: Seat;
};
type Joined = { ws: WebSocket; meta: SocketMeta; p: Seat };
const SENT_AT = "vp:sent";
const DUE = "vp:due";
const REFRESH_MS = 10_000;
// Only anonymous, per-artifact keys and slots remain after grace. Bound the
// reconnect cache independently of active assignments in socket attachments.
const SLOT_CACHE_MS = 24 * 60 * 60_000;
const SLOT_CACHE_MAX = 512;

export class ViewerPresence {
  // Outstanding UserPresence RPCs cannot survive eviction. A concurrent
  // close invalidates their tickets even when an affirmative reply is in flight.
  private readonly pending = new Set<{ actor: string }>();

  constructor(
    private readonly ctx: DurableObjectState,
    private readonly storage: () => SqlStorage,
    private readonly now: () => number,
    private readonly arm: (due: number) => Promise<void>,
  ) {}

  private get sql() {
    return this.storage();
  }

  get due(): number {
    return this.ctx.storage.kv.get<number>(DUE) ?? Number.POSITIVE_INFINITY;
  }

  private async schedule(at: number) {
    if (at >= this.due) return;
    this.ctx.storage.kv.put(DUE, at);
    await this.arm(at);
  }

  private joined(): Joined[] {
    const out: Joined[] = [];
    for (const ws of this.ctx.getWebSockets(VIEWER_TAG)) {
      if (ws.readyState !== WebSocket.OPEN) continue;
      const meta = ws.deserializeAttachment() as SocketMeta | null;
      if (meta?.p) out.push({ ws, meta, p: meta.p });
    }
    return out;
  }

  private seats(now: number, sockets: Joined[]): SeatRow[] {
    const seats = sockets.map(({ p }) => p.viewer);
    for (const { seat } of this.sql.exec<{ seat: string }>(
      "select seat from viewer_presence_left where until > ?",
      now,
    ))
      seats.push(JSON.parse(seat));
    return seats;
  }

  /** New arrivals take a free slot. Nobody already present ever has to move. */
  private animalSlot(key: string, seats: SeatRow[], now: number): number {
    const taken = new Set<number>();
    for (const s of seats) {
      if (s.animalSlot != null && s.key !== key) taken.add(s.animalSlot);
    }
    const saved = this.sql
      .exec<{ slot: number }>(
        "select slot from viewer_presence_animal where key = ? and until > ?",
        key,
        now,
      )
      .toArray()[0]?.slot;
    const slot =
      saved !== undefined && !taken.has(saved)
        ? saved
        : freeAnimalSlot(key, taken);
    this.sql.exec(
      "insert or replace into viewer_presence_animal (key, slot, until) values (?, ?, ?)",
      key,
      slot,
      now + SLOT_CACHE_MS,
    );
    this.sql.exec(
      `delete from viewer_presence_animal where key in
       (select key from viewer_presence_animal order by until desc limit -1 offset ?)`,
      SLOT_CACHE_MAX,
    );
    return slot;
  }

  /** Internal only. A stale key, even before the next alarm, resolves to nothing. */
  profile(key: string) {
    const row = this.sql
      .exec<AgentRow>(
        "select * from viewer_presence_agent where key = ? and seen >= ?",
        key,
        this.now() - AGENT_PRESENT_MS,
      )
      .toArray()[0];
    const verified = row && verifiedAgent(row);
    if (!row || !verified) return null;
    return {
      owner: row.ownerActor.slice(2),
      identity: verified,
      activity: row.activity,
      seen: row.seen,
    };
  }

  /** Build the public frame once and private variants only for owners actually watching. */
  private presenceFrames(now: number, sockets: Joined[]) {
    const agents = this.sql
      .exec<AgentRow>(
        "select * from viewer_presence_agent where seen >= ?",
        now - AGENT_PRESENT_MS,
      )
      .toArray();
    const roster = buildRoster(this.seats(now, sockets), agents, now);
    for (const [key, name] of roster.newAgentNames) {
      this.sql.exec(
        "update viewer_presence_agent set assignedName = ? where key = ?",
        name,
        key,
      );
    }
    const encode = (viewers: PresenceEntry[]) => {
      const text = JSON.stringify({
        type: "presence",
        viewers,
        total: roster.total,
      });
      return { text, hash: fnv1a(text) };
    };
    const owners = new Map(agents.map((a) => [a.key, a.ownerActor]));
    const mine = new Set(roster.viewers.map((v) => owners.get(v.key)));
    // Shape each audience before encoding. Anonymous and capped sockets
    // must not even receive an identity color or an editing indicator.
    const variants = new Map<string, ReturnType<typeof encode>>();
    return ({ actor, viewer }: Seat) => {
      const outside = !actor || viewer.guest;
      const audience = outside ? "outside" : mine.has(actor) ? actor : "member";
      let frame = variants.get(audience);
      if (!frame) {
        frame = encode(
          roster.viewers.map((v) => {
            if (!v.agent) return v;
            if (outside)
              return {
                key: v.key,
                kind: v.kind,
                name: "Agent",
                named: false,
                color: 0,
              };
            if (owners.get(v.key) === actor) {
              const label = roster.labels.get(actor)?.get(v.key);
              return {
                ...v,
                agent: { ...v.agent, mine: true, ...(label && { label }) },
              };
            }
            const { activity: _activity, product, ...agent } = v.agent;
            // A legacy unlinked product is already its public display name.
            return {
              ...v,
              agent: { ...agent, ...(!agent.linked && product && { product }) },
            };
          }),
        );
        variants.set(audience, frame);
      }
      return frame;
    };
  }

  /** Check the clock before enumerating sockets, reading rows or serializing.
   * A new socket alone needs an immediate snapshot just after its hello. */
  private flush(now: number, joiner?: WebSocket): number {
    const last = this.ctx.storage.kv.get<number>(SENT_AT);
    const due = last === undefined ? now : last + PRESENCE_COALESCE_MS;
    if (now < due && !joiner) return due;
    const sockets = this.joined();
    if (!sockets.length) {
      this.ctx.storage.kv.delete(SENT_AT);
      return Number.POSITIVE_INFINITY;
    }
    const frameFor = this.presenceFrames(now, sockets);
    for (const { ws, meta, p } of sockets) {
      if (now < due && ws !== joiner) continue;
      const { text, hash } = frameFor(p);
      if (hash === p.hash) continue;
      try {
        ws.send(text);
        ws.serializeAttachment({ ...meta, p: { ...p, hash } });
      } catch {
        // Already closing.
      }
    }
    if (now < due) return due;
    this.ctx.storage.kv.put(SENT_AT, now);
    return Number.POSITIVE_INFINITY;
  }

  async join(
    ws: WebSocket,
    id: PresenceIdentity,
    actor: string,
    ping: boolean,
  ) {
    if (ws.readyState !== WebSocket.OPEN) return;
    const now = this.now();
    const seats = this.seats(now, this.joined());
    const previous = seats.find((s) => s.key === id.key);
    const viewer: SeatRow = { ...id, since: previous?.since ?? now };
    if (id.kind === "anon")
      viewer.animalSlot =
        previous?.animalSlot ?? this.animalSlot(id.key, seats, now);
    this.sql.exec("delete from viewer_presence_left where key = ?", id.key);
    // Keep anonymous IPs out of every presence record.
    const p: Seat = {
      viewer,
      actor: id.kind === "person" ? actor : null,
      ping,
    };
    const meta = ws.deserializeAttachment() as SocketMeta;
    ws.serializeAttachment({ ...meta, p } satisfies SocketMeta);
    if (!this.ctx.getWebSocketAutoResponse())
      this.ctx.setWebSocketAutoResponse(
        new WebSocketRequestResponsePair(PRESENCE_PING, PRESENCE_PONG),
      );
    await this.schedule(
      Math.min(
        this.flush(now, ws),
        ping ? now + PRESENCE_SWEEP_MS : Number.POSITIVE_INFINITY,
        id.kind === "anon" ? now + SLOT_CACHE_MS : Number.POSITIVE_INFINITY,
      ),
    );
  }

  private detach(ws: WebSocket): Seat | undefined {
    const meta = ws.deserializeAttachment() as SocketMeta | null;
    if (!meta?.p) return;
    const { p, ...rest } = meta;
    ws.serializeAttachment(rest);
    return p;
  }

  private leaveAt(ws: WebSocket, now: number): number {
    const p = this.detach(ws);
    if (!p || this.joined().some((s) => s.p.viewer.key === p.viewer.key))
      return Number.POSITIVE_INFINITY;
    const until = now + PRESENCE_GRACE_MS;
    this.sql.exec(
      "insert or replace into viewer_presence_left (key, actor, seat, until) values (?, ?, ?, ?)",
      p.viewer.key,
      p.actor,
      JSON.stringify(p.viewer),
      until,
    );
    return until;
  }

  async leave(ws: WebSocket) {
    await this.schedule(this.leaveAt(ws, this.now()));
  }

  /** The owner index bounds this read to four live rows, even during a session storm. */
  private agentUpdate(t: AgentTouch, now: number) {
    const cutoff = now - AGENT_PRESENT_MS;
    const live = this.sql
      .exec<AgentRow>(
        "select * from viewer_presence_agent where ownerActor = ? and seen >= ?",
        t.ownerActor,
        cutoff,
      )
      .toArray();
    const prev = live.find((row) => row.key === t.key);
    if (!prev && live.length >= AGENTS_PER_OWNER) return;
    const activity = t.activity ?? prev?.activity ?? null;
    const verified = t.verified ? JSON.stringify(t.verified) : null;
    const changed =
      !prev ||
      verified !== prev.verified ||
      t.product !== prev.product ||
      t.label !== prev.label ||
      t.owner !== prev.owner ||
      activity !== prev.activity ||
      (t.write && (prev.lastWrite === null || prev.lastWrite < cutoff));
    if (
      !changed &&
      now - prev.seen < REFRESH_MS &&
      (!t.write ||
        (prev.lastWrite !== null && now - prev.lastWrite < REFRESH_MS))
    )
      return;
    return { prev, activity, changed, verified };
  }

  /** Check and register the owner's artifact in UserPresence before making a face visible. */
  async touch(t: AgentTouch, authorize: () => Promise<boolean>) {
    // A discarded or unchanged touch needs no cross-DO call or write.
    if (!this.agentUpdate(t, this.now())) return;
    const ticket = { actor: t.ownerActor };
    this.pending.add(ticket);
    try {
      if (!(await authorize()) || !this.pending.has(ticket)) return;
    } finally {
      this.pending.delete(ticket);
    }

    // Another session may have taken the last slot while the RPC was in flight.
    const now = this.now();
    const update = this.agentUpdate(t, now);
    if (!update) return;
    const { prev, activity, changed, verified } = update;
    if (!prev)
      this.sql.exec(
        "delete from viewer_presence_agent where ownerActor = ? and seen < ?",
        t.ownerActor,
        now - AGENT_PRESENT_MS,
      );
    this.sql.exec(
      `insert or replace into viewer_presence_agent
       (key, ownerActor, owner, product, label, activity, since, seen, lastWrite, assignedName, verified)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      t.key,
      t.ownerActor,
      t.owner,
      t.product,
      t.label,
      activity,
      prev?.since ?? now,
      now,
      t.write ? now : (prev?.lastWrite ?? null),
      prev?.product === t.product ? prev.assignedName : null,
      verified,
    );
    await this.schedule(
      Math.min(
        now + AGENT_PRESENT_MS + 1,
        changed ? this.flush(now) : Number.POSITIVE_INFINITY,
      ),
    );
  }

  async revoke(actor: string, sockets: Set<WebSocket>) {
    for (const ticket of this.pending)
      if (ticket.actor === actor) this.pending.delete(ticket);
    let changed = false;
    for (const ws of sockets) {
      if (this.ctx.getTags(ws).includes(VIEWER_TAG) && this.detach(ws))
        changed = true;
    }
    const left = this.sql.exec(
      "delete from viewer_presence_left where actor = ?",
      actor,
    ).rowsWritten;
    const agents = this.sql.exec(
      "delete from viewer_presence_agent where ownerActor = ?",
      actor,
    ).rowsWritten;
    if (changed || left || agents) await this.schedule(this.flush(this.now()));
  }

  clear() {
    this.pending.clear();
    for (const ws of this.ctx.getWebSockets(VIEWER_TAG)) this.detach(ws);
    this.sql.exec("delete from viewer_presence_left");
    this.sql.exec("delete from viewer_presence_animal");
    this.sql.exec("delete from viewer_presence_agent");
    this.ctx.storage.kv.delete(SENT_AT);
    this.ctx.storage.kv.delete(DUE);
  }

  /** Process only presence deadlines. Other work shares the DO's one alarm. */
  alarm(now: number): number {
    if (this.due > now) return this.due;
    let next = Number.POSITIVE_INFINITY;
    for (const { ws, meta, p } of this.joined()) {
      if (!p.ping) continue;
      const last =
        this.ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime() ?? meta.t;
      if (now - last < PRESENCE_STALE_MS) {
        next = Math.min(next, now + PRESENCE_SWEEP_MS);
        continue;
      }
      this.leaveAt(ws, now);
      ws.close(1001, "stale");
    }
    this.sql.exec("delete from viewer_presence_left where until <= ?", now);
    this.sql.exec("delete from viewer_presence_animal where until <= ?", now);
    this.sql.exec(
      "delete from viewer_presence_agent where seen < ?",
      now - AGENT_PRESENT_MS,
    );
    const expiry = this.sql
      .exec<{ at: number | null }>(
        `select min(at) as at from (
        select min(until) as at from viewer_presence_left union all
        select min(until) from viewer_presence_animal union all
        select min(seen) + ? from viewer_presence_agent union all
        select min(lastWrite) + ? from viewer_presence_agent where lastWrite >= ?
      )`,
        AGENT_PRESENT_MS + 1,
        AGENT_PRESENT_MS + 1,
        now - AGENT_PRESENT_MS,
      )
      .one().at;
    next = Math.min(next, this.flush(now), expiry ?? Number.POSITIVE_INFINITY);
    if (Number.isFinite(next)) this.ctx.storage.kv.put(DUE, next);
    else this.ctx.storage.kv.delete(DUE);
    return next;
  }
}
