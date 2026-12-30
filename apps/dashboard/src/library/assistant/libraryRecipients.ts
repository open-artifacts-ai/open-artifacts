// #6043: Library composer recipient & @mention pool matching server routing
// precedence (roles first, role-wins-on-collision, explicitly named live agents
// second, never auto-named handles) using the ONE shared tokenizer & filter
// from @oa/shared so preview and server routing never diverge.
import {
  type ArtifactAgent,
  type AssistantIdentity,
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

export function buildLibraryAssistantRecipient(
  assistantIdentity?: AssistantIdentity | null,
): NotifyRecipient {
  if (!assistantIdentity) return LIBRARY_ASSISTANT_RECIPIENT;
  return {
    key: HOSTED_AI_AGENT_KEY,
    name: assistantIdentity.displayHandle,
    sub: assistantIdentity.handle ? "also @Assistant" : "default",
    kind: "agent",
    a: {
      kind: "agent",
      name: assistantIdentity.handle ?? HOSTED_AI_AGENT_NAME,
      hosted: true,
      ...(assistantIdentity.avatar.kind !== "default"
        ? { avatar: assistantIdentity.avatar }
        : {}),
      me: false,
    },
    canTick: true,
    away: false,
  };
}

/**
 * Builds the Library mention pool for LibraryMentionMirror + WhoIsNotified using
 * the exact server precedence rules:
 * 1. Built-in @Assistant (and personalized custom handle when enabled)
 * 2. Unique explicit roles (!autoName, !vacant), Role wins on collision
 * 3. Unique explicitly named live agents (never auto-named/unnamed handles)
 */
export function buildLibraryMentionPool(
  roles: readonly BusRole[] | undefined,
  agents: readonly BusAgent[] | undefined,
  assistantIdentity?: AssistantIdentity | null,
): LibraryRosterEntry[] {
  const assistantEntry: LibraryRosterEntry = assistantIdentity
    ? {
        ...LIBRARY_ASSISTANT_ENTRY,
        name: assistantIdentity.handle ?? HOSTED_AI_AGENT_NAME,
        ...(assistantIdentity.avatar.kind !== "default"
          ? { avatar: assistantIdentity.avatar }
          : {}),
        ...(assistantIdentity.handle
          ? { fallbackHandle: HOSTED_AI_AGENT_HANDLE }
          : {}),
      }
    : LIBRARY_ASSISTANT_ENTRY;
  const out: LibraryRosterEntry[] = [assistantEntry];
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
 * `@oa/shared` tokenizer (`scanLibraryMentions`) with the full multi-word
 * candidate set (including vacant/offline names from `extraMultiWordCandidates`)
 * so a vacant longer name like `@Product Ops` never partially matches `@Product`.
 */
export function libraryMentionSpans(
  text: string,
  pool: readonly LibraryRosterEntry[],
  extraMultiWordCandidates?: readonly string[],
  assistantHandle?: string | null,
): {
  matched: { start: number; end: number; key: string }[];
  unmatched: { start: number; end: number; name: string }[];
} {
  const byLname = new Map(pool.map((e) => [e.name.toLowerCase(), e]));
  const assistantEntry = pool.find((e) => e.key === HOSTED_AI_AGENT_KEY);
  const resolvedAssistantHandle =
    assistantHandle ??
    (assistantEntry &&
    assistantEntry.name.toLowerCase() !== HOSTED_AI_AGENT_NAME.toLowerCase()
      ? assistantEntry.name
      : null);
  const multiWordCandidates = [
    ...new Set([
      ...(extraMultiWordCandidates ?? []),
      ...pool.map((e) => e.name).filter((n) => n.includes(" ")),
    ]),
  ];
  const tokens = scanLibraryMentions(text, {
    multiWordCandidates,
    includeAssistant: true,
    ...(resolvedAssistantHandle
      ? { assistantHandle: resolvedAssistantHandle }
      : {}),
  });
  const matched: { start: number; end: number; key: string }[] = [];
  const unmatched: { start: number; end: number; name: string }[] = [];
  for (const tok of tokens) {
    if (tok.isAssistant && assistantEntry) {
      matched.push({ start: tok.start, end: tok.end, key: assistantEntry.key });
      continue;
    }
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
  /** Explicit checked target list for @mention / inline reply sends (never re-expanded on server). */
  explicitTargets?: LibraryThreadTarget[];
  /** Known peer recipients explicitly unticked in WhoIsNotified. */
  explicitExcluded?: LibraryThreadTarget[];
  /** Matched mention spans in `q` for atomic backspace. */
  matchedSpans: { start: number; end: number; key: string }[];
};

const SIMPLE_MENTION_NAME_RE =
  /^[\p{L}\p{N}](?:[\p{L}\p{N}._-]*[\p{L}\p{N}_-])?$/u;

/** Formats an agent or role name for inline `@Name` insertion in the composer. */
export function formatInlineMention(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return "";
  if (SIMPLE_MENTION_NAME_RE.test(trimmed)) return `@${trimmed}`;
  if (!trimmed.includes('"')) return `@"${trimmed}"`;
  if (!trimmed.includes("'")) return `@'${trimmed}'`;
  return `@${trimmed}`;
}

/**
 * Inserts `@Name ` at the start of `current` unless `name` is already mentioned
 * in `current`, returning the updated text and ideal caret offset right after
 * the mention (and its trailing space, if any).
 */
export function insertInlineMention(
  current: string,
  name: string,
  multiWordCandidates?: readonly string[],
): { next: string; caret: number; inserted: boolean } {
  const trimmed = name.trim();
  const mention = formatInlineMention(trimmed);
  if (!mention) {
    return { next: current, caret: current.length, inserted: false };
  }
  const candidates = trimmed.includes(" ")
    ? [...new Set([...(multiWordCandidates ?? []), trimmed])]
    : multiWordCandidates;
  const existing = scanLibraryMentions(current, {
    multiWordCandidates: candidates,
    includeAssistant: true,
  }).find((tok) => tok.name.toLowerCase() === trimmed.toLowerCase());
  if (existing) {
    const caret =
      current[existing.end] === " " ? existing.end + 1 : existing.end;
    return { next: current, caret, inserted: false };
  }
  const token = `${mention} `;
  const next =
    current.trim().length === 0
      ? token
      : `${token}${current.replace(/^\s+/, "")}`;
  return { next, caret: token.length, inserted: true };
}

/**
 * Drops any reply-scope hints whose `@Name` is no longer present in `q`, so
 * deleting an inline `@Name` mention immediately cancels its reply scope.
 */
export function pruneReplyScopes(
  q: string,
  replyScopes: ReadonlyMap<string, LibraryThreadTarget>,
  multiWordCandidates?: readonly string[],
): Map<string, LibraryThreadTarget> {
  if (replyScopes.size === 0) return new Map();
  const extraMulti = [...replyScopes.values()]
    .map((s) => s.name)
    .filter((n) => n.includes(" "));
  const candidates =
    extraMulti.length > 0
      ? [...new Set([...(multiWordCandidates ?? []), ...extraMulti])]
      : multiWordCandidates;
  const mentioned = new Set(
    scanLibraryMentions(q, {
      multiWordCandidates: candidates,
      includeAssistant: true,
    }).map((t) => t.name.toLowerCase()),
  );
  const kept = new Map<string, LibraryThreadTarget>();
  for (const [k, v] of replyScopes) {
    if (mentioned.has(k)) kept.set(k, v);
  }
  return kept;
}

/** Stable exclusion token for a peer mention name, surviving role/agent/reply key transitions. */
export function mentionExclusionToken(name: string): string {
  return `name:${name.trim().toLowerCase()}`;
}

/** Stable exclusion token for a Library roster entry (keeps @Assistant separate from peer names). */
export function recipientExclusionToken(
  entry: Pick<LibraryRosterEntry, "key" | "name">,
): string {
  if (entry.key === HOSTED_AI_AGENT_KEY) return HOSTED_AI_AGENT_KEY;
  return mentionExclusionToken(entry.name);
}

function isEntryExcluded(
  entry: LibraryRosterEntry,
  excluded: ReadonlySet<string>,
): boolean {
  return (
    excluded.has(entry.key) || excluded.has(recipientExclusionToken(entry))
  );
}

/**
 * Resolves the `WhoIsNotified` row key for a "Reply to <Agent>" target
 * using the exact same lookup rules as `buildEffectiveMentionPool`.
 */
function resolveReplyTargetKey(
  pool: readonly LibraryRosterEntry[],
  target: LibraryThreadTarget,
): string {
  const lname = target.name.toLowerCase();
  const rosterMatch = target.namespace
    ? pool.find(
        (e) =>
          e.key !== HOSTED_AI_AGENT_KEY &&
          e.name.toLowerCase() === lname &&
          e.namespace === target.namespace,
      )
    : pool.find(
        (e) => e.key !== HOSTED_AI_AGENT_KEY && e.name.toLowerCase() === lname,
      );
  return rosterMatch?.key ?? `reply:${target.namespace ?? ""}\0${lname}`;
}

/**
 * Applies mention-bound `replyScopes` (from clicking "Reply to <Agent>") to the
 * live `pool` ONLY for names actively mentioned in `q`. When a scope specifies
 * `namespace`, it matches ONLY `(name, namespace)` and never falls back across
 * namespaces (#6043 Blocker 3).
 */
export function buildEffectiveMentionPool(
  pool: readonly LibraryRosterEntry[],
  q: string,
  replyScopes?: ReadonlyMap<string, LibraryThreadTarget>,
  multiWordCandidates?: readonly string[],
): LibraryRosterEntry[] {
  if (!replyScopes || replyScopes.size === 0) return [...pool];
  const activeScopes = pruneReplyScopes(q, replyScopes, multiWordCandidates);
  if (activeScopes.size === 0) return [...pool];

  const overridden = new Map<string, LibraryRosterEntry>();
  for (const [lname, scope] of activeScopes) {
    const key = resolveReplyTargetKey(pool, scope);
    const rosterMatch = pool.find((e) => e.key === key);
    overridden.set(
      lname,
      rosterMatch ?? {
        key,
        name: scope.name,
        ...(scope.namespace ? { namespace: scope.namespace } : {}),
        // If namespace was scoped and the agent is absent from live pool, mark away
        // so the original `(name, namespace)` is preserved and fails closed on send.
        online: !scope.namespace,
        state: scope.namespace ? "away" : "online",
        away: Boolean(scope.namespace),
        lastActiveAt: null,
        machine: null,
        owner: null,
      },
    );
  }

  const out: LibraryRosterEntry[] = [];
  const emitted = new Set<string>();
  for (const entry of pool) {
    if (entry.key === HOSTED_AI_AGENT_KEY) {
      out.push(entry);
      continue;
    }
    const lname = entry.name.toLowerCase();
    const override = overridden.get(lname);
    if (override) {
      if (!emitted.has(lname)) {
        out.push(override);
        emitted.add(lname);
      }
      continue;
    }
    out.push(entry);
  }
  for (const [lname, entry] of overridden) {
    if (!emitted.has(lname)) {
      out.push(entry);
    }
  }
  return out;
}

/**
 * Computes the WhoIsNotified recipients, active peer targets, and submit routing
 * for the Library composer from the current text `q`, the live `pool`, optional
 * mention-bound `replyScopes` ("Reply to <Agent>"), optional `multiWordCandidates`
 * (including vacant/offline names), and the user's `excluded` toggles.
 */
export function resolveComposerRecipients({
  q,
  pool,
  excluded,
  multiWordCandidates,
  replyScopes,
  assistantIdentity,
}: {
  q: string;
  pool: readonly LibraryRosterEntry[];
  excluded: ReadonlySet<string>;
  multiWordCandidates?: readonly string[];
  replyScopes?: ReadonlyMap<string, LibraryThreadTarget>;
  assistantIdentity?: AssistantIdentity | null;
}): LibraryComposerRecipients {
  const effectivePool = buildEffectiveMentionPool(
    pool,
    q,
    replyScopes,
    multiWordCandidates,
  );
  const byKey = new Map(effectivePool.map((e) => [e.key, e]));
  const { matched: matchedSpans } = libraryMentionSpans(
    q,
    effectivePool,
    multiWordCandidates,
    assistantIdentity?.handle,
  );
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

  // Resting state: default @Assistant alone (or "No one" if opted out).
  if (matchedPeers.length === 0) {
    const assistantExcluded = excluded.has(HOSTED_AI_AGENT_KEY);
    return {
      recipients: [buildLibraryAssistantRecipient(assistantIdentity)],
      excluded: assistantExcluded ? new Set([HOSTED_AI_AGENT_KEY]) : new Set(),
      activePeers: [],
      noRecipient: assistantExcluded,
      targetingPeer: false,
      matchedSpans,
    };
  }

  const recipients = matchedPeers.map((entry) =>
    entryToRecipient(
      entry,
      replyScopes?.has(entry.name.toLowerCase()) ? "replying to" : "mentioned",
    ),
  );
  const activePeers = matchedPeers.filter((e) => !isEntryExcluded(e, excluded));
  const excludedPeers = matchedPeers.filter((e) =>
    isEntryExcluded(e, excluded),
  );
  const effectiveExcluded = new Set(excludedPeers.map((e) => e.key));
  const noRecipient = activePeers.length === 0;
  const targetingPeer = activePeers.length > 0;

  const explicitTargets =
    activePeers.length > 0 ? activePeers.map(entryToTarget) : undefined;
  const explicitExcluded =
    excludedPeers.length > 0 ? excludedPeers.map(entryToTarget) : undefined;

  return {
    recipients,
    excluded: effectiveExcluded,
    activePeers,
    noRecipient,
    targetingPeer,
    ...(explicitTargets ? { explicitTargets } : {}),
    ...(explicitExcluded ? { explicitExcluded } : {}),
    matchedSpans,
  };
}
