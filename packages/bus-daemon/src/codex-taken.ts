import {
  chmodSync,
  closeSync,
  fstatSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { MAILBOX_RETAIN_MS } from "@oa/bus-protocol";
import { globRollout, readLines, TAIL_CAP, threadRow } from "./codex-attest.ts";

/** Complete JSONL records, newest first. Keep split UTF-8 bytes together and
 * discard both the unfinished EOF record and a record cut by the tail cap. */
function* rolloutTail(fd: number): Generator<Buffer> {
  let end = fstatSync(fd).size;
  const floor = Math.max(0, end - TAIL_CAP);
  let parts: Buffer[] | undefined;
  while (end > floor) {
    const start = Math.max(floor, end - 64 * 1024);
    const chunk = Buffer.allocUnsafe(end - start);
    if (readSync(fd, chunk, 0, chunk.length, start) !== chunk.length) return;
    let right = chunk.length;
    while (right > 0) {
      const newline = chunk.lastIndexOf(10, right - 1);
      if (newline < 0) break;
      if (parts) {
        const head = chunk.subarray(newline + 1, right);
        yield parts.length ? Buffer.concat([head, ...parts.reverse()]) : head;
      }
      parts = [];
      right = newline;
    }
    if (right > 0) parts?.push(chunk.subarray(0, right));
    end = start;
  }
  if (floor === 0 && parts?.length) yield Buffer.concat(parts.reverse());
}

/** The hub keeps a notice record this long (#1752); a notice watch is dropped then. */
export const NOTICE_WATCH_MS = 6 * 60 * 60 * 1000;

/**
 * The Codex acks queued on the current link, by their frame id, so only an
 * `acked` echoing one confirms (#2198). Bounded: at most `max` entries (the
 * oldest goes first) and none older than `ttlMs`. Eviction is safe: the
 * durable taken record stays eligible for replay on the next link.
 */
export class AckTracker {
  readonly #m = new Map<string, { msg: string; at: number }>();
  constructor(
    private readonly max = 1000,
    private readonly ttlMs = 5 * 60_000,
    private readonly now: () => number = Date.now,
  ) {}

  get size(): number {
    return this.#m.size;
  }

  track(frameId: string, msg: string): void {
    const t = this.now();
    // Insertion order is age order: expired ones are all at the front.
    for (const [k, v] of this.#m) {
      if (t - v.at <= this.ttlMs) break;
      this.#m.delete(k);
    }
    this.#m.set(frameId, { msg, at: t });
    while (this.#m.size > this.max) {
      const oldest = this.#m.keys().next().value;
      if (oldest === undefined) break;
      this.#m.delete(oldest);
    }
  }

  /** The msg_id this frame id acked, once: undefined when unknown, evicted or expired. */
  take(frameId: string): string | undefined {
    const v = this.#m.get(frameId);
    if (!v) return undefined;
    this.#m.delete(frameId);
    return this.now() - v.at <= this.ttlMs ? v.msg : undefined;
  }

  clear(): void {
    this.#m.clear();
  }
}

/** How long confirmations wait to share one write. */
const CONFIRM_SAVE_MS = 250;
/** #3539: confirmed taken rows are pruned past this age (1 h) instead of waiting 14 days. */
export const CONFIRMED_RETAIN_MS = 60 * 60_000;
/** #3539: most confirmed taken rows kept on disk; oldest confirmed evicted first. */
export const CONFIRMED_MAX = 200;

/** Most bytes of one rollout one record reads per pass; the rest waits for the next tick. */
export const TAKEN_SCAN_BUDGET = 2 * 1024 * 1024;

/**
 * One durable record per queued id, in one file (written whole: tmp + rename,
 * 0600). Only `taken`, read back from it, ever authorizes "delivered".
 * - attempt: written BEFORE `codex queue` runs; a restart finding it does not
 *   know whether Codex got the item.
 * - queued: `codex queue` exited 0 (or was killed at its timeout: `maybe`).
 * - taken: the rollout holds the user item that starts with the head.
 * - lost: never taken within its window; never to be reported delivered.
 */
export type TakenRecord = {
  state: "attempt" | "queued" | "taken" | "lost";
  thread: string;
  /** When it was first attempted (ms). */
  at: number;
  /** The first line of the text the transport queued; a user item is "taken" only if it starts with it. Absent: nothing to watch (a wake, a notice). */
  head?: string;
  /** Own retention (ms); a hub notice is kept 6 h, mail MAILBOX_RETAIN_MS. */
  ttlMs?: number;
  /** `codex queue` was killed at its timeout: it may or may not have written the row. */
  maybe?: true;
  /** The rollout read, its size before the spawn, and how far it has been scanned. */
  rollout?: string;
  startOffset?: number;
  scannedTo?: number;
  ino?: number;
  sig?: string;
  /** The last pass stepped over a line longer than the budget: the next read starts mid-line, so it skips to the next newline. */
  skip?: true;
  /** The late ack of `taken` went onto an open hub link (an unsent one is repeated until then). */
  acked?: true;
  /** The hub answered the ack with `acked` (BUS_CAPS.ackConfirm): settled there, nothing left to send. Only a hub with the cap ever sets it. */
  confirmed?: true;
};

/** What a record needs to give back after a failed save. */
type Snap = Pick<
  TakenRecord,
  | "state"
  | "rollout"
  | "startOffset"
  | "scannedTo"
  | "skip"
  | "ino"
  | "sig"
  | "acked"
>;
const snap = (r: TakenRecord): Snap => ({
  state: r.state,
  rollout: r.rollout,
  startOffset: r.startOffset,
  scannedTo: r.scannedTo,
  skip: r.skip,
  ino: r.ino,
  sig: r.sig,
  acked: r.acked,
});
const restore = (r: TakenRecord, w: Snap): void => {
  r.state = w.state;
  r.rollout = w.rollout;
  r.startOffset = w.startOffset;
  r.scannedTo = w.scannedTo;
  r.skip = w.skip;
  r.ino = w.ino;
  r.sig = w.sig;
  r.acked = w.acked;
};
/** #3539: rollout-scan metadata is never needed again once a record is taken. */
const compactTaken = (r: TakenRecord): void => {
  delete r.rollout;
  delete r.startOffset;
  delete r.scannedTo;
  delete r.skip;
  delete r.ino;
  delete r.sig;
};

export type TakenOptions = {
  /** Codex's home, read only for the thread's rollout path. */
  home: string;
  /** The records, kept on disk so a restart keeps watching. */
  file: string;
  /**
   * A turn took `id`: the transport vouches for it (late ack). True only when
   * the ack went onto an open hub link; false keeps the record unacked and the
   * next pass sends it again. `unsent` is called if a queued ack is never
   * written (the link dropped): the record is unacked again.
   */
  onTaken: (id: string, unsent: () => void) => boolean;
  log?: (msg: string) => void;
  now?: () => number;
  /** Past this, a record is dropped; default the hub's mailbox retention. */
  ttlMs?: number;
  /** #3539: past this age, hub-confirmed taken records are pruned; default CONFIRMED_RETAIN_MS. */
  confirmedTtlMs?: number;
  /** #3539: max hub-confirmed taken records kept on disk; default CONFIRMED_MAX. */
  confirmedMax?: number;
  /** Bytes of one rollout read per record per pass; default TAKEN_SCAN_BUDGET. */
  scanBudget?: number;
  /** Called after records change on disk or an entry is deleted. */
  onChange?: () => void;
};

/** The rollout's first bytes (up to 512): its first line names the session (timestamp, id), so a replacement differs. */
function prefix(fd: number, size: number): string | undefined {
  const buf = Buffer.alloc(Math.min(512, size));
  if (buf.length === 0 || readSync(fd, buf, 0, buf.length, 0) <= 0)
    return undefined;
  return buf.toString("latin1");
}

/** Whether two prefixes of one file agree over the shorter of them. */
const samePrefix = (a: string, b: string): boolean => {
  const n = Math.min(a.length, b.length);
  return a.slice(0, n) === b.slice(0, n);
};

/** The texts of one rollout line when it is a user item, else none. */
export function userTexts(line: string): string[] {
  if (!line.includes("[oa-bus]")) return [];
  let rec: unknown;
  try {
    rec = JSON.parse(line);
  } catch {
    return [];
  }
  const r = rec as { type?: unknown; payload?: Record<string, unknown> };
  const p = r?.payload;
  if (!p || typeof p !== "object") return [];
  if (r.type === "response_item" && p.type === "message" && p.role === "user") {
    const out: string[] = [];
    if (Array.isArray(p.content))
      for (const c of p.content as unknown[]) {
        const t = (c as { text?: unknown } | null)?.text;
        if (typeof t === "string") out.push(t);
      }
    return out;
  }
  if (
    r.type === "event_msg" &&
    p.type === "user_message" &&
    typeof p.message === "string"
  )
    return [p.message];
  return [];
}

/**
 * Whether a user item is the one queued with `head`: its text must START with
 * the exact header line the transport wrote and a blank line. A peer's body
 * naming another msg_id sits below the header, never at the start.
 */
export const startsWithHead = (text: string, head: string): boolean =>
  text.startsWith(`${head}\n\n`);

/**
 * Sends `ids`, at most `room()` per `after` tick (the pacer's headroom, so
 * live traffic keeps the rest of its queue), until all went or `live()` turns
 * false (the link closed or a newer one started). A tick with no room waits.
 */
export function replayAcks(
  ids: string[],
  send: (id: string) => void,
  live: () => boolean,
  room: () => number,
  after: (fn: () => void) => void = (fn) => {
    setTimeout(fn, 1000).unref();
  },
): void {
  let i = 0;
  const step = () => {
    if (!live()) return;
    const n = Math.max(0, room());
    for (const id of ids.slice(i, i + n)) send(id);
    i += n;
    if (i < ids.length) after(step);
  };
  step();
}

/**
 * Which queued Codex items a turn has taken, read from the thread's rollout
 * (the user item a turn appends). A model cannot write a user item; a
 * same-user writer to CODEX_HOME could, which the attestation already assumes
 * away, and forging only moves a receipt from pending to delivered.
 */
export class TakenWatch {
  readonly #recs = new Map<string, TakenRecord>();
  /** Ids (or `maybe:<id>`) an earlier build's marker file lists. */
  readonly #legacy = new Set<string>();
  readonly #now: () => number;
  /** A confirmation save waiting for its tick. */
  #pending?: ReturnType<typeof setTimeout>;

  constructor(private readonly opts: TakenOptions) {
    this.#now = opts.now ?? Date.now;
    for (const [id, r] of Object.entries(this.#load())) {
      if (r.state === "taken") compactTaken(r);
      this.#recs.set(id, r);
    }
    this.#pruneConfirmed();
    // The queue marker of an earlier build: read as suppression only (a listed
    // id counts as queued until it expires), never written, never deleted.
    try {
      const raw = JSON.parse(
        readFileSync(join(dirname(opts.file), "codex-queued.json"), "utf8"),
      ) as Record<string, unknown>;
      const keep = this.#now() - (opts.ttlMs ?? MAILBOX_RETAIN_MS);
      for (const [k, at] of Object.entries(raw))
        if (typeof at === "number" && at >= keep) this.#legacy.add(k);
    } catch {
      // none
    }
  }

  /** The record's state, or none. */
  state(id: string): TakenRecord["state"] | undefined {
    return (
      this.#recs.get(id)?.state ??
      (this.#legacy.has(id) || this.#legacy.has(`maybe:${id}`)
        ? "queued"
        : undefined)
    );
  }

  /** Whether `codex queue` was killed at its timeout for this id. */
  maybe(id: string): boolean {
    const r = this.#recs.get(id);
    if (!r) return this.#legacy.has(`maybe:${id}`);
    return r.maybe === true;
  }

  /** How many mail records still wait for a turn, optionally for one chat. */
  size(thread?: string | ((ref: string) => boolean)): number {
    let n = 0;
    for (const r of this.#recs.values())
      if (
        (typeof thread === "function"
          ? thread(r.thread)
          : thread === undefined || r.thread === thread) &&
        r.head !== undefined &&
        (r.state === "attempt" || r.state === "queued")
      )
        n++;
    return n;
  }

  /**
   * Writes the attempt BEFORE `codex queue` runs. False when it could not be
   * written: the caller must not spawn, and must report a retryable failure.
   * Replaces any earlier record (a re-queue after an interrupted attempt).
   */
  attempt(id: string, thread: string, head?: string, ttlMs?: number): boolean {
    const prev = this.#recs.get(id);
    const rollout = this.#rollout(thread);
    let startOffset = 0;
    let ino: number | undefined;
    let sig: string | undefined;
    if (rollout) {
      try {
        const fd = openSync(rollout, "r");
        try {
          const st = fstatSync(fd);
          startOffset = st.size;
          ino = st.ino;
          sig = prefix(fd, st.size);
        } finally {
          closeSync(fd);
        }
      } catch {
        // Not there yet: read from 0 once it is.
      }
    }
    this.#recs.set(id, {
      state: "attempt",
      thread,
      at: this.#now(),
      ...(head === undefined ? {} : { head }),
      ...(ttlMs === undefined ? {} : { ttlMs }),
      ...(rollout ? { rollout } : {}),
      startOffset,
      scannedTo: startOffset,
      ...(ino === undefined ? {} : { ino }),
      ...(sig === undefined ? {} : { sig }),
    });
    if (this.#save()) return true;
    if (prev) this.#recs.set(id, prev);
    else {
      this.#recs.delete(id);
      this.opts.onChange?.();
    }
    return false;
  }

  /** Snapshot before spawning: a new turn started by the queue itself isn't a busy recipient. */
  openTurn(id: string): boolean {
    const r = this.#recs.get(id);
    if (!r) return false;
    try {
      r.rollout ??= this.#rollout(r.thread);
      if (!r.rollout) return false;
      const fd = openSync(r.rollout, "r");
      try {
        for (const line of rolloutTail(fd)) {
          if (!line.includes("event_msg")) continue;
          try {
            const event = JSON.parse(line.toString("utf8"));
            if (event?.type !== "event_msg") continue;
            const type = event.payload?.type;
            if (type === "task_started") return true;
            if (type === "task_complete" || type === "turn_aborted")
              return false;
          } catch {
            // Ignore malformed records and keep looking for a turn boundary.
          }
        }
        return false;
      } finally {
        closeSync(fd);
      }
    } catch {
      return false;
    }
  }

  /** `codex queue` exited 0 (or, with `maybe`, was killed at its timeout). A taken record stays taken. */
  queued(id: string, maybe = false): void {
    const r = this.#recs.get(id);
    if (!r || r.state !== "attempt") return;
    r.state = "queued";
    if (maybe) r.maybe = true;
    this.#save();
  }

  /**
   * #3539: `turn/start` on `app-server-control.sock` started a fresh turn with
   * this item immediately. Persist `taken` (with rollout scan metadata
   * stripped) and mark `acked` since the transport returns `{ ok: true }` so
   * `createDeliver` sends the immediate `ack` frame; `unconfirmedIds()` still
   * replays on reconnect if the hub's `acked` confirmation never arrives.
   */
  take(id: string): boolean {
    const r = this.#recs.get(id);
    if (!r) return false;
    if (r.state === "taken") return true;
    const before = snap(r);
    r.state = "taken";
    r.acked = true;
    compactTaken(r);
    if (this.#save()) return true;
    restore(r, before);
    return false;
  }

  /** `codex queue` failed: nothing was queued, so the attempt goes (a retry starts fresh). */
  drop(id: string): void {
    if (this.#recs.get(id)?.state !== "attempt") return;
    this.#recs.delete(id);
    this.#save();
  }

  /**
   * An interrupted attempt (a restart found it): whether the rollout, from
   * before the spawn, holds the item.
   * - "taken": found, and the `taken` record is saved (only that acks).
   * - "pending": not found yet but the scan did not reach the end of the
   *   rollout within one pass's budget (the tick finishes it), or the `taken`
   *   write failed. Stay queued; never re-queue early, never ack.
   * - "missing": the scan reached the end without the item. Codex's own queue
   *   store is not readable here, so the caller re-queues. "Once" is per
   *   interrupted attempt: N crashes in the spawn window can leave N copies,
   *   which beats a silent loss.
   */
  reconcile(id: string): "taken" | "pending" | "missing" {
    const r = this.#recs.get(id);
    if (!r || r.state !== "attempt" || r.head === undefined) return "missing";
    const found: string[] = [];
    const before = snap(r);
    const atEof = this.#scan(
      id,
      r,
      found,
      this.opts.scanBudget ?? TAKEN_SCAN_BUDGET,
    );
    if (found.length) {
      r.state = "taken";
      compactTaken(r);
      if (this.#save()) return "taken";
      restore(r, before);
      return "pending";
    }
    this.#save();
    return atEof ? "missing" : "pending";
  }

  /**
   * Ids of `taken` records within retention whose ack the hub has not
   * confirmed, newest first. A new link with BUS_CAPS.ackConfirm sends them
   * again: `acked` only means the frame was queued locally, which proves
   * nothing about the hub. The hub's ack is idempotent.
   */
  unconfirmedIds(): string[] {
    const now = this.#now();
    const out: [string, number][] = [];
    for (const [id, r] of this.#recs)
      if (
        r.state === "taken" &&
        r.head !== undefined &&
        r.confirmed !== true &&
        now - r.at <= (r.ttlMs ?? this.opts.ttlMs ?? MAILBOX_RETAIN_MS)
      )
        out.push([id, r.at]);
    return out.sort((a, b) => b[1] - a[1]).map(([id]) => id);
  }

  /** The hub confirmed the ack of `id`: done, never sent again. */
  confirm(id: string): void {
    const r = this.#recs.get(id);
    if (!r || r.state !== "taken" || r.confirmed) return;
    r.confirmed = true;
    r.acked = true;
    compactTaken(r);
    // Coalesced: one write per tick however many confirmations arrive. A
    // crash before it only means an idempotent replay.
    if (this.#pending) return;
    this.#pending = setTimeout(() => this.flush(), CONFIRM_SAVE_MS);
    this.#pending.unref();
  }

  /** Writes the coalesced confirmations now (a stop calls it). */
  flush(): void {
    if (!this.#pending) return;
    clearTimeout(this.#pending);
    this.#pending = undefined;
    this.#pruneConfirmed();
    this.#save();
  }

  /** #3539: prunes hub-confirmed taken rows past confirmedTtlMs or confirmedMax (oldest first). */
  #pruneConfirmed(now = this.#now()): boolean {
    const confirmedTtl = this.opts.confirmedTtlMs ?? CONFIRMED_RETAIN_MS;
    const confirmedMax = this.opts.confirmedMax ?? CONFIRMED_MAX;
    let changed = false;
    const kept: [string, number][] = [];
    for (const [id, r] of this.#recs) {
      if (r.state !== "taken" || r.confirmed !== true) continue;
      if (now - r.at > confirmedTtl) {
        this.#recs.delete(id);
        changed = true;
      } else {
        kept.push([id, r.at]);
      }
    }
    if (kept.length > confirmedMax) {
      kept.sort((a, b) => a[1] - b[1]);
      for (const [id] of kept.slice(0, kept.length - confirmedMax)) {
        this.#recs.delete(id);
        changed = true;
      }
    }
    return changed;
  }

  /** Reads each watched record's new rollout lines; acks what a turn took. */
  check(): void {
    if (!this.#recs.size) return;
    const now = this.#now();
    let changed = this.#pruneConfirmed(now);
    const taken: string[] = [];
    // A saved `taken` whose ack may have been lost (a restart in between) is acked again; the ack is idempotent.
    for (const [id, r] of this.#recs)
      if (r.state === "taken" && r.head !== undefined && !r.acked) {
        taken.push(id);
      }
    const was = new Map<string, Snap>();
    for (const [id, r] of this.#recs) {
      const ttl = r.ttlMs ?? this.opts.ttlMs ?? MAILBOX_RETAIN_MS;
      if (
        r.state !== "attempt" &&
        r.state !== "queued" &&
        now - r.at > 2 * ttl
      ) {
        this.#recs.delete(id);
        changed = true;
      } else if (
        (r.state === "attempt" || r.state === "queued") &&
        now - r.at > ttl
      ) {
        if (r.head !== undefined)
          this.opts.log?.(
            `codex ${id} was never taken by a turn within the retention window; no longer watched`,
          );
        r.state = "lost";
        changed = true;
      } else if (
        r.head !== undefined &&
        (r.state === "attempt" || r.state === "queued")
      ) {
        const found: string[] = [];
        const before = snap(r);
        this.#scan(id, r, found, this.opts.scanBudget ?? TAKEN_SCAN_BUDGET);
        if (found.length) {
          was.set(id, before);
          r.state = "taken";
          compactTaken(r);
          taken.push(id);
          changed = true;
        } else if (r.scannedTo !== before.scannedTo) changed = true;
      }
    }
    // Only a saved `taken` acks: if the write fails, nothing is reported and the next pass reads again.
    if (changed && !this.#save()) {
      for (const id of taken) {
        const r = this.#recs.get(id);
        const w = was.get(id);
        if (r && w) restore(r, w);
      }
      return;
    }
    let acked = false;
    for (const id of taken) {
      try {
        const sent = this.opts.onTaken(id, () => {
          const r = this.#recs.get(id);
          if (r?.acked) {
            r.acked = undefined;
            this.#save();
          }
        });
        const r = this.#recs.get(id);
        if (sent === true && r) {
          r.acked = true;
          acked = true;
        }
      } catch (e) {
        this.opts.log?.(
          `ack of taken ${id} failed: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
    }
    if (acked) this.#save();
  }

  #rollout(thread: string): string | undefined {
    return (
      threadRow(this.opts.home, thread)?.rollout_path ??
      globRollout(this.opts.home, thread)
    );
  }

  /** Scans forward from `scannedTo`, at most `budget` bytes; pushes `id` into `found` on a match. */
  /** Whether the pass read to the real end of the rollout; false when it stopped short or could not read it. */
  #scan(id: string, r: TakenRecord, found: string[], budget: number): boolean {
    if (!r.rollout) {
      r.rollout = this.#rollout(r.thread);
      // Cannot locate it (a read error, a glob miss): unknown, never the end.
      if (!r.rollout) return false;
    }
    let fd: number;
    try {
      fd = openSync(r.rollout, "r");
    } catch {
      r.rollout = undefined; // moved: found again next time
      return false;
    }
    try {
      const stat = fstatSync(fd);
      const size = stat.size;
      // A replaced file: another inode, or (Linux reuses inodes) another first line.
      const sig = prefix(fd, size);
      if (
        r.ino !== undefined &&
        (r.ino !== stat.ino ||
          (r.sig !== undefined && sig !== undefined && !samePrefix(r.sig, sig)))
      ) {
        // Replaced: remember the new file, and start it from 0 once.
        r.scannedTo = 0;
        r.skip = undefined;
        r.sig = undefined;
      }
      r.ino = stat.ino;
      // A file that was shorter than 512 bytes grows into a longer prefix.
      if (
        sig !== undefined &&
        (r.sig === undefined || sig.length > r.sig.length)
      )
        r.sig = sig;
      let from = r.scannedTo ?? r.startOffset ?? 0;
      if (from > size) {
        from = 0; // truncated
        r.skip = undefined;
      }
      const limit = Math.min(size, from + budget);
      const skipFirst = r.skip === true;
      r.skip = undefined;
      let done = readLines(fd, from, limit, skipFirst, (line) => {
        for (const text of userTexts(line))
          if (r.head !== undefined && startsWithHead(text, r.head)) {
            found.push(id);
            return true;
          }
        return false;
      });
      // One line longer than the budget has no end to stop at: step over it.
      if (done === from && limit < size && limit - from >= budget) {
        done = limit;
        r.skip = true;
      }
      r.scannedTo = done;
      return limit >= size;
    } finally {
      closeSync(fd);
    }
  }

  #load(): Record<string, TakenRecord> {
    try {
      const raw = JSON.parse(readFileSync(this.opts.file, "utf8")) as Record<
        string,
        Partial<TakenRecord>
      >;
      const out: Record<string, TakenRecord> = Object.create(null);
      const states = ["attempt", "queued", "taken", "lost"];
      for (const [id, p] of Object.entries(raw))
        if (
          typeof p?.thread === "string" &&
          typeof p.at === "number" &&
          typeof p.state === "string" &&
          states.includes(p.state) &&
          (p.head === undefined || typeof p.head === "string")
        )
          out[id] = {
            state: p.state as TakenRecord["state"],
            thread: p.thread,
            at: p.at,
            ...(p.head === undefined ? {} : { head: p.head }),
            ...(typeof p.ttlMs === "number" ? { ttlMs: p.ttlMs } : {}),
            ...(p.maybe === true ? { maybe: true as const } : {}),
            ...(typeof p.rollout === "string" ? { rollout: p.rollout } : {}),
            ...(typeof p.startOffset === "number"
              ? { startOffset: p.startOffset }
              : {}),
            ...(typeof p.scannedTo === "number"
              ? { scannedTo: p.scannedTo }
              : {}),
            ...(p.skip === true ? { skip: true as const } : {}),
            ...(p.acked === true ? { acked: true as const } : {}),
            ...(p.confirmed === true ? { confirmed: true as const } : {}),
            ...(typeof p.ino === "number" ? { ino: p.ino } : {}),
            ...(typeof p.sig === "string" ? { sig: p.sig } : {}),
          };
      return out;
    } catch {
      return {};
    }
  }

  #save(): boolean {
    const tmp = `${this.opts.file}.${process.pid}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify(Object.fromEntries(this.#recs)), {
        mode: 0o600,
      });
      chmodSync(tmp, 0o600);
      renameSync(tmp, this.opts.file);
      this.opts.onChange?.();
      return true;
    } catch (e) {
      this.opts.log?.(
        `ERROR: codex record list not saved (${e instanceof Error ? e.message : String(e)}); a restart forgets it`,
      );
      return false;
    }
  }
}
