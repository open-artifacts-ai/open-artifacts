// #6043: client-side Library composer roster & recipient state for reusing the
// comments interface MentionMirror and WhoIsNotified components verbatim.
import {
  type ArtifactAgent,
  type BusAgent,
  type BusRole,
  HOSTED_AI_AGENT_HANDLE,
  HOSTED_AI_AGENT_KEY,
  HOSTED_AI_AGENT_NAME,
} from "@oa/shared";
import { mentionedKeys } from "../../viewer/comments/asks";
import type { NotifyRecipient } from "../../viewer/comments/notifyMenu";

const KIND_DEFAULT_NAMES: Readonly<Record<string, string>> = {
  antigravity: "agy",
  cyberstrike: "opencode",
};

/** Mirrors server-side auto-named / fallback handle exclusion for client pills. */
function isAutoNamed(a: Pick<BusAgent, "name" | "kind" | "unnamed">): boolean {
  if (a.unnamed === true) return true;
  const lname = a.name.toLowerCase();
  const kind = a.kind.toLowerCase();
  const mapped = KIND_DEFAULT_NAMES[kind];
  return (
    lname === kind ||
    lname.startsWith(`${kind}-`) ||
    (mapped !== undefined &&
      (lname === mapped || lname.startsWith(`${mapped}-`))) ||
    /^agent(-\d+)*$/.test(lname) ||
    (kind === "claude-code" && /^claude-\d+$/.test(lname)) ||
    ((kind === "pi" || kind === "omp") && /^(pi|omp)(-\d+)*$/.test(lname))
  );
}

export type LibraryRosterEntry = ArtifactAgent & {
  namespace?: string;
  isRole?: boolean;
  /** True only when genuinely away/queued (never falsely away for live, #6024). */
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
 * Builds the Library mention pool for MentionMirror + WhoIsNotified using the
 * exact server precedence rules:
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
      !isAutoNamed(a) &&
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
  /** Explicit `to` override to send when Reply-to is active or a subset of mentions is ticked. */
  explicitTo?: { name: string; namespace?: string };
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
  agentTo: string | null;
  pool: readonly LibraryRosterEntry[];
  excluded: ReadonlySet<string>;
}): LibraryComposerRecipients {
  const byKey = new Map(pool.map((e) => [e.key, e]));
  const matchedKeys = mentionedKeys(q, pool).filter(
    (k) => k !== HOSTED_AI_AGENT_KEY,
  );
  const matchedPeers: LibraryRosterEntry[] = [];
  const seenKeys = new Set<string>();
  for (const key of matchedKeys) {
    const entry = byKey.get(key);
    if (entry && !seenKeys.has(entry.key)) {
      seenKeys.add(entry.key);
      matchedPeers.push(entry);
    }
  }

  // Resolve "Reply to <Agent>" entry (matching live roster entry when available so
  // its linked animal face and presence dot match comments 1:1).
  let replyEntry: LibraryRosterEntry | null = null;
  if (agentTo) {
    const lname = agentTo.toLowerCase();
    const rosterMatch = pool.find(
      (e) => e.key !== HOSTED_AI_AGENT_KEY && e.name.toLowerCase() === lname,
    );
    replyEntry = rosterMatch ?? {
      key: `reply:${lname}`,
      name: agentTo,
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

  // Determine whether POST /messages should carry explicit `to`:
  // - If all mentioned peers are active and no separate reply-to-only target is active,
  //   omit `to` so server-side @mention routing handles single/multi-mention directly.
  // - If Reply-to (`agentTo`) is the active target (no text @mentions), or the user
  //   unticked one of multiple @mentions leaving a single active peer, pass `to`.
  let explicitTo: { name: string; namespace?: string } | undefined;
  if (activePeers.length === 1) {
    const only = activePeers[0];
    const allMatchedActive =
      matchedPeers.length === 1 &&
      matchedPeers[0]?.key === only.key &&
      (!replyEntry || replyEntry.key === only.key);
    if (!allMatchedActive) {
      explicitTo = {
        name: only.name,
        ...(only.namespace ? { namespace: only.namespace } : {}),
      };
    }
  }

  return {
    recipients,
    excluded: effectiveExcluded,
    activePeers,
    noRecipient,
    targetingPeer,
    ...(explicitTo ? { explicitTo } : {}),
  };
}
