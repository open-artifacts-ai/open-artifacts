import {
  existsSync,
  mkdirSync,
  mkdtempSync,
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
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  computeContentViewBounds,
  createDesktopRuntime,
  type HostWebContentsViewAdapter,
  TITLEBAR_HEIGHT_PX,
} from "../src/main/desktop-runtime.ts";
import type { IpcInvokeEvent } from "../src/main/ipc-router.ts";

const VALID_EVENT: IpcInvokeEvent = {
  senderFrame: { url: "app://desktop/index.html", isMainFrame: true },
};

describe("Electron main-process DesktopRuntime orchestrator", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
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
        start: busStart,
        stop: busStop,
        getStatus: () => ({
          state: "running",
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
    });

    runtime.start();
    expect(busStart).toHaveBeenCalledTimes(1);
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
    const authStatus = await ipcHandlers.get("auth:status")?.(VALID_EVENT, {});
    expect(authStatus).toEqual({
      signedIn: true,
      instanceOrigin: "https://open-artifacts.app",
    });
    expect(JSON.stringify(authStatus)).not.toContain("tok_live_secret");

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
      expect.objectContaining({ path: ".env.local" }),
    ]);

    // Reveal resolves path strictly by folderId from store (never from renderer).
    await ipcHandlers.get("folders:reveal")?.(VALID_EVENT, {
      folderId: picked.folder.id,
    });
    expect(revealedPaths).toEqual([syncFolder]);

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
    expect(listed[0]?.status).toBe("synced");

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
    expect(openedExternalUrls).toContain(CONNECTOR_DOCS_URLS["claude-desktop"]);

    // Quit guard on dirty tab hides view, pushes app:quit-guard, handles cancel & quit-anyway.
    const tab = runtime.tabManager.openTab(
      "https://open-artifacts.app/a/spec",
      "Launch Spec",
    );
    runtime.tabManager.markTabDirty(tab.id, true);
    const guardDecision = await runtime.handleCloseAttempt();
    expect(guardDecision.action).toBe("prompt");
    expect(sentEvents.some((e) => e.channel === "app:quit-guard")).toBe(true);
    expect(createdViews.every((v) => !v.visible)).toBe(true);

    await ipcHandlers.get("app:quit-decision")?.(VALID_EVENT, {
      decision: "cancel",
    });
    expect(quitNow).not.toHaveBeenCalled();

    // Tray open-workspace focuses window; quit-anyway stops bus & quits cleanly.
    await runtime.handleTrayAction("open-workspace");
    expect(focusWindow).toHaveBeenCalledTimes(1);
    expect(trayMenuUpdated).toBeGreaterThan(0);

    await ipcHandlers.get("app:quit-decision")?.(VALID_EVENT, {
      decision: "quit-anyway",
    });
    expect(busStop).toHaveBeenCalledTimes(1);
    expect(quitNow).toHaveBeenCalledTimes(1);
  });
});
