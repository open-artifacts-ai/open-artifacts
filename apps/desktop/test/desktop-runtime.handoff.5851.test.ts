import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createDesktopRuntime,
  type DesktopRuntimeOptions,
  type HostWebContentsViewAdapter,
} from "../src/main/desktop-runtime.ts";

describe("DesktopRuntime open-artifacts://handoff security & routing (#5851)", () => {
  const tempDirs: string[] = [];
  const runtimes: Array<{ stop(): void }> = [];

  afterEach(() => {
    while (runtimes.length > 0) runtimes.pop()?.stop();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeHarness(
    overrides: {
      fetchFn?: typeof fetch;
      windowHost?: Partial<DesktopRuntimeOptions["windowHost"]>;
    } = {},
  ) {
    const dir = mkdtempSync(join(tmpdir(), "oa-handoff-5851-"));
    tempDirs.push(dir);

    const store = new Map<string, Buffer>();
    const sentToChrome: Array<{ channel: string; payload: unknown }> = [];
    const notices: string[] = [];
    const busStart = vi.fn();
    const busStop = vi.fn(async () => {});
    const fetchCalls: string[] = [];
    const ipcHandlers = new Map<
      string,
      (event: unknown, payload: unknown) => Promise<unknown> | unknown
    >();

    const createView = (): HostWebContentsViewAdapter => ({
      setBounds: vi.fn(),
      setVisible: vi.fn(),
      loadURL: vi.fn(),
      onWillNavigate: vi.fn(),
      onWillRedirect: vi.fn(),
      onWillFrameNavigate: vi.fn(),
      setWindowOpenHandler: vi.fn(),
      destroy: vi.fn(),
    });

    const defaultFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      fetchCalls.push(url);
      if (url.endsWith("/auth/desktop/token")) {
        return new Response(
          JSON.stringify({
            session_token: "oa_handoff_pat_123",
            token_id: "tok_handoff_1",
            bus_machine: {
              machine_id: "mach_1",
              machine_token: "mtok_1",
              hub: new URL(url).origin,
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.endsWith("/api/v1/me")) {
        return new Response(
          JSON.stringify({
            flags: {
              "onboarding.desktop_first": true,
              "memory.enabled": true,
              "onboarding.context_bootstrap": true,
              "desktop.local_sync": false,
            },
            instance: { hosted: true },
            user: { role: "owner" },
            auth: { readOnly: false },
            canConnect: true,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("{}", { status: 404 });
    });

    const expectedSender = { id: 1 };
    let savedOrigin: string | null = null;
    const runtime = createDesktopRuntime({
      homeUrl: "https://hq.open-artifacts.app/",
      allowedInstanceOrigins: ["https://hq.open-artifacts.app"],
      syncDbPath: join(dir, "sync.sqlite"),
      flagPollIntervalMs: 0,
      platform: "darwin",
      detectConnectorsFn: vi.fn(async () => []),
      connectConnectorFn: vi.fn(async (id) => ({
        ok: true as const,
        id,
        status: "connected" as const,
        configPath: null,
        changed: true,
      })),
      fetchFn: (overrides.fetchFn ?? defaultFetch) as typeof fetch,
      ipcMain: {
        handle: vi.fn((channel, handler) => {
          ipcHandlers.set(channel, handler);
        }),
      },
      expectedSender,
      safeStorage: {
        isEncryptionAvailable: () => true,
        encryptString: (s: string) => Buffer.from(s, "utf8"),
        decryptString: (b: Buffer) => b.toString("utf8"),
      },
      tokenStore: {
        get: (k: string) => store.get(k) ?? null,
        set: (k: string, v: Buffer) => {
          store.set(k, v);
        },
        delete: (k: string) => {
          store.delete(k);
        },
      },
      instanceConfigStore: {
        getInstanceOrigin: () => savedOrigin,
        setInstanceOrigin: (o: string | null) => {
          savedOrigin = o;
        },
      },
      dialog: {
        showOpenDialog: vi.fn(async () => ({ canceled: true, filePaths: [] })),
      },
      shell: {
        openExternal: vi.fn(async () => {}),
        showItemInFolder: vi.fn(),
      },
      createView,
      windowHost: {
        minimize: vi.fn(),
        maximize: vi.fn(),
        close: vi.fn(),
        focus: vi.fn(),
        getContentBounds: () => ({ width: 1200, height: 800 }),
        showLinkNotice: (reason) => {
          notices.push(reason);
        },
        sendToChrome: (channel, payload) => {
          sentToChrome.push({ channel, payload });
        },
        ...overrides.windowHost,
      },
      appHost: {
        quitNow: vi.fn(),
        restartToUpdate: vi.fn(async () => {}),
      },
      busSupervisor: {
        start: busStart,
        stop: busStop,
        getStatus: () => ({
          state: "stopped",
          pid: null,
          restarts: 0,
          lastExitCode: null,
          lastError: null,
        }),
      },
      signInRunner: vi.fn(async () => ({
        instanceOrigin: "https://hq.open-artifacts.app",
        sessionToken: "oa_initial",
        tokenId: "tok_initial",
      })),
    });
    runtimes.push(runtime);
    return {
      runtime,
      store,
      sentToChrome,
      notices,
      busStart,
      fetchCalls,
      ipcHandlers,
      expectedSender,
      setSavedOrigin: (o: string | null) => {
        savedOrigin = o;
      },
    };
  }

  const code = "c".repeat(43);

  it("blocks arbitrary-origin handoff when signed out and no user confirmation hook exists (fail closed)", async () => {
    const h = makeHarness();
    h.runtime.handleWorkspaceLink(
      `open-artifacts://handoff?origin=${encodeURIComponent("https://evil.example.com")}&code=${code}`,
    );
    await vi.waitFor(() => expect(h.notices).toContain("handoff_blocked"));
    expect(h.fetchCalls).toEqual([]);
    expect(h.busStart).not.toHaveBeenCalled();
  });

  it("blocks untrusted-origin handoff when the user cancels confirmation", async () => {
    const confirmHandoffOrigin = vi.fn(async () => false);
    const h = makeHarness({
      windowHost: {
        minimize: vi.fn(),
        maximize: vi.fn(),
        close: vi.fn(),
        focus: vi.fn(),
        getContentBounds: () => ({ width: 1200, height: 800 }),
        confirmHandoffOrigin,
        sendToChrome: vi.fn(),
      },
    });
    h.runtime.handleWorkspaceLink(
      `open-artifacts://handoff?origin=${encodeURIComponent("https://evil.example.com")}&code=${code}`,
    );
    await vi.waitFor(() =>
      expect(confirmHandoffOrigin).toHaveBeenCalledWith(
        "https://evil.example.com",
      ),
    );
    expect(h.fetchCalls).toEqual([]);
    expect(h.busStart).not.toHaveBeenCalled();
  });

  it("redeems handoff after explicit confirmation, awaits /api/v1/me flags, and pushes screen: onboarding with desktopFirstOnboarding=true, then blocks hijack from another origin", async () => {
    const confirmHandoffOrigin = vi.fn(async () => true);
    const sent: Array<{ channel: string; payload: unknown }> = [];
    const notices: string[] = [];
    const h = makeHarness({
      windowHost: {
        minimize: vi.fn(),
        maximize: vi.fn(),
        close: vi.fn(),
        focus: vi.fn(),
        getContentBounds: () => ({ width: 1200, height: 800 }),
        confirmHandoffOrigin,
        showLinkNotice: (reason) => {
          notices.push(reason);
        },
        sendToChrome: (channel, payload) => {
          sent.push({ channel, payload });
        },
      },
    });
    h.runtime.handleWorkspaceLink(
      `open-artifacts://handoff?origin=${encodeURIComponent("https://hq.open-artifacts.app")}&code=${code}`,
    );
    await vi.waitFor(() =>
      expect(sent).toContainEqual({
        channel: "app:state-changed",
        payload: {
          screen: "onboarding",
          desktopFirstOnboarding: true,
          contextBootstrapEnabled: true,
        },
      }),
    );
    expect(confirmHandoffOrigin).toHaveBeenCalledWith(
      "https://hq.open-artifacts.app",
    );
    expect(h.busStart).toHaveBeenCalledTimes(1);

    // Once signed in to hq.open-artifacts.app, a handoff for another origin is strictly blocked!
    const callsBefore = h.fetchCalls.length;
    h.runtime.handleWorkspaceLink(
      `open-artifacts://handoff?origin=${encodeURIComponent("https://evil.example.com")}&code=${code}`,
    );
    expect(notices).toContain("handoff_blocked");
    expect(h.fetchCalls.length).toBe(callsBefore);
    expect(h.busStart).toHaveBeenCalledTimes(1);
    expect(confirmHandoffOrigin).toHaveBeenCalledTimes(1);
  });

  it("surfaces visible error notice (handoff_failed) when handoff token exchange fails", async () => {
    const h = makeHarness({
      fetchFn: vi.fn(
        async () => new Response("{}", { status: 400 }),
      ) as typeof fetch,
    });
    h.setSavedOrigin("https://hq.open-artifacts.app");
    h.runtime.handleWorkspaceLink(
      `open-artifacts://handoff?origin=${encodeURIComponent("https://hq.open-artifacts.app")}&code=${code}`,
    );
    await vi.waitFor(() => expect(h.notices).toContain("handoff_failed"));
    expect(h.busStart).not.toHaveBeenCalled();
  });

  it("holds a cold-launch workspace link until interactive sign-in and opens directly on the requested page (P37)", async () => {
    const h = makeHarness();
    const target = "https://hq.open-artifacts.app/inbox?filter=mine#first";
    h.runtime.handleWorkspaceLink(
      `open-artifacts://open?url=${encodeURIComponent(target)}`,
    );
    expect(h.runtime.tabManager.listTabs().some((t) => t.url === target)).toBe(
      false,
    );

    const startSignIn = h.ipcHandlers.get("auth:start-sign-in");
    expect(startSignIn).toBeDefined();
    await startSignIn?.(
      {
        sender: h.expectedSender,
        senderFrame: { url: "app://desktop/index.html", isMainFrame: true },
      },
      { instanceOrigin: "https://hq.open-artifacts.app" },
    );

    expect(h.runtime.tabManager.listTabs().some((t) => t.url === target)).toBe(
      true,
    );
    expect(h.sentToChrome).toContainEqual({
      channel: "app:state-changed",
      payload: { screen: "workspace" },
    });
  });

  it("focuses cleanly on exact open-artifacts://focus and never focuses on malformed focus variants (#6091)", async () => {
    const focus = vi.fn();
    const h = makeHarness({ windowHost: { focus } });
    const startSignIn = h.ipcHandlers.get("auth:start-sign-in");
    await startSignIn?.(
      {
        sender: h.expectedSender,
        senderFrame: { url: "app://desktop/index.html", isMainFrame: true },
      },
      { instanceOrigin: "https://hq.open-artifacts.app" },
    );
    const tabsBefore = h.runtime.tabManager.listTabs().map((t) => t.url);
    focus.mockClear();

    h.runtime.handleWorkspaceLink("open-artifacts://focus");
    expect(focus).toHaveBeenCalledTimes(1);
    expect(h.notices).toEqual([]);
    expect(h.runtime.tabManager.listTabs().map((t) => t.url)).toEqual(
      tabsBefore,
    );

    focus.mockClear();
    for (const malformed of [
      " open-artifacts://focus ",
      "open-artifacts://fo\tcus",
      "open-artifacts://focus extra",
      "open-artifacts://focus\textra",
      "open-artifacts://focus\n",
      "open-artifacts://focus/",
      "open-artifacts://focus/extra/..",
      "open-artifacts://focus?token=leaked",
      "open-artifacts://focus#frag",
      "open-artifacts://focus:443",
      "open-artifacts://user@focus",
    ]) {
      h.runtime.handleWorkspaceLink(malformed);
    }
    expect(focus).not.toHaveBeenCalled();
    expect(h.notices).toEqual([]);
    expect(h.runtime.tabManager.listTabs().map((t) => t.url)).toEqual(
      tabsBefore,
    );
  });
});
