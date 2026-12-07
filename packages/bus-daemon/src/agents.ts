import type { Kind } from "@oa/bus-ipc";

export type AgentRecord = {
  ref: string;
  kind: Kind;
  proposedName: string;
  busName: string;
  namespace: string;
  /** Where the namespace came from (#1570): shown by status, doctor and self. */
  namespaceSource?: "config" | "git" | "dir" | "cwd";
  global: boolean;
  /**
   * #2793: the instance (by local name) this agent is registered on: its
   * folder's home. Unset: registered on no hub.
   */
  instance?: string;
  pid: number;
  cwd: string;
  live: boolean;
  /** #2110: why a Claude record closed. Only a liveness miss ('liveness') is reopened by the sync; a delivery refusal stays closed until a hello or a new process. */
  closedBy?: "liveness" | "delivery";
  /** A Claude session's process start, from its session file; tells a reused pid. */
  procStart?: string;
  /**
   * #1635: the name the session file last gave (a Claude `/rename` rewrites
   * it). A change from this is a rename for the hub; the hub's own answer
   * (a `-2`, a refusal) never is one. Unset: compare with `proposedName`.
   */
  sessionName?: string;
  /** #2311: the harness says a user or a peer named the session; sent on agent_up as name_chosen. */
  nameChosen?: boolean;
  /** The name the hub was last told for this agent (agent_up or rename). */
  sentName?: string;
  /**
   * #1295: the agent_ref this session took over from after a /clear (the same
   * live process reported a new session). Sent on `agent_up` to a hub that
   * lists `mailbox`, until the hub answers.
   */
  replaces?: string;
  /** A verified Codex pane successor keeps its inherited address through the first automatic title. */
  inheritedCodexName?: true;
  /**
   * #1822: the hashes of the proofs this session's `oa-bus mcp-proof` helper
   * sent, oldest first, at most LINK_HASHES_MAX (#1984: a later run must not
   * unlink the header an earlier one gave Claude). A live Claude
   * record's hashes are also kept in claude-links.json (#2050), keyed by pid +
   * procStart, so a restarted daemon replays them: Claude never re-runs its
   * helper.
   */
  linkHashes?: string[];
  /**
   * #3593: when this session last took a proof (ms). `linkHashes` says it has
   * one, which is the daemon's view; a proof attempt that failed later means the
   * connection Claude is holding may carry none at all, and doctor tells them
   * apart with this.
   */
  linkedAt?: number;
  /**
   * agy S2b: an agy process listed from the process table before its first
   * message, under `agyStartingRef`. It has no conversation yet: mail to it is
   * held, and the conversation that joins in the same process takes over its
   * address (`replaces`). Never persisted: the next scan lists it again.
   */
  starting?: true;
  /** #3208: this closed session can never reopen (a starting agy whose process ended); its hub ends its mail at once. */
  gone?: boolean;
};

/** #1984: most proof hashes a session keeps; the hub holds the same number. */
export const LINK_HASHES_MAX = 16;

/**
 * `list` with `hash` newest, a repeat moved to the end, at most LINK_HASHES_MAX.
 * #2861: the FIRST hash is never dropped. Claude keeps sending the first proof
 * its helper minted, so the oldest is the one in use; the cap trims the middle.
 */
export const withLinkHash = (
  list: readonly string[] | undefined,
  hash: string,
): string[] => {
  const cur = list ?? [];
  if (cur.length === 0) return [hash];
  const [first, ...rest] = cur;
  if (hash === first) return [...cur];
  return [
    first as string,
    ...[...rest.filter((h) => h !== hash), hash].slice(-(LINK_HASHES_MAX - 1)),
  ];
};

export class AgentTable {
  #byRef = new Map<string, AgentRecord>();
  /** #2688: when each ref was first seen, ms since the epoch. */
  #firstSeen = new Map<string, number>();
  up(rec: AgentRecord): AgentRecord {
    if (rec.live) delete rec.gone;
    this.#byRef.set(rec.ref, rec);
    if (!this.#firstSeen.has(rec.ref)) this.#firstSeen.set(rec.ref, Date.now());
    return rec;
  }
  down(ref: string): void {
    this.#byRef.delete(ref);
    this.#firstSeen.delete(ref);
  }
  firstSeen(ref: string): number | undefined {
    return this.#firstSeen.get(ref);
  }
  byRef(ref: string): AgentRecord | undefined {
    return this.#byRef.get(ref);
  }
  byName(name: string): AgentRecord | undefined {
    for (const a of this.#byRef.values()) if (a.busName === name) return a;
    return undefined;
  }
  all(): AgentRecord[] {
    return [...this.#byRef.values()];
  }
  openRefs(): string[] {
    return this.all()
      .filter((a) => a.live)
      .map((a) => a.ref);
  }
  closedRefs(): string[] {
    return this.all()
      .filter((a) => !a.live)
      .map((a) => a.ref);
  }
  /**
   * #3938: drop the oldest closed records past `max`, so a machine that runs
   * thousands of short-lived sessions never lets the table (or the `sessions`
   * frame built from it) grow past the hub's roster cap. Newest first by
   * `order` (higher = newer); a record with no score is oldest. `keep` holds
   * a record however old it is (a `gone` close the hub has not ended yet);
   * the bound still applies, so an excess of kept records is dropped too,
   * oldest first. Returns the dropped records.
   */
  pruneClosed(
    max: number,
    order: (ref: string) => number,
    keep?: (rec: AgentRecord) => boolean,
  ): AgentRecord[] {
    const closed = this.all().filter((a) => !a.live);
    if (closed.length <= max) return [];
    const newest = (a: AgentRecord, b: AgentRecord) =>
      order(b.ref) - order(a.ref);
    const dropped: AgentRecord[] = [];
    let excess = closed.length - max;
    const drop = (pool: AgentRecord[]) => {
      while (excess > 0 && pool.length > 0) {
        const rec = pool.pop() as AgentRecord; // oldest of the pool
        this.down(rec.ref);
        dropped.push(rec);
        excess--;
      }
    };
    // Plain closes go first; `gone` records (their close ends the hub's mail)
    // are held until nothing else can be dropped.
    drop(closed.filter((a) => !keep?.(a)).sort(newest));
    drop(closed.filter((a) => keep?.(a)).sort(newest));
    return dropped;
  }
}
