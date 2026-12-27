// #6043: Library composer recipient & @mention pool matching server routing
// precedence (roles first, role-wins-on-collision, explicitly named live agents
// second, never auto-named handles) using the ONE shared tokenizer & filter
// from @oa/shared so preview and server routing never diverge.
import {
  type ArtifactAgent,
  type BusAgent,
  type BusRole,
  HOSTED_AI_AGENT_HANDLE,
  HOSTED_AI_AGENT_KEY,
  HOSTED_AI_AGENT_NAME,
  isAutoNamedLibraryAgent,
  type LibraryThreadTarget,
  scanLibraryMentions,
} from "@oa/shared";
import type { NotifyRecipient } from "../../viewer/comments/notifyMenu";

export type LibraryRosterEntry = ArtifactAgent & {
  namespace?: string;
  isRole?: boolean;
  away?: boolean;
};

export const LIBRARY_ASSISTANT_ENTRY: LibraryRosterEntry = {
  key: HOSTED_AI_AGENT_KEY,
  name: HOSTED_AI_AGENT_NAME,
  online: true,
  state: "online",
  hosted: true,
  lastActiveAt: null,
  machine: null,
  owner: null,
};

export const LIBRARY_ASSISTANT_RECIPIENT: NotifyRecipient = {
  key: HOSTED_AI_AGENT_KEY,
  name: HOSTED_AI_AGENT_HANDLE,
  sub: "default",
  kind: "agent",
  a: {
    kind: "agent",
    name: HOSTED_AI_AGENT_NAME,
    hosted: true,
    me: false,
  },
  canTick: true,
  away: false,
};

/**
 * Builds the Library mention pool for LibraryMentionMirror + WhoIsNotified using
 * the exact server precedence rules:
 * 1. Built-in @Assistant
 * 2. Unique explicit roles (!autoName, !vacant), Role wins on collision
 * 3. Unique explicitly named live agents (never auto-named/unnamed handles)
 */
export function buildLibraryMentionPool(
  roles: readonly BusRole[] | undefined,
  agents: readonly BusAgent[] | undefined,
): LibraryRosterEntry[] {
  const out: LibraryRosterEntry[] = [LIBRARY_ASSISTANT_ENTRY];
  const byId = new Map((agents ?? []).map((a) => [a.id, a]));

  // 1. Explicit roles first; Role always wins on name collision.
  const explicitRoles = (roles ?? []).filter((r) => !r.autoName);
  const roleNameCounts = new Map<string, number>();
  for (const r of explicitRoles) {
    const k = r.name.toLowerCase();
    roleNameCounts.set(k, (roleNameCounts.get(k) ?? 0) + 1);
  }
  const roleLnames = new Set(roleNameCounts.keys());

  for (const r of explicitRoles) {
    const k = r.name.toLowerCase();
    if ((roleNameCounts.get(k) ?? 0) !== 1) continue;
    if (r.vacant) continue;
    const holder = r.agentId ? byId.get(r.agentId) : undefined;
    // Live holder is never marked away (#6024); awayHolder or queued/disconnected machine is away.
    const away =
      r.awayHolder === true || (holder ? holder.state !== "live" : false);
    out.push({
      key: `role:${r.id}`,
      name: r.name,
      namespace: r.namespace,
      isRole: true,
      away,
      online: !away,
      state: away ? "away" : "online",
      lastActiveAt: null,
      machine: null,
      owner: null,
      ...(holder?.linked || r.holderLinked ? { linked: true } : {}),
      ...(holder?.animal ? { animal: holder.animal } : {}),
    });
  }

  // 2. Explicitly named live non-role agents second (drop names shadowed by any explicit role).
  const eligibleLive = (agents ?? []).filter(
    (a) =>
      a.state === "live" &&
      !isAutoNamedLibraryAgent(a) &&
      a.handedOver !== true &&
      a.pendingRole === undefined &&
      a.privateSessionName !== true &&
      !roleLnames.has(a.name.toLowerCase()),
  );
  const liveNameCounts = new Map<string, number>();
  for (const a of eligibleLive) {
    const k = a.name.toLowerCase();
    liveNameCounts.set(k, (liveNameCounts.get(k) ?? 0) + 1);
  }
  for (const a of eligibleLive) {
    if ((liveNameCounts.get(a.name.toLowerCase()) ?? 0) !== 1) continue;
    out.push({
      key: `agent:${a.id}`,
      name: a.name,
      namespace: a.namespace,
      isRole: false,
      away: false,
      online: true,
      state: "online",
      lastActiveAt: null,
      machine: null,
      owner: null,
      ...(a.linked ? { linked: true } : {}),
      ...(a.animal ? { animal: a.animal } : {}),
    });
  }

  return out;
}

export type LibraryMentionSpan = {
  start: number;
  end: number;
  key?: string;
  dashed?: boolean;
};

/**
 * Splits `text` into matched and unmatched mention spans using the ONE shared
 * `@oa/shared` tokenizer (`scanLibraryMentions`) so LibraryMentionMirror,
 * WhoIsNotified, atomic backspace, and server routing agree 1:1.
 */
export function libraryMentionSpans(
  text: string,
  pool: readonly LibraryRosterEntry[],
): {
  matched: { start: number; end: number; key: string }[];
  unmatched: { start: number; end: number; name: string }[];
} {
  const byLname = new Map(pool.map((e) => [e.name.toLowerCase(), e]));
  const multiWordCandidates = pool
    .map((e) => e.name)
    .filter((n) => n.includes(" "));
  const tokens = scanLibraryMentions(text, {
    multiWordCandidates,
    includeAssistant: true,
  });
  const matched: { start: number; end: number; key: string }[] = [];
  const unmatched: { start: number; end: number; name: string }[] = [];
  for (const tok of tokens) {
    const hit = byLname.get(tok.name.toLowerCase());
    if (hit) {
      matched.push({ start: tok.start, end: tok.end, key: hit.key });
    } else {
      unmatched.push({ start: tok.start, end: tok.end, name: tok.name });
    }
  }
  return { matched, unmatched };
}

function entryToRecipient(
  entry: LibraryRosterEntry,
  reason: "mentioned" | "replying to",
): NotifyRecipient {
  const away = entry.away === true;
  return {
    key: entry.key,
    name: entry.name,
    sub: away ? "away…" : entry.isRole ? "role" : reason,
    kind: "agent",
    a: {
      kind: "agent",
      name: entry.name,
      me: false,
      ...(entry.linked ? { linked: true } : {}),
      ...(entry.animal ? { animal: entry.animal } : {}),
    },
    canTick: true,
    away,
  };
}

function entryToTarget(entry: LibraryRosterEntry): LibraryThreadTarget {
  return {
    name: entry.name,
    ...(entry.namespace ? { namespace: entry.namespace } : {}),
  };
}

export type LibraryComposerRecipients = {
  /** Rows rendered in WhoIsNotified dropdown & trigger. */
  recipients: NotifyRecipient[];
  /** Effective excluded set passed to WhoIsNotified (keeps unticked rows visible). */
  excluded: ReadonlySet<string>;
  /** Peer recipients currently checked (active targets). */
  activePeers: LibraryRosterEntry[];
  /** True when every available recipient has been unticked ("No one"). */
  noRecipient: boolean;
  /** True when the message targets at least one peer agent (disables pictures). */
  targetingPeer: boolean;
  /** Explicit `to` for Reply-to-only sends (no text @mentions) preserving #5948 wire shape. */
  explicitTo?: LibraryThreadTarget;
  /** Explicit checked target list for @mention / combined sends (never re-expanded on server). */
  explicitTargets?: LibraryThreadTarget[];
  /** Matched mention spans in `q` for atomic backspace. */
  matchedSpans: { start: number; end: number; key: string }[];
};

/**
 * Computes the WhoIsNotified recipients, active peer targets, and submit routing
 * for the Library composer from the current text `q`, optional `agentTo` ("Reply to"),
 * the live `pool`, and the user's `excluded` toggles.
 */
export function resolveComposerRecipients({
  q,
  agentTo,
  pool,
  excluded,
}: {
  q: string;
  agentTo: LibraryThreadTarget | null;
  pool: readonly LibraryRosterEntry[];
  excluded: ReadonlySet<string>;
}): LibraryComposerRecipients {
  const byKey = new Map(pool.map((e) => [e.key, e]));
  const { matched: matchedSpans } = libraryMentionSpans(q, pool);
  const matchedPeers: LibraryRosterEntry[] = [];
  const seenKeys = new Set<string>();
  for (const span of matchedSpans) {
    if (span.key === HOSTED_AI_AGENT_KEY) continue;
    const entry = byKey.get(span.key);
    if (entry && !seenKeys.has(entry.key)) {
      seenKeys.add(entry.key);
      matchedPeers.push(entry);
    }
  }

  // Resolve "Reply to <Agent>" entry (matching live roster entry when available so
  // its namespace, linked animal face, and presence dot match comments 1:1).
  let replyEntry: LibraryRosterEntry | null = null;
  if (agentTo) {
    const lname = agentTo.name.toLowerCase();
    const rosterMatch =
      (agentTo.namespace
        ? pool.find(
            (e) =>
              e.key !== HOSTED_AI_AGENT_KEY &&
              e.name.toLowerCase() === lname &&
              e.namespace === agentTo.namespace,
          )
        : undefined) ??
      pool.find(
        (e) => e.key !== HOSTED_AI_AGENT_KEY && e.name.toLowerCase() === lname,
      );
    replyEntry = rosterMatch ?? {
      key: `reply:${agentTo.namespace ?? ""}\0${lname}`,
      name: agentTo.name,
      ...(agentTo.namespace ? { namespace: agentTo.namespace } : {}),
      online: true,
      state: "online",
      away: false,
      lastActiveAt: null,
      machine: null,
      owner: null,
    };
  }

  const peerEntries: {
    entry: LibraryRosterEntry;
    reason: "mentioned" | "replying to";
  }[] = [];
  for (const entry of matchedPeers) {
    peerEntries.push({ entry, reason: "mentioned" });
  }
  if (replyEntry && !seenKeys.has(replyEntry.key)) {
    peerEntries.push({ entry: replyEntry, reason: "replying to" });
  }

  // Resting state: default @Assistant alone (or "No one" if opted out).
  if (peerEntries.length === 0) {
    const assistantExcluded = excluded.has(HOSTED_AI_AGENT_KEY);
    return {
      recipients: [LIBRARY_ASSISTANT_RECIPIENT],
      excluded,
      activePeers: [],
      noRecipient: assistantExcluded,
      targetingPeer: false,
      matchedSpans,
    };
  }

  const recipients = peerEntries.map(({ entry, reason }) =>
    entryToRecipient(entry, reason),
  );
  // When "Reply to <Agent>" is active with no text @mentions, keep @Assistant
  // available in the menu (unchecked by default) so the user can switch back.
  const effectiveExcluded = new Set(excluded);
  if (replyEntry && matchedPeers.length === 0) {
    recipients.push(LIBRARY_ASSISTANT_RECIPIENT);
    effectiveExcluded.add(HOSTED_AI_AGENT_KEY);
  }
  const activePeers = peerEntries
    .map((p) => p.entry)
    .filter((e) => !effectiveExcluded.has(e.key));
  const noRecipient = activePeers.length === 0;
  const targetingPeer = activePeers.length > 0;

  // Always send the exact checked recipients from WhoIsNotified so unticking
  // any recipient genuinely excludes them on the server and Reply-to + @mention
  // delivers to EVERY checked peer:
  // - Reply-to alone (no text @mentions): use `to` (preserves #5948 wire shape).
  // - Any text @mentions (1 or more checked peers, with or without Reply-to):
  //   use `targets` with the exact checked peers (preserving namespace).
  let explicitTo: LibraryThreadTarget | undefined;
  let explicitTargets: LibraryThreadTarget[] | undefined;
  if (activePeers.length > 0) {
    if (replyEntry && matchedPeers.length === 0 && activePeers.length === 1) {
      explicitTo = entryToTarget(activePeers[0]);
    } else {
      explicitTargets = activePeers.map(entryToTarget);
    }
  }

  return {
    recipients,
    excluded: effectiveExcluded,
    activePeers,
    noRecipient,
    targetingPeer,
    ...(explicitTo ? { explicitTo } : {}),
    ...(explicitTargets ? { explicitTargets } : {}),
    matchedSpans,
  };
}
