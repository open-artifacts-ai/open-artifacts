// #4270 Slice D2b-2: Zero-dep IndexedDB offline Yjs Doc persistence behind `desktop.local_sync`.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import * as encoding from "lib0/encoding";
import { createElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { api } from "../src/api/client";
import { qk } from "../src/api/queries";
import { RedirectProvider } from "../src/auth/redirect";
import { useSignOut } from "../src/auth/signOut";
import {
  attachOfflineDocPersistence,
  COMPACT_UPDATE_THRESHOLD,
  clearAllOfflineDocCaches,
  createIndexedDbDocStorage,
  MAX_CACHED_DOCS,
  MAX_DOC_CACHE_BYTES,
  OFFLINE_CACHE_ORIGIN,
  OFFLINE_LOCAL_SYNC_FLAG,
  type OfflineDocStorage,
  offlineDocKey,
  PERSIST_DEBOUNCE_MS,
} from "../src/viewer/doc/offlinePersistence";
import {
  BAD_FRAME,
  BAD_FRAME_RETRY,
  BAD_FRAME_RETRY_MS,
  createDocRoom,
  DOC_TOO_LARGE_CODE,
  holdsUnsaved,
  roomNotice,
  UPDATE_BATCH_MS,
  useDocRoom,
} from "../src/viewer/doc/useDocRoom";
import { FakeProvider } from "./doc-fake-provider";

function createMemoryDocStorage(
  opts: {
    delayRead?: () => Promise<void>;
    maxDocBytes?: number;
    maxDocs?: number;
  } = {},
) {
  const maxDocBytes = opts.maxDocBytes ?? MAX_DOC_CACHE_BYTES;
  const maxDocs = opts.maxDocs ?? MAX_CACHED_DOCS;
  const updates = new Map<string, Uint8Array[]>();
  const meta = new Map<string, { bytes: number; updatedAt: number }>();
  let clock = 1;
  const calls = {
    read: 0,
    append: 0,
    replace: 0,
    del: 0,
    clear: 0,
  };

  const storage: OfflineDocStorage = {
    async readUpdates(docKey) {
      calls.read += 1;
      if (opts.delayRead) await opts.delayRead();
      return (updates.get(docKey) ?? []).map((u) => new Uint8Array(u));
    },
    async appendUpdate(docKey, update) {
      calls.append += 1;
      if (update.byteLength > maxDocBytes) return -1;
      const cur = meta.get(docKey) ?? { bytes: 0, updatedAt: 0 };
      const list = updates.get(docKey) ?? [];
      if (cur.bytes + update.byteLength > maxDocBytes) {
        const merged = Y.mergeUpdates([...list, update]);
        if (merged.byteLength > maxDocBytes) {
          return -1;
        }
        updates.set(docKey, [merged]);
        meta.set(docKey, { bytes: merged.byteLength, updatedAt: ++clock });
        return 1;
      }
      list.push(new Uint8Array(update));
      updates.set(docKey, list);
      meta.set(docKey, {
        bytes: cur.bytes + update.byteLength,
        updatedAt: ++clock,
      });
      if (meta.size > maxDocs) {
        const oldest = [...meta.entries()].sort(
          (a, b) => a[1].updatedAt - b[1].updatedAt,
        );
        while (meta.size > maxDocs && oldest.length > 0) {
          const victim = oldest.shift()?.[0];
          if (victim) {
            meta.delete(victim);
            updates.delete(victim);
          }
        }
      }
      return list.length;
    },
    async replaceWithSnapshot(docKey, snapshot) {
      calls.replace += 1;
      const existing = updates.get(docKey) ?? [];
      const merged = Y.mergeUpdates([...existing, snapshot]);
      if (merged.byteLength === 0 || merged.byteLength > maxDocBytes) {
        return false;
      }
      updates.set(docKey, [merged]);
      meta.set(docKey, { bytes: merged.byteLength, updatedAt: ++clock });
      return true;
    },
    async deleteDoc(docKey) {
      calls.del += 1;
      updates.delete(docKey);
      meta.delete(docKey);
    },
    async clearAll() {
      calls.clear += 1;
      updates.clear();
      meta.clear();
    },
  };

  return { storage, updates, meta, calls };
}

/** Minimal synchronous-request fake IDBFactory to test createIndexedDbDocStorage directly. */
function createFakeIdbFactory(
  opts: {
    failOpenWith?: Error;
    failAddWith?: Error;
    hangDeleteDatabase?: boolean;
  } = {},
): IDBFactory {
  type Row = Record<string, unknown>;
  const stores = new Map<string, Map<string | number, Row>>();
  let autoId = 0;

  const makeReq = <T,>(run: () => T): IDBRequest<T> => {
    const req = {
      result: undefined as unknown as T,
      error: null as DOMException | null,
      onsuccess: null as ((ev: Event) => void) | null,
      onerror: null as ((ev: Event) => void) | null,
    };
    queueMicrotask(() => {
      try {
        req.result = run();
        req.onsuccess?.(new Event("success"));
      } catch (err) {
        req.error = err as DOMException;
        req.onerror?.(new Event("error"));
      }
    });
    return req as unknown as IDBRequest<T>;
  };

  const makeStore = (
    name: string,
    txHooks?: {
      onStart: () => void;
      onEnd: () => void;
      onAbort: (err: Error) => void;
    },
  ) => {
    const map = stores.get(name) ?? new Map<string | number, Row>();
    stores.set(name, map);

    const trackedReq = <T,>(run: () => T): IDBRequest<T> => {
      txHooks?.onStart();
      const req = {
        result: undefined as unknown as T,
        error: null as DOMException | null,
        onsuccess: null as ((ev: Event) => void) | null,
        onerror: null as ((ev: Event) => void) | null,
      };
      queueMicrotask(() => {
        try {
          req.result = run();
          req.onsuccess?.(new Event("success"));
          txHooks?.onEnd();
        } catch (err) {
          req.error = err as DOMException;
          req.onerror?.(new Event("error"));
          txHooks?.onAbort(err instanceof Error ? err : new Error(String(err)));
        }
      });
      return req as unknown as IDBRequest<T>;
    };

    const makeCursor = (
      entries: Array<[string | number, Row]>,
    ): IDBRequest<IDBCursorWithValue | null> => {
      let idx = 0;
      const req = {
        result: null as IDBCursorWithValue | null,
        error: null,
        onsuccess: null as ((ev: Event) => void) | null,
        onerror: null as ((ev: Event) => void) | null,
      };
      const step = () => {
        txHooks?.onStart();
        queueMicrotask(() => {
          if (idx >= entries.length) {
            req.result = null;
            req.onsuccess?.(new Event("success"));
            txHooks?.onEnd();
            return;
          }
          const [key, value] = entries[idx] as [string | number, Row];
          req.result = {
            key,
            primaryKey: key,
            value,
            delete() {
              map.delete(key);
              return trackedReq(() => undefined);
            },
            continue() {
              idx += 1;
              step();
            },
          } as unknown as IDBCursorWithValue;
          req.onsuccess?.(new Event("success"));
          txHooks?.onEnd();
        });
      };
      step();
      return req as unknown as IDBRequest<IDBCursorWithValue | null>;
    };

    return {
      createIndex: vi.fn(),
      get: (key: string | number) => trackedReq(() => map.get(key)),
      put: (val: Row) =>
        trackedReq(() => {
          const k = val.docKey as string;
          map.set(k, { ...val });
          return k;
        }),
      add: (val: Row) =>
        trackedReq(() => {
          if (opts.failAddWith) throw opts.failAddWith;
          const id = ++autoId;
          map.set(id, { ...val, id });
          return id;
        }),
      delete: (key: string | number) =>
        trackedReq(() => {
          map.delete(key);
        }),
      clear: () =>
        trackedReq(() => {
          map.clear();
        }),
      count: () => trackedReq(() => map.size),
      index: (idxName: string) => ({
        getAll: (query?: { value?: string }) =>
          trackedReq(() => {
            const target = query?.value;
            return [...map.values()].filter(
              (r) => target === undefined || r.docKey === target,
            );
          }),
        openCursor: (query?: { value?: string }) => {
          if (idxName === "by_doc") {
            const target = query?.value;
            const matching = [...map.entries()].filter(
              ([, r]) => target === undefined || r.docKey === target,
            );
            return makeCursor(matching);
          }
          const sorted = [...map.entries()].sort(
            (a, b) => Number(a[1].updatedAt ?? 0) - Number(b[1].updatedAt ?? 0),
          );
          return makeCursor(sorted);
        },
      }),
    };
  };

  const db = {
    objectStoreNames: {
      contains: (name: string) => stores.has(name),
    },
    createObjectStore: (name: string) => makeStore(name),
    transaction: (_names: string | string[]) => {
      let pending = 0;
      let completed = false;
      let checkScheduled = false;
      const scheduleCompleteCheck = () => {
        if (checkScheduled || completed) return;
        checkScheduled = true;
        queueMicrotask(() => {
          queueMicrotask(() => {
            checkScheduled = false;
            if (!completed && pending === 0) {
              completed = true;
              tx.oncomplete?.(new Event("complete"));
            }
          });
        });
      };
      const txHooks = {
        onStart: () => {
          pending += 1;
        },
        onEnd: () => {
          pending = Math.max(0, pending - 1);
          if (pending === 0) scheduleCompleteCheck();
        },
        onAbort: (err: Error) => {
          if (completed) return;
          completed = true;
          tx.error = err as unknown as DOMException;
          queueMicrotask(() => {
            tx.onabort?.(new Event("abort"));
          });
        },
      };
      const tx = {
        oncomplete: null as ((ev: Event) => void) | null,
        onerror: null as ((ev: Event) => void) | null,
        onabort: null as ((ev: Event) => void) | null,
        error: null as DOMException | null,
        objectStore: (name: string) => makeStore(name, txHooks),
      };
      scheduleCompleteCheck();
      return tx as unknown as IDBTransaction;
    },
    close: vi.fn(),
    onversionchange: null as ((ev: Event) => void) | null,
    onclose: null as ((ev: Event) => void) | null,
  };

  return {
    open: () => {
      const req = {
        result: db,
        error: null as DOMException | null,
        onupgradeneeded: null as ((ev: IDBVersionChangeEvent) => void) | null,
        onsuccess: null as ((ev: Event) => void) | null,
        onerror: null as ((ev: Event) => void) | null,
      };
      queueMicrotask(() => {
        if (opts.failOpenWith) {
          req.error = opts.failOpenWith as DOMException;
          req.onerror?.(new Event("error"));
          return;
        }
        if (stores.size === 0) {
          req.onupgradeneeded?.(
            new Event("upgradeneeded") as IDBVersionChangeEvent,
          );
        }
        req.onsuccess?.(new Event("success"));
      });
      return req as unknown as IDBOpenDBRequest;
    },
    deleteDatabase: () => {
      if (opts.hangDeleteDatabase) {
        return {
          result: undefined,
          error: null,
          onsuccess: null,
          onerror: null,
          onblocked: null,
        } as unknown as IDBOpenDBRequest;
      }
      db.onversionchange?.(new Event("versionchange"));
      return makeReq(() => {
        stores.clear();
      }) as unknown as IDBOpenDBRequest;
    },
    __db: db,
  } as unknown as IDBFactory & {
    __db: { close: ReturnType<typeof vi.fn> };
  };
}

describe("offline Yjs Doc persistence (#4270 Slice D2b-2)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    if (typeof globalThis.IDBKeyRange === "undefined") {
      (globalThis as unknown as { IDBKeyRange: unknown }).IDBKeyRange = {
        only: (value: unknown) => ({ value }),
      };
    }
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("persists updates per userId:artifactId, hydrates without echo loops, isolates users, and compacts at threshold", async () => {
    const mem = createMemoryDocStorage();
    const doc1 = new Y.Doc();
    const handle1 = attachOfflineDocPersistence(doc1, {
      userId: "u_alice",
      artifactId: "art_1",
      storage: mem.storage,
      compactThreshold: 3,
    });
    await handle1.ready;

    doc1.getText("content").insert(0, "Hello ");
    await vi.advanceTimersByTimeAsync(PERSIST_DEBOUNCE_MS);
    expect(mem.calls.append).toBe(1);

    doc1.getText("content").insert(6, "offline ");
    await vi.advanceTimersByTimeAsync(PERSIST_DEBOUNCE_MS);
    expect(mem.calls.append).toBe(2);

    // 3rd update triggers automatic compaction to a single snapshot.
    doc1.getText("content").insert(14, "world");
    await vi.advanceTimersByTimeAsync(PERSIST_DEBOUNCE_MS);
    expect(mem.calls.replace).toBe(1);
    expect(mem.updates.get(offlineDocKey("u_alice", "art_1"))?.length).toBe(1);
    handle1.destroy();
    doc1.destroy();

    // Reopening as Alice hydrates the full doc with origin === OFFLINE_CACHE_ORIGIN and writes zero echo updates.
    const doc2 = new Y.Doc();
    const origins: unknown[] = [];
    doc2.on("update", (_u, origin) => origins.push(origin));
    const appendBefore = mem.calls.append;
    const handle2 = attachOfflineDocPersistence(doc2, {
      userId: "u_alice",
      artifactId: "art_1",
      storage: mem.storage,
    });
    await handle2.ready;
    expect(doc2.getText("content").toString()).toBe("Hello offline world");
    expect(origins).toEqual([OFFLINE_CACHE_ORIGIN]);
    await vi.advanceTimersByTimeAsync(PERSIST_DEBOUNCE_MS * 2);
    expect(mem.calls.append).toBe(appendBefore);
    handle2.destroy();
    doc2.destroy();

    // User isolation: Bob opening the same artifactId NEVER sees Alice's cached doc.
    const bobDoc = new Y.Doc();
    const bobHandle = attachOfflineDocPersistence(bobDoc, {
      userId: "u_bob",
      artifactId: "art_1",
      storage: mem.storage,
    });
    await bobHandle.ready;
    expect(bobDoc.getText("content").toString()).toBe("");
    bobHandle.destroy();
    bobDoc.destroy();
  });

  it("enforces 2 MB per-doc cap, LRU doc cap, and degrades cleanly when indexedDB is missing or blocked", async () => {
    const fakeIdb = createFakeIdbFactory();
    const idbStorage = createIndexedDbDocStorage(fakeIdb, {
      maxDocBytes: 64,
      maxDocs: 2,
    });

    // Oversized update (> 64 bytes) is rejected silently without storing.
    const oversized = new Uint8Array(100);
    await idbStorage.appendUpdate("u1:big", oversized);
    expect(await idbStorage.readUpdates("u1:big")).toEqual([]);

    // LRU cap of 2 evicts oldest doc when 3rd doc is cached.
    await idbStorage.appendUpdate("u1:doc1", new Uint8Array([1, 2, 3]));
    await idbStorage.appendUpdate("u1:doc2", new Uint8Array([4, 5, 6]));
    await idbStorage.appendUpdate("u1:doc3", new Uint8Array([7, 8, 9]));
    expect(await idbStorage.readUpdates("u1:doc1")).toEqual([]);
    expect(await idbStorage.readUpdates("u1:doc2")).toHaveLength(1);
    expect(await idbStorage.readUpdates("u1:doc3")).toHaveLength(1);

    await idbStorage.clearAll();
    expect(await idbStorage.readUpdates("u1:doc2")).toEqual([]);
    expect(await idbStorage.readUpdates("u1:doc3")).toEqual([]);

    // Missing or SecurityError-throwing indexedDB never throws or leaks rejections.
    const noIdb = createIndexedDbDocStorage(null);
    expect(await noIdb.readUpdates("u1:x")).toEqual([]);
    expect(await noIdb.appendUpdate("u1:x", new Uint8Array([1]))).toBe(0);
    await expect(noIdb.clearAll()).resolves.toBeUndefined();

    const blockedIdb = createFakeIdbFactory({
      failOpenWith: new Error("SecurityError: storage blocked"),
    });
    const blockedStorage = createIndexedDbDocStorage(blockedIdb);
    expect(await blockedStorage.readUpdates("u1:x")).toEqual([]);
    expect(await blockedStorage.appendUpdate("u1:x", new Uint8Array([1]))).toBe(
      0,
    );
    await expect(clearAllOfflineDocCaches(blockedIdb)).resolves.toBeUndefined();
    expect(COMPACT_UPDATE_THRESHOLD).toBe(50);
    expect(MAX_DOC_CACHE_BYTES).toBe(2 * 1024 * 1024);
    expect(MAX_CACHED_DOCS).toBe(50);
  });

  it("persists offline DocRoom edits across close/reopen, merges on reconnect, and handles late async hydration safely", async () => {
    const mem = createMemoryDocStorage();
    const serverDoc = new Y.Doc();
    serverDoc.getText("t").insert(0, "Base ");

    // Session 1: connect, receive server state, go offline, edit, and close tab.
    let provider1!: FakeProvider;
    const room1 = createDocRoom(
      (ydoc) => {
        provider1 = new FakeProvider(ydoc);
        provider1.autoHello = {};
        provider1.server = serverDoc;
        return provider1;
      },
      {
        offlinePersistence: {
          userId: "u_alice",
          artifactId: "art_offline",
          storage: mem.storage,
        },
      },
    );
    provider1.connect();
    Y.applyUpdate(room1.ydoc, Y.encodeStateAsUpdate(serverDoc), provider1);
    await vi.advanceTimersByTimeAsync(PERSIST_DEBOUNCE_MS);

    provider1.disconnect();
    expect(room1.getSnapshot().status).toBe("offline");
    room1.ydoc.getText("t").insert(5, "OfflineEdit");
    await vi.advanceTimersByTimeAsync(UPDATE_BATCH_MS + PERSIST_DEBOUNCE_MS);
    room1.destroy();

    // Session 2: reopen while STILL offline -> hydrates cached text and marks unsent until synced,
    // then reconnects and syncs offline edit cleanly into serverDoc.
    let provider2!: FakeProvider;
    const room2 = createDocRoom(
      (ydoc) => {
        provider2 = new FakeProvider(ydoc);
        provider2.autoHello = {};
        provider2.server = serverDoc;
        return provider2;
      },
      {
        offlinePersistence: {
          userId: "u_alice",
          artifactId: "art_offline",
          storage: mem.storage,
        },
      },
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(room2.ydoc.getText("t").toString()).toBe("Base OfflineEdit");

    provider2.connect();
    expect(serverDoc.getText("t").toString()).toBe("Base OfflineEdit");
    room2.destroy();

    // Late async hydration race: WebSocket connects & syncs BEFORE IndexedDB read resolves.
    // On an edit socket, onHydrated sends the missing offline diff to the server.
    // On a read-only socket, onHydrated NEVER sends updates.
    const lateServer = new Y.Doc();
    lateServer.getText("t").insert(0, "ServerOnly ");
    const offlineSeed = new Y.Doc();
    Y.applyUpdate(offlineSeed, Y.encodeStateAsUpdate(lateServer));
    offlineSeed.getText("t").insert(11, "LateEdit");

    const readWaiters: Array<() => void> = [];
    const releaseRead = () => {
      readWaiters.shift()?.();
    };
    const delayedMem = createMemoryDocStorage({
      delayRead: () =>
        new Promise<void>((resolve) => {
          readWaiters.push(resolve);
        }),
    });
    await delayedMem.storage.replaceWithSnapshot(
      offlineDocKey("u_alice", "art_late"),
      Y.encodeStateAsUpdate(offlineSeed),
    );

    let editProvider!: FakeProvider;
    const editRoom = createDocRoom(
      (ydoc) => {
        editProvider = new FakeProvider(ydoc);
        editProvider.autoHello = { role: "edit" };
        editProvider.server = lateServer;
        return editProvider;
      },
      {
        offlinePersistence: {
          userId: "u_alice",
          artifactId: "art_late",
          storage: delayedMem.storage,
        },
      },
    );
    // Socket connects & syncs BEFORE IDB finishes reading.
    editProvider.connect();
    Y.applyUpdate(
      editRoom.ydoc,
      Y.encodeStateAsUpdate(lateServer),
      editProvider,
    );
    expect(lateServer.getText("t").toString()).toBe("ServerOnly ");

    // Now IDB finishes hydrating -> sends LateEdit diff to lateServer!
    releaseRead();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(lateServer.getText("t").toString()).toBe("ServerOnly LateEdit");
    editRoom.destroy();

    // Same late race on a read-only viewer socket MUST NOT send updates.
    const readServer = new Y.Doc();
    readServer.getText("t").insert(0, "ReadOnly");
    let readProvider!: FakeProvider;
    const readRoom = createDocRoom(
      (ydoc) => {
        readProvider = new FakeProvider(ydoc);
        readProvider.autoHello = { role: "read" };
        readProvider.server = readServer;
        readProvider.serverRole = "read";
        return readProvider;
      },
      {
        offlinePersistence: {
          userId: "u_alice",
          artifactId: "art_late",
          storage: delayedMem.storage,
        },
      },
    );
    readProvider.connect();
    const sentBefore = readProvider.sentUpdates.length;
    releaseRead();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(readProvider.sentUpdates.length).toBe(sentBefore);
    readRoom.destroy();
  });

  it.each([
    "after-sync",
    "before-hello",
    "before-sync",
    "reconnect-sync",
    "after-send-before-ack",
  ] as const)(
    "waits for the storage ACK on a hydrated update arriving %s",
    async (order) => {
      let releaseRead!: () => void;
      const readReady = new Promise<void>((resolve) => {
        releaseRead = resolve;
      });
      const mem = createMemoryDocStorage({ delayRead: () => readReady });
      const seed = new Y.Doc();
      seed.getText("t").insert(0, "Offline draft");
      await mem.storage.replaceWithSnapshot(
        offlineDocKey("u_alice", "art_ack"),
        Y.encodeStateAsUpdate(seed),
      );
      let provider!: FakeProvider;
      const room = createDocRoom(
        (ydoc) => {
          provider = new FakeProvider(ydoc);
          return provider;
        },
        {
          offlinePersistence: {
            userId: "u_alice",
            artifactId: "art_ack",
            storage: mem.storage,
          },
        },
      );
      const hello = JSON.stringify({
        type: "hello",
        role: "edit",
        updateAcks: true,
      });
      if (
        order === "after-sync" ||
        order === "reconnect-sync" ||
        order === "after-send-before-ack"
      ) {
        provider.connect(false);
        provider.frame(hello);
        provider.completeSync();
        if (order === "reconnect-sync") provider.disconnect();
      }
      releaseRead();
      await vi.advanceTimersByTimeAsync(0);
      expect(room.ydoc.getText("t").toString()).toBe("Offline draft");
      if (order === "after-send-before-ack") {
        expect(provider.sentUpdates).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(UPDATE_BATCH_MS + 100);
        expect(room.getSnapshot().status).toBe("saving");
        provider.disconnect();
        provider.autoHello = { role: "edit", updateAcks: true };
        provider.connect();
      } else if (order === "reconnect-sync") {
        provider.connect();
      } else if (order !== "after-sync") {
        provider.connect(false);
        if (order === "before-hello") {
          provider.completeSync();
          expect(provider.sentUpdates).toHaveLength(0);
          expect(room.getSnapshot().status).toBe("saving");
        }
        provider.frame(hello);
        if (order === "before-sync") provider.completeSync();
      }
      expect(provider.sentUpdates).toHaveLength(
        order === "after-send-before-ack" ? 2 : 1,
      );
      await vi.advanceTimersByTimeAsync(UPDATE_BATCH_MS + 100);
      expect(room.getSnapshot().status).toBe("saving");
      provider.frame('{"type":"update_ack"}');
      expect(room.getSnapshot().status).toBe("saved");
      room.destroy();
      seed.destroy();
    },
  );

  it("does not treat an earlier local update ACK as the cached replay ACK", async () => {
    let releaseRead!: () => void;
    const readReady = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    const mem = createMemoryDocStorage({ delayRead: () => readReady });
    const seed = new Y.Doc();
    seed.getText("t").insert(0, "Cached draft");
    await mem.storage.replaceWithSnapshot(
      offlineDocKey("u_alice", "art_ordered_ack"),
      Y.encodeStateAsUpdate(seed),
    );
    let provider!: FakeProvider;
    const room = createDocRoom(
      (ydoc) => {
        provider = new FakeProvider(ydoc);
        provider.autoHello = { role: "edit", updateAcks: true };
        return provider;
      },
      {
        offlinePersistence: {
          userId: "u_alice",
          artifactId: "art_ordered_ack",
          storage: mem.storage,
        },
      },
    );
    provider.connect();
    room.ydoc.getText("local").insert(0, "New edit");
    await vi.advanceTimersByTimeAsync(UPDATE_BATCH_MS + 100);
    releaseRead();
    await vi.advanceTimersByTimeAsync(UPDATE_BATCH_MS + 100);
    expect(provider.sentUpdates).toHaveLength(2);
    provider.frame('{"type":"update_ack"}');
    expect(room.getSnapshot().status).toBe("saving");
    provider.frame('{"type":"update_ack"}');
    expect(room.getSnapshot().status).toBe("saved");
    room.destroy();
    seed.destroy();
  });

  it("purges cached doc on 4403 access_removed, 4404 not_found, doc_too_large resync, and saved sign-out (preserves unsent sign-out)", async () => {
    const seedAndOpen = async (
      artifactId: string,
      checkAuth?: () => Promise<boolean>,
    ) => {
      const mem = createMemoryDocStorage();
      const seed = new Y.Doc();
      seed.getText("t").insert(0, "Sensitive content");
      await mem.storage.replaceWithSnapshot(
        offlineDocKey("u_alice", artifactId),
        Y.encodeStateAsUpdate(seed),
      );
      let provider!: FakeProvider;
      const room = createDocRoom(
        (ydoc) => {
          provider = new FakeProvider(ydoc);
          provider.autoHello = {};
          return provider;
        },
        {
          checkAuth,
          offlinePersistence: {
            userId: "u_alice",
            artifactId,
            storage: mem.storage,
          },
        },
      );
      await Promise.resolve();
      await Promise.resolve();
      return { mem, provider, room };
    };

    // 1. 4403 access_removed (unwelcomed close) purges cache.
    const r4403 = await seedAndOpen("art_4403");
    r4403.provider.autoHello = null;
    r4403.provider.connect(false);
    r4403.provider.close(4403);
    await Promise.resolve();
    expect(r4403.mem.updates.has(offlineDocKey("u_alice", "art_4403"))).toBe(
      false,
    );
    r4403.room.destroy();

    // 2. 4404 not_found purges cache.
    const r4404 = await seedAndOpen("art_4404");
    r4404.provider.connect();
    r4404.provider.close(4404);
    await Promise.resolve();
    expect(r4404.mem.updates.has(offlineDocKey("u_alice", "art_4404"))).toBe(
      false,
    );
    r4404.room.destroy();

    // 3. doc_too_large error frame purges cache before resync.
    const rBig = await seedAndOpen("art_big");
    rBig.provider.connect();
    rBig.provider.frame(
      JSON.stringify({ type: "error", code: DOC_TOO_LARGE_CODE }),
    );
    await Promise.resolve();
    expect(rBig.mem.updates.has(offlineDocKey("u_alice", "art_big"))).toBe(
      false,
    );
    rBig.room.destroy();

    // 4. signed_out with endSaved === true purges cache.
    const rSavedOut = await seedAndOpen("art_out_saved", async () => false);
    rSavedOut.provider.connect();
    rSavedOut.provider.close(4401);
    rSavedOut.provider.autoHello = null;
    rSavedOut.provider.connect(false);
    rSavedOut.provider.close(1006);
    await Promise.resolve();
    await Promise.resolve();
    expect(rSavedOut.room.getSnapshot().ended).toBe("signed_out");
    expect(rSavedOut.room.getSnapshot().endSaved).toBe(true);
    expect(
      rSavedOut.mem.updates.has(offlineDocKey("u_alice", "art_out_saved")),
    ).toBe(false);
    rSavedOut.room.destroy();

    // 5. signed_out with endSaved === false preserves cache so unsent edits survive.
    const rUnsentOut = await seedAndOpen("art_out_unsent", async () => false);
    rUnsentOut.provider.connect();
    rUnsentOut.provider.close(4401);
    rUnsentOut.room.ydoc.getText("t").insert(0, "Unsent! ");
    await vi.advanceTimersByTimeAsync(PERSIST_DEBOUNCE_MS);
    rUnsentOut.provider.autoHello = null;
    rUnsentOut.provider.connect(false);
    rUnsentOut.provider.close(1006);
    await Promise.resolve();
    await Promise.resolve();
    expect(rUnsentOut.room.getSnapshot().ended).toBe("signed_out");
    expect(rUnsentOut.room.getSnapshot().endSaved).toBe(false);
    expect(
      rUnsentOut.mem.updates.has(offlineDocKey("u_alice", "art_out_unsent")),
    ).toBe(true);
    rUnsentOut.room.destroy();
  });

  it("gates useDocRoom offline persistence behind desktop.local_sync flag without reconnecting WebSocket when /me loads", async () => {
    const openSpy = vi.fn();
    const fakeIdb = createFakeIdbFactory();
    const wrappedIdb = {
      ...fakeIdb,
      open: (...args: Parameters<IDBFactory["open"]>) => {
        openSpy();
        return fakeIdb.open(...args);
      },
    } as unknown as IDBFactory;
    vi.stubGlobal("indexedDB", wrappedIdb);

    // 1. Flag OFF -> ZERO indexedDB opens!
    const qcOff = new QueryClient();
    qcOff.setQueryData(qk.me, {
      user: {
        id: "u_alice",
        email: "a@example.com",
        name: "Alice",
        role: "member",
      },
      flags: { [OFFLINE_LOCAL_SYNC_FLAG]: false },
    });
    const wrapperOff = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client: qcOff }, children);
    let providerOff!: FakeProvider;
    const offHook = renderHook(
      () =>
        useDocRoom("art_flag_off", (_id, ydoc) => {
          providerOff = new FakeProvider(ydoc);
          return providerOff;
        }),
      { wrapper: wrapperOff },
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(openSpy).not.toHaveBeenCalled();
    offHook.unmount();

    // 2. Flag ON arriving AFTER mount -> attaches offline persistence WITHOUT recreating WebSocket!
    const qcOn = new QueryClient();
    const wrapperOn = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client: qcOn }, children);
    let makeCount = 0;
    const onHook = renderHook(
      () =>
        useDocRoom("art_flag_on", (_id, ydoc) => {
          makeCount += 1;
          return new FakeProvider(ydoc);
        }),
      { wrapper: wrapperOn },
    );
    expect(makeCount).toBe(1);
    expect(openSpy).not.toHaveBeenCalled();

    await act(async () => {
      qcOn.setQueryData(qk.me, {
        user: {
          id: "u_alice",
          email: "a@example.com",
          name: "Alice",
          role: "member",
        },
        flags: { [OFFLINE_LOCAL_SYNC_FLAG]: true },
      });
      await vi.advanceTimersByTimeAsync(0);
      await Promise.resolve();
    });
    expect(makeCount).toBe(1);
    expect(openSpy).toHaveBeenCalledTimes(1);
    onHook.unmount();
  });

  it("B2: tracks hydrated edits as unsent across handshake races and preserves cache on session expiry before sync", async () => {
    // B2(a): Hydration arrives AFTER connect + hello (edit) + step 1, BEFORE synced === true.
    const handshakeServer = new Y.Doc();
    handshakeServer.getText("t").insert(0, "Base ");
    const cachedDoc = new Y.Doc();
    Y.applyUpdate(cachedDoc, Y.encodeStateAsUpdate(handshakeServer));
    cachedDoc.getText("t").insert(5, "HandshakeOffline");

    const waiters: Array<() => void> = [];
    const delayed = createMemoryDocStorage({
      delayRead: () =>
        new Promise<void>((resolve) => {
          waiters.push(resolve);
        }),
    });
    await delayed.storage.replaceWithSnapshot(
      offlineDocKey("u_alice", "art_handshake"),
      Y.encodeStateAsUpdate(cachedDoc),
    );

    let provider!: FakeProvider;
    const room = createDocRoom(
      (ydoc) => {
        provider = new FakeProvider(ydoc);
        provider.autoHello = { role: "edit" };
        provider.server = handshakeServer;
        return provider;
      },
      {
        offlinePersistence: {
          userId: "u_alice",
          artifactId: "art_handshake",
          storage: delayed.storage,
        },
      },
    );

    // Connect with sync=false (hello received, step 1 exchanged, NOT yet synced).
    provider.connect(false);
    Y.applyUpdate(room.ydoc, Y.encodeStateAsUpdate(handshakeServer), provider);
    expect(room.getSnapshot().synced).toBe(false);

    // Hydration lands while connected but before synced === true.
    waiters.shift()?.();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(room.getSnapshot().status).toBe("saving");
    expect(handshakeServer.getText("t").toString()).toBe(
      "Base HandshakeOffline",
    );

    provider.completeSync();
    expect(room.getSnapshot().status).toBe("saved");
    room.destroy();

    // B2(b): Reopen offline (hydrates unsent edit), then session expires BEFORE sync -> endSaved === false & cache PRESERVED.
    const memExpire = createMemoryDocStorage();
    await memExpire.storage.replaceWithSnapshot(
      offlineDocKey("u_alice", "art_expire_unsent"),
      Y.encodeStateAsUpdate(cachedDoc),
    );
    let expireProvider!: FakeProvider;
    const expireRoom = createDocRoom(
      (ydoc) => {
        expireProvider = new FakeProvider(ydoc);
        expireProvider.autoHello = null;
        return expireProvider;
      },
      {
        checkAuth: async () => false,
        offlinePersistence: {
          userId: "u_alice",
          artifactId: "art_expire_unsent",
          storage: memExpire.storage,
        },
      },
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(expireRoom.ydoc.getText("t").toString()).toBe(
      "Base HandshakeOffline",
    );
    expireProvider.connect(false);
    expireProvider.close(4401);
    expireProvider.connect(false);
    expireProvider.close(1006);
    await Promise.resolve();
    await Promise.resolve();
    expect(expireRoom.getSnapshot().ended).toBe("signed_out");
    expect(expireRoom.getSnapshot().endSaved).toBe(false);
    expect(
      memExpire.updates.has(offlineDocKey("u_alice", "art_expire_unsent")),
    ).toBe(true);
    expireRoom.destroy();
  });

  it("B3: purges cached doc on bad_frame (two 1007 closes) and preserves cache on save_failed", async () => {
    const seedRoom = async (
      artifactId: string,
      checkAuth?: () => Promise<boolean>,
    ) => {
      const mem = createMemoryDocStorage();
      const seed = new Y.Doc();
      seed.getText("t").insert(0, "Poisoned offline edit");
      await mem.storage.replaceWithSnapshot(
        offlineDocKey("u_alice", artifactId),
        Y.encodeStateAsUpdate(seed),
      );
      let provider!: FakeProvider;
      const room = createDocRoom(
        (ydoc) => {
          provider = new FakeProvider(ydoc);
          provider.autoHello = { role: "edit" };
          return provider;
        },
        {
          checkAuth,
          offlinePersistence: {
            userId: "u_alice",
            artifactId,
            storage: mem.storage,
          },
        },
      );
      await Promise.resolve();
      await Promise.resolve();
      return { mem, provider, room };
    };

    // 1. Two 1007 closes -> bad_frame -> cache purged.
    const rBad = await seedRoom("art_bad_frame");
    rBad.provider.connect();
    rBad.provider.close(1007);
    await vi.advanceTimersByTimeAsync(BAD_FRAME_RETRY_MS);
    rBad.provider.close(1007);
    await Promise.resolve();
    expect(rBad.room.getSnapshot().ended).toBe("bad_frame");
    expect(
      rBad.mem.updates.has(offlineDocKey("u_alice", "art_bad_frame")),
    ).toBe(false);
    rBad.room.destroy();

    // 2. Role dropped to read while signed in with unsent edit -> save_failed -> cache PRESERVED.
    const rSaveFail = await seedRoom("art_save_fail", async () => true);
    rSaveFail.provider.connect();
    rSaveFail.provider.disconnect();
    rSaveFail.room.ydoc.getText("t").insert(0, "Rejected ");
    await vi.advanceTimersByTimeAsync(UPDATE_BATCH_MS + PERSIST_DEBOUNCE_MS);
    rSaveFail.provider.autoHello = { role: "read" };
    rSaveFail.provider.connect();
    await Promise.resolve();
    await Promise.resolve();
    expect(rSaveFail.room.getSnapshot().ended).toBe("save_failed");
    expect(
      rSaveFail.mem.updates.has(offlineDocKey("u_alice", "art_save_fail")),
    ).toBe(true);
    rSaveFail.room.destroy();

    // 3. Network drop (1006) during sign-in resume with unsent offline edit -> save_failed -> cache PRESERVED.
    let signedInNow = false;
    const rResumeDrop = await seedRoom(
      "art_resume_drop",
      async () => signedInNow,
    );
    rResumeDrop.provider.autoHello = null;
    rResumeDrop.provider.connect(false);
    rResumeDrop.provider.close(4401);
    rResumeDrop.provider.connect(false);
    rResumeDrop.provider.close(1006);
    await Promise.resolve();
    await Promise.resolve();
    expect(rResumeDrop.room.getSnapshot().ended).toBe("signed_out");
    expect(rResumeDrop.room.getSnapshot().endSaved).toBe(false);
    // User signs back in and resumes, but a 1006 network drop hits before hello.
    signedInNow = true;
    rResumeDrop.room.reconnect();
    rResumeDrop.provider.connect(false);
    rResumeDrop.provider.close(1006);
    await Promise.resolve();
    await Promise.resolve();
    expect(rResumeDrop.room.getSnapshot().ended).toBe("save_failed");
    expect(
      rResumeDrop.mem.updates.has(offlineDocKey("u_alice", "art_resume_drop")),
    ).toBe(true);
    rResumeDrop.room.destroy();
  });

  it("S1: sign-out never calls idb.open, never blocks redirect on hanging IDB, and deleteDatabase clears prior cache", async () => {
    const openSpy = vi.fn();
    const deleteSpy = vi.fn();
    const hangingIdb = createFakeIdbFactory({ hangDeleteDatabase: true });
    const wrappedIdb = {
      ...hangingIdb,
      open: (...args: Parameters<IDBFactory["open"]>) => {
        openSpy();
        return hangingIdb.open(...args);
      },
      deleteDatabase: (...args: Parameters<IDBFactory["deleteDatabase"]>) => {
        deleteSpy(...args);
        return hangingIdb.deleteDatabase(...args);
      },
    } as unknown as IDBFactory;
    vi.stubGlobal("indexedDB", wrappedIdb);
    vi.spyOn(api, "send").mockResolvedValue(undefined as never);

    const redirectSpy = vi.fn();
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(RedirectProvider, { value: redirectSpy }, children);
    const { result, unmount } = renderHook(() => useSignOut(), { wrapper });

    await act(async () => {
      await result.current();
    });

    expect(openSpy).not.toHaveBeenCalled();
    expect(deleteSpy).toHaveBeenCalledTimes(1);
    expect(redirectSpy).toHaveBeenCalledWith("/sign-in");
    unmount();

    // Clearing a populated DB via clearAllOfflineDocCaches removes rows without calling idb.open().
    const popIdb = createFakeIdbFactory();
    const storage = createIndexedDbDocStorage(popIdb);
    const seed = new Y.Doc();
    seed.getText("t").insert(0, "Clear me");
    await storage.appendUpdate("u1:doc", Y.encodeStateAsUpdate(seed));
    expect(await storage.readUpdates("u1:doc")).toHaveLength(1);

    const clearOpenSpy = vi.fn();
    const clearWrapped = {
      ...popIdb,
      open: (...args: Parameters<IDBFactory["open"]>) => {
        clearOpenSpy();
        return popIdb.open(...args);
      },
    } as unknown as IDBFactory;
    await clearAllOfflineDocCaches(clearWrapped);
    expect(clearOpenSpy).not.toHaveBeenCalled();
    expect(
      (popIdb as unknown as { __db: { close: ReturnType<typeof vi.fn> } }).__db
        .close,
    ).toHaveBeenCalled();
    expect(await storage.readUpdates("u1:doc")).toEqual([]);
  });

  it("S2 + S3: compaction merges other tabs' offline rows, overflow compacts in-place, and over-cap preserves existing rows + signals onCapExceeded", async () => {
    const fakeIdb = createFakeIdbFactory();
    const sharedStorage = createIndexedDbDocStorage(fakeIdb, {
      maxDocBytes: 4096,
      maxDocs: 10,
    });
    const docKey = offlineDocKey("u_alice", "art_multitab");

    // S2: Tab A and Tab B edit the same doc offline; Tab A compacts -> MUST preserve Tab B's row.
    const tabA = new Y.Doc();
    const tabB = new Y.Doc();
    const handleA = attachOfflineDocPersistence(tabA, {
      userId: "u_alice",
      artifactId: "art_multitab",
      storage: sharedStorage,
      compactThreshold: 2,
    });
    await handleA.ready;

    tabA.getText("a").insert(0, "FromTabA-1 ");
    await vi.advanceTimersByTimeAsync(PERSIST_DEBOUNCE_MS);

    // Tab B appends directly to the same IndexedDB key while Tab A doesn't have Tab B's update in memory.
    tabB.getText("b").insert(0, "FromTabB-Offline");
    await sharedStorage.appendUpdate(docKey, Y.encodeStateAsUpdate(tabB));

    // Tab A writes again and triggers compaction (>= compactThreshold).
    tabA.getText("a").insert(11, "FromTabA-2");
    await vi.advanceTimersByTimeAsync(PERSIST_DEBOUNCE_MS);
    await handleA.flush();
    handleA.destroy();
    tabA.destroy();
    tabB.destroy();

    const reopened = new Y.Doc();
    const reopenHandle = attachOfflineDocPersistence(reopened, {
      userId: "u_alice",
      artifactId: "art_multitab",
      storage: sharedStorage,
    });
    await reopenHandle.ready;
    expect(reopened.getText("a").toString()).toBe("FromTabA-1 FromTabA-2");
    expect(reopened.getText("b").toString()).toBe("FromTabB-Offline");
    reopenHandle.destroy();
    reopened.destroy();

    // S3(a): Repeated overwrites whose cumulative raw bytes (~340B) exceed maxDocBytes (180B)
    // compact in-place instead of freezing at <50 rows.
    const capIdb = createFakeIdbFactory();
    const tightStorage = createIndexedDbDocStorage(capIdb, {
      maxDocBytes: 180,
      maxDocs: 10,
    });
    const editDoc = new Y.Doc();
    const tightHandle = attachOfflineDocPersistence(editDoc, {
      userId: "u_alice",
      artifactId: "art_tight",
      storage: tightStorage,
      compactThreshold: 50,
    });
    await tightHandle.ready;
    for (let i = 0; i < 12; i += 1) {
      const txt = editDoc.getText("t");
      editDoc.transact(() => {
        if (txt.length > 0) txt.delete(0, txt.length);
        txt.insert(0, `v${i}`);
      });
      await vi.advanceTimersByTimeAsync(PERSIST_DEBOUNCE_MS);
    }
    await tightHandle.flush();
    tightHandle.destroy();
    editDoc.destroy();

    const checkTight = new Y.Doc();
    const checkHandle = attachOfflineDocPersistence(checkTight, {
      userId: "u_alice",
      artifactId: "art_tight",
      storage: tightStorage,
    });
    await checkHandle.ready;
    expect(checkTight.getText("t").toString()).toBe("v11");
    checkHandle.destroy();
    checkTight.destroy();

    // S3(b): When merged state genuinely exceeds maxDocBytes, existing unsent rows are PRESERVED and onCapExceeded fires.
    const tinyIdb = createFakeIdbFactory();
    const tinyStorage = createIndexedDbDocStorage(tinyIdb, {
      maxDocBytes: 40,
      maxDocs: 10,
    });
    const capExceeded = vi.fn();
    const tinyDoc = new Y.Doc();
    const tinyHandle = attachOfflineDocPersistence(tinyDoc, {
      userId: "u_alice",
      artifactId: "art_overcap",
      storage: tinyStorage,
      compactThreshold: 50,
      onCapExceeded: capExceeded,
    });
    await tinyHandle.ready;
    tinyDoc.getText("t").insert(0, "KeepMe");
    await vi.advanceTimersByTimeAsync(PERSIST_DEBOUNCE_MS);
    await tinyHandle.flush();

    // Huge edit exceeding 40 bytes -> onCapExceeded fires, and "KeepMe" is NOT deleted!
    tinyDoc.getText("t").insert(6, "X".repeat(80));
    await vi.advanceTimersByTimeAsync(PERSIST_DEBOUNCE_MS);
    await tinyHandle.flush();
    expect(capExceeded).toHaveBeenCalled();

    // replaceWithSnapshot over cap also preserves existing rows instead of deleting them!
    const replaced = await tinyStorage.replaceWithSnapshot(
      offlineDocKey("u_alice", "art_overcap"),
      Y.encodeStateAsUpdate(tinyDoc),
    );
    expect(replaced).toBe(false);
    tinyHandle.destroy();
    tinyDoc.destroy();

    const verifyKept = new Y.Doc();
    const verifyHandle = attachOfflineDocPersistence(verifyKept, {
      userId: "u_alice",
      artifactId: "art_overcap",
      storage: tinyStorage,
    });
    await verifyHandle.ready;
    expect(verifyKept.getText("t").toString()).toBe("KeepMe");
    verifyHandle.destroy();
    verifyKept.destroy();
  });

  it("S4: switching authenticated viewerId in-SPA recreates the room and refuses cross-user re-attach", async () => {
    const fakeIdb = createFakeIdbFactory();
    vi.stubGlobal("indexedDB", fakeIdb);

    const qc = new QueryClient();
    qc.setQueryData(qk.me, {
      user: {
        id: "u_alice",
        email: "a@example.com",
        name: "Alice",
        role: "member",
      },
      flags: { [OFFLINE_LOCAL_SYNC_FLAG]: true },
    });
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client: qc }, children);

    const providers: FakeProvider[] = [];
    const { result, unmount } = renderHook(
      () =>
        useDocRoom("art_switch_user", (_id, ydoc) => {
          const p = new FakeProvider(ydoc);
          providers.push(p);
          return p;
        }),
      { wrapper },
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(providers).toHaveLength(1);
    result.current.room?.ydoc.getText("t").insert(0, "AliceSecret");

    // In-SPA user switch Alice -> Bob MUST recreate the room (new Y.Doc & WebSocket).
    await act(async () => {
      qc.setQueryData(qk.me, {
        user: {
          id: "u_bob",
          email: "b@example.com",
          name: "Bob",
          role: "member",
        },
        flags: { [OFFLINE_LOCAL_SYNC_FLAG]: true },
      });
      await vi.advanceTimersByTimeAsync(0);
      await Promise.resolve();
    });
    expect(providers).toHaveLength(2);
    expect(providers[0]?.destroyed).toBe(true);
    expect(result.current.room?.ydoc.getText("t").toString()).toBe("");
    unmount();

    // Direct createDocRoom defense-in-depth: refuses re-attach for a different userId.
    const mem = createMemoryDocStorage();
    const directRoom = createDocRoom((ydoc) => new FakeProvider(ydoc), {
      offlinePersistence: {
        userId: "u_alice",
        artifactId: "art_direct",
        storage: mem.storage,
      },
    });
    await Promise.resolve();
    directRoom.ydoc.getText("t").insert(0, "AliceOnly");
    directRoom.attachOfflinePersistence({
      userId: "u_bob",
      artifactId: "art_direct",
      storage: mem.storage,
    });
    await vi.advanceTimersByTimeAsync(PERSIST_DEBOUNCE_MS);
    expect(mem.updates.has(offlineDocKey("u_bob", "art_direct"))).toBe(false);
    directRoom.destroy();
  });

  it("S5: swallows tx.onabort without unhandledRejection on QuotaExceededError and purges corrupt rows on hydration", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const quotaIdb = createFakeIdbFactory({
        failAddWith: new Error("QuotaExceededError"),
      });
      const quotaStorage = createIndexedDbDocStorage(quotaIdb);
      const doc = new Y.Doc();
      doc.getText("t").insert(0, "Overflow quota");
      const count = await quotaStorage.appendUpdate(
        "u_alice:art_quota",
        Y.encodeStateAsUpdate(doc),
      );
      expect(count).toBe(0);
      await Promise.resolve();
      await Promise.resolve();
      expect(unhandled).toEqual([]);
      doc.destroy();
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }

    // Corrupt row in storage is purged on hydration without poisoning future writes.
    const corruptIdb = createFakeIdbFactory();
    const corruptStorage = createIndexedDbDocStorage(corruptIdb);
    const key = offlineDocKey("u_alice", "art_corrupt");
    await corruptStorage.appendUpdate(
      key,
      new Uint8Array([0xff, 0xff, 0xff, 0xff]),
    );
    expect(await corruptStorage.readUpdates(key)).toHaveLength(1);

    const doc = new Y.Doc();
    const handle = attachOfflineDocPersistence(doc, {
      userId: "u_alice",
      artifactId: "art_corrupt",
      storage: corruptStorage,
    });
    await handle.ready;
    await handle.flush();
    expect(doc.getText("t").toString()).toBe("");
    expect(await corruptStorage.readUpdates(key)).toEqual([]);

    // Subsequent valid edits still persist cleanly after the corrupt row was purged.
    doc.getText("t").insert(0, "FreshValid");
    await vi.advanceTimersByTimeAsync(PERSIST_DEBOUNCE_MS);
    await handle.flush();
    handle.destroy();
    doc.destroy();

    const verifyDoc = new Y.Doc();
    const verifyHandle = attachOfflineDocPersistence(verifyDoc, {
      userId: "u_alice",
      artifactId: "art_corrupt",
      storage: corruptStorage,
    });
    await verifyHandle.ready;
    expect(verifyDoc.getText("t").toString()).toBe("FreshValid");
    verifyHandle.destroy();
    verifyDoc.destroy();

    // Mixed valid + corrupt sibling rows: valid sibling is recovered and corrupt row is repaired away.
    const mixedKey = offlineDocKey("u_alice", "art_mixed_corrupt");
    const validSibling = new Y.Doc();
    validSibling.getText("t").insert(0, "ValidSibling");
    await corruptStorage.appendUpdate(
      mixedKey,
      Y.encodeStateAsUpdate(validSibling),
    );
    await corruptStorage.appendUpdate(
      mixedKey,
      new Uint8Array([0xff, 0xff, 0xff, 0xff]),
    );
    validSibling.destroy();

    const mixedDoc = new Y.Doc();
    const mixedHandle = attachOfflineDocPersistence(mixedDoc, {
      userId: "u_alice",
      artifactId: "art_mixed_corrupt",
      storage: corruptStorage,
    });
    await mixedHandle.ready;
    await mixedHandle.flush();
    expect(mixedDoc.getText("t").toString()).toBe("ValidSibling");
    expect(await corruptStorage.readUpdates(mixedKey)).toHaveLength(1);
    mixedHandle.destroy();
    mixedDoc.destroy();
  });

  it("strips already-held server structs using SYNC_STEP1 state vector on cached hydration (#6089)", async () => {
    const serverDoc = new Y.Doc();
    serverDoc.clientID = 424242; // simulates server's clientID (seed / edit_doc)
    serverDoc.getText("t").insert(0, "Server prose from edit_doc.");

    const syncStep1Frame = (doc: Y.Doc): Uint8Array => {
      const enc = encoding.createEncoder();
      encoding.writeVarUint(enc, 0); // MSG_SYNC
      encoding.writeVarUint(enc, 0); // SYNC_STEP1
      encoding.writeVarUint8Array(enc, Y.encodeStateVector(doc));
      return encoding.toUint8Array(enc);
    };

    // Case 1: Cache holds ONLY server's already-stored state -> sends ZERO updates!
    const memOnlyServer = createMemoryDocStorage();
    await memOnlyServer.storage.replaceWithSnapshot(
      offlineDocKey("u_alice", "art_server_only"),
      Y.encodeStateAsUpdate(serverDoc),
    );
    let p1!: FakeProvider;
    const room1 = createDocRoom(
      (ydoc) => {
        p1 = new FakeProvider(ydoc);
        return p1;
      },
      {
        offlinePersistence: {
          userId: "u_alice",
          artifactId: "art_server_only",
          storage: memOnlyServer.storage,
        },
      },
    );
    // Hydration completes BEFORE socket connects (normal page reload).
    await Promise.resolve();
    await Promise.resolve();

    p1.connect(false);
    p1.frame(JSON.stringify({ type: "hello", role: "edit", updateAcks: true }));
    // Must NOT blast pendingHydratedDiff on hello before SYNC_STEP1 + sync!
    expect(p1.sentUpdates).toHaveLength(0);

    // Server sends SYNC_STEP1(serverSV), then completes sync.
    p1.ws?.onmessage?.({ data: syncStep1Frame(serverDoc) });
    p1.completeSync();
    expect(p1.sentUpdates).toHaveLength(0);
    expect(room1.getSnapshot().status).toBe("saved");
    room1.destroy();

    // Case 2: Cache holds server's state PLUS Alice's offline edit -> sends ONLY Alice's clientID!
    const cachedMixed = new Y.Doc();
    cachedMixed.clientID = 777777; // Alice's previous offline tab
    Y.applyUpdate(cachedMixed, Y.encodeStateAsUpdate(serverDoc));
    cachedMixed.getText("t").insert(27, " Offline addition.");
    const memMixed = createMemoryDocStorage();
    await memMixed.storage.replaceWithSnapshot(
      offlineDocKey("u_alice", "art_server_plus_offline"),
      Y.encodeStateAsUpdate(cachedMixed),
    );
    cachedMixed.destroy();

    let p2!: FakeProvider;
    const room2 = createDocRoom(
      (ydoc) => {
        p2 = new FakeProvider(ydoc);
        return p2;
      },
      {
        offlinePersistence: {
          userId: "u_alice",
          artifactId: "art_server_plus_offline",
          storage: memMixed.storage,
        },
      },
    );
    await Promise.resolve();
    await Promise.resolve();

    p2.connect(false);
    p2.frame(JSON.stringify({ type: "hello", role: "edit", updateAcks: true }));
    expect(p2.sentUpdates).toHaveLength(0);
    p2.ws?.onmessage?.({ data: syncStep1Frame(serverDoc) });
    p2.completeSync();

    expect(p2.sentUpdates).toHaveLength(1);
    const decoded = Y.decodeUpdate(p2.sentUpdates[0] as Uint8Array);
    const clients = new Set(decoded.structs.map((s) => s.id.client));
    expect(clients.has(424242)).toBe(false);
    expect(clients.has(777777)).toBe(true);
    p2.frame('{"type":"update_ack"}');
    expect(room2.getSnapshot().status).toBe("saved");
    room2.destroy();
    serverDoc.destroy();
  });

  it.each([true, false])(
    "preserves dirty offline edits and unload guard across 2x 1007 bad_frame and Try again retry (updateAcks=%s)",
    async (withAcks) => {
      const mem = createMemoryDocStorage();
      const seed = new Y.Doc();
      seed.getText("t").insert(0, "Unacked offline work");
      await mem.storage.replaceWithSnapshot(
        offlineDocKey("u_alice", `art_retry_${withAcks}`),
        Y.encodeStateAsUpdate(seed),
      );
      seed.destroy();

      const onResync = vi.fn();
      const freshServer = new Y.Doc();
      let provider!: FakeProvider;
      const room = createDocRoom(
        (ydoc) => {
          provider = new FakeProvider(ydoc);
          provider.autoHello = withAcks
            ? { role: "edit", updateAcks: true }
            : { role: "edit" };
          return provider;
        },
        {
          onResync,
          offlinePersistence: {
            userId: "u_alice",
            artifactId: `art_retry_${withAcks}`,
            storage: mem.storage,
          },
        },
      );
      await Promise.resolve();
      await Promise.resolve();

      provider.connect();
      if (withAcks) {
        provider.frame(JSON.stringify({ type: "error", code: "bad_update" }));
      }
      provider.close(1007);
      // Unload guard MUST stay active after the first rejection and across reconnect.
      expect(room.getSnapshot().pendingWrites).toBe(true);
      await vi.advanceTimersByTimeAsync(BAD_FRAME_RETRY_MS);
      expect(room.getSnapshot().pendingWrites).toBe(true);

      if (withAcks) {
        provider.frame(JSON.stringify({ type: "error", code: "bad_update" }));
      }
      provider.close(1007);
      await Promise.resolve();

      const snap = room.getSnapshot();
      expect(snap.ended).toBe("bad_frame");
      expect(snap.endSaved).toBe(false);
      expect(holdsUnsaved(snap)).toBe(true);
      expect(roomNotice(snap)).toEqual({
        text: BAD_FRAME,
        retry: BAD_FRAME_RETRY,
        tone: "warning",
      });
      // Offline text is still in the in-memory Y.Doc even though IDB was purged.
      expect(room.ydoc.getText("t").toString()).toBe("Unacked offline work");

      // Clicking Try again MUST NOT invoke onResync (which would destroy the only Y.Doc).
      provider.server = freshServer;
      room.reconnect();
      expect(onResync).not.toHaveBeenCalled();
      expect(room.getSnapshot().ended).toBeNull();
      expect(room.ydoc.getText("t").toString()).toBe("Unacked offline work");
      expect(freshServer.getText("t").toString()).toBe("Unacked offline work");

      freshServer.destroy();
      room.destroy();
    },
  );

  it("strips historical DeleteSets client-side using initial server sync frames (#6089)", async () => {
    const serverDoc = new Y.Doc({ gc: true });
    serverDoc.clientID = 505050;
    serverDoc.getText("t").insert(0, "Hello Friday!");
    serverDoc.getText("t").delete(6, 6);
    serverDoc.getText("t").insert(6, "Monday");

    const syncFrame = (sub: number, payload: Uint8Array): Uint8Array => {
      const enc = encoding.createEncoder();
      encoding.writeVarUint(enc, 0);
      encoding.writeVarUint(enc, sub);
      encoding.writeVarUint8Array(enc, payload);
      return encoding.toUint8Array(enc);
    };

    // Pure cached snapshot with historical delete -> ZERO updates sent after sync!
    const memPure = createMemoryDocStorage();
    await memPure.storage.replaceWithSnapshot(
      offlineDocKey("u_alice", "art_hist_del"),
      Y.encodeStateAsUpdate(serverDoc),
    );
    const onResync = vi.fn();
    let pPure!: FakeProvider;
    const rPure = createDocRoom(
      (ydoc) => {
        pPure = new FakeProvider(ydoc);
        return pPure;
      },
      {
        onResync,
        offlinePersistence: {
          userId: "u_alice",
          artifactId: "art_hist_del",
          storage: memPure.storage,
        },
      },
    );
    await Promise.resolve();
    await Promise.resolve();

    pPure.connect(false);
    pPure.frame(
      JSON.stringify({ type: "hello", role: "edit", updateAcks: true }),
    );
    pPure.ws?.onmessage?.({
      data: syncFrame(0, Y.encodeStateVector(serverDoc)),
    });
    pPure.ws?.onmessage?.({
      data: syncFrame(1, Y.encodeStateAsUpdate(serverDoc)),
    });
    pPure.completeSync();
    expect(pPure.sentUpdates).toHaveLength(0);
    expect(rPure.getSnapshot().status).toBe("saved");

    // Because server frames confirmed zero dirty offline work, a later 2x 1007
    // cleanly marks endSaved=true and allows Try again to rebuild via onResync.
    pPure.close(1007);
    await vi.advanceTimersByTimeAsync(BAD_FRAME_RETRY_MS);
    pPure.close(1007);
    expect(rPure.getSnapshot().ended).toBe("bad_frame");
    expect(rPure.getSnapshot().endSaved).toBe(true);
    rPure.reconnect();
    expect(onResync).toHaveBeenCalledWith("bad_frame");

    rPure.destroy();
    serverDoc.destroy();
  });
});
