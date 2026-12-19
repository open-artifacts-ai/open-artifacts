import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const isWorkspaceBundle = (p: unknown) =>
    typeof p === "string" &&
    /(?:^|[\\/])src[\\/]main[\\/]workspace\.js$/.test(p);
  return {
    ...actual,
    existsSync: (p: Parameters<typeof actual.existsSync>[0]) =>
      isWorkspaceBundle(p) ? true : actual.existsSync(p),
    readFileSync: ((
      p: Parameters<typeof actual.readFileSync>[0],
      opts?: Parameters<typeof actual.readFileSync>[1],
    ) =>
      isWorkspaceBundle(p)
        ? "/* workspace bundle stub for test */"
        : actual.readFileSync(p, opts)) as typeof actual.readFileSync,
  };
});

import {
  createDesktopRuntime,
  type HostWebContentsViewAdapter,
} from "../src/main/desktop-runtime.ts";
import {
  bootElectronDesktop,
  type ElectronModuleLike,
} from "../src/main/electron-main.ts";
import type { IpcInvokeEvent } from "../src/main/ipc-router.ts";
import { workspaceDocument } from "../src/main/workspace-document.ts";
import {
  isWorkspaceDocument,
  registerWorkspaceIpc,
  type WorkspaceContents,
} from "../src/main/workspace-ipc.ts";

const ORIGINS = [
  { label: "hosted", origin: "https://hq.open-artifacts.app" },
  { label: "self-hosted", origin: "https://artifacts.example.com" },
] as const;

describe("swipe navigation integration (hosted & self-hosted)", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    vi.useRealTimers();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeTempDir(prefix: string) {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  for (const { label, origin } of ORIGINS) {
    it(`workspaceDocument injects initial history, dedups setHistory, calls cancelSwipe/cancelUncommittedSwipe, and stops on reset (${label})`, async () => {
      const scripts: string[] = [];
      let resolveNext: ((v: unknown) => void) | undefined;
      const executeJavaScript = vi.fn(async (code: string) => {
        scripts.push(code);
        if (code.includes(".next()")) {
          return new Promise((resolve) => {
            resolveNext = resolve;
          });
        }
        return undefined;
      });
      const contents: WorkspaceContents & {
        mainFrame: WorkspaceContents["mainFrame"] & {
          executeJavaScript: typeof executeJavaScript;
        };
      } = {
        mainFrame: {
          url: `${origin}/a/doc-1`,
          origin,
          send: vi.fn(),
          executeJavaScript,
        },
        isDestroyed: () => false,
      };
      expect(isWorkspaceDocument(contents, origin)).toBe(true);

      let authorized = true;
      let history = { canGoBack: true, canGoForward: false };
      const doc = workspaceDocument(
        contents,
        "globalThis.Workspace={install(){}};",
        true,
        () => authorized,
        () => history,
      );

      const running = doc.notify(async () => undefined);
      await Promise.resolve();
      expect(scripts[0]).toContain('{"canGoBack":true,"canGoForward":false}');

      // Same state is deduplicated.
      scripts.length = 0;
      doc.setHistory({ canGoBack: true, canGoForward: false });
      expect(scripts).toHaveLength(0);

      // Changed state pushes setHistory.
      history = { canGoBack: true, canGoForward: true };
      doc.setHistory(history);
      expect(scripts).toHaveLength(1);
      expect(scripts[0]).toContain("?.setHistory(true,true)");

      // cancelSwipe and cancelUncommittedSwipe forward cleanly while authorized.
      doc.cancelSwipe();
      expect(scripts.at(-1)).toContain("?.cancelSwipe()");

      doc.cancelUncommittedSwipe();
      expect(scripts.at(-1)).toContain("?.cancelUncommittedSwipe()");

      // After reset or unauthorized, calls are no-ops.
      doc.reset();
      authorized = false;
      scripts.length = 0;
      doc.setHistory({ canGoBack: false, canGoForward: false });
      doc.cancelSwipe();
      doc.cancelUncommittedSwipe();
      expect(scripts).toHaveLength(0);

      resolveNext?.(undefined);
      await running;
    });

    it(`registerWorkspaceIpc forwards optional wheel/key source (${label})`, async () => {
      const handlers = new Map<
        string,
        (event: IpcInvokeEvent, payload: unknown) => Promise<unknown>
      >();
      const navigateHistory = vi.fn();
      const contents: WorkspaceContents = {
        mainFrame: { url: `${origin}/inbox`, origin, send: vi.fn() },
        isDestroyed: () => false,
      };
      registerWorkspaceIpc({
        ipcMain: {
          handle: (channel, fn) => {
            handlers.set(channel, fn);
          },
        },
        dialog: {
          showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
        },
        navigateHistory,
        origin: () => origin,
        generation: () => 1,
        contents: () => [contents],
        state: () => ({ liveAgentCount: 0, connectedAppCount: 0, folders: [] }),
        showPanel: vi.fn(),
        addFolder: async () => {},
        openTab: vi.fn(),
      });

      const dispatch = handlers.get("workspace:request");
      const event: IpcInvokeEvent = {
        sender: contents,
        senderFrame: contents.mainFrame,
      };
      await dispatch?.(event, {
        action: "history",
        direction: "back",
        source: "wheel",
      });
      await dispatch?.(event, {
        action: "history",
        direction: "forward",
        source: "key",
      });
      await dispatch?.(event, { action: "history", direction: "back" });
      await expect(
        dispatch?.(event, {
          action: "history",
          direction: "back",
          source: "invalid",
        }),
      ).rejects.toThrow("Invalid workspace request");

      expect(navigateHistory.mock.calls).toEqual([
        [contents, "back", "wheel"],
        [contents, "forward", "key"],
        [contents, "back", undefined],
      ]);
    });
  }

  it("propagates setHistoryState to active vs inactive tabs, calls cancelSwipe on clearWorkspace, and notifies onWheelHistoryCommit only for wheel commits", async () => {
    const dataDir = makeTempDir("oa-rt-swipe-");
    const ipcHandlers = new Map<
      string,
      (event: IpcInvokeEvent, payload: unknown) => Promise<unknown>
    >();
    const onWheelHistoryCommit = vi.fn();
    const updateHistory = vi.fn();
    const views: Array<{
      url: string;
      canBack: boolean;
      canForward: boolean;
      fireUrlChange: (url: string) => void;
      setHistoryState: ReturnType<typeof vi.fn>;
      cancelSwipe: ReturnType<typeof vi.fn>;
      workspaceContents: WorkspaceContents;
    }> = [];

    const chromeSender = { id: "chrome" };
    const runtime = createDesktopRuntime({
      homeUrl: "https://hq.open-artifacts.app/",
      homeDir: dataDir,
      allowedInstanceOrigins: ["https://hq.open-artifacts.app"],
      platform: "darwin",
      syncDbPath: join(dataDir, "local-sync.sqlite"),
      ipcMain: {
        handle: (channel, fn) => {
          ipcHandlers.set(channel, fn);
        },
      },
      expectedSender: chromeSender,
      dialog: {
        showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
      },
      windowHost: {
        updateHistory,
        onWheelHistoryCommit,
        minimize: vi.fn(),
        maximize: vi.fn(),
        close: vi.fn(),
        focus: vi.fn(),
        getContentBounds: () => ({ width: 1200, height: 800 }),
        sendToChrome: vi.fn(),
      },
      safeStorage: {
        isEncryptionAvailable: async () => true,
        encryptString: async (plain) => Buffer.from(plain),
        decryptString: async (buf) => buf.toString("utf8"),
      },
      tokenStore: {
        get: () => Buffer.from("tok_test"),
        set: () => {},
        delete: () => {},
      },
      createView: (): HostWebContentsViewAdapter => {
        const entry = {
          url: "https://hq.open-artifacts.app/inbox",
          canBack: false,
          canForward: false,
          fireUrlChange: (_url: string) => {},
          setHistoryState: vi.fn(),
          cancelSwipe: vi.fn(),
          workspaceContents: {
            mainFrame: {
              url: "https://hq.open-artifacts.app/inbox",
              origin: "https://hq.open-artifacts.app",
              send: vi.fn(),
            },
            isDestroyed: () => false,
          },
        };
        views.push(entry);
        return {
          workspaceContents: entry.workspaceContents,
          setHistoryState: entry.setHistoryState,
          cancelSwipe: entry.cancelSwipe,
          loadURL: async (url) => {
            entry.url = url;
            entry.workspaceContents.mainFrame.url = url;
          },
          setBounds: vi.fn(),
          setVisible: vi.fn(),
          destroy: vi.fn(),
          navigationHistory: {
            canGoBack: () => entry.canBack,
            canGoForward: () => entry.canForward,
            goBack: () => {
              entry.canBack = false;
              entry.canForward = true;
            },
            goForward: () => {
              entry.canForward = false;
              entry.canBack = true;
            },
            clear: () => {
              entry.canBack = false;
              entry.canForward = false;
            },
          },
          onReady: () => {},
          onTitle: () => {},
          onLoadFailure: () => {},
          onNavigation: (cb) => {
            entry.fireUrlChange = (url) => cb(url, null);
          },
          onWillNavigate: () => {},
          onWillRedirect: () => {},
          onWillFrameNavigate: () => {},
          setWindowOpenHandler: () => {},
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
      disconnectConnectorFn: async (id) => ({
        ok: true,
        id,
        status: "disconnected",
        configPath: null,
        changed: true,
      }),
      instanceConfigStore: {
        getInstanceOrigin: () => "https://hq.open-artifacts.app",
        setInstanceOrigin: () => {},
      },
      hasWebSession: undefined,
      shell: { openExternal: vi.fn(), showItemInFolder: vi.fn() },
      appHost: {
        quitNow: vi.fn(),
        restartToUpdate: async () => {},
      },
      signInRunner: async () => {
        throw new Error("unused");
      },
    });

    try {
      runtime.start();
      await ipcHandlers.get("app:set-view-visible")?.(
        {
          sender: chromeSender,
          senderFrame: { url: "app://desktop/index.html", isMainFrame: true },
        },
        { visible: true },
      );
      await expect
        .poll(() => {
          const home = views[0];
          if (!home) return false;
          home.canBack = true;
          home.canForward = false;
          home.fireUrlChange(home.url);
          runtime.handleWindowResize();
          return updateHistory.mock.calls.at(-1)?.[0] === true;
        })
        .toBe(true);

      // Open a second tab so we have an active tab and an inactive tab.
      const home = views[0];
      expect(home).toBeDefined();
      home.canBack = true;
      home.canForward = false;
      home.fireUrlChange(home.url);
      runtime.handleWindowResize();

      expect(updateHistory).toHaveBeenLastCalledWith(true, false);
      expect(home.setHistoryState).toHaveBeenLastCalledWith(true, false);

      runtime.tabManager.openTab("https://hq.open-artifacts.app/a/second");
      const second = views[1];
      expect(second).toBeDefined();
      second.canBack = false;
      second.canForward = true;
      second.fireUrlChange(second.url);
      runtime.handleWindowResize();

      // Active tab gets its own state; inactive tab is forced (false, false).
      expect(home.setHistoryState).toHaveBeenLastCalledWith(false, false);
      expect(second.setHistoryState).toHaveBeenLastCalledWith(false, true);

      // Wheel history commit fires onWheelHistoryCommit; key commit does not.
      const ws = ipcHandlers.get("workspace:request");
      expect(ws).toBeDefined();
      await ws?.(
        {
          sender: second.workspaceContents,
          senderFrame: second.workspaceContents.mainFrame,
        },
        { action: "history", direction: "forward", source: "wheel" },
      );
      expect(onWheelHistoryCommit).toHaveBeenCalledTimes(1);
      expect(onWheelHistoryCommit).toHaveBeenLastCalledWith("forward");

      await ws?.(
        {
          sender: second.workspaceContents,
          senderFrame: second.workspaceContents.mainFrame,
        },
        { action: "history", direction: "back", source: "key" },
      );
      expect(onWheelHistoryCommit).toHaveBeenCalledTimes(1);
      expect(onWheelHistoryCommit).toHaveBeenLastCalledWith("forward");

      // Real clearWorkspace() via auth:sign-out cancels active gesture across views.
      home.cancelSwipe.mockClear();
      second.cancelSwipe.mockClear();
      await ipcHandlers.get("auth:sign-out")?.(
        {
          sender: chromeSender,
          senderFrame: { url: "app://desktop/index.html", isMainFrame: true },
        },
        {},
      );
      expect(home.cancelSwipe).toHaveBeenCalledTimes(1);
      expect(second.cancelSwipe).toHaveBeenCalledTimes(1);
    } finally {
      runtime.stop();
    }
  });

  it("deduplicates macOS 3-finger swipe against wheel commits within 350ms", async () => {
    vi.useFakeTimers();
    const userData = makeTempDir("oa-main-swipe-");
    const home = makeTempDir("oa-main-home-");
    mkdirSync(join(userData, "tokens"), { recursive: true });
    writeFileSync(join(userData, "tokens", "session_token.bin"), "tok_test");
    writeFileSync(
      join(userData, "instance-origin.json"),
      JSON.stringify({ instanceOrigin: "https://hq.open-artifacts.app" }),
    );
    const winListeners = new Map<string, Array<(...args: unknown[]) => void>>();
    const appListeners = new Map<string, Array<(...args: unknown[]) => void>>();
    const ipcHandlers = new Map<
      string,
      (event: IpcInvokeEvent, payload: unknown) => Promise<unknown>
    >();
    const views: Array<{
      wc: EventEmitter & {
        mainFrame: {
          url: string;
          origin: string;
          send: ReturnType<typeof vi.fn>;
        };
        isDestroyed: () => boolean;
        loadURL: ReturnType<typeof vi.fn>;
        setWindowOpenHandler: ReturnType<typeof vi.fn>;
        close: ReturnType<typeof vi.fn>;
        navigationHistory: {
          canGoBack: () => boolean;
          canGoForward: () => boolean;
          goBack: ReturnType<typeof vi.fn>;
          goForward: ReturnType<typeof vi.fn>;
          clear: ReturnType<typeof vi.fn>;
        };
      };
    }> = [];

    let canBack = true;
    const goBack = vi.fn(() => {
      canBack = false;
    });
    const goForward = vi.fn(() => {
      canBack = true;
    });

    const winWebContents = {
      mainFrame: {
        url: "app://desktop/index.html",
        executeJavaScript: vi.fn(),
      },
      send: vi.fn(),
      on: vi.fn(),
      setWindowOpenHandler: vi.fn(),
    };
    const mainScripts: string[] = [];
    const electron: ElectronModuleLike = {
      app: {
        isPackaged: true,
        requestSingleInstanceLock: () => true,
        whenReady: async () => {},
        getPath: (name) => (name === "userData" ? userData : home),
        quit: vi.fn(),
        exit: vi.fn(),
        on(event, listener) {
          const list = appListeners.get(event) ?? [];
          list.push(listener);
          appListeners.set(event, list);
        },
      },
      protocol: {
        registerSchemesAsPrivileged: vi.fn(),
        handle: vi.fn(),
      },
      BrowserWindow: class {
        contentView = { addChildView: vi.fn(), removeChildView: vi.fn() };
        webContents = winWebContents;
        loadURL = vi.fn(async () => {});
        minimize = vi.fn();
        isMinimized = () => false;
        restore = vi.fn();
        maximize = vi.fn();
        unmaximize = vi.fn();
        isMaximized = () => false;
        close = vi.fn();
        show = vi.fn();
        focus = vi.fn();
        getContentBounds = () => ({ width: 1200, height: 820 });
        on(event: string, fn: (...args: unknown[]) => void) {
          const list = winListeners.get(event) ?? [];
          list.push(fn);
          winListeners.set(event, list);
        }
      },
      WebContentsView: class {
        webContents = Object.assign(new EventEmitter(), {
          mainFrame: {
            url: "https://hq.open-artifacts.app/inbox",
            origin: "https://hq.open-artifacts.app",
            send: vi.fn(),
            executeJavaScript: vi.fn(async (code: string) => {
              mainScripts.push(code);
              if (code.includes(".next()")) {
                return new Promise(() => {});
              }
              return undefined;
            }),
          },
          isDestroyed: () => false,
          loadURL: vi.fn(async () => {}),
          setWindowOpenHandler: vi.fn(),
          close: vi.fn(),
          navigationHistory: {
            canGoBack: () => canBack,
            canGoForward: () => !canBack,
            goBack,
            goForward,
            clear: vi.fn(),
          },
        });
        setBounds = vi.fn();
        setVisible = vi.fn();
        constructor() {
          views.push({ wc: this.webContents });
        }
      },
      session: {
        fromPartition: () => ({
          cookies: {
            get: async () => [{ name: "__Host-oa_session", value: "test" }],
            set: async () => {},
            remove: async () => {},
          },
          setPermissionRequestHandler: () => {},
          setPermissionCheckHandler: () => {},
          webRequest: {
            onHeadersReceived: () => {},
            onResponseStarted: () => {},
          },
        }),
      },
      ipcMain: {
        handle(channel, fn) {
          ipcHandlers.set(channel, fn);
        },
      },
      dialog: {
        showMessageBox: vi.fn(async () => ({})),
        showOpenDialog: vi.fn(async () => ({ canceled: true, filePaths: [] })),
      },
      safeStorage: {
        isAsyncEncryptionAvailable: async () => true,
        encryptStringAsync: async (plain) => Buffer.from(plain),
        decryptStringAsync: async (buf) => ({
          result: buf.toString("utf8"),
          shouldReEncrypt: false,
        }),
      },
      shell: {
        openExternal: vi.fn(async () => {}),
        showItemInFolder: vi.fn(),
      },
    };

    const booted = await bootElectronDesktop(electron, {
      platform: "darwin",
      fetchFn: async () => Response.json({ flags: {} }),
    });
    expect(booted).not.toBeNull();
    try {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      const emitSwipe = (dir: "left" | "right") => {
        for (const fn of winListeners.get("swipe") ?? []) fn({}, dir);
      };
      // Make workspace view visible so history navigation is active.
      await ipcHandlers.get("app:set-view-visible")?.(
        {
          sender: winWebContents,
          senderFrame: { url: "app://desktop/index.html", isMainFrame: true },
        },
        { visible: true },
      );
      // Trigger a wheel-driven history commit via workspace:request.
      const ws = ipcHandlers.get("workspace:request");
      expect(ws).toBeDefined();
      const homeWc = views[0]?.wc;
      expect(homeWc).toBeDefined();
      await ws?.(
        { sender: homeWc, senderFrame: homeWc.mainFrame },
        { action: "history", direction: "back", source: "wheel" },
      );
      expect(goBack).toHaveBeenCalledTimes(1);

      // Same-direction 3-finger swipe inside 350ms is deduplicated (no double navigation).
      vi.advanceTimersByTime(100);
      emitSwipe("left");
      expect(goBack).toHaveBeenCalledTimes(1);

      // Opposite-direction 3-finger swipe proceeds immediately.
      emitSwipe("right");
      expect(goForward).toHaveBeenCalledTimes(1);

      // Same-direction swipe after 350ms also proceeds normally.
      vi.advanceTimersByTime(300);
      emitSwipe("left");
      expect(goBack).toHaveBeenCalledTimes(2);

      // Private-port iframe-wheel commits directly once active/visible/history-enabled
      // and updates direction-scoped lastWheelCommit dedup.
      await ws?.(
        { sender: homeWc, senderFrame: homeWc.mainFrame },
        { action: "history", direction: "forward", source: "iframe-wheel" },
      );
      expect(goForward).toHaveBeenCalledTimes(2);

      // Single-use direction-scoped before-input-event gate for iframe-key:
      // 1. Spoofed iframe-key without recent before-input-event Cmd+Arrow is rejected.
      await ws?.(
        { sender: homeWc, senderFrame: homeWc.mainFrame },
        { action: "history", direction: "back", source: "iframe-key" },
      );
      expect(goBack).toHaveBeenCalledTimes(2);

      // 2. Genuine before-input-event Cmd+ArrowLeft allows one matching iframe-key commit.
      homeWc.emit(
        "before-input-event",
        {},
        {
          type: "keyDown",
          key: "ArrowLeft",
          meta: true,
          shift: false,
          alt: false,
          control: false,
          isComposing: false,
        },
      );
      await ws?.(
        { sender: homeWc, senderFrame: homeWc.mainFrame },
        { action: "history", direction: "forward", source: "iframe-key" },
      );
      expect(goForward).toHaveBeenCalledTimes(2);
      await ws?.(
        { sender: homeWc, senderFrame: homeWc.mainFrame },
        { action: "history", direction: "back", source: "iframe-key" },
      );
      expect(goBack).toHaveBeenCalledTimes(3);
      // Consumed token cannot be replayed.
      await ws?.(
        { sender: homeWc, senderFrame: homeWc.mainFrame },
        { action: "history", direction: "back", source: "iframe-key" },
      );
      expect(goBack).toHaveBeenCalledTimes(3);

      // 3. Non-vacuous did-navigate-in-page check: ensure workspaceDocument has
      // initialized `current` (via notify/dom-ready), then assert
      // cancelUncommittedSwipe() IS emitted and hard cancelSwipe() is NOT emitted.
      homeWc.emit("dom-ready");
      await Promise.resolve();
      await Promise.resolve();
      expect(mainScripts.join("\n")).toContain("Workspace.install(");
      mainScripts.length = 0;
      homeWc.emit(
        "did-navigate-in-page",
        {},
        "https://hq.open-artifacts.app/inbox",
        true,
      );
      expect(
        mainScripts.some((s) => s.includes("?.cancelUncommittedSwipe()")),
      ).toBe(true);
      expect(mainScripts.some((s) => s.includes("?.cancelSwipe()"))).toBe(
        false,
      );
    } finally {
      booted?.runtime?.stop();
    }
  });
});
