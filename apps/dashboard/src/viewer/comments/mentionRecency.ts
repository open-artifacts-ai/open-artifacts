import type { ArtifactAgent, CommentThread } from "@oa/shared";
import { personAsAgent } from "./people";

const STORAGE_PREFIX = "oa:recent-mentions:v1:";
const MAX_STORED = 20;
export const TOP_RECENT_MENTIONS = 3;

export function recentMentionsStorageKey(
  artifactId: string,
  viewerId?: string | null,
): string {
  return `${STORAGE_PREFIX}${viewerId || "anon"}:${artifactId}`;
}

export function loadLocalRecentMentions(
  artifactId: string,
  viewerId?: string | null,
): string[] {
  try {
    const raw = window.localStorage.getItem(
      recentMentionsStorageKey(artifactId, viewerId),
    );
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((x): x is string => typeof x === "string" && x !== "");
  } catch {
    return [];
  }
}

export function recordRecentMentions(
  artifactId: string,
  viewerId: string | null | undefined,
  keys: readonly string[],
): string[] {
  const valid = keys.filter((k) => typeof k === "string" && k !== "");
  if (valid.length === 0) return loadLocalRecentMentions(artifactId, viewerId);
  const prev = loadLocalRecentMentions(artifactId, viewerId);
  const next: string[] = [];
  const seen = new Set<string>();
  for (const k of [...valid, ...prev]) {
    if (seen.has(k)) continue;
    seen.add(k);
    next.push(k);
    if (next.length >= MAX_STORED) break;
  }
  try {
    window.localStorage.setItem(
      recentMentionsStorageKey(artifactId, viewerId),
      JSON.stringify(next),
    );
  } catch {
    // Private browsing or quota exceeded: keep in-memory behavior unaffected.
  }
  return next;
}

/**
 * Derive recently mentioned people/agent keys from thread comment history,
 * newest comment first.
 */
export function threadRecentMentionKeys(
  threads: readonly CommentThread[],
): string[] {
  const stamped: { at: string; keys: string[] }[] = [];
  for (const t of threads) {
    for (const c of t.comments) {
      const keys: string[] = [];
      for (const m of c.mentions ?? []) keys.push(m.key);
      for (const p of c.people ?? []) keys.push(personAsAgent(p).key);
      if (keys.length > 0) stamped.push({ at: c.createdAt, keys });
    }
  }
  stamped.sort((a, b) => b.at.localeCompare(a.at));
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of stamped) {
    for (const k of item.keys) {
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(k);
    }
  }
  return out;
}

/**
 * Combined recency list for this user/artifact: local picks first, then
 * mentions observed in the artifact's thread history.
 */
export function recentMentionKeys(
  artifactId: string,
  viewerId: string | null | undefined,
  threads: readonly CommentThread[],
): string[] {
  const local = loadLocalRecentMentions(artifactId, viewerId);
  const fromThreads = threadRecentMentionKeys(threads);
  if (local.length === 0) return fromThreads;
  if (fromThreads.length === 0) return local;
  const seen = new Set(local);
  const merged = [...local];
  for (const k of fromThreads) {
    if (seen.has(k)) continue;
    seen.add(k);
    merged.push(k);
  }
  return merged;
}

export type RankedMentions<T> = {
  items: T[];
  recentCount: number;
};

/**
 * #3999: floats up to `limit` (default 3) most recently mentioned people/agents
 * into a leading `Recent` slice (`recentCount`) before remaining entries,
 * preserving the contiguous People / Roles / Sessions order of all remaining entries.
 */
export function rankMentionsWithRecency<
  T extends ArtifactAgent & { canRead?: boolean },
>(
  list: readonly T[],
  recentKeys: readonly string[],
  limit = TOP_RECENT_MENTIONS,
): RankedMentions<T> {
  if (list.length <= 1 || recentKeys.length === 0 || limit <= 0) {
    return { items: [...list], recentCount: 0 };
  }
  const byKey = new Map<string, T>();
  for (const item of list) {
    if (!byKey.has(item.key)) byKey.set(item.key, item);
  }
  const top: T[] = [];
  const promoted = new Set<string>();
  for (const key of recentKeys) {
    if (top.length >= limit) break;
    if (promoted.has(key)) continue;
    const item = byKey.get(key);
    if (!item || item.askState === "off" || item.canRead === false) continue;
    promoted.add(key);
    top.push(item);
  }
  if (top.length === 0) return { items: [...list], recentCount: 0 };
  const rest = list.filter((item) => !promoted.has(item.key));
  return { items: [...top, ...rest], recentCount: top.length };
}
