// Pure roster building for viewer presence: dedupe, order, animals, colors and
// agent names. No I/O and no clock (callers pass `now`), so it is tested
// directly. Names come only through publicName/cleanName (an email-shaped name
// is never a name), and nothing here emits an email, user id or ownerActor in
// `viewers`; a token label goes only into `labels`, keyed by its owner.
import {
  AGENT_PRESENT_MS,
  type AgentTouch,
  ANIMALS,
  PRESENCE_LIST_MAX,
  PRESENCE_NAME_MAX,
  PRESENCE_PALETTE_SIZE,
  type PresenceEntry,
} from "@oa/shared";
import {
  cleanName,
  faceOf,
  fnv1a,
  linkedAgentName,
  publicName,
} from "../services/agent-display.js";

export { cleanName, fnv1a };

/** What the route passes for a viewer (`name` null for anon or nameless). */
export type PresenceIdentity = {
  key: string;
  kind: "person" | "anon";
  name: string | null;
  guest: boolean;
};

/** One per live socket or grace row. */
export type SeatRow = PresenceIdentity & {
  since: number;
  /** Persisted slot, including the overflow round, for this anonymous key. */
  animalSlot?: number | null;
};

/** A client that initializes on every read must leave room for other owners. */
export const AGENTS_PER_OWNER = 4;

export type AgentRow = {
  key: string;
  product: string | null;
  verified?: string | null;
  assignedName?: string | null;
  owner: string;
  ownerActor: string;
  label: string | null;
  since: number;
  seen: number;
  lastWrite: number | null;
  activity: string | null;
};

/** Internal proof snapshot, stored only for the life of the agent lease. */
export function verifiedAgent(row: AgentRow): AgentTouch["verified"] {
  return row.verified ? JSON.parse(row.verified) : undefined;
}

/** Stable color index; an agent's key is per session, so each gets its own. */
export const colorOf = (key: string): number =>
  fnv1a(key) % PRESENCE_PALETTE_SIZE;

// The wire limit is in UTF-16 units. Don't cut between surrogate halves.
const clip = (s: string, n: number = PRESENCE_NAME_MAX) =>
  s
    .slice(0, n)
    .replace(/[\uD800-\uDBFF]$/, "")
    .trimEnd();

/** A person's public name: null when absent, blank or email-shaped. */
const personName = (name: string | null): string | null => {
  const clean = publicName({ name });
  return clean && clip(clean);
};

type Arrival = { key: string; since: number };
const byKey = (a: Arrival, b: Arrival) =>
  a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
export const byArrival = (a: Arrival, b: Arrival) =>
  a.since - b.since || byKey(a, b);

/** First free animal in the first available round, starting at the key's hash. */
export function freeAnimalSlot(
  key: string,
  taken: ReadonlySet<number>,
): number {
  const n = ANIMALS.length;
  const preferred = fnv1a(key) % n;
  for (let round = 0; ; round++) {
    for (let i = 0; i < n; i++) {
      const slot = round * n + ((preferred + i) % n);
      if (!taken.has(slot)) return slot;
    }
  }
}

/**
 * The roster, most recent arrival first, cut to PRESENCE_LIST_MAX with `total`
 * the full count. `labels` maps ownerActor to (agent key to private label) for
 * owner-only variants of the frame.
 */
export const buildRoster = (
  seats: SeatRow[],
  agents: AgentRow[],
  now: number,
): {
  viewers: PresenceEntry[];
  total: number;
  labels: Map<string, Map<string, string>>;
  newAgentNames: Map<string, string>;
} => {
  // One face per key, at the earliest arrival.
  const first = new Map<string, SeatRow>();
  for (const s of [...seats].sort(byArrival)) {
    if (!first.has(s.key)) first.set(s.key, s);
  }
  const people = [...first.values()];
  // Reserve existing assignments before picking any new ones, even on a tie.
  const taken = new Set<number>();
  for (const s of people) {
    if (s.kind === "anon" && s.animalSlot != null) taken.add(s.animalSlot);
  }

  // One face per agent key, at the earliest arrival.
  const liveByKey = new Map<string, AgentRow>();
  const perOwner = new Map<string, number>();
  for (const a of [...agents].sort(byArrival)) {
    if (now - a.seen <= AGENT_PRESENT_MS && !liveByKey.has(a.key)) {
      const count = perOwner.get(a.ownerActor) ?? 0;
      if (count >= AGENTS_PER_OWNER) continue;
      perOwner.set(a.ownerActor, count + 1);
      liveByKey.set(a.key, a);
    }
  }
  const live = [...liveByKey.values()];
  const labels = new Map<string, Map<string, string>>();

  const entries: { since: number; key: string; entry: PresenceEntry }[] = [];

  for (const s of people) {
    const color = colorOf(s.key);
    if (s.kind === "anon") {
      const slot = s.animalSlot ?? freeAnimalSlot(s.key, taken);
      taken.add(slot);
      const an = ANIMALS[slot % ANIMALS.length];
      const round = Math.floor(slot / ANIMALS.length) + 1;
      entries.push({
        since: s.since,
        key: s.key,
        entry: {
          key: s.key,
          kind: "anon",
          name: `Anonymous ${an?.name ?? "Guest"}${round > 1 ? ` ${round}` : ""}`,
          named: false,
          color,
          ...(an ? { animal: an.id } : {}),
        },
      });
      continue;
    }
    const name = personName(s.name);
    entries.push({
      since: s.since,
      key: s.key,
      entry: {
        key: s.key,
        kind: "person",
        name: name ?? (s.guest ? "Guest" : "Member"),
        named: name !== null,
        color,
      },
    });
  }

  // Every name on the roster so far. An agent's "-N" suffix skips any N
  // already taken, so a client-chosen "Claude Code-2" never sits beside a
  // server-assigned one.
  const used = new Set(entries.map((e) => e.entry.name));
  const newAgentNames = new Map<string, string>();
  for (const a of live) if (a.assignedName) used.add(a.assignedName);
  for (const a of live) {
    const product = personName(a.product);
    const proof = verifiedAgent(a);
    const animal = proof && faceOf(proof.identityId);
    const base = proof ? clip(linkedAgentName(proof)) : (product ?? "Agent");
    let name = proof ? base : (a.assignedName ?? base);
    for (let n = 2; !proof && !a.assignedName && used.has(name); n++) {
      const suffix = `-${n}`;
      const room = PRESENCE_NAME_MAX - suffix.length;
      name = `${clip(base, room)}${suffix}`;
    }
    if (!proof && !a.assignedName) newAgentNames.set(a.key, name);
    used.add(name);
    const activity = cleanName(a.activity);
    entries.push({
      since: a.since,
      key: a.key,
      entry: {
        key: a.key,
        kind: "agent",
        name,
        named: !!proof || product !== null,
        color: animal?.color ?? colorOf(a.key),
        agent: {
          owner: personName(a.owner) ?? "Member",
          ...(animal && { linked: true, animal }),
          ...(product ? { product } : {}),
          state:
            a.lastWrite !== null && now - a.lastWrite <= AGENT_PRESENT_MS
              ? "editing"
              : "viewing",
          ...(activity ? { activity: clip(activity) } : {}),
        },
      },
    });
    const label = cleanName(a.label);
    if (label) {
      const m = labels.get(a.ownerActor) ?? new Map<string, string>();
      m.set(a.key, clip(label));
      labels.set(a.ownerActor, m);
    }
  }

  entries.sort((x, y) => y.since - x.since || byKey(x, y));
  // Reserve room for people before truncating, preserving newest-first order
  // within the visible roster. The full count includes even an omitted caller.
  let agentRoom = Math.max(0, PRESENCE_LIST_MAX - people.length);
  const viewers: PresenceEntry[] = [];
  for (const { entry } of entries) {
    if (entry.kind === "agent") {
      if (agentRoom === 0) continue;
      agentRoom--;
    }
    viewers.push(entry);
    if (viewers.length === PRESENCE_LIST_MAX) break;
  }
  return {
    viewers,
    newAgentNames,
    total: entries.length,
    labels,
  };
};
