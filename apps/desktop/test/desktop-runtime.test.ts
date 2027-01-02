import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CONNECTOR_DOCS_URLS,
  type HardenedWebPreferences,
  PARTITION_LOCAL_PAGES,
  PARTITION_SERVERS,
} from "@oa/desktop-core";
import {
  type NativeWatcherLike,
  OfflineSyncError,
  type RemoteSyncClient,
} from "@oa/local-sync";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  computeContentViewBounds,
  createDesktopRuntime as createRawDesktopRuntime,
  type HostWebContentsViewAdapter,
  TITLEBAR_HEIGHT_PX,
} from "../src/main/desktop-runtime.ts";
import type { IpcInvokeEvent } from "../src/main/ipc-router.ts";

const VALID_EVENT: IpcInvokeEvent = {
  senderFrame: { url: "app://desktop/index.html", isMainFrame: true },
};

describe("Electron main-process DesktopRuntime orchestrator", {
  timeout: process.platform === "win32" ? 15_000 : 10_000,
}, () => {
  const tempDirs: string[] = [];
  const activeRuntimes: Array<{ stop(): void }> = [];

  const createDesktopRuntime: typeof createRawDesktopRuntime = (opts) => {
    const runtime = createRawDesktopRuntime(opts);
    activeRuntimes.push(runtime);
    return runtime;
  };

  afterEach(() => {
    while (activeRuntimes.length > 0) {
      try {
        activeRuntimes.pop()?.stop();
      } catch {
        // Best-effort teardown; individual test assertions already ran.
      }
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        rmSync(dir, {
          recursive: true,
          force: true,
          maxRetries: 10,
          retryDelay: 100,
        });
      }
    }
  });

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it("computes flush WebContentsView bounds below the 40px titlebar", () => {
    expect(TITLEBAR_HEIGHT_PX).toBe(40);
    expect(computeContentViewBounds({ width: 1200, height: 800 })).toEqual({
      x: 0,
      y: 40,
      width: 1200,
      height: 760,
    });
    expect(computeContentViewBounds({ width: 390, height: 20 })).toEqual({
      x: 0,
      y: 40,
      width: 390,
      height: 0,
    });
  });

  it("orchestrates sign-in, partition-isolated WebContentsView bounds, @oa/local-sync folders, connector docs, window controls, quit guard, and tray actions", async () => {
    const dataDir = makeTempDir("oa-desktop-rt-");
    const syncFolder = join(dataDir, "Q4 Board");
    mkdirSync(syncFolder, { recursive: true });
    writeFileSync(join(syncFolder, "memo.md"), "# Q4 Memo\n");
    writeFileSync(join(syncFolder, ".env.local"), "SECRET=1\n");

    const ipcHandlers = new Map<
      string,
      (event: IpcInvokeEvent, payload: unknown) => Promise<unknown>
    >();
    const sentEvents: Array<{ channel: string; payload: unknown }> = [];
    const openedExternalUrls: string[] = [];
    const restartCalls: string[] = [];
    let releaseRestart: () => void = () => {};
    const restartGate = new Promise<void>((resolve) => {
      releaseRestart = resolve;
    });
    const revealedPaths: string[] = [];
    const encryptedStore = new Map<string, Buffer>();
    const createdViews: Array<{
      prefs: HardenedWebPreferences;
      bounds: { x: number; y: number; width: number; height: number } | null;
      visible: boolean;
      destroyed: boolean;
      url: string;
    }> = [];

    const minimize = vi.fn();
    const maximize = vi.fn();
    const close = vi.fn();
    const focusWindow = vi.fn();
    const quitNow = vi.fn();
    const recheck = vi.fn(async () => {});
    let helperState: "running" | "error" = "running";
    const busStart = vi.fn();
    const busStop = vi.fn();
    let trayMenuUpdated = 0;

    const runtime = createDesktopRuntime({
      homeUrl: "https://open-artifacts.app/",
      allowedInstanceOrigins: ["https://open-artifacts.app"],
      localPreviewOrigin: "http://127.0.0.1:43111",
      syncDbPath: join(dataDir, "sync.sqlite"),
      platform: "darwin",
      ipcMain: {
        handle(channel, handler) {
          ipcHandlers.set(channel, handler);
        },
      },
      windowHost: {
        minimize,
        maximize,
        close,
        focus: focusWindow,
        getContentBounds: () => ({ width: 1280, height: 840 }),
        sendToChrome: (channel, payload) => {
          sentEvents.push({ channel, payload });
        },
      },
      createView: (prefs): HostWebContentsViewAdapter => {
        const record = {
          prefs,
          bounds: null as {
            x: number;
            y: number;
            width: number;
            height: number;
          } | null,
          visible: false,
          destroyed: false,
          url: "",
        };
        createdViews.push(record);
        return {
          loadURL: (url) => {
            record.url = url;
          },
          onWillNavigate: () => {},
          onWillRedirect: () => {},
          onWillFrameNavigate: () => {},
          setWindowOpenHandler: () => {},
          setBounds: (bounds) => {
            record.bounds = bounds;
          },
          setVisible: (visible) => {
            record.visible = visible;
          },
          destroy: () => {
            record.destroyed = true;
          },
        };
      },
      dialog: {
        showOpenDialog: async () => ({
          canceled: false,
          filePaths: [syncFolder],
        }),
      },
      safeStorage: {
        isEncryptionAvailable: () => true,
        encryptString: (plain) => Buffer.from(`enc:${plain}`, "utf8"),
        decryptString: (buf) => buf.toString("utf8").replace(/^enc:/, ""),
      },
      tokenStore: {
        get: (k) => encryptedStore.get(k) ?? null,
        set: (k, v) => encryptedStore.set(k, v),
        delete: (k) => encryptedStore.delete(k),
      },
      shell: {
        openExternal: (url) => {
          openedExternalUrls.push(url);
        },
        showItemInFolder: (fullPath) => {
          revealedPaths.push(fullPath);
        },
      },
      appHost: {
        quitNow,
        restartToUpdate: vi.fn().mockResolvedValue({ ok: true }),
      },
      trayHost: {
        updateMenu: () => {
          trayMenuUpdated += 1;
        },
      },
      busSupervisor: {
        recheck,
        start: busStart,
        stop: busStop,
        getStatus: () => ({
          state: helperState,
          pid: 1234,
          restarts: 0,
          lastExitCode: null,
          lastError: null,
        }),
      },
      signInRunner: async (origin) => ({
        sessionToken: "tok_live_secret",
        instanceOrigin: origin,
      }),
      detectConnectorsFn: async () => [],
      connectConnectorFn: async (id) => ({
        ok: true,
        id,
        status: "connected",
        configPath: null,
        changed: true,
      }),
      restartConnectorAppFn: async (id) => {
        restartCalls.push(id);
        await restartGate;
        return { ok: true, id };
      },
    });

    try {
      runtime.start();
      expect(busStart).not.toHaveBeenCalled();
      expect(createdViews[0]?.prefs.partition).toBe(PARTITION_SERVERS);
      expect(createdViews[0]?.prefs.preload).toBeUndefined();
      expect(createdViews[0]?.bounds).toEqual({
        x: 0,
        y: 40,
        width: 1280,
        height: 800,
      });

      // Local preview uses isolated partition with zero preload.
      runtime.tabManager.openLocalPreview(
        "http://127.0.0.1:43111/preview.html",
        "Offline Spec",
      );
      const localView = createdViews[1];
      expect(localView?.prefs.partition).toBe(PARTITION_LOCAL_PAGES);
      expect(localView?.prefs.preload).toBeUndefined();

      // Window controls dispatch to host window.
      await ipcHandlers.get("window:minimize")?.(VALID_EVENT, {});
      await ipcHandlers.get("window:maximize")?.(VALID_EVENT, {});
      await ipcHandlers.get("window:close")?.(VALID_EVENT, {});
      expect(minimize).toHaveBeenCalledTimes(1);
      expect(maximize).toHaveBeenCalledTimes(1);
      expect(close).toHaveBeenCalledTimes(1);

      // View visibility hides/shows active WebContentsView so chrome overlays are never occluded.
      await ipcHandlers.get("app:set-view-visible")?.(VALID_EVENT, {
        visible: false,
      });
      expect(createdViews.every((v) => !v.visible)).toBe(true);
      await ipcHandlers.get("app:set-view-visible")?.(VALID_EVENT, {
        visible: true,
      });
      expect(createdViews.some((v) => v.visible)).toBe(true);

      // Auth sign-in encrypts token in safeStorage without leaking raw token over IPC.
      await ipcHandlers.get("auth:start-sign-in")?.(VALID_EVENT, {
        instanceOrigin: "https://open-artifacts.app",
      });
      const authStatus = await ipcHandlers.get("auth:status")?.(
        VALID_EVENT,
        {},
      );
      expect(authStatus).toEqual({
        signedIn: true,
        instanceOrigin: "https://open-artifacts.app",
      });
      expect(busStart).toHaveBeenCalledWith(
        "https://open-artifacts.app",
        undefined,
        undefined,
      );
      expect(JSON.stringify(authStatus)).not.toContain("tok_live_secret");
      // A stale Retry must not stop a helper that is already running.
      await ipcHandlers.get("app:settings")?.(VALID_EVENT, {
        action: "restart",
      });
      expect(recheck).toHaveBeenCalledOnce();
      expect(busStop).not.toHaveBeenCalled();
      expect(busStart).toHaveBeenCalledOnce();
      helperState = "error";
      await ipcHandlers.get("app:settings")?.(VALID_EVENT, {
        action: "recheck",
      });
      expect(busStop).not.toHaveBeenCalled();
      await ipcHandlers.get("app:settings")?.(VALID_EVENT, {
        action: "restart",
      });
      expect(recheck).toHaveBeenCalledTimes(3);
      expect(busStop).toHaveBeenCalledOnce();
      expect(busStart).toHaveBeenCalledTimes(2);
      helperState = "running";
      busStop.mockClear();

      // Pick & scan local folder via @oa/local-sync: counts memo.md and flags .env.local as skipped.
      const picked = (await ipcHandlers.get("folders:pick-and-add")?.(
        VALID_EVENT,
        {},
      )) as {
        canceled: boolean;
        folder: {
          id: string;
          syncedCount: number;
          skippedFiles: Array<{ path: string; reason: string }>;
        };
      };
      expect(picked.canceled).toBe(false);
      expect(picked.folder.syncedCount).toBe(1);
      expect(picked.folder.skippedFiles).toEqual([
        {
          path: ".env.local",
          reason: "Skipped for safety (contains secrets or system files)",
        },
      ]);

      // Reveal resolves path strictly by folderId from store (never from renderer).
      await ipcHandlers.get("folders:reveal")?.(VALID_EVENT, {
        folderId: picked.folder.id,
      });
      expect(revealedPaths).toEqual([realpathSync.native(syncFolder)]);

      // Pause, resume, retry, and non-destructive unlink keep disk files untouched.
      await ipcHandlers.get("folders:pause")?.(VALID_EVENT, {
        folderId: picked.folder.id,
      });
      let listed = (await ipcHandlers.get("folders:list")?.(
        VALID_EVENT,
        {},
      )) as Array<{ id: string; status: string }>;
      expect(listed[0]?.status).toBe("paused");

      await ipcHandlers.get("folders:resume")?.(VALID_EVENT, {
        folderId: picked.folder.id,
      });
      listed = (await ipcHandlers.get("folders:list")?.(
        VALID_EVENT,
        {},
      )) as Array<{ id: string; status: string }>;
      // Local scan with 1 file pending D2 remote upload reports honest "syncing" (not fake "synced").
      expect(listed[0]?.status).toBe("syncing");

      await ipcHandlers.get("folders:retry")?.(VALID_EVENT, {
        folderId: picked.folder.id,
      });
      await ipcHandlers.get("folders:remove")?.(VALID_EVENT, {
        folderId: picked.folder.id,
      });
      expect(existsSync(join(syncFolder, "memo.md"))).toBe(true);
      expect(await ipcHandlers.get("folders:list")?.(VALID_EVENT, {})).toEqual(
        [],
      );

      // Connector docs opens strictly pinned static HTTPS URL.
      await ipcHandlers.get("connectors:open-docs")?.(VALID_EVENT, {
        connectorId: "claude-desktop",
      });
      expect(openedExternalUrls).toContain(
        CONNECTOR_DOCS_URLS["claude-desktop"],
      );

      // Connector downloads open official install URLs including OpenCode and Windsurf.
      await ipcHandlers.get("connectors:download")?.(VALID_EVENT, {
        connectorId: "opencode",
      });
      await ipcHandlers.get("connectors:download")?.(VALID_EVENT, {
        connectorId: "windsurf",
      });
      expect(openedExternalUrls).toContain("https://opencode.ai");
      expect(openedExternalUrls).toContain("https://windsurf.com");

      // Restart runs once per app: a second click while it is quitting joins the first.
      const restartHandler = ipcHandlers.get("connectors:restart-app");
      const firstRestart = restartHandler?.(VALID_EVENT, {
        connectorId: "claude-desktop",
      });
      const secondRestart = restartHandler?.(VALID_EVENT, {
        connectorId: "claude-desktop",
      });
      releaseRestart();
      expect(await firstRestart).toEqual({ ok: true, id: "claude-desktop" });
      expect(await secondRestart).toEqual({ ok: true, id: "claude-desktop" });
      expect(restartCalls).toEqual(["claude-desktop"]);
      // Done: the next click starts a new restart.
      await restartHandler?.(VALID_EVENT, { connectorId: "claude-desktop" });
      expect(restartCalls).toEqual(["claude-desktop", "claude-desktop"]);
      // The renderer can name a connector, never an app or a path.
      await expect(
        (async () =>
          restartHandler?.(VALID_EVENT, {
            connectorId: "/Applications/Calculator.app",
          }))(),
      ).rejects.toThrow();
      expect(restartCalls).toHaveLength(2);

      // Quit guard on dirty tab hides view, pushes app:quit-guard, handles cancel & quit-anyway.
      const tab = runtime.tabManager.openTab(
        "https://open-artifacts.app/a/spec",
        "Launch Spec",
      );
      runtime.tabManager.markTabDirty(tab.id, true);
      const guardDecision = await ipcHandlers.get("app:quit")?.(
        VALID_EVENT,
        {},
      );
      expect(guardDecision).toMatchObject({ action: "prompt" });
      expect(sentEvents.some((e) => e.channel === "app:quit-guard")).toBe(true);
      expect(createdViews.every((v) => !v.visible)).toBe(true);

      await ipcHandlers.get("app:quit-decision")?.(VALID_EVENT, {
        decision: "cancel",
      });
      expect(quitNow).not.toHaveBeenCalled();

      // Tray open-workspace focuses window; quit-anyway stops bus & quits cleanly.
      await runtime.handleTrayAction("open-workspace");
      expect(focusWindow).toHaveBeenCalledTimes(2);
      expect(trayMenuUpdated).toBeGreaterThan(0);

      await ipcHandlers.get("app:quit-decision")?.(VALID_EVENT, {
        decision: "quit-anyway",
      });
      expect(busStop).toHaveBeenCalledTimes(1);
      expect(quitNow).toHaveBeenCalledTimes(1);

      // Concurrent/repeated stop & quit-anyway are idempotent (never double-close SQLite).
      expect(() => runtime.stop()).not.toThrow();
      await expect(
        ipcHandlers.get("app:quit-decision")?.(VALID_EVENT, {
          decision: "quit-anyway",
        }),
      ).resolves.toBeDefined();
      expect(busStop).toHaveBeenCalledTimes(1);
    } finally {
      runtime.stop();
    }
  });

  it("handles missing synced folders without breaking list/tray, rejects duplicates cleanly, persists custom instance origin, and gates restartToUpdate behind quit guard", async () => {
    const dataDir = makeTempDir("oa-desktop-rt-resilience-");
    const folderA = join(dataDir, "FolderA");
    const folderB = join(dataDir, "FolderB");
    mkdirSync(folderA, { recursive: true });
    mkdirSync(folderB, { recursive: true });
    writeFileSync(join(folderA, "a.md"), "# A\n");
    let nextPicked = folderA;
    let persistedOrigin: string | null = null;
    const instanceConfigStore = {
      getInstanceOrigin: () => persistedOrigin,
      setInstanceOrigin: (origin: string) => {
        persistedOrigin = origin;
      },
    };

    const makeHarness = () => {
      const ipcHandlers = new Map<
        string,
        (event: IpcInvokeEvent, payload: unknown) => Promise<unknown>
      >();
      const busStop = vi.fn();
      const restartToUpdate = vi.fn().mockResolvedValue({ ok: true });
      const updateState = vi.fn(() => ({ status: "ready" }));
      const reopenSignIn = vi.fn(async () => false);
      const runtime = createDesktopRuntime({
        homeUrl: "https://open-artifacts.app/",
        allowedInstanceOrigins: ["https://open-artifacts.app"],
        syncDbPath: join(dataDir, "sync.sqlite"),
        instanceConfigStore,
        ipcMain: {
          handle(channel, handler) {
            ipcHandlers.set(channel, handler);
          },
        },
        windowHost: {
          minimize: () => {},
          maximize: () => {},
          close: () => {},
          focus: () => {},
          getContentBounds: () => ({ width: 1200, height: 800 }),
          sendToChrome: () => {},
        },
        createView: () => ({
          loadURL: () => {},
          onWillNavigate: () => {},
          onWillRedirect: () => {},
          onWillFrameNavigate: () => {},
          setWindowOpenHandler: () => {},
          setBounds: () => {},
          setVisible: () => {},
          destroy: () => {},
        }),
        dialog: {
          showOpenDialog: async () => ({
            canceled: false,
            filePaths: [nextPicked],
          }),
        },
        safeStorage: {
          isEncryptionAvailable: () => true,
          encryptString: (s) => Buffer.from(`enc:${s}`),
          decryptString: (b) => b.toString().replace(/^enc:/, ""),
        },
        tokenStore: { get: () => null, set: () => {}, delete: () => {} },
        shell: { openExternal: () => {}, showItemInFolder: () => {} },
        appHost: { quitNow: () => {}, restartToUpdate, updateState },
        trayHost: { updateMenu: () => {} },
        busSupervisor: {
          start: () => {},
          stop: busStop,
          getStatus: () => ({
            state: "running",
            pid: 1,
            restarts: 0,
            lastExitCode: null,
            lastError: null,
          }),
        },
        signInRunner: async (origin) => ({
          sessionToken: "tok_custom",
          instanceOrigin: origin,
        }),
        detectConnectorsFn: async () => [],
        connectConnectorFn: async (id) => ({
          ok: true,
          id,
          status: "connected",
          configPath: null,
          changed: true,
        }),
      });
      return { runtime, ipcHandlers, busStop, restartToUpdate, updateState };
    };

    const first = makeHarness();
    first.runtime.start();

    // Custom instance sign-in persists origin and immediately allows tabs:open on that origin.
    await first.ipcHandlers.get("auth:start-sign-in")?.(VALID_EVENT, {
      instanceOrigin: "https://team.selfhosted.example",
    });
    expect(persistedOrigin).toBe("https://team.selfhosted.example");
    await expect(
      first.ipcHandlers.get("tabs:open")?.(VALID_EVENT, {
        url: "https://team.selfhosted.example/a/doc1",
      }),
    ).resolves.toMatchObject({ url: "https://team.selfhosted.example/a/doc1" });

    // Pick folderA + empty folderB, then duplicate folderA returns friendly error (no SQLite UNIQUE throw).
    const pickA = (await first.ipcHandlers.get("folders:pick-and-add")?.(
      VALID_EVENT,
      {},
    )) as { canceled: boolean; folder: { id: string; status: string } };
    expect(pickA.folder.status).toBe("syncing");

    nextPicked = folderB;
    const pickB = (await first.ipcHandlers.get("folders:pick-and-add")?.(
      VALID_EVENT,
      {},
    )) as { canceled: boolean; folder: { id: string; status: string } };
    expect(pickB.folder.status).toBe("synced");

    nextPicked = folderA;
    const dup = (await first.ipcHandlers.get("folders:pick-and-add")?.(
      VALID_EVENT,
      {},
    )) as { canceled: boolean; duplicate?: boolean; error?: string };
    expect(dup.duplicate).toBe(true);
    expect(dup.error).toMatch(/already synced/i);

    // Deleting folderA on disk degrades only folderA to status: "error"; folderB & tray still work.
    rmSync(folderA, { recursive: true, force: true });
    await first.ipcHandlers.get("folders:retry")?.(VALID_EVENT, {
      folderId: pickA.folder.id,
    });
    const listAfterDelete = (await first.ipcHandlers.get("folders:list")?.(
      VALID_EVENT,
      {},
    )) as Array<{ id: string; status: string }>;
    expect(listAfterDelete.find((f) => f.id === pickA.folder.id)?.status).toBe(
      "error",
    );
    expect(listAfterDelete.find((f) => f.id === pickB.folder.id)?.status).toBe(
      "synced",
    );
    expect(() => first.runtime.refreshTrayMenu()).not.toThrow();

    // A host with no way to restart an AI app refuses, so the screen asks the person.
    expect(
      await first.ipcHandlers.get("connectors:restart-app")?.(VALID_EVENT, {
        connectorId: "claude-desktop",
      }),
    ).toEqual({ ok: false, id: "claude-desktop", reason: "unsupported" });

    // restartToUpdate is blocked when a tab is dirty, then runs clean stop() + restart when clean.
    const tab = first.runtime.tabManager.openTab(
      "https://team.selfhosted.example/a/dirty",
      "Dirty Doc",
    );
    first.runtime.tabManager.markTabDirty(tab.id, true);
    const blockedRestart = (await first.ipcHandlers.get(
      "app:restart-to-update",
    )?.(VALID_EVENT, {})) as { ok: boolean; blockedByDirtyTabs?: boolean };
    expect(blockedRestart.blockedByDirtyTabs).toBe(true);
    expect(first.restartToUpdate).not.toHaveBeenCalled();

    await first.ipcHandlers.get("app:quit-decision")?.(VALID_EVENT, {
      decision: "cancel",
    });
    expect(first.restartToUpdate).not.toHaveBeenCalled();
    await first.ipcHandlers.get("app:restart-to-update")?.(VALID_EVENT, {});
    expect(first.restartToUpdate).not.toHaveBeenCalled();
    await expect(
      first.ipcHandlers.get("app:quit-decision")?.(VALID_EVENT, {
        decision: "wait-and-save",
      }),
    ).resolves.toMatchObject({ action: "prompt" });
    expect(first.busStop).not.toHaveBeenCalled();
    first.updateState.mockReturnValue({ status: "error" });
    await expect(
      first.ipcHandlers.get("app:quit-decision")?.(VALID_EVENT, {
        decision: "quit-anyway",
      }),
    ).resolves.toMatchObject({ ok: false, updateUnavailable: true });
    expect(first.busStop).not.toHaveBeenCalled();
    expect(first.restartToUpdate).not.toHaveBeenCalled();
    first.updateState.mockReturnValue({ status: "ready" });
    await expect(
      first.ipcHandlers.get("app:restart-to-update")?.(VALID_EVENT, {}),
    ).resolves.toMatchObject({ blockedByDirtyTabs: true });
    first.runtime.tabManager.markTabDirty(tab.id, false);
    await first.ipcHandlers.get("app:quit-decision")?.(VALID_EVENT, {
      decision: "wait-and-save",
    });
    expect(first.busStop).toHaveBeenCalledTimes(1);
    expect(first.restartToUpdate).toHaveBeenCalledTimes(1);

    // Restarting runtime hydrates persisted custom instance origin & allows tabs:open on it.
    const second = makeHarness();
    second.runtime.start();
    await expect(
      second.ipcHandlers.get("tabs:open")?.(VALID_EVENT, {
        url: "https://team.selfhosted.example/a/doc2",
      }),
    ).resolves.toMatchObject({ url: "https://team.selfhosted.example/a/doc2" });
    const dirty = second.runtime.tabManager.openTab(
      "https://team.selfhosted.example/a/new",
      "Unsaved",
    );
    second.runtime.tabManager.markTabDirty(dirty.id, true);
    await expect(
      second.ipcHandlers.get("app:restart-to-update")?.(VALID_EVENT, {}),
    ).resolves.toMatchObject({ blockedByDirtyTabs: true });
    await second.ipcHandlers.get("app:quit-decision")?.(VALID_EVENT, {
      decision: "quit-anyway",
    });
    expect(second.restartToUpdate).toHaveBeenCalledOnce();
    expect(second.busStop).toHaveBeenCalledOnce();
    second.runtime.stop();
  });

  it("fails closed when Quonfig desktop.local_sync is off and wires live @oa/local-sync engine when on (#4270 Slice D2b-1)", async () => {
    const dataDir = makeTempDir("oa-desktop-d2b1-");
    const syncFolder = join(dataDir, "Team Notes");
    mkdirSync(syncFolder, { recursive: true });
    writeFileSync(join(syncFolder, "memo.md"), "# Team Memo\n", "utf8");

    const buildTestRuntime = (opts: {
      flagOn: boolean;
      flagThrows?: boolean;
      dbName: string;
    }) => {
      const ipcHandlers = new Map<
        string,
        (event: IpcInvokeEvent, payload: unknown) => Promise<unknown>
      >();
      const encryptedStore = new Map<string, Buffer>();
      const trayMenus: Array<readonly { id: string; label?: string }[]> = [];
      const stateChangedEvents: unknown[] = [];
      let offlineMode = false;
      const published: Array<{ relPath: string; text: string }> = [];
      let listCalls = 0;

      const remoteClient: RemoteSyncClient = {
        async listRemoteFiles() {
          listCalls += 1;
          if (offlineMode) throw new OfflineSyncError("Network unreachable");
          return published.map((p, idx) => ({
            artifactId: `art_${idx + 1}`,
            relPath: p.relPath,
            format: "doc" as const,
            remoteFormat: "markdown",
            version: 1,
            contentHash: null,
          }));
        },
        async fetchRemoteContent({ artifactId }) {
          if (offlineMode) throw new OfflineSyncError("Network unreachable");
          const bytes = Buffer.from("# Remote\n", "utf8");
          return {
            artifactId,
            version: 1,
            contentHash: "deadbeef",
            bytes,
          };
        },
        async publishFile({ relPath, bytes }) {
          if (offlineMode) throw new OfflineSyncError("Network unreachable");
          published.push({
            relPath,
            text: Buffer.from(bytes).toString("utf8"),
          });
          return {
            artifactId: `art_${published.length}`,
            version: 1,
            contentHash: "cafebabe",
          };
        },
      };

      const fetchCalls: Array<{ url: string; auth?: string }> = [];
      const fetchFn = vi.fn(
        async (input: string | URL | Request, init?: RequestInit) => {
          const url = String(input);
          const headers = init?.headers as Record<string, string> | undefined;
          fetchCalls.push({ url, auth: headers?.Authorization });
          if (opts.flagThrows) {
            throw new Error("Network down");
          }
          return new Response(
            JSON.stringify({
              flags: { "desktop.local_sync": opts.flagOn },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        },
      );

      const watcherClosers: Array<ReturnType<typeof vi.fn>> = [];
      const syncStatuses: string[] = [];
      const reopenSignIn = vi.fn(async () => false);
      const runtime = createDesktopRuntime({
        onSyncStatus: (status) => syncStatuses.push(status),
        homeUrl: "https://open-artifacts.app/",
        allowedInstanceOrigins: ["https://open-artifacts.app"],
        syncDbPath: join(dataDir, opts.dbName),
        platform: "darwin",
        ipcMain: {
          handle(channel, handler) {
            ipcHandlers.set(channel, handler);
          },
        },
        windowHost: {
          minimize: vi.fn(),
          maximize: vi.fn(),
          close: vi.fn(),
          focus: vi.fn(),
          getContentBounds: () => ({ width: 1200, height: 800 }),
          sendToChrome: (channel, payload) => {
            if (channel === "app:state-changed") {
              stateChangedEvents.push(payload);
            }
          },
        },
        createView: (): HostWebContentsViewAdapter => ({
          loadURL: vi.fn(),
          onWillNavigate: () => {},
          onWillRedirect: () => {},
          onWillFrameNavigate: () => {},
          setWindowOpenHandler: () => {},
          setBounds: vi.fn(),
          setVisible: vi.fn(),
          destroy: vi.fn(),
        }),
        dialog: {
          showOpenDialog: async () => ({
            canceled: false,
            filePaths: [syncFolder],
          }),
        },
        safeStorage: {
          isEncryptionAvailable: () => true,
          encryptString: (plain) => Buffer.from(`enc:${plain}`, "utf8"),
          decryptString: (buf) => buf.toString("utf8").replace(/^enc:/, ""),
        },
        tokenStore: {
          get: (k) => encryptedStore.get(k) ?? null,
          set: (k, v) => encryptedStore.set(k, v),
          delete: (k) => encryptedStore.delete(k),
        },
        shell: {
          openExternal: vi.fn(),
          showItemInFolder: vi.fn(),
        },
        appHost: {
          quitNow: vi.fn(),
          restartToUpdate: vi.fn().mockResolvedValue({ ok: true }),
        },
        trayHost: {
          updateMenu: (items) => {
            trayMenus.push(items);
          },
        },
        signInRunner: async (origin) => ({
          sessionToken: "tok_live_d2b1",
          instanceOrigin: origin,
        }),
        detectConnectorsFn: async () => [],
        connectConnectorFn: async (id) => ({
          ok: true,
          id,
          status: "connected",
          configPath: null,
          changed: true,
        }),
        remoteSyncClient: remoteClient,
        fetchFn: fetchFn as unknown as typeof fetch,
        syncEngineOptions: {
          remotePollIntervalMs: 0,
          watchFn: (): NativeWatcherLike => {
            const close = vi.fn();
            watcherClosers.push(close);
            return { close, on: vi.fn() };
          },
        },
      });

      return {
        runtime,
        syncStatuses,
        ipcHandlers,
        fetchCalls,
        published,
        trayMenus,
        stateChangedEvents,
        watcherClosers,
        getListCalls: () => listCalls,
        setOffline: (next: boolean) => {
          offlineMode = next;
        },
      };
    };

    // 1. Flag OFF: fail closed — zero remoteSyncClient calls across sign-in, add, resume, retry.
    const off = buildTestRuntime({ flagOn: false, dbName: "off.sqlite" });
    off.runtime.start();
    await off.ipcHandlers.get("auth:start-sign-in")?.(VALID_EVENT, {
      instanceOrigin: "https://open-artifacts.app",
    });
    const offPicked = (await off.ipcHandlers.get("folders:pick-and-add")?.(
      VALID_EVENT,
      {},
    )) as { folder: { id: string; status: string } };
    expect(offPicked.folder.status).toBe("syncing");
    expect(
      await off.ipcHandlers.get("folders:newDoc")?.(VALID_EVENT, {
        folderId: offPicked.folder.id,
      }),
    ).toEqual({ ok: false });
    expect(existsSync(join(syncFolder, "Untitled.md"))).toBe(false);
    await off.ipcHandlers.get("folders:resume")?.(VALID_EVENT, {
      folderId: offPicked.folder.id,
    });
    await off.ipcHandlers.get("folders:retry")?.(VALID_EVENT, {
      folderId: offPicked.folder.id,
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(
      await off.ipcHandlers.get("app:status")?.(VALID_EVENT, {}),
    ).toMatchObject({ localSyncEnabled: false });
    expect(off.getListCalls()).toBe(0);
    expect(off.published).toHaveLength(0);
    off.runtime.stop();

    // 2. Flag ON: resolves /api/v1/me with Bearer token, uploads added folder, handles pause/resume/offline/sign-out.
    const on = buildTestRuntime({ flagOn: true, dbName: "on.sqlite" });
    on.runtime.start();
    await on.ipcHandlers.get("auth:start-sign-in")?.(VALID_EVENT, {
      instanceOrigin: "https://open-artifacts.app",
    });
    // Wait for async flag resolution to finish.
    await vi.waitFor(() => {
      expect(on.fetchCalls.length).toBeGreaterThanOrEqual(1);
    });
    expect(on.fetchCalls[0]).toEqual({
      url: "https://open-artifacts.app/api/v1/me",
      auth: "Bearer tok_live_d2b1",
    });

    await vi.waitFor(async () => {
      expect(
        await on.ipcHandlers.get("app:status")?.(VALID_EVENT, {}),
      ).toMatchObject({ localSyncEnabled: true });
    });
    const onPicked = (await on.ipcHandlers.get("folders:pick-and-add")?.(
      VALID_EVENT,
      {},
    )) as { folder: { id: string } };

    await vi.waitFor(() => {
      expect(on.published.length).toBe(1);
    });
    expect(on.published[0]?.relPath).toBe("memo.md");
    expect(on.published[0]?.text).toBe("# Team Memo\n");

    await vi.waitFor(async () => {
      const listed = (await on.ipcHandlers.get("folders:list")?.(
        VALID_EVENT,
        {},
      )) as Array<{ id: string; status: string; syncedCount: number }>;
      expect(listed[0]?.status).toBe("synced");
      expect(listed[0]?.syncedCount).toBe(1);
    });

    // Offline error propagates to app:status().offline === true and tray menu.
    on.setOffline(true);
    await on.ipcHandlers.get("folders:retry")?.(VALID_EVENT, {
      folderId: onPicked.folder.id,
    });
    await vi.waitFor(async () => {
      const appStatus = (await on.ipcHandlers.get("app:status")?.(
        VALID_EVENT,
        {},
      )) as { offline: boolean };
      expect(appStatus.offline).toBe(true);
    });

    const read = (artifactId: string) =>
      on.ipcHandlers.get("app:read-cached-doc")?.(VALID_EVENT, { artifactId });
    expect(
      await on.ipcHandlers.get("app:cached-docs")?.(VALID_EVENT, {}),
    ).toEqual([{ artifactId: "art_1", name: "memo.md", folder: "Team Notes" }]);
    expect(await read("art_1")).toBe("# Team Memo\n");
    expect(await read("other")).toBeNull();
    await expect(read("../memo.md")).rejects.toThrow();
    // Back online -> retry recovers offline === false.
    on.setOffline(false);
    await on.ipcHandlers.get("folders:retry")?.(VALID_EVENT, {
      folderId: onPicked.folder.id,
    });
    await vi.waitFor(async () => {
      const appStatus = (await on.ipcHandlers.get("app:status")?.(
        VALID_EVENT,
        {},
      )) as { offline: boolean };
      expect(appStatus.offline).toBe(false);
    });

    // Tray toggle-pause pauses live sync engine & closes watcher; resume restarts it.
    await on.runtime.handleTrayAction("toggle-pause");
    const pausedList = (await on.ipcHandlers.get("folders:list")?.(
      VALID_EVENT,
      {},
    )) as Array<{ id: string; status: string }>;
    expect(pausedList[0]?.status).toBe("paused");
    expect(on.watcherClosers.some((fn) => fn.mock.calls.length > 0)).toBe(true);

    await on.ipcHandlers.get("folders:resume")?.(VALID_EVENT, {
      folderId: onPicked.folder.id,
    });
    await vi.waitFor(async () => {
      const resumedList = (await on.ipcHandlers.get("folders:list")?.(
        VALID_EVENT,
        {},
      )) as Array<{ id: string; status: string }>;
      expect(resumedList[0]?.status).toBe("synced");
    });

    // Sign-out stops live sync engine cleanly so further retries make zero remote calls or watchers.
    const callsBeforeSignOut = on.getListCalls();
    await on.ipcHandlers.get("auth:sign-out")?.(VALID_EVENT, {});
    expect(on.syncStatuses).toEqual(
      expect.arrayContaining(["syncing", "synced", "offline", "paused"]),
    );
    expect(on.syncStatuses.at(-1)).toBe("stopped");
    expect(on.syncStatuses).toEqual(
      on.syncStatuses.filter((status, i, all) => status !== all[i - 1]),
    );
    expect(await read("art_1")).toBeNull();
    expect(on.watcherClosers.every((fn) => fn.mock.calls.length > 0)).toBe(
      true,
    );
    const watcherCountAfterSignOut = on.watcherClosers.length;
    const fetchCallsAfterSignOut = on.fetchCalls.length;
    await on.ipcHandlers.get("folders:retry")?.(VALID_EVENT, {
      folderId: onPicked.folder.id,
    });
    const postSignOutList = (await on.ipcHandlers.get("folders:list")?.(
      VALID_EVENT,
      {},
    )) as Array<{ id: string }>;
    expect(postSignOutList).toHaveLength(1);
    expect(on.watcherClosers.length).toBe(watcherCountAfterSignOut);
    expect(on.fetchCalls.length).toBe(fetchCallsAfterSignOut);
    expect(on.getListCalls()).toBe(callsBeforeSignOut);

    on.runtime.stop();
  });

  function createWorkspaceRuntime({ emptyFolder = false } = {}) {
    const onNavigation =
      vi.fn<NonNullable<HostWebContentsViewAdapter["onNavigation"]>>();
    const dataDir = makeTempDir("oa-desktop-switch-");
    const folderA = join(dataDir, "workspace-a");
    mkdirSync(folderA, { recursive: true });
    if (!emptyFolder)
      writeFileSync(join(folderA, "note.md"), "# Secret A\n", "utf8");

    const ipcHandlers = new Map<
      string,
      (event: IpcInvokeEvent, payload?: unknown) => Promise<unknown> | unknown
    >();
    const encryptedStore = new Map<string, Buffer>();
    const watcherClosers: Array<ReturnType<typeof vi.fn>> = [];
    const fetchLog: Array<{ url: string; auth?: string }> = [];

    let releaseAList: (() => void) | null = null;
    const aListSignals: AbortSignal[] = [];
    let releaseBFlag: (() => void) | null = null;
    let bFlagSeen = false;

    const fetchFn = vi.fn(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const headers = init?.headers as Record<string, string> | undefined;
        const auth = headers?.Authorization ?? headers?.authorization;
        fetchLog.push({ url, auth });

        if (url === "https://a.example.com/api/v1/me") {
          return new Response(
            JSON.stringify({ flags: { "desktop.local_sync": true } }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (
          url === "https://a.example.com/api/v1/folders" &&
          init?.method === "POST"
        ) {
          return Response.json({ id: "workspaceA" }, { status: 201 });
        }
        if (url.startsWith("https://a.example.com/api/v1/artifacts")) {
          expect(new URL(url).searchParams.get("folderId")).toBe("workspaceA");
          if (init?.signal) aListSignals.push(init.signal);
          await new Promise<void>((resolve) => {
            releaseAList = resolve;
          });
          return Response.json({ items: [], nextCursor: null });
        }
        if (url === "https://b.example.com/api/v1/me") {
          bFlagSeen = true;
          await new Promise<void>((resolve) => {
            releaseBFlag = resolve;
          });
          return new Response(
            JSON.stringify({ flags: { "desktop.local_sync": true } }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    );

    const sendToChrome = vi.fn();
    const focusActiveTab = vi.fn();
    const runtime = createDesktopRuntime({
      homeUrl: "https://a.example.com/",
      allowedInstanceOrigins: [
        "https://a.example.com",
        "https://b.example.com",
      ],
      syncDbPath: join(dataDir, "switch.sqlite"),
      platform: "darwin",
      ipcMain: {
        handle(channel, handler) {
          ipcHandlers.set(channel, handler);
        },
      },
      windowHost: {
        minimize: vi.fn(),
        maximize: vi.fn(),
        close: vi.fn(),
        focus: vi.fn(),
        getContentBounds: () => ({ width: 1200, height: 800 }),
        sendToChrome,
        focusActiveTab,
      },
      createView: (): HostWebContentsViewAdapter => ({
        loadURL: vi.fn(),
        onNavigation,
        onWillNavigate: () => {},
        onWillRedirect: () => {},
        onWillFrameNavigate: () => {},
        setWindowOpenHandler: () => {},
        setBounds: vi.fn(),
        setVisible: vi.fn(),
        destroy: vi.fn(),
      }),
      dialog: {
        showOpenDialog: async () => ({
          canceled: false,
          filePaths: [folderA],
        }),
      },
      safeStorage: {
        isEncryptionAvailable: () => true,
        encryptString: (plain) => Buffer.from(`enc:${plain}`, "utf8"),
        decryptString: (buf) => buf.toString("utf8").replace(/^enc:/, ""),
      },
      tokenStore: {
        get: (k) => encryptedStore.get(k) ?? null,
        set: (k, v) => encryptedStore.set(k, v),
        delete: (k) => encryptedStore.delete(k),
      },
      shell: {
        openExternal: vi.fn(),
        showItemInFolder: vi.fn(),
      },
      appHost: {
        quitNow: vi.fn(),
        restartToUpdate: vi.fn().mockResolvedValue({ ok: true }),
      },
      signInRunner: async (origin) => ({
        sessionToken: origin.includes("b.example.com") ? "tok_B" : "tok_A",
        instanceOrigin: origin,
      }),
      detectConnectorsFn: async () => [],
      connectConnectorFn: async (id) => ({
        ok: true,
        id,
        status: "connected",
        configPath: null,
        changed: true,
      }),
      fetchFn: fetchFn as unknown as typeof fetch,
      syncEngineOptions: {
        remotePollIntervalMs: 0,
        watchFn: (): NativeWatcherLike => {
          const close = vi.fn();
          watcherClosers.push(close);
          return { close, on: vi.fn() };
        },
      },
    });

    const setCacheSession = vi.spyOn(runtime.syncStore, "setCacheSession");
    runtime.start();
    return {
      runtime,
      ipcHandlers,
      sendToChrome,
      focusActiveTab,
      setCacheSession,
      onNavigation,
      watcherClosers,
      fetchLog,
      aListSignals,
      releaseAList: () => releaseAList?.(),
      releaseBFlag: () => releaseBFlag?.(),
      hasPendingList: () => releaseAList !== null,
      hasSeenBFlag: () => bFlagSeen,
    };
  }

  it("numbers tabs from Home through overflow, reserving 9 for the last tab", async () => {
    const { runtime, ipcHandlers, sendToChrome, focusActiveTab } =
      createWorkspaceRuntime();
    const tabs = runtime.tabManager;
    const active = () => tabs.getTabBarSnapshot().activeTabId;
    // Sign-in can also send unrelated background sync notifications.
    const tabUpdates = () =>
      sendToChrome.mock.calls.filter(([, state]) => state.tabs || state.screen);
    const origin = "https://a.example.com";
    try {
      await ipcHandlers.get("auth:start-sign-in")?.(VALID_EVENT, {
        instanceOrigin: origin,
      });
      const home = tabs.getTabBarSnapshot().homeTab.id;
      const second = tabs.openTab(`${origin}/a/second`).id;
      sendToChrome.mockClear();
      await runtime.command("tab-5");
      expect(active()).toBe(second);
      expect(tabUpdates()).toEqual([]);
      expect(focusActiveTab).not.toHaveBeenCalled();
      await runtime.command("tab-1");
      expect(active()).toBe(home);
      await runtime.command("tab-9");
      expect(active()).toBe(second);

      const ids = [home, second];
      for (let n = 3; n <= 11; n++)
        ids.push(tabs.openTab(`${origin}/a/${n}`).id);
      for (let n = 1; n <= 9; n++) {
        sendToChrome.mockClear();
        focusActiveTab.mockClear();
        const expected = n === 9 ? ids.at(-1) : ids[n - 1];
        await runtime.command(`tab-${n}`);
        expect(active()).toBe(expected);
        expect(tabUpdates()).toEqual([
          [
            "app:state-changed",
            { tabs: expect.objectContaining({ activeTabId: expected }) },
          ],
          [
            "app:state-changed",
            expect.objectContaining({ screen: "workspace" }),
          ],
        ]);
        expect(focusActiveTab).toHaveBeenCalledOnce();
      }
      tabs.closeTab(second);
      await runtime.command("tab-2");
      expect(active()).toBe(ids[2]);
    } finally {
      runtime.stop();
    }
  });

  it("reports an empty pick as syncing until the workspace listing completes", async () => {
    const { runtime, ipcHandlers, hasPendingList, releaseAList } =
      createWorkspaceRuntime({ emptyFolder: true });
    const invoke = (channel: string) =>
      ipcHandlers.get(channel)?.(VALID_EVENT, {});
    try {
      await ipcHandlers.get("auth:start-sign-in")?.(VALID_EVENT, {
        instanceOrigin: "https://a.example.com",
      });
      await vi.waitFor(async () =>
        expect(await invoke("app:status")).toMatchObject({
          localSyncEnabled: true,
        }),
      );
      const picked = await invoke("folders:pick-and-add");
      await vi.waitFor(() => expect(hasPendingList()).toBe(true));
      const pending = {
        status: "syncing",
        syncedCount: 0,
        hasCompletedScan: false,
      };
      expect(picked).toMatchObject({ folder: pending });
      expect(await invoke("folders:list")).toMatchObject([pending]);
      releaseAList();
      await vi.waitFor(async () =>
        expect(await invoke("folders:list")).toMatchObject([
          { status: "synced", syncedCount: 0, hasCompletedScan: true },
        ]),
      );
    } finally {
      releaseAList();
      runtime.stop();
    }
  });

  it.each(["auth:start-sign-in", "auth:cancel-sign-in", "auth:sign-out"])(
    "aborts connector probes and drops late IPC success on %s",
    async (action) => {
      const { runtime, ipcHandlers } = createWorkspaceRuntime();
      const login = { instanceOrigin: "https://a.example.com" };
      try {
        await ipcHandlers.get("auth:start-sign-in")?.(VALID_EVENT, login);
        const session = runtime.connectorSession();
        expect(session?.aborted).toBe(false);
        const pending = ipcHandlers.get("connectors:connect")?.(VALID_EVENT, {
          connectorId: "codex",
        });
        const changed = ipcHandlers.get(action)?.(
          VALID_EVENT,
          action === "auth:start-sign-in" ? login : {},
        );
        expect(session?.aborted).toBe(true);
        expect(await pending).toBeUndefined();
        await changed;
        if (action === "auth:sign-out")
          expect(runtime.connectorSession()).toBeNull();
        else expect(runtime.connectorSession()?.aborted).toBe(false);
      } finally {
        runtime.stop();
      }
    },
  );

  it("revokes cached Docs when the active workspace redirects to login", async () => {
    const { runtime, ipcHandlers, setCacheSession, onNavigation } =
      createWorkspaceRuntime();
    try {
      const instanceOrigin = "https://a.example.com";
      await ipcHandlers.get("auth:start-sign-in")?.(VALID_EVENT, {
        instanceOrigin,
      });
      await vi.waitFor(() =>
        expect(setCacheSession).toHaveBeenCalledWith(
          instanceOrigin,
          expect.any(String),
        ),
      );
      expect(setCacheSession).not.toHaveBeenCalledWith(instanceOrigin, null);
      const session = runtime.connectorSession();
      const [navigate] = onNavigation.mock.calls[0];
      navigate(`${instanceOrigin}/auth/login`, "");
      expect(session?.aborted).toBe(true);
      expect(setCacheSession).toHaveBeenLastCalledWith(instanceOrigin, null);
    } finally {
      runtime.stop();
    }
  });

  it("stops live sync synchronously before storing a new PAT on origin switch and never leaks PAT across origins", async () => {
    const {
      runtime,
      ipcHandlers,
      setCacheSession,
      watcherClosers,
      fetchLog,
      aListSignals,
      releaseAList,
      releaseBFlag,
      hasPendingList,
      hasSeenBFlag,
    } = createWorkspaceRuntime();
    try {
      await ipcHandlers.get("auth:start-sign-in")?.(VALID_EVENT, {
        instanceOrigin: "https://a.example.com",
      });
      await vi.waitFor(() => {
        expect(
          fetchLog.some((c) => c.url === "https://a.example.com/api/v1/me"),
        ).toBe(true);
      });

      await ipcHandlers.get("folders:pick-and-add")?.(VALID_EVENT, {});
      // Wait until Origin A's real HTTP client has an in-flight /api/v1/artifacts request.
      await vi.waitFor(() => {
        expect(hasPendingList()).toBe(true);
      });
      expect(watcherClosers.length).toBe(1);

      expect(setCacheSession).not.toHaveBeenCalledWith(
        "https://a.example.com",
        null,
      );
      // Switch to Origin B while Origin A's request is in flight and B's flag check stays pending.
      await ipcHandlers.get("auth:start-sign-in")?.(VALID_EVENT, {
        instanceOrigin: "https://b.example.com",
      });

      // Synchronously after startSignIn resolves (before B's /api/v1/me resolves),
      // Origin A's watcher MUST already be closed and its in-flight signal aborted.
      expect(watcherClosers[0]?.mock.calls.length).toBeGreaterThanOrEqual(1);
      expect(aListSignals[0]?.aborted).toBe(true);
      expect(setCacheSession).toHaveBeenLastCalledWith(
        "https://a.example.com",
        null,
      );

      // Even when Origin A's in-flight HTTP response resolves AFTER tok_B is stored,
      // Origin A must NEVER send any follow-up request with tok_B.
      releaseAList();
      await vi.waitFor(() => {
        expect(hasSeenBFlag()).toBe(true);
      });
      releaseBFlag();
      await vi.waitFor(() => {
        expect(
          fetchLog.some(
            (c) =>
              c.url === "https://b.example.com/api/v1/me" &&
              c.auth === "Bearer tok_B",
          ),
        ).toBe(true);
      });

      const leakedCalls = fetchLog.filter(
        (c) =>
          c.url.startsWith("https://a.example.com") &&
          c.auth === "Bearer tok_B",
      );
      expect(leakedCalls).toEqual([]);
    } finally {
      runtime.stop();
    }
  });

  it("keeps live snapshots active after same-origin re-sign-in and stops running engine on Retry kill-switch", async () => {
    const dataDir = makeTempDir("oa-desktop-resignin-");
    const syncFolder = join(dataDir, "same-origin-sync");
    mkdirSync(syncFolder, { recursive: true });
    writeFileSync(join(syncFolder, "hello.md"), "# Hello\n", "utf8");

    const ipcHandlers = new Map<
      string,
      (event: IpcInvokeEvent, payload?: unknown) => Promise<unknown> | unknown
    >();
    const encryptedStore = new Map<string, Buffer>();
    const watcherClosers: Array<ReturnType<typeof vi.fn>> = [];
    const fetchCalls: Array<{ url: string; auth?: string }> = [];
    let signInSeq = 0;
    let flagOn = true;
    let offlineMode = false;
    let listCalls = 0;

    const remoteClient: RemoteSyncClient = {
      async listRemoteFiles() {
        listCalls += 1;
        if (offlineMode) throw new OfflineSyncError("Offline");
        return [];
      },
      async fetchRemoteContent({ artifactId }) {
        if (offlineMode) throw new OfflineSyncError("Offline");
        return {
          artifactId,
          version: 1,
          contentHash: "deadbeef",
          bytes: Buffer.from("# Remote\n", "utf8"),
        };
      },
      async publishFile() {
        if (offlineMode) throw new OfflineSyncError("Offline");
        return {
          artifactId: "art_1",
          version: 1,
          contentHash: "cafebabe",
        };
      },
    };

    const fetchFn = vi.fn(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const headers = init?.headers as Record<string, string> | undefined;
        fetchCalls.push({ url, auth: headers?.Authorization });
        return new Response(
          JSON.stringify({ flags: { "desktop.local_sync": flagOn } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    );

    const runtime = createDesktopRuntime({
      homeUrl: "https://open-artifacts.app/",
      allowedInstanceOrigins: ["https://open-artifacts.app"],
      syncDbPath: join(dataDir, "resignin.sqlite"),
      platform: "darwin",
      ipcMain: {
        handle(channel, handler) {
          ipcHandlers.set(channel, handler);
        },
      },
      windowHost: {
        minimize: vi.fn(),
        maximize: vi.fn(),
        close: vi.fn(),
        focus: vi.fn(),
        getContentBounds: () => ({ width: 1200, height: 800 }),
        sendToChrome: vi.fn(),
      },
      createView: (): HostWebContentsViewAdapter => ({
        loadURL: vi.fn(),
        onWillNavigate: () => {},
        onWillRedirect: () => {},
        onWillFrameNavigate: () => {},
        setWindowOpenHandler: () => {},
        setBounds: vi.fn(),
        setVisible: vi.fn(),
        destroy: vi.fn(),
      }),
      dialog: {
        showOpenDialog: async () => ({
          canceled: false,
          filePaths: [syncFolder],
        }),
      },
      safeStorage: {
        isEncryptionAvailable: () => true,
        encryptString: (plain) => Buffer.from(`enc:${plain}`, "utf8"),
        decryptString: (buf) => buf.toString("utf8").replace(/^enc:/, ""),
      },
      tokenStore: {
        get: (k) => encryptedStore.get(k) ?? null,
        set: (k, v) => encryptedStore.set(k, v),
        delete: (k) => encryptedStore.delete(k),
      },
      shell: {
        openExternal: vi.fn(),
        showItemInFolder: vi.fn(),
      },
      appHost: {
        quitNow: vi.fn(),
        restartToUpdate: vi.fn().mockResolvedValue({ ok: true }),
      },
      signInRunner: async (origin) => {
        signInSeq += 1;
        return {
          sessionToken: `tok_same_${signInSeq}`,
          instanceOrigin: origin,
        };
      },
      detectConnectorsFn: async () => [],
      connectConnectorFn: async (id) => ({
        ok: true,
        id,
        status: "connected",
        configPath: null,
        changed: true,
      }),
      remoteSyncClient: remoteClient,
      fetchFn: fetchFn as unknown as typeof fetch,
      syncEngineOptions: {
        remotePollIntervalMs: 0,
        watchFn: (): NativeWatcherLike => {
          const close = vi.fn();
          watcherClosers.push(close);
          return { close, on: vi.fn() };
        },
      },
    });

    try {
      runtime.start();
      await ipcHandlers.get("auth:start-sign-in")?.(VALID_EVENT, {
        instanceOrigin: "https://open-artifacts.app",
      });
      await vi.waitFor(() => {
        expect(fetchCalls.some((c) => c.auth === "Bearer tok_same_1")).toBe(
          true,
        );
      });
      const picked = (await ipcHandlers.get("folders:pick-and-add")?.(
        VALID_EVENT,
        {},
      )) as { folder: { id: string } };
      await vi.waitFor(async () => {
        const listed = (await ipcHandlers.get("folders:list")?.(
          VALID_EVENT,
          {},
        )) as Array<{ status: string }>;
        expect(listed[0]?.status).toBe("synced");
      });

      const watchersBeforeReSignIn = watcherClosers.length;
      // Same-origin re-sign-in with a new account/token.
      await ipcHandlers.get("auth:start-sign-in")?.(VALID_EVENT, {
        instanceOrigin: "https://open-artifacts.app",
      });
      expect(
        watcherClosers
          .slice(0, watchersBeforeReSignIn)
          .every((fn) => fn.mock.calls.length > 0),
      ).toBe(true);
      await vi.waitFor(() => {
        expect(fetchCalls.some((c) => c.auth === "Bearer tok_same_2")).toBe(
          true,
        );
        expect(watcherClosers.length).toBeGreaterThan(watchersBeforeReSignIn);
      });

      // Verify snapshots are NOT frozen after same-origin re-sign-in.
      offlineMode = true;
      await ipcHandlers.get("folders:retry")?.(VALID_EVENT, {
        folderId: picked.folder.id,
      });
      await vi.waitFor(async () => {
        const status = (await ipcHandlers.get("app:status")?.(
          VALID_EVENT,
          {},
        )) as { offline: boolean };
        expect(status.offline).toBe(true);
      });

      offlineMode = false;
      await ipcHandlers.get("folders:retry")?.(VALID_EVENT, {
        folderId: picked.folder.id,
      });
      await vi.waitFor(async () => {
        const status = (await ipcHandlers.get("app:status")?.(
          VALID_EVENT,
          {},
        )) as { offline: boolean };
        expect(status.offline).toBe(false);
      });

      // Runtime kill-switch flipped OFF -> Retry stops running engine without calling listRemoteFiles.
      flagOn = false;
      const listCallsBeforeKill = listCalls;
      const watchersBeforeKill = watcherClosers.length;
      const fetchCallsBeforeKill = fetchCalls.length;
      await ipcHandlers.get("folders:retry")?.(VALID_EVENT, {
        folderId: picked.folder.id,
      });
      await vi.waitFor(() => {
        expect(fetchCalls.length).toBeGreaterThan(fetchCallsBeforeKill);
        expect(watcherClosers.every((fn) => fn.mock.calls.length > 0)).toBe(
          true,
        );
      });
      expect(listCalls).toBe(listCallsBeforeKill);
      expect(watcherClosers.length).toBe(watchersBeforeKill);
    } finally {
      runtime.stop();
    }
  });

  it("re-checks desktop.local_sync periodically for offline-start recovery and runtime kill-switch", async () => {
    const dataDir = makeTempDir("oa-desktop-periodic-");
    const syncFolder = join(dataDir, "periodic-sync");
    mkdirSync(syncFolder, { recursive: true });
    writeFileSync(join(syncFolder, "draft.md"), "# Periodic\n", "utf8");

    const encryptedStore = new Map<string, Buffer>([
      ["session_token", Buffer.from("enc:tok_periodic", "utf8")],
    ]);
    const watcherClosers: Array<ReturnType<typeof vi.fn>> = [];
    let flagThrows = true;
    let flagOn = false;
    let flagChecks = 0;
    const published: string[] = [];

    const remoteClient: RemoteSyncClient = {
      async listRemoteFiles() {
        return [];
      },
      async fetchRemoteContent({ artifactId }) {
        return {
          artifactId,
          version: 1,
          contentHash: "deadbeef",
          bytes: Buffer.from("# Remote\n", "utf8"),
        };
      },
      async publishFile({ relPath }) {
        published.push(relPath);
        return {
          artifactId: `art_${published.length}`,
          version: 1,
          contentHash: "cafebabe",
        };
      },
    };

    const fetchFn = vi.fn(async () => {
      flagChecks += 1;
      if (flagThrows) {
        throw new Error("Offline at launch");
      }
      return new Response(
        JSON.stringify({ flags: { "desktop.local_sync": flagOn } }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    vi.useFakeTimers();
    const runtime = createDesktopRuntime({
      homeUrl: "https://open-artifacts.app/",
      allowedInstanceOrigins: ["https://open-artifacts.app"],
      syncDbPath: join(dataDir, "periodic.sqlite"),
      platform: "darwin",
      ipcMain: { handle: vi.fn() },
      windowHost: {
        minimize: vi.fn(),
        maximize: vi.fn(),
        close: vi.fn(),
        focus: vi.fn(),
        getContentBounds: () => ({ width: 1200, height: 800 }),
        sendToChrome: vi.fn(),
      },
      createView: (): HostWebContentsViewAdapter => ({
        loadURL: vi.fn(),
        onWillNavigate: () => {},
        onWillRedirect: () => {},
        onWillFrameNavigate: () => {},
        setWindowOpenHandler: () => {},
        setBounds: vi.fn(),
        setVisible: vi.fn(),
        destroy: vi.fn(),
      }),
      dialog: {
        showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
      },
      safeStorage: {
        isEncryptionAvailable: () => true,
        encryptString: (plain) => Buffer.from(`enc:${plain}`, "utf8"),
        decryptString: (buf) => buf.toString("utf8").replace(/^enc:/, ""),
      },
      tokenStore: {
        get: (k) => encryptedStore.get(k) ?? null,
        set: (k, v) => encryptedStore.set(k, v),
        delete: (k) => encryptedStore.delete(k),
      },
      shell: {
        openExternal: vi.fn(),
        showItemInFolder: vi.fn(),
      },
      appHost: {
        quitNow: vi.fn(),
        restartToUpdate: vi.fn().mockResolvedValue({ ok: true }),
      },
      signInRunner: async (origin) => ({
        sessionToken: "tok_periodic",
        instanceOrigin: origin,
      }),
      detectConnectorsFn: async () => [],
      connectConnectorFn: async (id) => ({
        ok: true,
        id,
        status: "connected",
        configPath: null,
        changed: true,
      }),
      remoteSyncClient: remoteClient,
      fetchFn: fetchFn as unknown as typeof fetch,
      syncEngineOptions: {
        remotePollIntervalMs: 600_000,
        watchFn: (): NativeWatcherLike => {
          const close = vi.fn();
          watcherClosers.push(close);
          return { close, on: vi.fn() };
        },
      },
    });

    try {
      runtime.syncStore.addFolder({
        folderId: "fld_periodic",
        instanceOrigin: "https://open-artifacts.app",
        rootPath: syncFolder,
        displayName: "periodic-sync",
      });

      // Launch while offline -> initial flag check fails closed; 0 watchers, 0 uploads.
      runtime.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(flagChecks).toBe(1);
      expect(watcherClosers).toHaveLength(0);
      expect(published).toHaveLength(0);

      // Network returns with flag ON -> periodic poll recovers and uploads draft.md.
      flagThrows = false;
      flagOn = true;
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(flagChecks).toBe(2);
      expect(watcherClosers).toHaveLength(1);
      expect(published).toEqual(["draft.md"]);

      // Kill-switch flips OFF -> next periodic poll stops engine & closes watcher.
      flagOn = false;
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(flagChecks).toBe(3);
      expect(watcherClosers.every((fn) => fn.mock.calls.length > 0)).toBe(true);
    } finally {
      runtime.stop();
      vi.useRealTimers();
    }
  });

  it("keeps running sync engine and offline state intact on transient flag fetch errors/503, stops on 401, and leaves zero timers after sign-out and stop", async () => {
    const dataDir = makeTempDir("oa-desktop-tristate-");
    const syncFolder = join(dataDir, "tristate-sync");
    mkdirSync(syncFolder, { recursive: true });
    writeFileSync(join(syncFolder, "note.md"), "# Tri-state\n", "utf8");

    const ipcHandlers = new Map<
      string,
      (event: IpcInvokeEvent, payload?: unknown) => Promise<unknown> | unknown
    >();
    const encryptedStore = new Map<string, Buffer>([
      ["session_token", Buffer.from("enc:tok_tri", "utf8")],
    ]);
    const watcherClosers: Array<ReturnType<typeof vi.fn>> = [];
    let flagMode: "on" | "503" | "throw" | "401" = "on";
    let remoteOffline = false;
    const published: string[] = [];

    const remoteClient: RemoteSyncClient = {
      async listRemoteFiles() {
        if (remoteOffline) throw new OfflineSyncError("Network unreachable");
        return [];
      },
      async fetchRemoteContent({ artifactId }) {
        if (remoteOffline) throw new OfflineSyncError("Network unreachable");
        return {
          artifactId,
          version: 1,
          contentHash: "deadbeef",
          bytes: Buffer.from("# Remote\n", "utf8"),
        };
      },
      async publishFile({ relPath }) {
        if (remoteOffline) throw new OfflineSyncError("Network unreachable");
        published.push(relPath);
        return {
          artifactId: `art_${published.length}`,
          version: 1,
          contentHash: "cafebabe",
        };
      },
    };

    const fetchFn = vi.fn(async () => {
      if (flagMode === "throw") {
        throw new TypeError("fetch failed");
      }
      if (flagMode === "503") {
        return new Response("Service Unavailable", { status: 503 });
      }
      if (flagMode === "401") {
        return new Response("Unauthorized", { status: 401 });
      }
      return new Response(
        JSON.stringify({ flags: { "desktop.local_sync": true } }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    vi.useFakeTimers();
    const runtime = createDesktopRuntime({
      homeUrl: "https://open-artifacts.app/",
      allowedInstanceOrigins: ["https://open-artifacts.app"],
      syncDbPath: join(dataDir, "tristate.sqlite"),
      platform: "darwin",
      ipcMain: {
        handle(channel, handler) {
          ipcHandlers.set(channel, handler);
        },
      },
      windowHost: {
        minimize: vi.fn(),
        maximize: vi.fn(),
        close: vi.fn(),
        focus: vi.fn(),
        getContentBounds: () => ({ width: 1200, height: 800 }),
        sendToChrome: vi.fn(),
      },
      createView: (): HostWebContentsViewAdapter => ({
        loadURL: vi.fn(),
        onWillNavigate: () => {},
        onWillRedirect: () => {},
        onWillFrameNavigate: () => {},
        setWindowOpenHandler: () => {},
        setBounds: vi.fn(),
        setVisible: vi.fn(),
        destroy: vi.fn(),
      }),
      dialog: {
        showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
      },
      safeStorage: {
        isEncryptionAvailable: () => true,
        encryptString: (plain) => Buffer.from(`enc:${plain}`, "utf8"),
        decryptString: (buf) => buf.toString("utf8").replace(/^enc:/, ""),
      },
      tokenStore: {
        get: (k) => encryptedStore.get(k) ?? null,
        set: (k, v) => encryptedStore.set(k, v),
        delete: (k) => encryptedStore.delete(k),
      },
      shell: {
        openExternal: vi.fn(),
        showItemInFolder: vi.fn(),
      },
      appHost: {
        quitNow: vi.fn(),
        restartToUpdate: vi.fn().mockResolvedValue({ ok: true }),
      },
      signInRunner: async (origin) => ({
        sessionToken: "tok_tri",
        instanceOrigin: origin,
      }),
      detectConnectorsFn: async () => [],
      connectConnectorFn: async (id) => ({
        ok: true,
        id,
        status: "connected",
        configPath: null,
        changed: true,
      }),
      remoteSyncClient: remoteClient,
      fetchFn: fetchFn as unknown as typeof fetch,
      syncEngineOptions: {
        remotePollIntervalMs: 0,
        baseRetryMs: 600_000,
        maxRetryMs: 600_000,
        watchFn: (): NativeWatcherLike => {
          const close = vi.fn();
          watcherClosers.push(close);
          return { close, on: vi.fn() };
        },
      },
    });

    try {
      runtime.syncStore.addFolder({
        folderId: "fld_tri",
        instanceOrigin: "https://open-artifacts.app",
        rootPath: syncFolder,
        displayName: "tristate-sync",
      });

      runtime.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(watcherClosers).toHaveLength(1);
      expect(published).toEqual(["note.md"]);

      const getOffline = async (): Promise<boolean> => {
        const res = (await ipcHandlers.get("app:status")?.(VALID_EVENT, {})) as
          | { offline: boolean }
          | undefined;
        return res?.offline ?? false;
      };

      // Laptop goes offline -> both remote sync AND flag fetch fail with 503.
      // Retry MUST NOT tear down the running engine and MUST still run syncNow -> offline === true.
      remoteOffline = true;
      flagMode = "503";
      await ipcHandlers.get("folders:retry")?.(VALID_EVENT, {
        folderId: "fld_tri",
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(watcherClosers[0]?.mock.calls.length).toBe(0);
      expect(await getOffline()).toBe(true);

      // Periodic poll hits 503, then network throw -> watcher stays open and offline stays true.
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(watcherClosers[0]?.mock.calls.length).toBe(0);
      expect(await getOffline()).toBe(true);

      flagMode = "throw";
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(watcherClosers[0]?.mock.calls.length).toBe(0);
      expect(await getOffline()).toBe(true);

      // Explicit HTTP 401 on periodic poll tears down the running engine cleanly.
      flagMode = "401";
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(watcherClosers[0]?.mock.calls.length).toBeGreaterThanOrEqual(1);

      // Re-sign in -> timer active; sign-out -> zero timers remaining.
      flagMode = "on";
      remoteOffline = false;
      await ipcHandlers.get("auth:start-sign-in")?.(VALID_EVENT, {
        instanceOrigin: "https://open-artifacts.app",
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBeGreaterThan(0);

      await ipcHandlers.get("auth:sign-out")?.(VALID_EVENT, {});
      expect(vi.getTimerCount()).toBe(0);

      // Re-sign in -> timer active; stop() -> zero timers remaining.
      await ipcHandlers.get("auth:start-sign-in")?.(VALID_EVENT, {
        instanceOrigin: "https://open-artifacts.app",
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBeGreaterThan(0);

      runtime.stop();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      runtime.stop();
      vi.useRealTimers();
    }
  });

  it("loads persisted custom instance origin on startup and navigates Home tab on custom-server sign-in", async () => {
    const dataDir = makeTempDir("oa-desktop-home-nav-");
    const ipcHandlers = new Map<
      string,
      (event: IpcInvokeEvent, payload: unknown) => Promise<unknown>
    >();
    const encryptedStore = new Map<string, Buffer>();
    const loadedUrlsByView: string[][] = [];
    let persistedOrigin: string | null = "https://artifacts.example.com";

    const runtime = createDesktopRuntime({
      homeUrl: "https://open-artifacts.app/",
      allowedInstanceOrigins: ["https://open-artifacts.app"],
      syncDbPath: join(dataDir, "sync.sqlite"),
      localSyncEnabled: false,
      ipcMain: {
        handle(channel, handler) {
          ipcHandlers.set(channel, handler);
        },
      },
      windowHost: {
        minimize: vi.fn(),
        maximize: vi.fn(),
        close: vi.fn(),
        focus: vi.fn(),
        getContentBounds: () => ({ width: 1200, height: 800 }),
        sendToChrome: vi.fn(),
      },
      createView: (): HostWebContentsViewAdapter => {
        const urls: string[] = [];
        loadedUrlsByView.push(urls);
        return {
          loadURL: (url) => {
            urls.push(url);
          },
          onWillNavigate: () => {},
          onWillRedirect: () => {},
          onWillFrameNavigate: () => {},
          setWindowOpenHandler: () => {},
          setBounds: () => {},
          setVisible: () => {},
          destroy: () => {},
        };
      },
      dialog: {
        showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
      },
      safeStorage: {
        isEncryptionAvailable: () => true,
        encryptString: (plain) => Buffer.from(`enc:${plain}`, "utf8"),
        decryptString: (buf) => buf.toString("utf8").replace(/^enc:/, ""),
      },
      tokenStore: {
        get: (k) => encryptedStore.get(k) ?? null,
        set: (k, v) => encryptedStore.set(k, v),
        delete: (k) => encryptedStore.delete(k),
      },
      instanceConfigStore: {
        getInstanceOrigin: () => persistedOrigin,
        setInstanceOrigin: (origin) => {
          persistedOrigin = origin;
        },
      },
      shell: {
        openExternal: vi.fn(),
        showItemInFolder: vi.fn(),
      },
      appHost: {
        quitNow: vi.fn(),
        restartToUpdate: vi.fn().mockResolvedValue({ ok: true }),
      },
      signInRunner: async (origin) => ({
        sessionToken: "tok_custom_server",
        instanceOrigin: origin,
      }),
      detectConnectorsFn: async () => [],
      connectConnectorFn: async (id) => ({
        ok: true,
        id,
        status: "connected",
        configPath: null,
        changed: true,
      }),
    });

    try {
      // Persisted custom origin overrides default homeUrl on cold start.
      expect(loadedUrlsByView[0]).toEqual(["https://artifacts.example.com/"]);
      expect(runtime.tabManager.getTabBarSnapshot().homeTab.url).toBe(
        "https://artifacts.example.com/",
      );

      // Signing in to another custom server immediately navigates the Home view there.
      await ipcHandlers.get("auth:start-sign-in")?.(VALID_EVENT, {
        instanceOrigin: "https://acme.open-artifacts.app",
      });
      expect(persistedOrigin).toBe("https://acme.open-artifacts.app");
      expect(loadedUrlsByView[0]).toEqual([
        "https://artifacts.example.com/",
        "https://acme.open-artifacts.app/",
      ]);
      expect(runtime.tabManager.getTabBarSnapshot().homeTab.url).toBe(
        "https://acme.open-artifacts.app/",
      );
    } finally {
      runtime.stop();
    }
  });
  it("never commits a sign-in that was cancelled, superseded or signed out while it was in flight", async () => {
    type RunnerResult = {
      tokenId?: string;
      sessionToken: string;
      instanceOrigin: string;
      webSessionCookie?: {
        name: "oa_session";
        value: string;
        path: "/";
        httpOnly: true;
        secure: boolean;
        sameSite: "lax";
      };
    };
    const raceCookie = {
      name: "oa_session",
      value: "c",
      path: "/",
      httpOnly: true,
      secure: true,
      sameSite: "lax",
    } as const;
    const makeHarness = (options?: {
      loadHome?: (url: string) => Promise<void>;
      hasWebSession?: () => Promise<boolean>;
    }) => {
      const ipcHandlers = new Map<
        string,
        (event: IpcInvokeEvent, payload: unknown) => Promise<unknown>
      >();
      const encryptedStore = new Map<string, Buffer>();
      const loadedUrls: string[] = [];
      let persistedOrigin: string | null = null;
      const pendingRunners: Array<{
        origin: string;
        resolve: (value: RunnerResult) => void;
      }> = [];
      const sendToChrome = vi.fn();
      const installedCookies: string[] = [];
      const clearedCookies: string[] = [];
      let releaseCookieInstall: (() => void) | null = null;
      let holdCookieInstall = false;
      let cookieInstallStarted: (() => void) | null = null;
      const cancelSignIn = vi.fn();
      const revokeSession = vi.fn().mockResolvedValue(undefined);

      const reopenSignIn = vi.fn(async () => false);
      const runtime = createDesktopRuntime({
        homeUrl: "https://open-artifacts.app/",
        allowedInstanceOrigins: ["https://open-artifacts.app"],
        // These sign-in race scenarios run with localSyncEnabled: false and
        // never inspect disk sync state; using :memory: avoids creating 8
        // sequential on-disk SQLite WAL databases inside a single test.
        syncDbPath: ":memory:",
        localSyncEnabled: false,
        ipcMain: {
          handle(channel, handler) {
            ipcHandlers.set(channel, handler);
          },
        },
        windowHost: {
          minimize: vi.fn(),
          maximize: vi.fn(),
          close: vi.fn(),
          focus: vi.fn(),
          getContentBounds: () => ({ width: 1200, height: 800 }),
          sendToChrome,
        },
        createView: (): HostWebContentsViewAdapter => ({
          loadURL: (url) => {
            loadedUrls.push(url);
            return options?.loadHome?.(url);
          },
          onWillNavigate: () => {},
          onWillRedirect: () => {},
          onWillFrameNavigate: () => {},
          setWindowOpenHandler: () => {},
          setBounds: () => {},
          setVisible: () => {},
          destroy: () => {},
        }),
        dialog: {
          showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
        },
        safeStorage: {
          isEncryptionAvailable: () => true,
          encryptString: (plain) => Buffer.from(`enc:${plain}`, "utf8"),
          decryptString: (buf) => buf.toString("utf8").replace(/^enc:/, ""),
        },
        tokenStore: {
          get: (k) => encryptedStore.get(k) ?? null,
          set: (k, v) => encryptedStore.set(k, v),
          delete: (k) => encryptedStore.delete(k),
        },
        instanceConfigStore: {
          getInstanceOrigin: () => persistedOrigin,
          setInstanceOrigin: (origin) => {
            persistedOrigin = origin;
          },
        },
        shell: {
          openExternal: vi.fn(),
          showItemInFolder: vi.fn(),
        },
        appHost: {
          quitNow: vi.fn(),
          restartToUpdate: vi.fn().mockResolvedValue({ ok: true }),
        },
        signInRunner: (origin) =>
          new Promise<RunnerResult>((resolve) => {
            pendingRunners.push({ origin, resolve });
          }),
        reopenSignIn,
        cancelSignIn,
        revokeSession,
        hasWebSession: options?.hasWebSession,
        onInstallSessionCookie: async (origin) => {
          installedCookies.push(origin);
          if (holdCookieInstall) {
            const started = cookieInstallStarted;
            await new Promise<void>((resolve) => {
              releaseCookieInstall = resolve;
              started?.();
            });
          }
        },
        onClearSessionCookies: async (origin) => {
          clearedCookies.push(origin);
        },
        detectConnectorsFn: async () => [],
        connectConnectorFn: async (id) => ({
          ok: true,
          id,
          status: "connected",
          configPath: null,
          changed: true,
        }),
      });

      const invoke = (channel: string, payload: unknown) => {
        const handler = ipcHandlers.get(channel);
        if (!handler) throw new Error(`no handler for ${channel}`);
        return handler(VALID_EVENT, payload);
      };

      return {
        runtime,
        invoke,
        encryptedStore,
        loadedUrls,
        pendingRunners,
        sendToChrome,
        installedCookies,
        clearedCookies,
        reopenSignIn,
        cancelSignIn,
        revokeSession,
        getPersistedOrigin: () => persistedOrigin,
        holdNextCookieInstall: () => {
          holdCookieInstall = true;
          return new Promise<void>((resolve) => {
            cookieInstallStarted = resolve;
          });
        },
        releaseCookieInstall: () => releaseCookieInstall?.(),
      };
    };

    const expectNothingCommitted = (h: ReturnType<typeof makeHarness>) => {
      expect(h.encryptedStore.size).toBe(0);
      expect(h.getPersistedOrigin()).toBeNull();
      expect(h.loadedUrls).toEqual(["https://open-artifacts.app/"]);
      expect(h.sendToChrome).not.toHaveBeenCalledWith("app:state-changed", {});
    };

    // Cancelled while the browser hand-off is still in flight.
    const cancelled = makeHarness();
    try {
      const attempt = cancelled.invoke("auth:start-sign-in", {
        instanceOrigin: "https://acme.open-artifacts.app",
      });
      const cancellation = expect(attempt).resolves.toEqual({
        ok: false,
        reason: "cancelled",
      });
      await expect(
        cancelled.invoke("auth:cancel-sign-in", {}),
      ).resolves.toEqual({ ok: true });
      expect(cancelled.cancelSignIn).toHaveBeenCalledTimes(1);
      cancelled.pendingRunners[0]?.resolve({
        sessionToken: "tok_cancelled",
        tokenId: "C".repeat(16),
        instanceOrigin: "https://acme.open-artifacts.app",
        webSessionCookie: raceCookie,
      });
      await cancellation;
      expect(cancelled.revokeSession).toHaveBeenCalledWith(
        "https://acme.open-artifacts.app",
        "C".repeat(16),
        "tok_cancelled",
      );
      expect(cancelled.installedCookies).toEqual([]);
      expectNothingCommitted(cancelled);
    } finally {
      cancelled.runtime.stop();
    }

    // Superseded by a newer attempt: the older result arrives late and is dropped.
    const superseded = makeHarness();
    try {
      const first = superseded.invoke("auth:start-sign-in", {
        instanceOrigin: "https://acme.open-artifacts.app",
      });
      const firstCancelled = expect(first).resolves.toEqual({
        ok: false,
        reason: "cancelled",
      });
      const second = superseded.invoke("auth:start-sign-in", {
        instanceOrigin: "https://artifacts.example.com",
      });
      superseded.pendingRunners[0]?.resolve({
        sessionToken: "tok_first",
        instanceOrigin: "https://acme.open-artifacts.app",
      });
      await firstCancelled;
      expectNothingCommitted(superseded);

      superseded.pendingRunners[1]?.resolve({
        sessionToken: "tok_second",
        instanceOrigin: "https://artifacts.example.com",
      });
      await expect(second).resolves.toEqual({
        ok: true,
        instanceOrigin: "https://artifacts.example.com",
      });
      expect(superseded.getPersistedOrigin()).toBe(
        "https://artifacts.example.com",
      );
      expect(
        [...superseded.encryptedStore.values()].map((b) => b.toString("utf8")),
      ).toEqual([
        `enc:${JSON.stringify({ origin: "https://artifacts.example.com", token: "tok_second" })}`,
      ]);
    } finally {
      superseded.runtime.stop();
    }

    // Cancelled while the web session cookie is being installed: the cookie is removed again.
    const midCookie = makeHarness();
    try {
      const installStarted = midCookie.holdNextCookieInstall();
      const attempt = midCookie.invoke("auth:start-sign-in", {
        instanceOrigin: "https://acme.open-artifacts.app",
      });
      const cancellation = expect(attempt).resolves.toEqual({
        ok: false,
        reason: "cancelled",
      });
      midCookie.pendingRunners[0]?.resolve({
        sessionToken: "tok_mid_cookie",
        instanceOrigin: "https://acme.open-artifacts.app",
        webSessionCookie: raceCookie,
      });
      await installStarted;
      await midCookie.invoke("auth:cancel-sign-in", {});
      midCookie.releaseCookieInstall();
      await cancellation;
      expect(midCookie.installedCookies).toEqual([
        "https://acme.open-artifacts.app",
      ]);
      expect(midCookie.clearedCookies).toEqual([
        "https://acme.open-artifacts.app",
      ]);
      expectNothingCommitted(midCookie);
    } finally {
      midCookie.runtime.stop();
    }

    // A cookie is needed to load Home, but Cancel must undo it even if Home hangs.
    for (const action of ["cancel", "replace", "sign-out"] as const) {
      let started!: () => void;
      const loading = new Promise<void>((resolve) => {
        started = resolve;
      });
      let finish!: () => void;
      const blocked = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const instanceOrigin = "https://open-artifacts.app";
      const duringHome = makeHarness({
        hasWebSession: async () => true,
        loadHome: async () => {
          if (duringHome.loadedUrls.length === 1) {
            started();
            await blocked;
          }
        },
      });
      try {
        const attempt = duringHome.invoke("auth:start-sign-in", {
          instanceOrigin,
        });
        const cancellation = expect(attempt).resolves.toEqual({
          ok: false,
          reason: "cancelled",
        });
        duringHome.pendingRunners[0]?.resolve({
          sessionToken: "first",
          instanceOrigin,
          webSessionCookie: raceCookie,
        });
        await loading;
        expect(duringHome.encryptedStore.size).toBe(0);
        expect(duringHome.getPersistedOrigin()).toBeNull();
        if (action === "replace") {
          const second = duringHome.invoke("auth:start-sign-in", {
            instanceOrigin,
          });
          duringHome.pendingRunners[1]?.resolve({
            sessionToken: "second",
            instanceOrigin,
            webSessionCookie: { ...raceCookie, value: "next" },
          });
          await second;
        } else if (action === "sign-out") {
          await duringHome.invoke("auth:sign-out", {});
        } else {
          await duringHome.invoke("auth:cancel-sign-in", {});
        }
        expect(duringHome.clearedCookies).toEqual([instanceOrigin]);
        finish();
        await cancellation;
        expect(duringHome.clearedCookies).toEqual([instanceOrigin]);
        expect([...duringHome.encryptedStore.values()].map(String)).toEqual(
          action === "replace"
            ? [
                `enc:${JSON.stringify({ origin: "https://open-artifacts.app", token: "second" })}`,
              ]
            : [],
        );
        expect(duringHome.getPersistedOrigin()).toBe(
          action === "replace" ? instanceOrigin : null,
        );
      } finally {
        finish();
        duringHome.runtime.stop();
      }
    }

    // Back during the second Home navigation keeps the previous workspace alive.
    let ready!: () => void;
    let resume!: () => void;
    const loadingNext = new Promise<void>((resolve) => {
      ready = resolve;
    });
    const waiting = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const oldOrigin = "https://open-artifacts.app";
    const nextOrigin = "https://second.open-artifacts.app";
    const switcher = makeHarness({
      hasWebSession: async () => true,
      loadHome: async (url) => {
        if (url === `${nextOrigin}/`) {
          ready();
          await waiting;
        }
      },
    });
    try {
      const login = (origin: string, index: number) => {
        const attempt = switcher.invoke("auth:start-sign-in", {
          instanceOrigin: origin,
        });
        switcher.pendingRunners[index]?.resolve({
          instanceOrigin: origin,
          sessionToken: `token${index}`,
          tokenId: `id${index}`,
          webSessionCookie: raceCookie,
        });
        return attempt;
      };
      await login(oldOrigin, 0);
      switcher.runtime.tabManager.openTab(`${oldOrigin}/a/keep`);
      const before = switcher.runtime.tabManager.getTabBarSnapshot();
      const cancelled = expect(login(nextOrigin, 1)).resolves.toEqual({
        ok: false,
        reason: "cancelled",
      });
      await loadingNext;
      await switcher.invoke("auth:cancel-sign-in", {});
      resume();
      await cancelled;
      expect(switcher.runtime.tabManager.getTabBarSnapshot()).toEqual(before);
      expect(switcher.getPersistedOrigin()).toBe(oldOrigin);
      expect(switcher.clearedCookies).toEqual([nextOrigin]);
      expect(switcher.revokeSession).toHaveBeenCalledWith(
        nextOrigin,
        "id1",
        "token1",
      );
      await login(nextOrigin, 2);
      expect(switcher.runtime.tabManager.listTabs()).toMatchObject([
        { url: `${nextOrigin}/` },
      ]);
      expect(switcher.getPersistedOrigin()).toBe(nextOrigin);
      expect(switcher.clearedCookies).toEqual([nextOrigin, oldOrigin]);
      expect(switcher.revokeSession).toHaveBeenCalledWith(
        oldOrigin,
        "id0",
        "token0",
      );
    } finally {
      resume();
      switcher.runtime.stop();
    }

    // Signed out while a sign-in is in flight.
    const signedOut = makeHarness();
    try {
      const attempt = signedOut.invoke("auth:start-sign-in", {
        instanceOrigin: "https://acme.open-artifacts.app",
      });
      const cancellation = expect(attempt).resolves.toEqual({
        ok: false,
        reason: "cancelled",
      });
      await signedOut.invoke("auth:sign-out", {});
      signedOut.pendingRunners[0]?.resolve({
        sessionToken: "tok_after_sign_out",
        instanceOrigin: "https://acme.open-artifacts.app",
      });
      await cancellation;
      expect(signedOut.encryptedStore.size).toBe(0);
      expect(signedOut.getPersistedOrigin()).toBeNull();
    } finally {
      signedOut.runtime.stop();
    }

    // Reopen browser during post-exchange commit returns { ok: true } as a no-op
    // so the renderer never falls back to restarting sign-in and aborting the commit.
    const committing = makeHarness();
    try {
      const cookieStarted = committing.holdNextCookieInstall();
      const attempt = committing.invoke("auth:start-sign-in", {
        instanceOrigin: "https://acme.open-artifacts.app",
      });
      committing.pendingRunners[0]?.resolve({
        sessionToken: "tok_committing",
        instanceOrigin: "https://acme.open-artifacts.app",
        webSessionCookie: raceCookie,
      });
      await cookieStarted;

      await expect(
        committing.invoke("auth:reopen-browser", {}),
      ).resolves.toEqual({ ok: true });
      expect(committing.reopenSignIn).not.toHaveBeenCalled();

      committing.releaseCookieInstall();
      await expect(attempt).resolves.toEqual({
        ok: true,
        instanceOrigin: "https://acme.open-artifacts.app",
      });

      // Once commit finishes, reopenSignIn delegates normally again.
      await expect(
        committing.invoke("auth:reopen-browser", {}),
      ).resolves.toEqual({ ok: false });
      expect(committing.reopenSignIn).toHaveBeenCalledTimes(1);
    } finally {
      committing.releaseCookieInstall();
      committing.runtime.stop();
    }
  });

  it("opens Account (/settings/profile) for general Settings action and keeps Desktop settings accessible via workspace IPC (#5234)", async () => {
    const ipcHandlers = new Map<
      string,
      (event: IpcInvokeEvent, payload: unknown) => Promise<unknown>
    >();
    const sentEvents: Array<{ channel: string; payload: unknown }> = [];
    const commands: Array<{ action: string; query?: string }> = [];
    const loadedUrls: string[] = [];
    const encryptedStore = new Map<string, Buffer>();
    let persistedOrigin: string | null = null;
    let rejectSettingsScope = false;

    const frame = {
      url: "https://open-artifacts.app/",
      origin: "https://open-artifacts.app",
      send: () => {},
    };
    const workspaceContents = {
      mainFrame: frame,
      isDestroyed: () => false,
    };

    const runtime = createDesktopRuntime({
      homeUrl: "https://open-artifacts.app/",
      allowedInstanceOrigins: ["https://open-artifacts.app"],
      syncDbPath: ":memory:",
      localSyncEnabled: false,
      ipcMain: {
        handle(channel, handler) {
          ipcHandlers.set(channel, handler);
        },
      },
      windowHost: {
        minimize: vi.fn(),
        maximize: vi.fn(),
        close: vi.fn(),
        focus: vi.fn(),
        getContentBounds: () => ({ width: 1280, height: 840 }),
        sendToChrome: (channel, payload) => {
          sentEvents.push({ channel, payload });
        },
      },
      createView: (): HostWebContentsViewAdapter => ({
        workspaceContents,
        loadURL: (url) => {
          loadedUrls.push(url);
          frame.url = url;
        },
        command: async (action, query) => {
          commands.push({ action, query });
          if (rejectSettingsScope && action === "settings-scope")
            throw new Error("no listener");
          return undefined;
        },
        onWillNavigate: () => {},
        onWillRedirect: () => {},
        onWillFrameNavigate: () => {},
        setWindowOpenHandler: () => {},
        setBounds: () => {},
        setVisible: () => {},
        destroy: () => {},
      }),
      dialog: {
        showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
      },
      shell: {
        showItemInFolder: vi.fn(),
        openExternal: vi.fn(),
      },
      appHost: {
        quitNow: vi.fn(),
        restartToUpdate: vi.fn().mockResolvedValue({ ok: true }),
      },
      safeStorage: {
        isEncryptionAvailable: () => true,
        encryptString: (v) => Buffer.from(v, "utf8"),
        decryptString: (b) => b.toString("utf8"),
      },
      tokenStore: {
        get: (k) => encryptedStore.get(k) ?? null,
        set: (k, v) => encryptedStore.set(k, v),
        delete: (k) => encryptedStore.delete(k),
      },
      instanceConfigStore: {
        getInstanceOrigin: () => persistedOrigin,
        setInstanceOrigin: (origin) => {
          persistedOrigin = origin;
        },
      },
      onInstallSessionCookie: async () => {},
      onClearSessionCookies: async () => {},
      signInRunner: async () => ({
        sessionToken: "tok_settings",
        instanceOrigin: "https://open-artifacts.app",
      }),
      detectConnectorsFn: async () => [],
      connectConnectorFn: async (id) => ({
        ok: true,
        id,
        status: "connected",
        configPath: null,
        changed: true,
      }),
      fetchFn: async () =>
        new Response(JSON.stringify({ flags: {} }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    });

    try {
      await ipcHandlers.get("auth:start-sign-in")?.(VALID_EVENT, {
        instanceOrigin: "https://open-artifacts.app",
      });
      sentEvents.length = 0;

      // General Settings (Cmd+,, app menu Settings..., tray Settings...) routes to Account.
      await runtime.handleTrayAction("settings");
      expect(commands).toContainEqual({
        action: "settings-scope",
        query: "profile",
      });
      expect(sentEvents).toContainEqual({
        channel: "app:state-changed",
        payload: { screen: "workspace", folderId: undefined },
      });
      expect(
        sentEvents.some(
          (e) =>
            e.channel === "app:state-changed" &&
            (e.payload as { screen?: string }).screen === "settings",
        ),
      ).toBe(false);

      // Older dashboard without oa-settings listener falls back to /settings/profile tab.
      sentEvents.length = 0;
      loadedUrls.length = 0;
      rejectSettingsScope = true;
      await runtime.handleTrayAction("settings");
      expect(loadedUrls).toContain(
        "https://open-artifacts.app/settings/profile",
      );
      expect(sentEvents).toContainEqual({
        channel: "app:state-changed",
        payload: { screen: "workspace", folderId: undefined },
      });

      // Explicit workspace bridge action (Desktop top tab) still opens Desktop Settings.
      sentEvents.length = 0;
      await ipcHandlers.get("workspace:request")?.(
        { sender: workspaceContents, senderFrame: frame },
        { action: "settings" },
      );
      expect(sentEvents).toContainEqual({
        channel: "app:state-changed",
        payload: { screen: "settings", folderId: undefined },
      });
    } finally {
      runtime.stop();
    }
  });

  it("tracks readLiveAgents flips, suppresses duplicate snapshots, serves app:status, resets on sign-out, and falls back to readAgentCount (#5236)", async () => {
    vi.useFakeTimers();
    try {
      const dataDir = makeTempDir("oa-desktop-agents-");
      const buildRosterRuntime = (opts: {
        readLiveAgents?: (origin: string) => Promise<{
          count: number;
          agents: Array<{
            id: string;
            name: string;
            product: string;
            namespace?: string;
            state: "working" | "idle";
          }>;
        }>;
        readAgentCount?: (origin: string) => Promise<number>;
        dbName: string;
      }) => {
        const ipcHandlers = new Map<
          string,
          (event: IpcInvokeEvent, payload?: unknown) => Promise<unknown>
        >();
        const encryptedStore = new Map<string, Buffer>();
        const agentEvents: Array<{
          liveAgentCount: number;
          liveAgents: unknown[];
        }> = [];
        const runtime = createDesktopRuntime({
          homeUrl: "https://hq.open-artifacts.app/",
          allowedInstanceOrigins: ["https://hq.open-artifacts.app"],
          syncDbPath: join(dataDir, opts.dbName),
          platform: "darwin",
          ipcMain: {
            handle(channel, handler) {
              ipcHandlers.set(channel, handler);
            },
          },
          windowHost: {
            minimize: vi.fn(),
            maximize: vi.fn(),
            close: vi.fn(),
            focus: vi.fn(),
            getContentBounds: () => ({ width: 1200, height: 800 }),
            sendToChrome: (channel, payload) => {
              if (
                channel === "app:state-changed" &&
                payload &&
                typeof payload === "object" &&
                "liveAgentCount" in payload
              ) {
                agentEvents.push(
                  payload as { liveAgentCount: number; liveAgents: unknown[] },
                );
              }
            },
          },
          createView: (): HostWebContentsViewAdapter => ({
            loadURL: vi.fn(),
            onWillNavigate: () => {},
            onWillRedirect: () => {},
            onWillFrameNavigate: () => {},
            setWindowOpenHandler: () => {},
            setBounds: vi.fn(),
            setVisible: vi.fn(),
            destroy: vi.fn(),
          }),
          dialog: {
            showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
          },
          safeStorage: {
            isEncryptionAvailable: () => true,
            encryptString: (plain) => Buffer.from(`enc:${plain}`, "utf8"),
            decryptString: (buf) => buf.toString("utf8").replace(/^enc:/, ""),
          },
          tokenStore: {
            get: (k) => encryptedStore.get(k) ?? null,
            set: (k, v) => encryptedStore.set(k, v),
            delete: (k) => encryptedStore.delete(k),
          },
          shell: { openExternal: vi.fn(), showItemInFolder: vi.fn() },
          appHost: {
            quitNow: vi.fn(),
            restartToUpdate: vi.fn().mockResolvedValue({ ok: true }),
          },
          signInRunner: async (origin) => ({
            sessionToken: "tok_live_agents",
            instanceOrigin: origin,
          }),
          detectConnectorsFn: async () => [],
          connectConnectorFn: async (id) => ({
            ok: true,
            id,
            status: "connected",
            configPath: null,
            changed: true,
          }),
          readLiveAgents: opts.readLiveAgents,
          readAgentCount: opts.readAgentCount,
          fetchFn: async () =>
            new Response(JSON.stringify({ flags: {} }), {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
        });
        return { runtime, ipcHandlers, agentEvents };
      };

      const snapshots = [
        {
          count: 2,
          agents: [
            {
              id: "a1",
              name: "Design",
              product: "Antigravity",
              namespace: "open-artifacts",
              state: "idle" as const,
            },
            {
              id: "a2",
              name: "Manager",
              product: "Claude Code",
              namespace: "open-artifacts",
              state: "idle" as const,
            },
          ],
        },
        // Exact duplicate -> must be suppressed.
        {
          count: 2,
          agents: [
            {
              id: "a1",
              name: "Design",
              product: "Antigravity",
              namespace: "open-artifacts",
              state: "idle" as const,
            },
            {
              id: "a2",
              name: "Manager",
              product: "Claude Code",
              namespace: "open-artifacts",
              state: "idle" as const,
            },
          ],
        },
        // Same count, state flip idle -> working -> must emit!
        {
          count: 2,
          agents: [
            {
              id: "a1",
              name: "Design",
              product: "Antigravity",
              namespace: "open-artifacts",
              state: "working" as const,
            },
            {
              id: "a2",
              name: "Manager",
              product: "Claude Code",
              namespace: "open-artifacts",
              state: "idle" as const,
            },
          ],
        },
      ];
      let pollIndex = 0;
      const readLiveAgents = vi.fn(async () => {
        const next = snapshots[Math.min(pollIndex, snapshots.length - 1)];
        pollIndex++;
        return next;
      });

      const primary = buildRosterRuntime({
        readLiveAgents,
        dbName: "roster-primary.sqlite",
      });
      primary.runtime.start();
      await primary.ipcHandlers.get("auth:start-sign-in")?.(VALID_EVENT, {
        instanceOrigin: "https://hq.open-artifacts.app",
      });
      await vi.waitFor(() => {
        expect(primary.agentEvents).toHaveLength(1);
      });
      expect(
        await primary.ipcHandlers.get("app:status")?.(VALID_EVENT, {}),
      ).toMatchObject({
        liveAgentCount: 2,
        liveAgents: snapshots[0]?.agents,
      });

      // Second poll returns identical snapshot -> suppressed.
      await vi.advanceTimersByTimeAsync(30_000);
      expect(readLiveAgents).toHaveBeenCalledTimes(2);
      expect(primary.agentEvents).toHaveLength(1);

      // Third poll flips Design idle -> working with same count -> emitted.
      await vi.advanceTimersByTimeAsync(30_000);
      await vi.waitFor(() => {
        expect(primary.agentEvents).toHaveLength(2);
      });
      expect(primary.agentEvents[1]).toEqual({
        liveAgentCount: 2,
        liveAgents: snapshots[2]?.agents,
      });

      // Sign-out resets snapshot back to 0 / [].
      await primary.ipcHandlers.get("auth:sign-out")?.(VALID_EVENT, {});
      expect(
        await primary.ipcHandlers.get("app:status")?.(VALID_EVENT, {}),
      ).toMatchObject({
        liveAgentCount: 0,
        liveAgents: [],
      });
      primary.runtime.stop();

      // Legacy readAgentCount fallback works when readLiveAgents is absent.
      const readAgentCount = vi.fn(async () => 3);
      const fallback = buildRosterRuntime({
        readAgentCount,
        dbName: "roster-fallback.sqlite",
      });
      fallback.runtime.start();
      await fallback.ipcHandlers.get("auth:start-sign-in")?.(VALID_EVENT, {
        instanceOrigin: "https://hq.open-artifacts.app",
      });
      await vi.waitFor(() => {
        expect(fallback.agentEvents).toHaveLength(1);
      });
      expect(fallback.agentEvents[0]).toEqual({
        liveAgentCount: 3,
        liveAgents: [],
      });
      expect(
        await fallback.ipcHandlers.get("app:status")?.(VALID_EVENT, {}),
      ).toMatchObject({
        liveAgentCount: 3,
        liveAgents: [],
      });
      fallback.runtime.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});
