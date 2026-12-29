import { DESKTOP_LOCAL_SYNC_FLAG } from "@oa/shared";
import * as Y from "yjs";

/** IndexedDB database name storing bounded, per-user offline Yjs Doc updates (#4270). */
export const OFFLINE_DOC_DB_NAME = "oa-offline-docs-v1";
const OFFLINE_DOC_DB_VERSION = 1;
const STORE_UPDATES = "updates";
const STORE_META = "meta";
const IDX_BY_DOC = "by_doc";
const IDX_BY_UPDATED = "by_updated";

/** Yjs transaction origin marking updates hydrated from local IndexedDB cache. */
export const OFFLINE_CACHE_ORIGIN = Symbol("oa.offline.doc.cache");

/** Runtime Quonfig flag gating offline Yjs Doc persistence (#4270 Slice D2b). */
export { DESKTOP_LOCAL_SYNC_FLAG };
export const OFFLINE_LOCAL_SYNC_FLAG = DESKTOP_LOCAL_SYNC_FLAG;

/** Matches server `DOC_TOO_LARGE` 2 MB ceiling. */
export const MAX_DOC_CACHE_BYTES = 2 * 1024 * 1024;
/** Maximum number of distinct cached docs retained in IndexedDB (LRU eviction). */
export const MAX_CACHED_DOCS = 50;
/** Compact incremental updates into one merged snapshot once a doc accumulates this many rows. */
export const COMPACT_UPDATE_THRESHOLD = 50;
/** Debounce window before flushing Yjs updates to IndexedDB. */
export const PERSIST_DEBOUNCE_MS = 150;

export function offlineDocKey(userId: string, artifactId: string): string {
  return `${userId}:${artifactId}`;
}

export interface OfflineDocStorage {
  readUpdates(docKey: string): Promise<readonly Uint8Array[]>;
  appendUpdate(docKey: string, update: Uint8Array): Promise<number>;
  replaceWithSnapshot(docKey: string, snapshot: Uint8Array): Promise<boolean>;
  deleteDoc(docKey: string): Promise<void>;
  clearAll(): Promise<void>;
  close?(): void;
}

export interface IndexedDbDocStorageOptions {
  readonly dbName?: string;
  readonly maxDocBytes?: number;
  readonly maxDocs?: number;
}

interface UpdateRow {
  readonly id?: number;
  readonly docKey: string;
  readonly update: Uint8Array;
}

interface MetaRow {
  readonly docKey: string;
  readonly updatedAt: number;
  readonly bytes: number;
  readonly updateCount: number;
}

function defaultIdbFactory(): IDBFactory | null {
  try {
    return typeof globalThis !== "undefined" && "indexedDB" in globalThis
      ? (globalThis.indexedDB ?? null)
      : null;
  } catch {
    return null;
  }
}

function requestPromise<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () =>
      reject(req.error ?? new Error("IndexedDB request error"));
  });
}

function txDone(tx: IDBTransaction): Promise<void> {
  const p = new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () =>
      reject(tx.error ?? new Error("IndexedDB transaction error"));
    tx.onabort = () =>
      reject(tx.error ?? new Error("IndexedDB transaction aborted"));
  });
  // Attach a no-op rejection handler so an earlier requestPromise rejection
  // followed by tx.onabort never surfaces as an unhandledRejection.
  p.catch(() => undefined);
  return p;
}

function openOfflineDb(idb: IDBFactory, dbName: string): Promise<IDBDatabase> {
  return new Promise<IDBDatabase>((resolve, reject) => {
    let req: IDBOpenDBRequest;
    try {
      req = idb.open(dbName, OFFLINE_DOC_DB_VERSION);
    } catch (err) {
      reject(err);
      return;
    }
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_UPDATES)) {
        const updates = db.createObjectStore(STORE_UPDATES, {
          keyPath: "id",
          autoIncrement: true,
        });
        updates.createIndex(IDX_BY_DOC, "docKey", { unique: false });
      }
      if (!db.objectStoreNames.contains(STORE_META)) {
        const meta = db.createObjectStore(STORE_META, { keyPath: "docKey" });
        meta.createIndex(IDX_BY_UPDATED, "updatedAt", { unique: false });
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => {
        db.close();
      };
      resolve(db);
    };
    req.onerror = () => reject(req.error ?? new Error("IndexedDB open failed"));
  });
}

function deleteUpdatesByDocKey(
  updatesStore: IDBObjectStore,
  docKey: string,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const req = updatesStore
      .index(IDX_BY_DOC)
      .openCursor(IDBKeyRange.only(docKey));
    req.onsuccess = () => {
      const cursor = req.result;
      if (!cursor) {
        resolve();
        return;
      }
      cursor.delete();
      cursor.continue();
    };
    req.onerror = () => reject(req.error ?? new Error("Cursor delete failed"));
  });
}

function toUint8Array(raw: unknown): Uint8Array | null {
  if (raw instanceof Uint8Array) return new Uint8Array(raw);
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw);
  if (ArrayBuffer.isView(raw)) {
    return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  }
  return null;
}

function isValidYjsUpdate(part: Uint8Array): boolean {
  const probe = new Y.Doc();
  try {
    Y.applyUpdate(probe, part);
    return true;
  } catch {
    return false;
  } finally {
    probe.destroy();
  }
}

function mergeValidUpdates(parts: readonly Uint8Array[]): Uint8Array | null {
  if (parts.length === 0) return null;
  if (parts.length === 1) {
    const only = parts[0] as Uint8Array;
    return isValidYjsUpdate(only) ? only : null;
  }
  try {
    return Y.mergeUpdates([...parts]);
  } catch {
    const valid = parts.filter(isValidYjsUpdate);
    if (valid.length === 0) return null;
    try {
      return Y.mergeUpdates(valid);
    } catch {
      return null;
    }
  }
}

/**
 * Zero-dependency browser IndexedDB adapter storing per-user Yjs Doc updates with
 * strict per-doc byte cap (`maxDocBytes`) and LRU doc cap (`maxDocs`).
 * Fails cleanly to no-op whenever IndexedDB is unavailable or blocked.
 */
export function createIndexedDbDocStorage(
  idb: IDBFactory | null | undefined = defaultIdbFactory(),
  opts: IndexedDbDocStorageOptions = {},
): OfflineDocStorage {
  const dbName = opts.dbName ?? OFFLINE_DOC_DB_NAME;
  const maxDocBytes = opts.maxDocBytes ?? MAX_DOC_CACHE_BYTES;
  const maxDocs = opts.maxDocs ?? MAX_CACHED_DOCS;
  let dbPromise: Promise<IDBDatabase | null> | null = null;
  let clock = 0;

  const nextStamp = (): number => {
    const now = Date.now();
    clock = now > clock ? now : clock + 1;
    return clock;
  };

  const getDb = (): Promise<IDBDatabase | null> => {
    if (!idb) return Promise.resolve(null);
    if (!dbPromise) {
      dbPromise = openOfflineDb(idb, dbName)
        .then((db) => {
          db.onversionchange = () => {
            dbPromise = null;
            db.close();
          };
          db.onclose = () => {
            dbPromise = null;
          };
          return db;
        })
        .catch(() => {
          dbPromise = null;
          return null;
        });
    }
    return dbPromise;
  };

  const evictLru = async (
    updatesStore: IDBObjectStore,
    metaStore: IDBObjectStore,
    keepKey: string,
  ): Promise<void> => {
    const total = await requestPromise(metaStore.count());
    if (total <= maxDocs) return;
    let toRemove = total - maxDocs;
    const evictedKeys: string[] = [];
    await new Promise<void>((resolve, reject) => {
      const req = metaStore.index(IDX_BY_UPDATED).openCursor();
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor || toRemove <= 0) {
          resolve();
          return;
        }
        const row = cursor.value as MetaRow | undefined;
        if (row && row.docKey !== keepKey) {
          evictedKeys.push(row.docKey);
          cursor.delete();
          toRemove -= 1;
        }
        cursor.continue();
      };
      req.onerror = () => reject(req.error ?? new Error("LRU cursor failed"));
    });
    for (const victimKey of evictedKeys) {
      await deleteUpdatesByDocKey(updatesStore, victimKey);
    }
  };

  return {
    async readUpdates(docKey: string): Promise<readonly Uint8Array[]> {
      try {
        const db = await getDb();
        if (!db) return [];
        const tx = db.transaction(STORE_UPDATES, "readonly");
        const done = txDone(tx);
        const rows = (await requestPromise(
          tx
            .objectStore(STORE_UPDATES)
            .index(IDX_BY_DOC)
            .getAll(IDBKeyRange.only(docKey)),
        )) as UpdateRow[];
        await done;
        const out: Uint8Array[] = [];
        for (const row of rows ?? []) {
          const bytes = toUint8Array(row?.update);
          if (bytes && bytes.byteLength > 0) out.push(bytes);
        }
        return out;
      } catch {
        return [];
      }
    },

    async appendUpdate(docKey: string, update: Uint8Array): Promise<number> {
      try {
        const db = await getDb();
        if (!db || update.byteLength === 0) {
          return 0;
        }
        if (update.byteLength > maxDocBytes) {
          return -1;
        }
        const tx = db.transaction([STORE_UPDATES, STORE_META], "readwrite");
        const done = txDone(tx);
        const updatesStore = tx.objectStore(STORE_UPDATES);
        const metaStore = tx.objectStore(STORE_META);

        const existing = (await requestPromise(metaStore.get(docKey))) as
          | MetaRow
          | undefined;
        const nextBytes = (existing?.bytes ?? 0) + update.byteLength;
        if (nextBytes > maxDocBytes) {
          // Compact existing rows + incoming update in-place instead of freezing the cache.
          const existingRows = (await requestPromise(
            updatesStore.index(IDX_BY_DOC).getAll(IDBKeyRange.only(docKey)),
          )) as UpdateRow[];
          const parts: Uint8Array[] = [];
          for (const row of existingRows ?? []) {
            const bytes = toUint8Array(row?.update);
            if (bytes && bytes.byteLength > 0) parts.push(bytes);
          }
          parts.push(new Uint8Array(update));
          const merged = mergeValidUpdates(parts);
          if (!merged || merged.byteLength > maxDocBytes) {
            // Merged state still exceeds cap: preserve existing rows instead of wiping unsent edits.
            await done;
            return -1;
          }
          await deleteUpdatesByDocKey(updatesStore, docKey);
          await requestPromise(
            updatesStore.add({
              docKey,
              update: merged,
            } satisfies UpdateRow),
          );
          await requestPromise(
            metaStore.put({
              docKey,
              updatedAt: nextStamp(),
              bytes: merged.byteLength,
              updateCount: 1,
            } satisfies MetaRow),
          );
          await evictLru(updatesStore, metaStore, docKey);
          await done;
          return 1;
        }

        const nextCount = (existing?.updateCount ?? 0) + 1;
        await requestPromise(
          updatesStore.add({
            docKey,
            update: new Uint8Array(update),
          } satisfies UpdateRow),
        );
        await requestPromise(
          metaStore.put({
            docKey,
            updatedAt: nextStamp(),
            bytes: nextBytes,
            updateCount: nextCount,
          } satisfies MetaRow),
        );
        await evictLru(updatesStore, metaStore, docKey);
        await done;
        return nextCount;
      } catch {
        return 0;
      }
    },

    async replaceWithSnapshot(
      docKey: string,
      snapshot: Uint8Array,
    ): Promise<boolean> {
      try {
        const db = await getDb();
        if (!db) return false;
        const tx = db.transaction([STORE_UPDATES, STORE_META], "readwrite");
        const done = txDone(tx);
        const updatesStore = tx.objectStore(STORE_UPDATES);
        const metaStore = tx.objectStore(STORE_META);

        // Read existing rows in the same transaction so compaction never wipes
        // another tab's concurrently appended offline edits.
        const existingRows = (await requestPromise(
          updatesStore.index(IDX_BY_DOC).getAll(IDBKeyRange.only(docKey)),
        )) as UpdateRow[];
        const parts: Uint8Array[] = [];
        for (const row of existingRows ?? []) {
          const bytes = toUint8Array(row?.update);
          if (bytes && bytes.byteLength > 0) parts.push(bytes);
        }
        if (snapshot.byteLength > 0) {
          parts.push(new Uint8Array(snapshot));
        }
        const merged = mergeValidUpdates(parts);
        if (
          !merged ||
          merged.byteLength === 0 ||
          merged.byteLength > maxDocBytes
        ) {
          // Never delete existing rows when merged snapshot exceeds the cap.
          await done;
          return false;
        }

        await deleteUpdatesByDocKey(updatesStore, docKey);
        await requestPromise(
          updatesStore.add({
            docKey,
            update: merged,
          } satisfies UpdateRow),
        );
        await requestPromise(
          metaStore.put({
            docKey,
            updatedAt: nextStamp(),
            bytes: merged.byteLength,
            updateCount: 1,
          } satisfies MetaRow),
        );
        await evictLru(updatesStore, metaStore, docKey);
        await done;
        return true;
      } catch {
        // Ignore storage errors (private browsing / quota).
        return false;
      }
    },

    async deleteDoc(docKey: string): Promise<void> {
      try {
        const db = await getDb();
        if (!db) return;
        const tx = db.transaction([STORE_UPDATES, STORE_META], "readwrite");
        const done = txDone(tx);
        await deleteUpdatesByDocKey(tx.objectStore(STORE_UPDATES), docKey);
        await requestPromise(tx.objectStore(STORE_META).delete(docKey));
        await done;
      } catch {
        // Ignore storage errors.
      }
    },

    async clearAll(): Promise<void> {
      try {
        const db = await getDb();
        if (!db) return;
        const tx = db.transaction([STORE_UPDATES, STORE_META], "readwrite");
        const done = txDone(tx);
        await requestPromise(tx.objectStore(STORE_UPDATES).clear());
        await requestPromise(tx.objectStore(STORE_META).clear());
        await done;
      } catch {
        // Ignore storage errors.
      }
    },

    close(): void {
      const pending = dbPromise;
      dbPromise = null;
      void pending?.then((db) => {
        db?.close();
      });
    },
  };
}

/**
 * Wipes all offline cached Yjs Docs from IndexedDB (called on explicit sign-out).
 * Uses `deleteDatabase` directly so IndexedDB is never created on flag-off users.
 */
export function clearAllOfflineDocCaches(
  idb: IDBFactory | null | undefined = defaultIdbFactory(),
  dbName = OFFLINE_DOC_DB_NAME,
): Promise<void> {
  if (!idb) return Promise.resolve();
  return new Promise<void>((resolve) => {
    try {
      const req = idb.deleteDatabase(dbName);
      req.onsuccess = () => resolve();
      req.onerror = () => resolve();
      req.onblocked = () => resolve();
    } catch {
      resolve();
    }
  });
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export interface AttachOfflineDocPersistenceOptions {
  readonly userId: string;
  readonly artifactId: string;
  readonly storage?: OfflineDocStorage;
  readonly debounceMs?: number;
  readonly compactThreshold?: number;
  /**
   * Invoked right after cached updates are applied to `ydoc`. Passes the exact
   * update diff added relative to `ydoc`'s pre-hydration state vector, or `null`
   * if hydration contributed nothing new. `meta.hadPriorState` is true when
   * `ydoc` already contained state before hydration.
   */
  readonly onHydrated?: (
    diffFromBefore: Uint8Array | null,
    meta?: { hadPriorState: boolean },
  ) => void;
  /** Invoked when a doc's compacted offline state exceeds `maxDocBytes`. */
  readonly onCapExceeded?: () => void;
}

export interface OfflineDocPersistenceHandle {
  readonly ready: Promise<void>;
  flush(): Promise<void>;
  purge(): Promise<void>;
  destroy(discard?: boolean): void;
}

/**
 * Attaches debounced, compacted offline Yjs persistence to `ydoc` scoped to
 * `${userId}:${artifactId}`. Hydrated updates carry `OFFLINE_CACHE_ORIGIN` so
 * callers can distinguish local cache loads from live user edits.
 */
export function attachOfflineDocPersistence(
  ydoc: Y.Doc,
  opts: AttachOfflineDocPersistenceOptions,
): OfflineDocPersistenceHandle {
  const ownsStorage = !opts.storage;
  const storage = opts.storage ?? createIndexedDbDocStorage();
  const docKey = offlineDocKey(opts.userId, opts.artifactId);
  const debounceMs = opts.debounceMs ?? PERSIST_DEBOUNCE_MS;
  const compactThreshold = opts.compactThreshold ?? COMPACT_UPDATE_THRESHOLD;

  let destroyed = false;
  let purged = false;
  let pendingUpdate: Uint8Array | null = null;
  let persistTimer: ReturnType<typeof setTimeout> | undefined;
  let writeChain: Promise<void> = Promise.resolve();

  const enqueue = (task: () => Promise<void>): Promise<void> => {
    writeChain = writeChain.then(task, task).catch(() => undefined);
    return writeChain;
  };

  const flush = (): Promise<void> => {
    clearTimeout(persistTimer);
    persistTimer = undefined;
    const toWrite = pendingUpdate;
    pendingUpdate = null;
    if (!toWrite || purged) return writeChain;
    return enqueue(async () => {
      if (purged) return;
      const count = await storage.appendUpdate(docKey, toWrite);
      if (count < 0) {
        opts.onCapExceeded?.();
        return;
      }
      if (count >= compactThreshold && !purged && !destroyed) {
        const snapshot = Y.encodeStateAsUpdate(ydoc);
        const stored = await storage.replaceWithSnapshot(docKey, snapshot);
        if (!stored) {
          opts.onCapExceeded?.();
        }
      }
    });
  };

  const onDocUpdate = (update: Uint8Array, origin: unknown): void => {
    if (origin === OFFLINE_CACHE_ORIGIN || destroyed || purged) return;
    pendingUpdate = pendingUpdate
      ? Y.mergeUpdates([pendingUpdate, update])
      : update;
    persistTimer ??= setTimeout(() => {
      void flush();
    }, debounceMs);
  };

  ydoc.on("update", onDocUpdate);

  const ready = (async () => {
    try {
      const updates = await storage.readUpdates(docKey);
      if (destroyed || purged || updates.length === 0) return;
      // Validate & merge before mutating ydoc so corrupt rows never leave partial state.
      let merged: Uint8Array | null;
      let hadCorruptRow = false;
      try {
        merged = Y.mergeUpdates([...updates]);
      } catch {
        hadCorruptRow = true;
        merged = mergeValidUpdates(updates);
      }
      if (!merged) {
        void enqueue(() => storage.deleteDoc(docKey));
        return;
      }
      const beforeSv = Y.encodeStateVector(ydoc);
      const hadPriorState = !(beforeSv.byteLength === 1 && beforeSv[0] === 0);
      ydoc.transact(() => {
        Y.applyUpdate(ydoc, merged, OFFLINE_CACHE_ORIGIN);
      }, OFFLINE_CACHE_ORIGIN);
      const afterSv = Y.encodeStateVector(ydoc);
      const diff = bytesEqual(beforeSv, afterSv)
        ? null
        : Y.encodeStateAsUpdate(ydoc, beforeSv);
      opts.onHydrated?.(diff, { hadPriorState });
      if (hadCorruptRow) {
        // Rewrite storage to drop the corrupt row while keeping valid sibling rows intact.
        const repaired = merged;
        void enqueue(async () => {
          await storage.replaceWithSnapshot(docKey, repaired);
        });
      }
    } catch {
      // Purge corrupt rows so subsequent opens don't repeatedly fail, while keeping
      // persistence enabled for future valid edits in this session.
      void enqueue(() => storage.deleteDoc(docKey));
    }
  })();

  return {
    ready,
    flush,
    purge(): Promise<void> {
      purged = true;
      pendingUpdate = null;
      clearTimeout(persistTimer);
      persistTimer = undefined;
      return enqueue(() => storage.deleteDoc(docKey));
    },
    destroy(discard = false): void {
      if (destroyed) return;
      destroyed = true;
      ydoc.off("update", onDocUpdate);
      clearTimeout(persistTimer);
      persistTimer = undefined;
      if (discard) {
        pendingUpdate = null;
      } else if (pendingUpdate && !purged) {
        void flush();
      }
      if (ownsStorage) {
        void writeChain.finally(() => {
          storage.close?.();
        });
      }
    },
  };
}
