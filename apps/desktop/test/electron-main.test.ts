import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  bootElectronDesktop,
  type ElectronModuleLike,
  registerDesktopSchemes,
} from "../src/main/electron-main.ts";

describe("Electron main-process bootstrap security, single-instance lock & deep links", () => {
  const tempDirs: string[] = [];

  const flushMicrotasks = async () => {
    for (let i = 0; i < 6; i += 1) {
      await Promise.resolve();
    }
  };

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeMockElectron(opts: { singleInstanceLock?: boolean } = {}) {
    const userData = mkdtempSync(join(tmpdir(), "oa-em-userdata-"));
    const home = mkdtempSync(join(tmpdir(), "oa-em-home-"));
    tempDirs.push(userData, home);

    const appListeners = new Map<string, Array<(...args: unknown[]) => void>>();
    const winListeners = new Map<string, Array<(...args: unknown[]) => void>>();
    const webContentsListeners = new Map<
      string,
      Array<(...args: unknown[]) => void>
    >();
    const ipcHandlers = new Map<
      string,
      (
        event: {
          sender?: unknown;
          senderFrame: { url: string; isMainFrame: boolean } | null | undefined;
        },
        payload: unknown,
      ) => Promise<unknown>
    >();
    const registeredSchemes: unknown[] = [];
    let chromeWindowOpenHandler:
      | ((details: { url: string }) => { action: "deny" })
      | null = null;
    let permissionRequestHandler:
      | ((
          wc: unknown,
          permission: string,
          cb: (allowed: boolean) => void,
        ) => void)
      | null = null;
    let permissionCheckHandler: (() => boolean) | null = null;
    let windowCreated = 0;
    const quit = vi.fn();
    const focus = vi.fn();
    const show = vi.fn();
    const webContentsObj = {
      send: vi.fn(),
      on(event: string, fn: (...args: unknown[]) => void) {
        const list = webContentsListeners.get(event) ?? [];
        list.push(fn);
        webContentsListeners.set(event, list);
      },
      setWindowOpenHandler(
        fn: (details: { url: string }) => { action: "deny" },
      ) {
        chromeWindowOpenHandler = fn;
      },
      session: {
        setPermissionRequestHandler(
          fn: (
            wc: unknown,
            permission: string,
            cb: (allowed: boolean) => void,
          ) => void,
        ) {
          permissionRequestHandler = fn;
        },
        setPermissionCheckHandler(fn: () => boolean) {
          permissionCheckHandler = fn;
        },
      },
    };

    const electron: ElectronModuleLike = {
      app: {
        requestSingleInstanceLock: vi.fn(() => opts.singleInstanceLock ?? true),
        whenReady: vi.fn(async () => {}),
        getPath: (name) => (name === "userData" ? userData : home),
        quit,
        exit: vi.fn(),
        on(event, listener) {
          const list = appListeners.get(event) ?? [];
          list.push(listener);
          appListeners.set(event, list);
        },
      },
      protocol: {
        registerSchemesAsPrivileged(schemes) {
          registeredSchemes.push(...schemes);
        },
        handle: vi.fn(),
      },
      BrowserWindow: class MockBrowserWindow {
        contentView = { addChildView: vi.fn(), removeChildView: vi.fn() };
        webContents = webContentsObj;
        constructor() {
          windowCreated += 1;
        }
        loadURL = vi.fn(async () => {});
        minimize = vi.fn();
        maximize = vi.fn();
        unmaximize = vi.fn();
        isMaximized = vi.fn(() => false);
        close = vi.fn();
        show = show;
        focus = focus;
        getContentBounds = () => ({ width: 1200, height: 820 });
        on(event: string, fn: (...args: unknown[]) => void) {
          const list = winListeners.get(event) ?? [];
          list.push(fn);
          winListeners.set(event, list);
        }
      },
      WebContentsView: class MockWebContentsView {
        webContents = {
          loadURL: vi.fn(async () => {}),
          on: vi.fn(),
          setWindowOpenHandler: vi.fn(),
          close: vi.fn(),
        };
        setBounds = vi.fn();
        setVisible = vi.fn();
      },
      ipcMain: {
        handle(channel, listener) {
          ipcHandlers.set(channel, listener);
        },
      },
      dialog: {
        showOpenDialog: vi.fn(async () => ({ canceled: true, filePaths: [] })),
      },
      safeStorage: {
        isEncryptionAvailable: () => true,
        encryptString: (plain) => Buffer.from(`enc:${plain}`, "utf8"),
        decryptString: (buf) => buf.toString("utf8").replace(/^enc:/, ""),
      },
      shell: {
        openExternal: vi.fn(async () => {}),
        showItemInFolder: vi.fn(),
      },
    };

    return {
      electron,
      appListeners,
      winListeners,
      webContentsListeners,
      ipcHandlers,
      registeredSchemes,
      webContentsObj,
      quit,
      focus,
      show,
      getWindowCreated: () => windowCreated,
      getChromeWindowOpenHandler: () => chromeWindowOpenHandler,
      getPermissionRequestHandler: () => permissionRequestHandler,
      getPermissionCheckHandler: () => permissionCheckHandler,
    };
  }

  it("registers app:// privileged scheme synchronously and exits early if single-instance lock is denied", async () => {
    const mock = makeMockElectron({ singleInstanceLock: false });
    registerDesktopSchemes(mock.electron.protocol);
    expect(mock.registeredSchemes).toEqual([
      expect.objectContaining({ scheme: "app" }),
    ]);

    const result = await bootElectronDesktop(mock.electron);
    expect(result).toBeNull();
    expect(mock.quit).toHaveBeenCalledTimes(1);
    expect(mock.getWindowCreated()).toBe(0);
  });

  it("enforces chrome window nav/popup/permission guards, sender pinning, second-instance focus, open-url preventDefault, and idempotent before-quit/will-quit stop", async () => {
    const mock = makeMockElectron({ singleInstanceLock: true });
    const exchangeAuthCode = vi.fn(async ({ instanceOrigin }) => ({
      sessionToken: "tok_exchanged_real",
      instanceOrigin,
    }));

    const booted = await bootElectronDesktop(mock.electron, {
      exchangeAuthCode,
    });
    expect(booted).not.toBeNull();

    // Chrome window denies external navigation, popups, and OS permission requests.
    const preventNav = vi.fn();
    for (const fn of mock.webContentsListeners.get("will-navigate") ?? []) {
      fn({ preventDefault: preventNav }, "https://evil.example.com/phish");
    }
    expect(preventNav).toHaveBeenCalledTimes(1);
    expect(
      mock.getChromeWindowOpenHandler()?.({ url: "https://evil.example.com" }),
    ).toEqual({ action: "deny" });

    const permCallback = vi.fn();
    mock.getPermissionRequestHandler()?.(null, "media", permCallback);
    expect(permCallback).toHaveBeenCalledWith(false);
    expect(mock.getPermissionCheckHandler()?.()).toBe(false);

    // IPC rejects mismatched event.sender even when senderFrame.url claims app://desktop.
    await expect(
      mock.ipcHandlers.get("app:status")?.(
        {
          sender: { forged: true },
          senderFrame: { url: "app://desktop/index.html", isMainFrame: true },
        },
        {},
      ),
    ).rejects.toThrow();

    // Second-instance focuses main window; open-url prevents default cleanly.
    for (const fn of mock.appListeners.get("second-instance") ?? []) {
      fn({}, ["OpenArtifacts", "open-artifacts://auth/callback?code=abc"]);
    }
    expect(mock.focus).toHaveBeenCalledTimes(1);

    const preventOpenUrl = vi.fn();
    for (const fn of mock.appListeners.get("open-url") ?? []) {
      fn(
        { preventDefault: preventOpenUrl },
        "open-artifacts://auth/callback?code=abc",
      );
    }
    expect(preventOpenUrl).toHaveBeenCalledTimes(1);

    // before-quit (clean) routes through handleCloseAttempt and will-quit stops idempotently.
    const preventCleanQuit = vi.fn();
    for (const fn of mock.appListeners.get("before-quit") ?? []) {
      fn({ preventDefault: preventCleanQuit });
    }
    await flushMicrotasks();
    expect(preventCleanQuit).toHaveBeenCalledTimes(1);
    expect(mock.quit).toHaveBeenCalledTimes(1);

    const preventRuntimeCleanQuit = vi.fn();
    for (const fn of mock.appListeners.get("before-quit") ?? []) {
      fn({ preventDefault: preventRuntimeCleanQuit });
    }
    expect(preventRuntimeCleanQuit).not.toHaveBeenCalled();

    for (const fn of mock.appListeners.get("will-quit") ?? []) {
      fn();
    }
  });

  it("blocks external before-quit (Cmd+Q / Dock Quit) via Quit Guard when tabs are dirty and allows runtime-approved quit", async () => {
    const mock = makeMockElectron({ singleInstanceLock: true });
    const booted = await bootElectronDesktop(mock.electron);
    expect(booted).not.toBeNull();
    if (!booted) return;

    const dirtyTab = booted.runtime.tabManager.openTab(
      "https://open-artifacts.app/a/draft-1",
      "Unsaved Draft",
    );
    booted.runtime.tabManager.markTabDirty(dirtyTab.id, true);

    // External Cmd+Q / Dock Quit fires before-quit before windows close.
    const preventFirstQuit = vi.fn();
    for (const fn of mock.appListeners.get("before-quit") ?? []) {
      fn({ preventDefault: preventFirstQuit });
    }
    await flushMicrotasks();

    expect(preventFirstQuit).toHaveBeenCalledTimes(1);
    expect(mock.quit).not.toHaveBeenCalled();
    expect(mock.webContentsObj.send).toHaveBeenCalledWith("app:quit-guard", {
      dirtyTabs: [expect.objectContaining({ id: dirtyTab.id, dirty: true })],
    });

    // Runtime & SQLite remain alive until user confirms quit.
    const folders = await mock.ipcHandlers.get("folders:list")?.(
      {
        sender: mock.webContentsObj,
        senderFrame: { url: "app://desktop/index.html", isMainFrame: true },
      },
      {},
    );
    expect(Array.isArray(folders)).toBe(true);

    // User chooses "quit-anyway" in Quit Guard -> runtime initiates app.quit().
    await mock.ipcHandlers.get("app:quit-decision")?.(
      {
        sender: mock.webContentsObj,
        senderFrame: { url: "app://desktop/index.html", isMainFrame: true },
      },
      { decision: "quit-anyway" },
    );
    expect(mock.quit).toHaveBeenCalledTimes(1);

    // Subsequent runtime-initiated before-quit proceeds without preventDefault().
    const preventApprovedQuit = vi.fn();
    for (const fn of mock.appListeners.get("before-quit") ?? []) {
      fn({ preventDefault: preventApprovedQuit });
    }
    expect(preventApprovedQuit).not.toHaveBeenCalled();
    for (const fn of mock.appListeners.get("will-quit") ?? []) {
      fn();
    }
  });
});
