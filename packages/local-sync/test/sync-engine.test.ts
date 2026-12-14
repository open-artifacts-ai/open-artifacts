import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { buildConflictCopyName } from "../src/conflict-policy.ts";
import { openSyncStateStore, type SyncStateStore } from "../src/state-store.ts";
import {
  createFolderSyncEngine,
  type FolderSyncSnapshot,
  isOfflineSyncError,
  OfflineSyncError,
  type RemoteArtifactContent,
  type RemoteArtifactEntry,
  type RemotePublishResult,
  type RemoteSyncClient,
  syncFolderOnce,
  VersionConflictError,
} from "../src/sync-engine.ts";
import type { NativeWatcherLike } from "../src/watcher.ts";
import {
  applyMarkdownToYDoc,
  exportYDocToMarkdown,
} from "../src/yjs-doc-sync.ts";

interface StoredRemoteDoc {
  artifactId: string;
  relPath: string;
  format: RemoteArtifactEntry["format"];
  version: number;
  bytes: Uint8Array;
  yjsUpdate: Uint8Array | null;
}

function sha256(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function createMemoryRemoteClient(opts: { omitListHash?: boolean } = {}) {
  const byPath = new Map<string, StoredRemoteDoc>();
  let nextId = 1;
  let offline = false;
  let failListWithError: Error | null = null;
  let failNextPublishWithConflict = false;
  let fetchCount = 0;
  let onBeforeFetchContent:
    | ((artifactId: string) => Promise<void> | void)
    | null = null;
  const archived: string[] = [];

  const putRemote = (
    relPath: string,
    format: RemoteArtifactEntry["format"],
    bytes: Uint8Array,
    yjsUpdate: Uint8Array | null = null,
  ): StoredRemoteDoc => {
    const existing = byPath.get(relPath);
    const rec: StoredRemoteDoc = {
      artifactId: existing?.artifactId ?? `art_${nextId++}`,
      relPath,
      format,
      version: (existing?.version ?? 0) + 1,
      bytes: new Uint8Array(bytes),
      yjsUpdate: yjsUpdate ? new Uint8Array(yjsUpdate) : null,
    };
    byPath.set(relPath, rec);
    return rec;
  };

  const client: RemoteSyncClient = {
    async listRemoteFiles() {
      if (offline) throw new OfflineSyncError("Network unreachable");
      if (failListWithError) throw failListWithError;
      return [...byPath.values()].map((r) => ({
        artifactId: r.artifactId,
        relPath: r.relPath,
        format: r.format,
        owned: true,
        version: r.version,
        contentHash: opts.omitListHash ? null : sha256(r.bytes),
      }));
    },
    async fetchRemoteContent({ artifactId }) {
      fetchCount += 1;
      if (onBeforeFetchContent) await onBeforeFetchContent(artifactId);
      if (offline) throw new OfflineSyncError("Network unreachable");
      const found = [...byPath.values()].find(
        (r) => r.artifactId === artifactId,
      );
      if (!found) throw new Error(`Remote artifact not found: ${artifactId}`);
      return {
        artifactId: found.artifactId,
        version: found.version,
        contentHash: sha256(found.bytes),
        bytes: new Uint8Array(found.bytes),
        yjsUpdate: found.yjsUpdate ? new Uint8Array(found.yjsUpdate) : null,
      } satisfies RemoteArtifactContent;
    },
    async publishFile({
      relPath,
      format,
      bytes,
      yjsUpdate,
      expectedVersion,
    }): Promise<RemotePublishResult> {
      if (offline) throw new OfflineSyncError("Network unreachable");
      const existing = byPath.get(relPath);
      if (failNextPublishWithConflict && existing) {
        failNextPublishWithConflict = false;
        throw new VersionConflictError(existing.version);
      }
      if (
        existing &&
        expectedVersion !== null &&
        existing.version !== expectedVersion
      ) {
        throw new VersionConflictError(existing.version);
      }
      const saved = putRemote(relPath, format, bytes, yjsUpdate ?? null);
      return {
        artifactId: saved.artifactId,
        version: saved.version,
        contentHash: sha256(saved.bytes),
      };
    },
    async archiveRemoteFile({ artifactId }) {
      if (offline) throw new OfflineSyncError("Network unreachable");
      archived.push(artifactId);
      for (const [k, v] of byPath.entries()) {
        if (v.artifactId === artifactId) byPath.delete(k);
      }
    },
  };

  return {
    client,
    byPath,
    archived,
    putRemote,
    getFetchCount: () => fetchCount,
    setOffline: (v: boolean) => {
      offline = v;
    },
    setFailListWithError: (err: Error | null) => {
      failListWithError = err;
    },
    setOnBeforeFetchContent: (
      fn: ((artifactId: string) => Promise<void> | void) | null,
    ) => {
      onBeforeFetchContent = fn;
    },
    triggerNextConflict: () => {
      failNextPublishWithConflict = true;
    },
  };
}

describe("two-way Local Folder Sync engine (Yjs Docs + Version History)", () => {
  const dirs: string[] = [];
  const stores: SyncStateStore[] = [];

  function makeEnv() {
    const dir = mkdtempSync(join(tmpdir(), "oa-sync-"));
    const root = mkdtempSync(join(tmpdir(), "oa-sync-root-"));
    dirs.push(dir, root);
    const store = openSyncStateStore(join(dir, "sync.sqlite"));
    stores.push(store);
    const origin = "https://open-artifacts.app";
    store.addFolder({
      folderId: "fld_main",
      instanceOrigin: origin,
      remoteFolderId: "rfld_1",
      rootPath: root,
      displayName: "Work",
    });
    return { root, store, origin };
  }

  afterEach(() => {
    vi.useRealTimers();
    while (stores.length > 0) {
      stores.pop()?.close();
    }
    while (dirs.length > 0) {
      const d = dirs.pop();
      if (d) rmSync(d, { recursive: true, force: true });
    }
  });

  it("projects the retry deadline and counts only local edits, clearing offline state on pause and retry", async () => {
    vi.useFakeTimers();
    const { root, store, origin } = makeEnv();
    const remote = createMemoryRemoteClient();
    const engine = createFolderSyncEngine({
      store,
      instanceOrigin: origin,
      remote: remote.client,
      baseRetryMs: 15000,
      remotePollIntervalMs: 0,
      watchFn: () => ({ close: vi.fn(), on: vi.fn() }),
    });
    try {
      writeFileSync(join(root, "unchanged.txt"), "saved");
      await engine.startFolder("fld_main");
      remote.setOffline(true);
      writeFileSync(join(root, "queued.txt"), "one");
      writeFileSync(join(root, "queued.md"), "two");
      writeFileSync(join(root, ".env"), "not an edit");
      const snap = await engine.syncNow("fld_main");
      expect(snap).toMatchObject({
        serverUnreachable: true,
        nextRetryAt: Date.now() + 15000,
        queuedEditCount: 2,
      });
      await vi.advanceTimersByTimeAsync(15000);
      expect(engine.getSnapshot("fld_main")?.nextRetryAt).toBe(
        Date.now() + 30000,
      );
      expect(engine.pauseFolder("fld_main")).toMatchObject({
        serverUnreachable: false,
        nextRetryAt: null,
      });
      remote.setOffline(false);
      remote.setFailListWithError(new Error("token=must-never-leak"));
      const failed = await engine.resumeFolder("fld_main");
      expect(failed.status).toBe("error");
      expect(failed.serverUnreachable).toBe(false);
      expect(failed.errorMessage).not.toContain("token");
      remote.setFailListWithError(null);
      expect(await engine.syncNow("fld_main")).toMatchObject({
        status: "synced",
        nextRetryAt: null,
        queuedEditCount: 0,
        serverUnreachable: false,
      });
      expect(store.listFolderArtifacts(origin, "fld_main")).toHaveLength(3);
      expect(
        store.listFolderArtifacts("https://other.example", "fld_main"),
      ).toEqual([]);
    } finally {
      engine.stopAll();
    }
  });

  it("locates a moved folder only by the original disk identity", () => {
    const { root, store, origin } = makeEnv();
    const other = makeEnv();
    expect(store.locateFolder(origin, "fld_main", other.root)).toBe(false);
    const moved = `${root}-moved`;
    renameSync(root, moved);
    dirs.push(moved);
    expect(store.locateFolder(origin, "fld_main", moved)).toBe(true);
    expect(store.getFolder(origin, "fld_main")?.rootPath).toContain("-moved");
  });

  it("retains confirmed IDs through listing failures, offline edits and paused restarts", async () => {
    const { root, store, origin } = makeEnv();
    const remote = createMemoryRemoteClient();
    const folderId = "fld_main";
    const run = () =>
      syncFolderOnce({
        store,
        instanceOrigin: origin,
        folderId,
        remote: remote.client,
      });
    const file = join(root, "Board.md");
    writeFileSync(file, "# Initial");
    const { syncedArtifactIds } = await run();
    expect(syncedArtifactIds).toEqual(["art_1"]);
    writeFileSync(file, "# Local edit");
    writeFileSync(join(root, "Unpublished.md"), "# New");
    remote.setOffline(true);
    expect(await run()).toMatchObject({ status: "offline", syncedArtifactIds });
    remote.setOffline(false);
    remote.setFailListWithError(new Error("Sync failed"));
    expect(await run()).toMatchObject({ status: "error", syncedArtifactIds });
    store.setFolderPaused(origin, folderId, true);
    expect(await run()).toMatchObject({ status: "paused", syncedArtifactIds });
    store.detachFile(origin, folderId, "art_1");
    expect((await run()).syncedArtifactIds).toEqual([]);
  });

  it("binds a live Doc before hydration, reads unsaved edits and backs up concurrent Markdown once", async () => {
    const { root, store, origin } = makeEnv();
    const room = new Y.Doc();
    const file = join(root, "plan.md");
    const id = "live_doc";
    const version = 1;
    let creates = 0;
    let writes = 0;
    let failRead = true;
    const remote: RemoteSyncClient = {
      async listRemoteFiles() {
        return creates
          ? [
              {
                relPath: "plan.md",
                artifactId: id,
                format: "doc",
                remoteFormat: "doc",
                version,
                contentHash: null,
              },
            ]
          : [];
      },
      async fetchRemoteContent() {
        throw new Error("must not read a saved version");
      },
      async fetchLiveDoc() {
        if (failRead) throw new OfflineSyncError("Disconnected");
        const bytes = Buffer.from(exportYDocToMarkdown(room));
        return {
          artifactId: id,
          version,
          bytes,
          contentHash: sha256(bytes),
          yjsUpdate: Y.encodeStateAsUpdate(room),
        };
      },
      async publishFile({ artifactId, bytes, yjsUpdate }) {
        if (!artifactId) {
          creates++;
          applyMarkdownToYDoc(room, Buffer.from(bytes).toString());
          return {
            artifactId: id,
            version,
            liveDoc: true,
            contentHash: sha256(bytes),
          };
        }
        writes++;
        if (!yjsUpdate) throw new Error("Missing update");
        Y.applyUpdate(room, yjsUpdate);
        if (writes === 2) throw new OfflineSyncError("Lost acknowledgement");
        return {
          artifactId: id,
          version,
          contentHash: sha256(exportYDocToMarkdown(room)),
          yjsState: Y.encodeStateAsUpdate(room),
        };
      },
    };
    const sync = () =>
      syncFolderOnce({
        store,
        remote,
        instanceOrigin: origin,
        folderId: "fld_main",
      });
    const alias = "https://Open-Artifacts.APP/";
    store.setCacheSession(alias, "first");
    writeFileSync(file, "# Plan\r\n");
    const pending = await sync();
    expect(pending.status).toBe("offline");
    expect(pending.syncedArtifactIds ?? []).toEqual([]);
    expect(store.cachedDocs(origin, "first")).toEqual([]);
    failRead = false;
    expect(await sync()).toMatchObject({
      status: "synced",
      syncedArtifactIds: [id],
    });
    expect(creates).toBe(1);
    expect(readFileSync(file, "utf8")).toBe("# Plan\r\n");
    writeFileSync(file, "# Plan\n\nStart\n");
    await sync();
    expect(exportYDocToMarkdown(room)).toContain("Start");
    applyMarkdownToYDoc(room, "# Plan\n\nFrom web\n");
    await sync();
    await sync();
    expect(readFileSync(file, "utf8")).toContain("From web");
    expect(writes).toBe(1);
    const edit = "# New title\n\nFrom web\n";
    writeFileSync(file, edit);
    applyMarkdownToYDoc(room, "# Plan\n\nNew body\n");
    expect(await sync()).toMatchObject({
      status: "offline",
      syncedArtifactIds: [id],
    });
    expect(readFileSync(file, "utf8")).toBe(edit);
    expect(exportYDocToMarkdown(room)).toBe("# New title\n\nNew body\n");
    expect((await sync()).conflictCopies).toBe(1);
    expect((await sync()).conflictCopies).toBe(0);
    expect(writes).toBe(2);
    expect(creates).toBe(1);
    const conflict = readdirSync(root).find((n) => n.includes("(conflict "));
    expect(readFileSync(join(root, conflict ?? ""), "utf8")).toBe(edit);
    expect(readFileSync(file, "utf8")).toBe(exportYDocToMarkdown(room));
    expect(store.cachedDocs(alias, "first")).toEqual([
      { artifactId: id, name: "plan.md", folder: "Work" },
    ]);
    expect(store.readCachedDoc(alias, "first", id)).toBe(
      exportYDocToMarkdown(room),
    );
    expect(store.readCachedDoc(origin, "other", id)).toBeNull();
    expect(
      store.readCachedDoc("https://other.example", "first", id),
    ).toBeNull();
    store.setCacheSession(alias, null);
    expect(store.readCachedDoc(origin, "first", id)).toBeNull();
    room.destroy();
  });

  it("reports scan limits and the safety reasons before publishing anything", async () => {
    const { root, store, origin } = makeEnv();
    const remote = createMemoryRemoteClient();
    for (const [name, mb] of [
      ["raw.csv", 25],
      ["work.md", 2],
    ] as const) {
      writeFileSync(join(root, name), "");
      truncateSync(join(root, name), mb * 1024 * 1024 + 1);
    }
    writeFileSync(join(root, ".env"), "PRIVATE");
    writeFileSync(join(root, "slides.pptx"), "");
    symlinkSync(join(root, "..", "outside.txt"), join(root, "shared-link"));
    const result = await syncFolderOnce({
      store,
      remote: remote.client,
      instanceOrigin: origin,
      folderId: "fld_main",
    });
    expect(result.syncedCount).toBe(0);
    expect(remote.byPath.size).toBe(0);
    expect(
      Object.fromEntries(result.skippedFiles.map((f) => [f.relPath, f.detail])),
    ).toEqual({
      "raw.csv":
        "25.0 MB (26214401 bytes) · Exceeds 25 MB file cap (2 MB for Docs)",
      "work.md": "2.0 MB (2097153 bytes) · Exceeds 2 MB Doc cap",
      ".env": "Skipped for safety (contains secrets or system files)",
      "slides.pptx": "Unsupported format (export as PDF to sync)",
      "shared-link": "Symlink points outside synced folder",
    });
  });

  it("keeps a previously synced oversized file out of counts and never treats it as a deletion", async () => {
    const { root, store, origin } = makeEnv();
    const remote = createMemoryRemoteClient();
    const run = () =>
      syncFolderOnce({
        store,
        instanceOrigin: origin,
        folderId: "fld_main",
        remote: remote.client,
      });
    const path = join(root, "raw.csv");
    writeFileSync(path, "name,amount");
    expect((await run()).syncedCount).toBe(1);
    truncateSync(path, 26 * 1024 * 1024);
    expect(await run()).toMatchObject({
      syncedCount: 0,
      uploaded: 0,
      archivedRemote: 0,
      skippedFiles: [{ relPath: "raw.csv", reason: "oversized" }],
    });
    remote.setOffline(true);
    expect((await run()).syncedCount).toBe(0);
    expect(remote.byPath.get("raw.csv")?.version).toBe(1);
  });

  it("provisions distinct roots, including an empty one, and reuses their ids", async () => {
    const { store, origin } = makeEnv();
    const roots = ["a", "b", "empty"];
    const folders = new Map<
      string,
      ReturnType<typeof createMemoryRemoteClient>
    >();
    const lookup = (id: string | null) => {
      const folder = id && folders.get(id);
      if (!folder) throw new Error("Missing binding");
      return folder;
    };
    const client: RemoteSyncClient = {
      async createRemoteFolder({ name }) {
        const id = `server-${name}`;
        expect(folders.has(id)).toBe(false);
        folders.set(id, createMemoryRemoteClient());
        return id;
      },
      listRemoteFiles: (args) =>
        lookup(args.remoteFolderId).client.listRemoteFiles(args),
      publishFile: (args) =>
        lookup(args.remoteFolderId).client.publishFile(args),
      async fetchRemoteContent() {
        throw new Error("Unexpected cross-folder pull");
      },
    };
    for (const id of roots) {
      const root = mkdtempSync(join(tmpdir(), "oa-bound-"));
      dirs.push(root);
      if (id !== "empty") writeFileSync(join(root, `${id}.txt`), id);
      store.addFolder({
        folderId: id,
        instanceOrigin: origin,
        rootPath: root,
        displayName: id,
      });
    }
    for (const id of [...roots, ...roots]) {
      const pass = await syncFolderOnce({
        store,
        remote: client,
        instanceOrigin: origin,
        folderId: id,
      });
      expect(pass.status).toBe("synced");
      const record = store.getFolder(origin, id);
      expect(record?.remoteFolderId).toBe(`server-${id}`);
      const names = id === "empty" ? [] : [`${id}.txt`];
      expect([...lookup(`server-${id}`).byPath.keys()]).toEqual(names);
      expect(readdirSync(String(record?.rootPath))).toEqual(names);
    }
    expect(() =>
      store.addFolder({
        folderId: "dup",
        remoteFolderId: "server-a",
        instanceOrigin: origin,
        rootPath: join(tmpdir(), "oa-distinct"),
        displayName: "dup",
      }),
    ).toThrow();
  });

  it("leaves a v1 unbound mirror untouched until explicitly attached, then forgets old Library ids", async () => {
    const { root, origin } = makeEnv();
    const dbPath = join(dirs[0], "legacy.sqlite");
    const id = "legacy";
    const original = openSyncStateStore(dbPath);
    original.addFolder({
      folderId: id,
      instanceOrigin: origin,
      displayName: "Legacy",
      rootPath: root,
    });
    writeFileSync(join(root, "mine.txt"), "saved");
    original.upsertFile(origin, {
      folderId: id,
      relPath: "mine.txt",
      artifactId: "old",
      baseVersion: 1,
      baseHash: sha256("saved"),
      localHash: sha256("saved"),
      localMtimeMs: 1,
      updatedAt: 1,
      format: "text",
      yjsState: null,
      lastError: null,
      syncState: "synced",
    });
    original.close();
    const v1 = new DatabaseSync(dbPath);
    v1.exec("PRAGMA user_version=1");
    v1.close();
    const store = openSyncStateStore(dbPath);
    stores.push(store);
    const remote = createMemoryRemoteClient();
    const lists = vi.spyOn(remote.client, "listRemoteFiles");
    const engine = createFolderSyncEngine({
      store,
      instanceOrigin: origin,
      remote: remote.client,
      watchFn: () => ({ close: vi.fn(), on: vi.fn() }),
    });
    try {
      expect(await engine.startFolder(id)).toMatchObject({
        status: "paused",
        prompt: { kind: "attach" },
      });
      await engine.resumeFolder(id);
      expect(lists).not.toHaveBeenCalled();
      expect((await engine.attachFolder(id, "selected")).status).toBe("synced");
      expect(lists).toHaveBeenCalledWith(
        expect.objectContaining({ remoteFolderId: "selected" }),
      );
      expect(store.getPrompt(origin, id)).toBeUndefined();
      expect(store.getFile(origin, id, "mine.txt")?.artifactId).toBe("art_1");
      expect(readFileSync(join(root, "mine.txt"), "utf8")).toBe("saved");
    } finally {
      engine.stopAll();
    }
  });

  it("preserves identity through an offline rename and retries a failed rename without trash or publish", async () => {
    const { root, store, origin } = makeEnv();
    const remote = createMemoryRemoteClient();
    const run = () =>
      syncFolderOnce({
        store,
        instanceOrigin: origin,
        folderId: "fld_main",
        remote: remote.client,
      });
    writeFileSync(join(root, "old.txt"), "original");
    await run();
    const publish = vi.spyOn(remote.client, "publishFile");
    mkdirSync(join(root, "sub"));
    // A cross-device move creates a new inode. Match this one by digest.
    writeFileSync(join(root, "sub/new.txt"), "original");
    unlinkSync(join(root, "old.txt"));
    remote.setOffline(true);
    expect((await run()).status).toBe("offline");
    remote.setOffline(false);
    remote.client.renameRemoteFile = vi
      .fn()
      .mockRejectedValueOnce(new Error("denied"))
      .mockResolvedValue(undefined);
    expect((await run()).status).toBe("error");
    expect((await run()).status).toBe("synced");
    expect(remote.client.renameRemoteFile).toHaveBeenCalledWith(
      expect.objectContaining({ artifactId: "art_1", relPath: "sub/new.txt" }),
    );
    expect(store.getFile(origin, "fld_main", "sub/new.txt")?.artifactId).toBe(
      "art_1",
    );
    expect(store.getFile(origin, "fld_main", "old.txt")).toBeNull();
    expect(publish).not.toHaveBeenCalled();
    expect(remote.archived).toEqual([]);
  });

  it("uses disk identity to distinguish identical files moved and edited between scans", async () => {
    const { root, store, origin } = makeEnv();
    const remote = createMemoryRemoteClient();
    const run = () =>
      syncFolderOnce({
        store,
        instanceOrigin: origin,
        folderId: "fld_main",
        remote: remote.client,
      });
    for (const name of ["a.txt", "b.txt"])
      writeFileSync(join(root, name), "same");
    await run();
    remote.client.renameRemoteFile = async ({ artifactId, relPath }) => {
      const old = [...remote.byPath.values()].find(
        (v) => v.artifactId === artifactId,
      );
      if (!old) throw new Error("Missing file");
      remote.byPath.delete(old.relPath);
      remote.byPath.set(relPath, { ...old, relPath });
    };
    renameSync(join(root, "b.txt"), join(root, "c.txt"));
    renameSync(join(root, "a.txt"), join(root, "d.txt"));
    writeFileSync(join(root, "d.txt"), "edited");
    expect((await run()).status).toBe("synced");
    expect(remote.byPath.get("d.txt")).toMatchObject({
      artifactId: "art_1",
      version: 2,
    });
    expect(remote.byPath.get("c.txt")).toMatchObject({
      artifactId: "art_2",
      version: 1,
    });
    expect(remote.archived).toEqual([]);
  });

  it("trashes exactly five owned files without a prompt and restores the original nested path", async () => {
    const { root, store, origin } = makeEnv();
    const remote = createMemoryRemoteClient();
    const id = "fld_main";
    const engine = createFolderSyncEngine({
      store,
      instanceOrigin: origin,
      remote: remote.client,
      watchFn: () => ({ close: vi.fn(), on: vi.fn() }),
    });
    try {
      mkdirSync(join(root, "sub"));
      for (let i = 0; i < 5; i++)
        writeFileSync(join(root, "sub", `${String(i)}.txt`), String(i));
      await engine.startFolder(id);
      const original = remote.byPath.get("sub/0.txt");
      if (!original) throw new Error("Missing file");
      remote.client.restoreRemoteFile = async ({ artifactId }) => {
        expect(artifactId).toBe(original.artifactId);
        remote.byPath.set("0.txt", { ...original, relPath: "0.txt" });
      };
      rmSync(join(root, "sub"), { recursive: true });
      const result = await engine.syncNow(id);
      expect(result.trashedFiles).toHaveLength(5);
      expect(result.prompt).toBeUndefined();
      await engine.syncNow(id);
      await engine.undoTrash(id, original.artifactId);
      expect(readFileSync(join(root, "sub/0.txt"), "utf8")).toBe("0");
      expect(existsSync(join(root, "0.txt"))).toBe(false);
    } finally {
      engine.stopAll();
    }
  });

  it("holds the whole batch for explicit confirmation and keeps non-owners detached on future scans", async () => {
    const { root, store, origin } = makeEnv();
    const remote = createMemoryRemoteClient();
    const list = remote.client.listRemoteFiles;
    remote.client.listRemoteFiles = async (args) =>
      (await list(args)).map((e) => ({ ...e, owned: e.relPath !== "0.txt" }));
    const id = "fld_main";
    const engine = createFolderSyncEngine({
      store,
      instanceOrigin: origin,
      remote: remote.client,
      watchFn: () => ({ close: vi.fn(), on: vi.fn() }),
    });
    try {
      const paths = Array.from({ length: 6 }, (_, i) => join(root, `${i}.txt`));
      for (const path of paths) writeFileSync(path, path);
      await engine.startFolder(id);
      for (const path of paths) unlinkSync(path);
      const { prompt, status } = await engine.syncNow(id);
      expect(status).toBe("paused");
      if (prompt?.kind !== "confirm-delete")
        throw new Error("Missing confirmation");
      expect(prompt.artifactIds).toHaveLength(6);
      await engine.resumeFolder(id);
      await engine.confirmDeletes(id, ["different"]);
      expect(remote.archived).toEqual([]);
      const done = await engine.confirmDeletes(id, prompt.artifactIds);
      expect(done.trashedFiles).toHaveLength(5);
      expect(remote.archived).not.toContain("art_1");
      await engine.syncNow(id);
      expect(readdirSync(root)).toEqual([]);
      expect([...remote.byPath.keys()]).toEqual(["0.txt"]);
    } finally {
      engine.stopAll();
    }
  });

  it("uploads initial local files, pulls remote files, and skips fetches when real server summary omits contentHash on unchanged currentVersion", async () => {
    const { root, store, origin } = makeEnv();
    const remote = createMemoryRemoteClient({ omitListHash: true });

    writeFileSync(join(root, "local.md"), "# Local Note\n\nAlpha.\n", "utf8");
    remote.putRemote(
      "remote.md",
      "doc",
      Buffer.from("# Remote Note\n\nBeta.\n", "utf8"),
    );

    const res = await syncFolderOnce({
      store,
      remote: remote.client,
      instanceOrigin: origin,
      folderId: "fld_main",
    });

    expect(res.status).toBe("synced");
    expect(res.uploaded).toBe(1);
    expect(res.pulled).toBe(1);
    expect(remote.byPath.has("local.md")).toBe(true);
    expect(readFileSync(join(root, "remote.md"), "utf8")).toBe(
      "# Remote Note\n\nBeta.\n",
    );

    const fetchesAfterFirstPass = remote.getFetchCount();

    // Second pass with contentHash: null and unchanged currentVersion is a zero-fetch idempotent no-op!
    const res2 = await syncFolderOnce({
      store,
      remote: remote.client,
      instanceOrigin: origin,
      folderId: "fld_main",
    });
    expect(res2.status).toBe("synced");
    expect(res2.uploaded).toBe(0);
    expect(res2.pulled).toBe(0);
    expect(remote.getFetchCount()).toBe(fetchesAfterFirstPass);
  });

  it("auto-merges concurrent .md Doc edits via Yjs CRDT without creating any conflict copy (Q5)", async () => {
    const { root, store, origin } = makeEnv();
    const remote = createMemoryRemoteClient();

    const baseMd = "# Spec\n\nIntro paragraph.\n\nFooter paragraph.\n";
    writeFileSync(join(root, "spec.md"), baseMd, "utf8");

    const init = await syncFolderOnce({
      store,
      remote: remote.client,
      instanceOrigin: origin,
      folderId: "fld_main",
    });
    expect(init.status).toBe("synced");

    const stored = store.getFile(origin, "fld_main", "spec.md");
    expect(stored?.yjsState).not.toBeNull();

    writeFileSync(
      join(root, "spec.md"),
      "# Spec\n\nIntro paragraph (edited locally).\n\nFooter paragraph.\n",
      "utf8",
    );

    const remoteDoc = new Y.Doc();
    if (stored?.yjsState) Y.applyUpdate(remoteDoc, stored.yjsState);
    const remoteMd =
      "# Spec\n\nIntro paragraph.\n\nFooter paragraph (edited remotely).\n";
    applyMarkdownToYDoc(remoteDoc, remoteMd);
    remote.putRemote(
      "spec.md",
      "doc",
      Buffer.from(remoteMd, "utf8"),
      Y.encodeStateAsUpdate(remoteDoc),
    );
    remoteDoc.destroy();

    const merged = await syncFolderOnce({
      store,
      remote: remote.client,
      instanceOrigin: origin,
      folderId: "fld_main",
    });

    expect(merged.status).toBe("synced");
    expect(merged.merged).toBe(1);
    expect(merged.conflictCopies).toBe(0);

    const diskAfter = readFileSync(join(root, "spec.md"), "utf8");
    const remoteAfter = Buffer.from(
      remote.byPath.get("spec.md")?.bytes ?? new Uint8Array(),
    ).toString("utf8");
    expect(diskAfter).toContain("edited locally");
    expect(diskAfter).toContain("edited remotely");
    expect(remoteAfter).toBe(diskAfter);
    expect(readdirSync(root)).toEqual(["spec.md"]);
  });

  it("writes a quiet local-time sibling conflict copy for concurrent non-Yjs collisions and preserves concurrent TOCTOU edits during fetch", async () => {
    const { root, store, origin } = makeEnv();
    const remote = createMemoryRemoteClient();

    writeFileSync(join(root, "budget.pdf"), Buffer.from("%PDF-1.4 v1"));
    await syncFolderOnce({
      store,
      remote: remote.client,
      instanceOrigin: origin,
      folderId: "fld_main",
    });

    writeFileSync(join(root, "budget.pdf"), Buffer.from("%PDF-1.4 local-v2"));
    remote.putRemote("budget.pdf", "pdf", Buffer.from("%PDF-1.4 remote-v2"));

    const res = await syncFolderOnce({
      store,
      remote: remote.client,
      instanceOrigin: origin,
      folderId: "fld_main",
      now: () => new Date(2026, 11, 10, 22, 45).getTime(),
    });

    expect(res.status).toBe("synced");
    expect(res.conflictCopies).toBe(1);
    expect(readFileSync(join(root, "budget.pdf"), "utf8")).toBe(
      "%PDF-1.4 remote-v2",
    );
    const conflictFile = "budget (conflict 2026-12-10 22-45).pdf";
    expect(readFileSync(join(root, conflictFile), "utf8")).toBe(
      "%PDF-1.4 local-v2",
    );

    const publishes = vi.spyOn(remote.client, "publishFile");
    writeFileSync(
      join(root, "budget (conflict 2026-12-10 22-45) (2).pdf"),
      "duplicate",
    );
    await syncFolderOnce({
      store,
      remote: remote.client,
      instanceOrigin: origin,
      folderId: "fld_main",
    });
    expect(publishes).not.toHaveBeenCalled();
    expect(store.getFile(origin, "fld_main", conflictFile)).toBeNull();

    // TOCTOU race: remote updated doc.md, and while fetchRemoteContent is in flight,
    // user saves a concurrent local edit. Atomic write aborts without clobbering!
    writeFileSync(join(root, "race.md"), "# V1\n", "utf8");
    await syncFolderOnce({
      store,
      remote: remote.client,
      instanceOrigin: origin,
      folderId: "fld_main",
    });
    remote.putRemote("race.md", "doc", Buffer.from("# Remote V2\n", "utf8"));
    remote.setOnBeforeFetchContent(() => {
      writeFileSync(join(root, "race.md"), "# User Saved Mid-Fetch!\n", "utf8");
    });

    const raceRes = await syncFolderOnce({
      store,
      remote: remote.client,
      instanceOrigin: origin,
      folderId: "fld_main",
    });
    remote.setOnBeforeFetchContent(null);
    expect(raceRes.needsRescan).toBe(true);
    expect(readFileSync(join(root, "race.md"), "utf8")).toBe(
      "# User Saved Mid-Fetch!\n",
    );
  });

  it("never archives remote files when local file is skipped (symlink) or root becomes empty (unmounted volume), and preserves edit-delete races", async () => {
    const { root, store, origin } = makeEnv();
    const outside = mkdtempSync(join(tmpdir(), "oa-outside-"));
    dirs.push(outside);
    writeFileSync(join(outside, "ext.md"), "# Ext\n", "utf8");

    const remote = createMemoryRemoteClient();

    writeFileSync(join(root, "keep.md"), "# Keep\n", "utf8");
    writeFileSync(join(root, "sym-later.md"), "# Orig\n", "utf8");
    writeFileSync(join(root, "remove-local.md"), "# Remove Local\n", "utf8");
    writeFileSync(join(root, "remove-remote.md"), "# Remove Remote\n", "utf8");
    writeFileSync(join(root, "race-edit.md"), "# Base\n", "utf8");

    await syncFolderOnce({
      store,
      remote: remote.client,
      instanceOrigin: origin,
      folderId: "fld_main",
    });

    // Replace sym-later.md with a symlink (lands in scan.skipped) -> MUST NOT archive remote!
    unlinkSync(join(root, "sym-later.md"));
    symlinkSync(join(outside, "ext.md"), join(root, "sym-later.md"));

    // Delete remove-local.md, remote-delete remove-remote.md, edit-delete race-edit.md.
    unlinkSync(join(root, "remove-local.md"));
    remote.byPath.delete("remove-remote.md");
    remote.byPath.delete("race-edit.md");
    writeFileSync(join(root, "race-edit.md"), "# Edited locally!\n", "utf8");

    const rec = await syncFolderOnce({
      store,
      remote: remote.client,
      instanceOrigin: origin,
      folderId: "fld_main",
    });
    expect(rec.status).toBe("synced");
    expect(remote.byPath.has("sym-later.md")).toBe(true);
    expect(rec.archivedRemote).toBe(1);
    expect(rec.deletedLocal).toBe(1);
    expect(existsSync(join(root, "remove-remote.md"))).toBe(false);
    expect(readFileSync(join(root, "race-edit.md"), "utf8")).toBe(
      "# Edited locally!\n",
    );
    expect(remote.byPath.has("race-edit.md")).toBe(true);

    // Empty root (simulated unmounted external drive) with >=2 tracked files MUST NOT bulk-archive remote!
    renameSync(root, `${root}-unmounted`);
    dirs.push(`${root}-unmounted`);
    mkdirSync(root);
    const emptyRes = await syncFolderOnce({
      store,
      remote: remote.client,
      instanceOrigin: origin,
      folderId: "fld_main",
    });
    expect(emptyRes.status).toBe("error");
    expect(emptyRes.archivedRemote).toBe(0);
    expect(remote.byPath.has("keep.md")).toBe(true);
    expect(remote.byPath.has("race-edit.md")).toBe(true);
  });

  it("handles non-offline errors without unhandled rejections, prevents concurrent passes across stopFolder+startFolder, and classifies offline errors strictly", async () => {
    vi.useFakeTimers();
    const { root, store, origin } = makeEnv();
    const remote = createMemoryRemoteClient();

    // Non-network TypeErrors and AbortErrors are NOT offline errors.
    expect(
      isOfflineSyncError(new TypeError("Cannot read properties of undefined")),
    ).toBe(false);
    expect(isOfflineSyncError(new TypeError("unexpected redirect"))).toBe(
      false,
    );
    const ab = new Error("aborted");
    ab.name = "AbortError";
    expect(isOfflineSyncError(ab)).toBe(false);
    expect(isOfflineSyncError(new TypeError("fetch failed"))).toBe(true);

    const watcherRef: {
      emit:
        | ((eventType: string, filename: string | Buffer | null) => void)
        | null;
    } = { emit: null };
    const snapshots: FolderSyncSnapshot[] = [];

    const engine = createFolderSyncEngine({
      store,
      remote: remote.client,
      instanceOrigin: origin,
      debounceMs: 100,
      baseRetryMs: 2_000,
      maxRetryMs: 8_000,
      onSnapshot: (s) => snapshots.push(s),
      watchFn: (_p, _o, listener): NativeWatcherLike => {
        watcherRef.emit = listener;
        return { close: vi.fn(), on: vi.fn() };
      },
    });

    await engine.startFolder("fld_main");
    expect(engine.getSnapshot("fld_main")?.status).toBe("synced");

    // Non-offline 401/500 error updates snapshot to "error" cleanly with ZERO unhandled rejections.
    remote.setFailListWithError(new Error("401 Unauthorized"));
    writeFileSync(join(root, "auth-err.md"), "# Auth Err\n", "utf8");
    watcherRef.emit?.("change", "auth-err.md");
    await vi.advanceTimersByTimeAsync(100);
    expect(engine.getSnapshot("fld_main")?.status).toBe("error");
    expect(engine.getSnapshot("fld_main")?.errorMessage).toContain("401");

    // Back to working -> retry succeeds cleanly.
    remote.setFailListWithError(null);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(engine.getSnapshot("fld_main")?.status).toBe("synced");

    // stopFolder + immediate startFolder while a slow pass is in flight MUST NOT overlap passes or leak timers.
    let activePasses = 0;
    let maxConcurrent = 0;
    let releaseFirstPass: (() => void) | null = null;
    const slowRemote: RemoteSyncClient = {
      async listRemoteFiles({ signal }) {
        activePasses += 1;
        maxConcurrent = Math.max(maxConcurrent, activePasses);
        try {
          if (!releaseFirstPass) {
            await new Promise<void>((resolve) => {
              releaseFirstPass = resolve;
              signal?.addEventListener("abort", () => resolve(), {
                once: true,
              });
            });
          }
          return [];
        } finally {
          activePasses -= 1;
        }
      },
      fetchRemoteContent: remote.client.fetchRemoteContent,
      publishFile: remote.client.publishFile,
    };

    const engine2 = createFolderSyncEngine({
      store,
      remote: slowRemote,
      instanceOrigin: origin,
      baseRetryMs: 2_000,
      watchFn: (): NativeWatcherLike => ({ close: vi.fn(), on: vi.fn() }),
    });

    const p1 = engine2.startFolder("fld_main");
    engine2.stopFolder("fld_main");
    const p2 = engine2.startFolder("fld_main");
    await Promise.all([p1, p2]);
    expect(maxConcurrent).toBe(1);

    engine.stopAll();
    engine2.stopAll();
  });

  it("publishes Yjs merge before writing disk so failed publish retries never duplicate remote text, and handles concurrent local edit during publish", async () => {
    const { root, store, origin } = makeEnv();
    const remote = createMemoryRemoteClient();

    writeFileSync(join(root, "collab.md"), "Intro\nFooter\n", "utf8");
    await syncFolderOnce({
      store,
      remote: remote.client,
      instanceOrigin: origin,
      folderId: "fld_main",
    });

    // Diverge both sides: remote adds REMOTE LINE, local adds LOCAL LINE.
    const baseRecord = store.getFile(origin, "fld_main", "collab.md");
    const remoteDoc = new Y.Doc();
    if (baseRecord?.yjsState) Y.applyUpdate(remoteDoc, baseRecord.yjsState);
    applyMarkdownToYDoc(remoteDoc, "Intro\nREMOTE LINE\nFooter\n");
    remote.putRemote(
      "collab.md",
      "doc",
      Buffer.from("Intro\nREMOTE LINE\nFooter\n", "utf8"),
      Y.encodeStateAsUpdate(remoteDoc),
    );
    writeFileSync(
      join(root, "collab.md"),
      "Intro\nFooter\nLOCAL LINE\n",
      "utf8",
    );

    // Fail the first publish attempt (simulating 500 / doc refusal / transient error).
    let failOnce = true;
    const flakyRemote: RemoteSyncClient = {
      ...remote.client,
      async publishFile(p) {
        if (failOnce) {
          failOnce = false;
          throw new Error("Simulated publish 500");
        }
        return remote.client.publishFile(p);
      },
    };

    const failPass = await syncFolderOnce({
      store,
      remote: flakyRemote,
      instanceOrigin: origin,
      folderId: "fld_main",
    });
    expect(failPass.status).toBe("error");
    // Disk MUST still have the untouched local text (merged bytes NOT written before publish).
    expect(readFileSync(join(root, "collab.md"), "utf8")).toBe(
      "Intro\nFooter\nLOCAL LINE\n",
    );

    // Retry succeeds cleanly with REMOTE LINE and LOCAL LINE appearing EXACTLY once!
    const retryPass = await syncFolderOnce({
      store,
      remote: flakyRemote,
      instanceOrigin: origin,
      folderId: "fld_main",
    });
    expect(retryPass.status).toBe("synced");
    expect(retryPass.merged).toBe(1);
    const mergedDisk = readFileSync(join(root, "collab.md"), "utf8");
    expect(mergedDisk.match(/REMOTE LINE/g)?.length).toBe(1);
    expect(mergedDisk.match(/LOCAL LINE/g)?.length).toBe(1);
    const mergedServer = Buffer.from(
      remote.byPath.get("collab.md")?.bytes ?? new Uint8Array(),
    ).toString("utf8");
    expect(mergedServer.match(/REMOTE LINE/g)?.length).toBe(1);
    expect(mergedServer.match(/LOCAL LINE/g)?.length).toBe(1);

    // Concurrent local edit WHILE merge publish is in flight: preserve user edit, advance base, and merge cleanly on rescan.
    const midRecord = store.getFile(origin, "fld_main", "collab.md");
    const remoteDoc2 = new Y.Doc();
    if (midRecord?.yjsState) Y.applyUpdate(remoteDoc2, midRecord.yjsState);
    applyMarkdownToYDoc(remoteDoc2, `${mergedDisk}REMOTE2\n`);
    remote.putRemote(
      "collab.md",
      "doc",
      Buffer.from(`${mergedDisk}REMOTE2\n`, "utf8"),
      Y.encodeStateAsUpdate(remoteDoc2),
    );
    writeFileSync(join(root, "collab.md"), `LOCAL2\n${mergedDisk}`, "utf8");

    let editDuringPublish = true;
    const racingRemote: RemoteSyncClient = {
      ...remote.client,
      async publishFile(p) {
        const res = await remote.client.publishFile(p);
        if (editDuringPublish) {
          editDuringPublish = false;
          writeFileSync(
            join(root, "collab.md"),
            `LOCAL2\n${mergedDisk}USER_INFLIGHT\n`,
            "utf8",
          );
        }
        return res;
      },
    };

    const racePass = await syncFolderOnce({
      store,
      remote: racingRemote,
      instanceOrigin: origin,
      folderId: "fld_main",
    });
    expect(racePass.needsRescan).toBe(true);
    expect(readFileSync(join(root, "collab.md"), "utf8")).toContain(
      "USER_INFLIGHT",
    );

    const followUp = await syncFolderOnce({
      store,
      remote: racingRemote,
      instanceOrigin: origin,
      folderId: "fld_main",
    });
    expect(followUp.status).toBe("synced");
    const finalText = readFileSync(join(root, "collab.md"), "utf8");
    expect(finalText.match(/REMOTE2/g)?.length).toBe(1);
    expect(finalText.match(/LOCAL2/g)?.length).toBe(1);
    expect(finalText.match(/USER_INFLIGHT/g)?.length).toBe(1);
  });

  it("keeps tracked local files when renamed to extensionless web titles, ignores untracked null relPaths, and handles duplicate remote titles deterministically", async () => {
    const { root, store, origin } = makeEnv();
    const remote = createMemoryRemoteClient();

    writeFileSync(join(root, "plan.md"), "# Plan v1\n", "utf8");
    await syncFolderOnce({
      store,
      remote: remote.client,
      instanceOrigin: origin,
      folderId: "fld_main",
    });
    const trackedId = store.getFile(origin, "fld_main", "plan.md")?.artifactId;
    expect(trackedId).toBeTruthy();

    // Web renames "plan.md" -> "Q3 Plan" (relPath: null) and updates content to v2.
    // Also include an untracked extensionless artifact ("Untitled") and a duplicate title collision.
    const v2Bytes = Buffer.from("# Q3 Plan v2\n", "utf8");
    const collidingBytes = Buffer.from("# Colliding Untracked\n", "utf8");
    const renamedRemote: RemoteSyncClient = {
      async listRemoteFiles() {
        return [
          {
            artifactId: trackedId as string,
            relPath: null,
            format: "doc",
            remoteFormat: "markdown",
            version: 2,
            contentHash: sha256(v2Bytes),
          },
          {
            artifactId: "art_untracked_untitled",
            relPath: null,
            format: "doc",
            remoteFormat: "markdown",
            version: 1,
            contentHash: sha256(Buffer.from("# Untracked\n")),
          },
          {
            artifactId: "art_colliding_untracked",
            relPath: "plan.md",
            format: "doc",
            remoteFormat: "markdown",
            version: 1,
            contentHash: sha256(collidingBytes),
          },
        ];
      },
      async fetchRemoteContent({ artifactId }) {
        if (artifactId === trackedId) {
          return {
            artifactId,
            version: 2,
            contentHash: sha256(v2Bytes),
            bytes: v2Bytes,
          };
        }
        return {
          artifactId,
          version: 1,
          contentHash: sha256(collidingBytes),
          bytes: collidingBytes,
        };
      },
      publishFile: remote.client.publishFile,
    };

    const res = await syncFolderOnce({
      store,
      remote: renamedRemote,
      instanceOrigin: origin,
      folderId: "fld_main",
    });
    expect(res.status).toBe("synced");
    expect(res.deletedLocal).toBe(0);
    expect(existsSync(join(root, "plan.md"))).toBe(true);
    expect(readFileSync(join(root, "plan.md"), "utf8")).toBe("# Q3 Plan v2\n");
    expect(readdirSync(root)).toEqual(["plan.md"]);
  });

  it("writes non-Yjs conflict copy before overwriting canonical file so copy failure never loses local bytes", async () => {
    const { root, store, origin } = makeEnv();
    const remote = createMemoryRemoteClient();
    const fixedNow = Date.UTC(2026, 11, 10, 18, 30, 0);

    writeFileSync(join(root, "budget.pdf"), Buffer.from("%PDF-v1"));
    await syncFolderOnce({
      store,
      remote: remote.client,
      instanceOrigin: origin,
      folderId: "fld_main",
      now: () => fixedNow,
    });

    // Diverge both sides on PDF.
    remote.putRemote("budget.pdf", "pdf", Buffer.from("%PDF-remote-v2"));
    writeFileSync(join(root, "budget.pdf"), Buffer.from("%PDF-local-v2"));

    // Plant a symlink at the exact expected conflict copy name so writeConflictCopySafe throws.
    const outside = mkdtempSync(join(tmpdir(), "oa-conflict-fail-"));
    dirs.push(outside);
    writeFileSync(join(outside, "target.pdf"), "nope");
    const conflictName = buildConflictCopyName(
      "budget.pdf",
      new Date(fixedNow),
    );
    symlinkSync(join(outside, "target.pdf"), join(root, conflictName));

    const res = await syncFolderOnce({
      store,
      remote: remote.client,
      instanceOrigin: origin,
      folderId: "fld_main",
      now: () => fixedNow,
    });
    expect(res.status).toBe("error");
    expect(res.conflictCopies).toBe(0);
    // Canonical local file MUST remain untouched because conflict copy failed BEFORE overwrite!
    expect(readFileSync(join(root, "budget.pdf"), "utf8")).toBe(
      "%PDF-local-v2",
    );
  });

  it("runs a fresh sync pass on pauseFolder -> resumeFolder mid-pass, polls remote edits periodically, and isolates onSnapshot throws", async () => {
    vi.useFakeTimers();
    const { root, store, origin } = makeEnv();
    const remote = createMemoryRemoteClient();

    let listCalls = 0;
    let firstPassBlocked = true;
    const controllableRemote: RemoteSyncClient = {
      async listRemoteFiles({ signal }) {
        listCalls += 1;
        if (firstPassBlocked) {
          firstPassBlocked = false;
          await new Promise<void>((resolve) => {
            signal?.addEventListener("abort", () => resolve(), { once: true });
          });
        }
        return remote.client.listRemoteFiles({
          instanceOrigin: origin,
          remoteFolderId: null,
          signal,
        });
      },
      fetchRemoteContent: remote.client.fetchRemoteContent,
      publishFile: remote.client.publishFile,
    };

    const engine = createFolderSyncEngine({
      store,
      remote: controllableRemote,
      instanceOrigin: origin,
      remotePollIntervalMs: 10_000,
      onSnapshot: (snap) => {
        if (snap.status === "error") {
          throw new Error("UI listener exploded");
        }
      },
      watchFn: (): NativeWatcherLike => ({ close: vi.fn(), on: vi.fn() }),
    });

    writeFileSync(join(root, "resume.md"), "# After Resume\n", "utf8");
    const p1 = engine.startFolder("fld_main");
    engine.pauseFolder("fld_main");
    expect(engine.getSnapshot("fld_main")?.status).toBe("paused");

    // Immediately resume while pass 1 is still settling -> MUST NOT stay stuck paused!
    const resumed = await engine.resumeFolder("fld_main");
    await p1;
    expect(resumed.status).toBe("synced");
    expect(engine.getSnapshot("fld_main")?.status).toBe("synced");
    expect(listCalls).toBe(2);
    expect(remote.byPath.has("resume.md")).toBe(true);

    // Periodic remote polling pulls web edits with zero local FS events.
    remote.putRemote("web-edit.md", "doc", Buffer.from("# From Web\n", "utf8"));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(readFileSync(join(root, "web-edit.md"), "utf8")).toBe(
      "# From Web\n",
    );

    // Pausing stops periodic remote polling.
    engine.pauseFolder("fld_main");
    const callsBeforePauseWait = listCalls;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(listCalls).toBe(callsBeforePauseWait);

    // Throwing onSnapshot listener on error pass does NOT cause an unhandled rejection.
    remote.setFailListWithError(new Error("500 Boom"));
    const errSnap = await engine.resumeFolder("fld_main");
    expect(errSnap.status).toBe("error");

    engine.stopAll();
  });

  it("persists post-publish base on non-concurrent doc disk write failure so retry pulls cleanly without duplicating text", async () => {
    const { root, store, origin } = makeEnv();
    const remote = createMemoryRemoteClient();

    writeFileSync(join(root, "doc-fail.md"), "Intro\nFooter\n", "utf8");
    await syncFolderOnce({
      store,
      remote: remote.client,
      instanceOrigin: origin,
      folderId: "fld_main",
    });

    const baseRecord = store.getFile(origin, "fld_main", "doc-fail.md");
    const remoteDoc = new Y.Doc();
    if (baseRecord?.yjsState) Y.applyUpdate(remoteDoc, baseRecord.yjsState);
    applyMarkdownToYDoc(remoteDoc, "Intro\nREMOTE LINE\nFooter\n");
    remote.putRemote(
      "doc-fail.md",
      "doc",
      Buffer.from("Intro\nREMOTE LINE\nFooter\n", "utf8"),
      Y.encodeStateAsUpdate(remoteDoc),
    );
    writeFileSync(
      join(root, "doc-fail.md"),
      "Intro\nFooter\nLOCAL LINE\n",
      "utf8",
    );

    // Local read (24 B) and publishFile succeed, then writeLocalFileAtomic fails with
    // LocalSafetyError("oversized") because merged bytes (~36 B) exceed maxFileBytes (30 B).
    const pass1 = await syncFolderOnce({
      store,
      remote: remote.client,
      instanceOrigin: origin,
      folderId: "fld_main",
      maxFileBytes: 30,
    });
    expect(pass1.status).toBe("error");
    expect(readFileSync(join(root, "doc-fail.md"), "utf8")).toBe(
      "Intro\nFooter\nLOCAL LINE\n",
    );

    // Retry with normal maxFileBytes pulls the already-published merge cleanly without duplicating text.
    const pass2 = await syncFolderOnce({
      store,
      remote: remote.client,
      instanceOrigin: origin,
      folderId: "fld_main",
    });
    expect(pass2.status).toBe("synced");
    expect(pass2.pulled).toBe(1);
    expect(pass2.merged).toBe(0);
    const diskText = readFileSync(join(root, "doc-fail.md"), "utf8");
    expect(diskText.match(/REMOTE LINE/g)?.length).toBe(1);
    expect(diskText.match(/LOCAL LINE/g)?.length).toBe(1);
    const serverText = Buffer.from(
      remote.byPath.get("doc-fail.md")?.bytes ?? new Uint8Array(),
    ).toString("utf8");
    expect(serverText.match(/REMOTE LINE/g)?.length).toBe(1);
    expect(serverText.match(/LOCAL LINE/g)?.length).toBe(1);
  });

  it("cleans up orphan conflict copy on any canonical write failure so retries never leak or upload duplicate copies", async () => {
    const { root, store, origin } = makeEnv();
    const remote = createMemoryRemoteClient();
    const fixedNow = Date.UTC(2026, 11, 10, 19, 15, 0);

    writeFileSync(join(root, "budget2.pdf"), Buffer.from("%PDF-v1"));
    await syncFolderOnce({
      store,
      remote: remote.client,
      instanceOrigin: origin,
      folderId: "fld_main",
      now: () => fixedNow,
    });

    remote.putRemote(
      "budget2.pdf",
      "pdf",
      Buffer.from("%PDF-remote-v2-payload-exceeding-limit"),
    );
    writeFileSync(join(root, "budget2.pdf"), Buffer.from("%PDF-local-v2"));

    // Local read (13 B) and writeConflictCopySafe succeed, then canonical writeLocalFileAtomic
    // fails with LocalSafetyError("oversized") (38 B > 20 B) — simulating a non-concurrent write failure.
    const pass1 = await syncFolderOnce({
      store,
      remote: remote.client,
      instanceOrigin: origin,
      folderId: "fld_main",
      maxFileBytes: 20,
      now: () => fixedNow,
    });
    expect(pass1.status).toBe("error");
    expect(pass1.conflictCopies).toBe(0);
    expect(readdirSync(root)).toEqual(["budget2.pdf"]);
    expect(readFileSync(join(root, "budget2.pdf"), "utf8")).toBe(
      "%PDF-local-v2",
    );

    // Retry with normal limit succeeds cleanly and produces exactly one conflict copy.
    const pass2 = await syncFolderOnce({
      store,
      remote: remote.client,
      instanceOrigin: origin,
      folderId: "fld_main",
      now: () => fixedNow,
    });
    expect(pass2.status).toBe("synced");
    expect(pass2.conflictCopies).toBe(1);
    const entries = readdirSync(root).sort();
    expect(entries.length).toBe(2);
    expect(entries).toContain("budget2.pdf");
    expect(readFileSync(join(root, "budget2.pdf"), "utf8")).toBe(
      "%PDF-remote-v2-payload-exceeding-limit",
    );
  });
});
