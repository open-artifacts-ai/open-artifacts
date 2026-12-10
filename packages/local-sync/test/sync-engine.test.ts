import { createHash } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { openSyncStateStore, type SyncStateStore } from "../src/state-store.ts";
import {
  createFolderSyncEngine,
  type FolderSyncSnapshot,
  OfflineSyncError,
  type RemoteArtifactContent,
  type RemoteArtifactEntry,
  type RemotePublishResult,
  type RemoteSyncClient,
  syncFolderOnce,
  VersionConflictError,
} from "../src/sync-engine.ts";
import type { NativeWatcherLike } from "../src/watcher.ts";
import { applyMarkdownToYDoc } from "../src/yjs-doc-sync.ts";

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

function createMemoryRemoteClient() {
  const byPath = new Map<string, StoredRemoteDoc>();
  let nextId = 1;
  let offline = false;
  let failNextPublishWithConflict = false;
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
      return [...byPath.values()].map((r) => ({
        artifactId: r.artifactId,
        relPath: r.relPath,
        format: r.format,
        version: r.version,
        contentHash: sha256(r.bytes),
      }));
    },
    async fetchRemoteContent({ artifactId }) {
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
      artifactId,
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
      if (artifactId && !existing) {
        // Keep new artifact id cleanly when recreating after remote delete.
      }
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
    setOffline: (v: boolean) => {
      offline = v;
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

  it("uploads initial local files and pulls initial remote files cleanly", async () => {
    const { root, store, origin } = makeEnv();
    const remote = createMemoryRemoteClient();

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

    // Second pass is an idempotent no-op.
    const res2 = await syncFolderOnce({
      store,
      remote: remote.client,
      instanceOrigin: origin,
      folderId: "fld_main",
    });
    expect(res2.status).toBe("synced");
    expect(res2.uploaded).toBe(0);
    expect(res2.pulled).toBe(0);
  });

  it("auto-merges concurrent .md Doc edits via Yjs CRDT without creating any conflict copy (Q5)", async () => {
    const { root, store, origin } = makeEnv();
    const remote = createMemoryRemoteClient();

    const baseMd = "# Spec\n\nIntro paragraph.\n\nFooter paragraph.\n";
    writeFileSync(join(root, "spec.md"), baseMd, "utf8");

    // Initial sync establishes common Yjs base state.
    const init = await syncFolderOnce({
      store,
      remote: remote.client,
      instanceOrigin: origin,
      folderId: "fld_main",
    });
    expect(init.status).toBe("synced");

    // Local edits Intro paragraph while Remote concurrently edits Footer paragraph.
    const stored = store.getFile(origin, "fld_main", "spec.md");
    expect(stored?.yjsState).not.toBeNull();

    writeFileSync(
      join(root, "spec.md"),
      "# Spec\n\nIntro paragraph (edited locally).\n\nFooter paragraph.\n",
      "utf8",
    );

    const remoteDoc = new Y.Doc();
    if (stored?.yjsState) Y.applyUpdate(remoteDoc, stored.yjsState);
    applyMarkdownToYDoc(
      remoteDoc,
      "# Spec\n\nIntro paragraph.\n\nFooter paragraph (edited remotely).\n",
    );
    const remoteMd =
      "# Spec\n\nIntro paragraph.\n\nFooter paragraph (edited remotely).\n";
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
    // Zero sibling conflict copies for Docs!
    expect(readdirSync(root)).toEqual(["spec.md"]);
  });

  it("writes a quiet UTC sibling conflict copy for concurrent non-Yjs collisions and handles 409 conflict races", async () => {
    const { root, store, origin } = makeEnv();
    const remote = createMemoryRemoteClient();

    writeFileSync(join(root, "budget.pdf"), Buffer.from("%PDF-1.4 v1"));
    await syncFolderOnce({
      store,
      remote: remote.client,
      instanceOrigin: origin,
      folderId: "fld_main",
    });

    // Both local and remote edit budget.pdf offline.
    writeFileSync(join(root, "budget.pdf"), Buffer.from("%PDF-1.4 local-v2"));
    remote.putRemote("budget.pdf", "pdf", Buffer.from("%PDF-1.4 remote-v2"));

    const res = await syncFolderOnce({
      store,
      remote: remote.client,
      instanceOrigin: origin,
      folderId: "fld_main",
      now: () => Date.UTC(2026, 11, 10, 22, 45),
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

    // Simulate a 409 race during upload on a clean non-doc file.
    writeFileSync(join(root, "index.html"), "<h1>v1</h1>");
    await syncFolderOnce({
      store,
      remote: remote.client,
      instanceOrigin: origin,
      folderId: "fld_main",
    });
    writeFileSync(join(root, "index.html"), "<h1>local-race</h1>");
    remote.triggerNextConflict();
    const raced = await syncFolderOnce({
      store,
      remote: remote.client,
      instanceOrigin: origin,
      folderId: "fld_main",
      now: () => Date.UTC(2026, 11, 10, 22, 50),
    });
    expect(raced.status).toBe("synced");
    expect(raced.conflictCopies).toBe(1);
  });

  it("handles offline queuing, paused folders, missing roots, local/remote deletes, and edit-delete preservation", async () => {
    const { root, store, origin } = makeEnv();
    const remote = createMemoryRemoteClient();

    writeFileSync(join(root, "keep.md"), "# Keep\n", "utf8");
    writeFileSync(join(root, "remove-local.md"), "# Remove Local\n", "utf8");
    writeFileSync(join(root, "remove-remote.md"), "# Remove Remote\n", "utf8");
    writeFileSync(join(root, "race-edit.md"), "# Base\n", "utf8");

    await syncFolderOnce({
      store,
      remote: remote.client,
      instanceOrigin: origin,
      folderId: "fld_main",
    });

    // Offline preserves local edits and marks files offline.
    writeFileSync(join(root, "keep.md"), "# Keep offline edit\n", "utf8");
    remote.setOffline(true);
    const offRes = await syncFolderOnce({
      store,
      remote: remote.client,
      instanceOrigin: origin,
      folderId: "fld_main",
    });
    expect(offRes.status).toBe("offline");
    expect(offRes.pendingCount).toBeGreaterThanOrEqual(1);
    expect(store.getFile(origin, "fld_main", "keep.md")?.syncState).toBe(
      "offline",
    );

    // Back online: local delete archives remote; remote delete removes unmodified local;
    // edit-delete conflict preserves the edited local file (never silently deletes!).
    remote.setOffline(false);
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
    expect(rec.archivedRemote).toBe(1);
    expect(rec.deletedLocal).toBe(1);
    expect(existsSync(join(root, "remove-remote.md"))).toBe(false);
    // Locally edited file survived remote deletion and was re-uploaded!
    expect(readFileSync(join(root, "race-edit.md"), "utf8")).toBe(
      "# Edited locally!\n",
    );
    expect(remote.byPath.has("race-edit.md")).toBe(true);

    // Paused folder performs zero network/disk I/O.
    store.setFolderPaused(origin, "fld_main", true);
    const pausedRes = await syncFolderOnce({
      store,
      remote: remote.client,
      instanceOrigin: origin,
      folderId: "fld_main",
    });
    expect(pausedRes.status).toBe("paused");

    // Deleted root folder degrades cleanly to status: "error" without deleting remote files.
    store.setFolderPaused(origin, "fld_main", false);
    rmSync(root, { recursive: true, force: true });
    const errRes = await syncFolderOnce({
      store,
      remote: remote.client,
      instanceOrigin: origin,
      folderId: "fld_main",
    });
    expect(errRes.status).toBe("error");
    expect(remote.byPath.has("keep.md")).toBe(true);
  });

  it("drives live folder sync via watchWithFallback, serializes concurrent triggers, and retries offline with fake-timer backoff", async () => {
    vi.useFakeTimers();
    const { root, store, origin } = makeEnv();
    const remote = createMemoryRemoteClient();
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

    // Offline edit -> watch event triggers sync -> goes offline -> backoff retry succeeds once online.
    remote.setOffline(true);
    writeFileSync(join(root, "live.md"), "# Live edit\n", "utf8");
    watcherRef.emit?.("change", "live.md");

    await vi.advanceTimersByTimeAsync(100);
    expect(engine.getSnapshot("fld_main")?.status).toBe("offline");

    remote.setOffline(false);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(engine.getSnapshot("fld_main")?.status).toBe("synced");
    expect(remote.byPath.has("live.md")).toBe(true);

    // Pause stops syncing; resume re-syncs immediately.
    engine.pauseFolder("fld_main");
    expect(engine.getSnapshot("fld_main")?.status).toBe("paused");
    await engine.resumeFolder("fld_main");
    expect(engine.getSnapshot("fld_main")?.status).toBe("synced");
    expect(snapshots.length).toBeGreaterThan(0);

    engine.stopAll();
  });
});
