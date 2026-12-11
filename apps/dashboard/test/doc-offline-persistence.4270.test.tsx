// #4270 Slice D2b-2: Zero-dep IndexedDB offline Yjs Doc persistence behind `desktop.local_sync`.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { qk } from "../src/api/queries";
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
  createDocRoom,
  DOC_TOO_LARGE_CODE,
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
      const cur = meta.get(docKey) ?? { bytes: 0, updatedAt: 0 };
      if (cur.bytes + update.byteLength > maxDocBytes) {
        return updates.get(docKey)?.length ?? 0;
      }
      const list = updates.get(docKey) ?? [];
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
      if (snapshot.byteLength > maxDocBytes) {
        updates.delete(docKey);
        meta.delete(docKey);
        return;
      }
      updates.set(docKey, [new Uint8Array(snapshot)]);
      meta.set(docKey, { bytes: snapshot.byteLength, updatedAt: ++clock });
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
function createFakeIdbFactory(opts: { failOpenWith?: Error } = {}): IDBFactory {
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
    txHooks?: { onStart: () => void; onEnd: () => void },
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
        } catch (err) {
          req.error = err as DOMException;
          req.onerror?.(new Event("error"));
        } finally {
          txHooks?.onEnd();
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
      };
      const tx = {
        oncomplete: null as ((ev: Event) => void) | null,
        onerror: null as ((ev: Event) => void) | null,
        onabort: null as ((ev: Event) => void) | null,
        error: null,
        objectStore: (name: string) => makeStore(name, txHooks),
      };
      scheduleCompleteCheck();
      return tx as unknown as IDBTransaction;
    },
    close: vi.fn(),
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
    deleteDatabase: () =>
      makeReq(() => {
        stores.clear();
      }) as unknown as IDBOpenDBRequest,
  } as unknown as IDBFactory;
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

    // Session 2: reopen while STILL offline -> hydrates cached text without marking unsent prematurely,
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
});
