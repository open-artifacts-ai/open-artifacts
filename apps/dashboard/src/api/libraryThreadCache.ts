// #6023: compact, strictly scoped browser cache for the Library @Assistant
// conversation so reloads paint immediately while refreshing in the background.
// Never persists empty threads, never leaks across origins/installs/accounts,
// enforces strict UTF-8 byte & TTL bounds on both read and write, and clears
// with a monotonic generation bump on erase, logout, account switch, or 401/403.
import { type LibraryThread, LibraryThreadSchema } from "@oa/shared";

const CACHE_PREFIX = "oa:library-thread:v1:";
export const MAX_LIBRARY_THREAD_CACHE_BYTES = 64 * 1024;
export const MAX_LIBRARY_THREAD_CACHED_ENTRIES = 30;
export const MAX_LIBRARY_THREAD_CACHE_AGE_MS = 24 * 60 * 60 * 1000;

/** Shared React Query key prefix for all scoped Library @Assistant thread queries. */
export const LIBRARY_THREAD_QK_PREFIX = [
  "assistant",
  "library-thread",
] as const;

export const libraryThreadScopeQk = (scopeKey: string | null) =>
  [...LIBRARY_THREAD_QK_PREFIX, scopeKey ?? "none"] as const;

export type LibraryThreadCacheScope = {
  key: string;
  origin: string;
  appUrl: string;
  hosted: boolean;
  personalSpaceId: string;
  userId: string;
};

type ScopeIdentity = {
  user: { id: string };
  instance: { appUrl?: string; hosted?: boolean };
  personalSpaceId?: string;
};

type CacheEnvelope = {
  v: 1;
  savedAt: number;
  thread: LibraryThread;
};

const utf8Encoder = new TextEncoder();
export const utf8ByteLength = (text: string) => utf8Encoder.encode(text).length;

let cacheGeneration = 0;

export function currentLibraryThreadCacheGeneration(): number {
  return cacheGeneration;
}

export function bumpLibraryThreadCacheGeneration(): number {
  cacheGeneration += 1;
  return cacheGeneration;
}

function getStorage(): Storage | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function libraryThreadCacheScope(
  me: ScopeIdentity | null | undefined,
): LibraryThreadCacheScope | null {
  if (!me?.user.id) return null;
  const origin =
    typeof window !== "undefined" && window.location?.origin
      ? window.location.origin
      : "";
  const appUrl = me.instance.appUrl ?? "";
  const hosted = me.instance.hosted === true;
  const personalSpaceId = me.personalSpaceId ?? "";
  const userId = me.user.id;
  const key = `${CACHE_PREFIX}${encodeURIComponent(origin)}|${encodeURIComponent(appUrl)}|${hosted ? "1" : "0"}|${encodeURIComponent(personalSpaceId)}|${encodeURIComponent(userId)}`;
  return { key, origin, appUrl, hosted, personalSpaceId, userId };
}

function purgeOtherScopes(storage: Storage, keepKey: string) {
  try {
    for (const k of Object.keys(storage)) {
      if (k.startsWith(CACHE_PREFIX) && k !== keepKey) {
        storage.removeItem(k);
      }
    }
  } catch {
    // Ignore storage errors.
  }
}

function compactThread(thread: LibraryThread): string | null {
  const trimmedEntries =
    thread.entries.length > MAX_LIBRARY_THREAD_CACHED_ENTRIES
      ? thread.entries.slice(-MAX_LIBRARY_THREAD_CACHED_ENTRIES)
      : thread.entries;
  const base: LibraryThread = {
    ...thread,
    entries: trimmedEntries,
    hasEarlier:
      thread.hasEarlier ||
      thread.entries.length > MAX_LIBRARY_THREAD_CACHED_ENTRIES,
  };
  const serialize = (t: LibraryThread): string =>
    JSON.stringify({
      v: 1,
      savedAt: Date.now(),
      thread: t,
    } satisfies CacheEnvelope);

  let serialized = serialize(base);
  if (utf8ByteLength(serialized) <= MAX_LIBRARY_THREAD_CACHE_BYTES) {
    return serialized;
  }

  // Drop a large unsaved draft first; the background fetch restores it cleanly.
  let withoutDraft: LibraryThread = { ...base, draft: null };
  serialized = serialize(withoutDraft);
  if (utf8ByteLength(serialized) <= MAX_LIBRARY_THREAD_CACHE_BYTES) {
    return withoutDraft.entries.length > 0 ? serialized : null;
  }

  // Trim oldest entries until the UTF-8 envelope fits within the strict byte budget.
  let entries = [...withoutDraft.entries];
  while (entries.length > 0) {
    entries = entries.slice(Math.max(1, Math.floor(entries.length / 2)));
    withoutDraft = {
      ...withoutDraft,
      entries,
      hasEarlier: true,
    };
    serialized = serialize(withoutDraft);
    if (utf8ByteLength(serialized) <= MAX_LIBRARY_THREAD_CACHE_BYTES) {
      return entries.length > 0 ? serialized : null;
    }
  }
  return null;
}

export function readLibraryThreadCache(
  scope: LibraryThreadCacheScope | null,
): LibraryThread | undefined {
  if (!scope) return undefined;
  const storage = getStorage();
  if (!storage) return undefined;
  purgeOtherScopes(storage, scope.key);
  let raw: string | null = null;
  try {
    raw = storage.getItem(scope.key);
  } catch {
    return undefined;
  }
  if (!raw) return undefined;
  if (utf8ByteLength(raw) > MAX_LIBRARY_THREAD_CACHE_BYTES) {
    try {
      storage.removeItem(scope.key);
    } catch {
      // Ignore storage errors.
    }
    return undefined;
  }
  try {
    const parsed = JSON.parse(raw) as Partial<CacheEnvelope>;
    const now = Date.now();
    if (
      parsed.v !== 1 ||
      typeof parsed.savedAt !== "number" ||
      !Number.isFinite(parsed.savedAt) ||
      parsed.savedAt > now ||
      now - parsed.savedAt > MAX_LIBRARY_THREAD_CACHE_AGE_MS
    ) {
      storage.removeItem(scope.key);
      return undefined;
    }
    const checked = LibraryThreadSchema.safeParse(parsed.thread);
    if (!checked.success) {
      storage.removeItem(scope.key);
      return undefined;
    }
    const thread = checked.data;
    if (
      thread.empty ||
      thread.entries.length > MAX_LIBRARY_THREAD_CACHED_ENTRIES ||
      (thread.entries.length === 0 && !thread.draft)
    ) {
      storage.removeItem(scope.key);
      return undefined;
    }
    return thread;
  } catch {
    try {
      storage.removeItem(scope.key);
    } catch {
      // Ignore storage errors.
    }
    return undefined;
  }
}

export function writeLibraryThreadCache(
  scope: LibraryThreadCacheScope | null,
  thread: LibraryThread,
  expectedGeneration?: number,
): void {
  if (!scope) return;
  if (
    expectedGeneration !== undefined &&
    expectedGeneration !== cacheGeneration
  ) {
    return;
  }
  const storage = getStorage();
  if (!storage) return;
  purgeOtherScopes(storage, scope.key);
  if (thread.empty || (thread.entries.length === 0 && !thread.draft)) {
    try {
      storage.removeItem(scope.key);
    } catch {
      // Ignore storage errors.
    }
    return;
  }
  const serialized = compactThread(thread);
  try {
    if (
      !serialized ||
      utf8ByteLength(serialized) > MAX_LIBRARY_THREAD_CACHE_BYTES
    ) {
      storage.removeItem(scope.key);
      return;
    }
    storage.setItem(scope.key, serialized);
  } catch {
    // Private browsing or quota exceeded: drop any stale copy silently.
    try {
      storage.removeItem(scope.key);
    } catch {
      // Ignore storage errors.
    }
  }
}

export function clearLibraryThreadCache(
  scope: LibraryThreadCacheScope | null,
): void {
  bumpLibraryThreadCacheGeneration();
  if (!scope) return;
  const storage = getStorage();
  if (!storage) return;
  try {
    storage.removeItem(scope.key);
  } catch {
    // Ignore storage errors.
  }
}

export function clearAllLibraryThreadCaches(): void {
  bumpLibraryThreadCacheGeneration();
  const storage = getStorage();
  if (!storage) return;
  try {
    for (const k of Object.keys(storage)) {
      if (k.startsWith(CACHE_PREFIX)) {
        storage.removeItem(k);
      }
    }
  } catch {
    // Ignore storage errors.
  }
}
