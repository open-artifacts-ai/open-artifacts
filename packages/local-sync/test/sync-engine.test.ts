import { createHash } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

  it("writes a quiet UTC sibling conflict copy for concurrent non-Yjs collisions and preserves concurrent TOCTOU edits during fetch", async () => {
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
    for (const f of readdirSync(root)) {
      rmSync(join(root, f), { recursive: true, force: true });
    }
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
