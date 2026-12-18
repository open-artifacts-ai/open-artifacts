import {
  type HardenedWebPreferences,
  PARTITION_LOCAL_PAGES,
  PARTITION_SERVERS,
  type WindowOpenDisposition,
} from "@oa/desktop-core";
import { describe, expect, it, vi } from "vitest";
import {
  createTabManager,
  type FrameNavigation,
  QUIT_FLUSH_TIMEOUT_MS,
  type WebContentsViewAdapter,
} from "../src/main/tab-manager.ts";

class FakeView implements WebContentsViewAdapter {
  loadedUrls: string[] = [];
  destroyed = false;
  willNavigate?: (e: { preventDefault: () => void }, url: string) => void;
  navigation?: (url: string, csp: string | null) => void;
  willRedirect?: (details: FrameNavigation) => void;
  willFrameNavigate?: (details: FrameNavigation) => void;
  windowOpenHandler?: (details: {
    url: string;
    disposition: WindowOpenDisposition;
  }) => { action: "deny" };

  constructor(readonly webPreferences: HardenedWebPreferences) {}

  loadURL(url: string): void {
    this.loadedUrls.push(url);
  }
  onWillNavigate(
    handler: (e: { preventDefault: () => void }, url: string) => void,
  ): void {
    this.willNavigate = handler;
  }
  onNavigation(handler: (url: string, csp: string | null) => void): void {
    this.navigation = handler;
  }
  onWillRedirect(handler: (details: FrameNavigation) => void): void {
    this.willRedirect = handler;
  }
  onWillFrameNavigate(handler: (details: FrameNavigation) => void): void {
    this.willFrameNavigate = handler;
  }
  setWindowOpenHandler(
    handler: (details: { url: string; disposition: WindowOpenDisposition }) => {
      action: "deny";
    },
  ): void {
    this.windowOpenHandler = handler;
  }
  destroy(): void {
    this.destroyed = true;
  }
}

describe("multi-tab WebContentsView manager, overflow & 3s quit guard", () => {
  it("uses native history for the active tab only, including same-URL pushes", async () => {
    const changed = vi.fn();
    const views: FakeView[] = [];
    const history = {
      canGoBack: vi.fn(() => false),
      canGoForward: vi.fn(() => false),
      goBack: vi.fn(),
      goForward: vi.fn(),
      clear: vi.fn(),
    };
    const origin = "https://artifacts.example.com";
    const manager = createTabManager({
      homeUrl: `${origin}/`,
      allowedInstanceOrigins: [origin],
      openExternal: vi.fn(),
      onTabsChanged: changed,
      createView(prefs) {
        const view = new FakeView(prefs);
        if (!views.length) Object.assign(view, { navigationHistory: history });
        views.push(view);
        return view;
      },
    });
    await manager.navigateHome(`${origin}/`);
    expect(history.clear).toHaveBeenCalledOnce();
    expect(manager.navigateHistory("back")).toBe(false);
    const home = views[0];
    home?.navigation?.(`${origin}/inbox`, "");
    changed.mockClear();
    history.canGoBack.mockReturnValue(true);
    home?.navigation?.(`${origin}/inbox`, null);
    expect(changed).toHaveBeenCalledOnce();
    expect(manager.getTabBarSnapshot().homeTab).toMatchObject({
      canGoBack: true,
      canGoForward: false,
    });
    expect(manager.navigateHistory("back")).toBe(true);
    expect(history.goBack).toHaveBeenCalledOnce();
    history.canGoForward.mockReturnValue(true);
    manager.openTab(`${origin}/a/other`);
    expect(manager.navigateHistory("forward")).toBe(false);
    manager.activateTab(manager.getTabBarSnapshot().homeTab.id);
    expect(manager.navigateHistory("forward")).toBe(true);
    expect(history.goForward).toHaveBeenCalledOnce();
  });

  it.each(["server", "local-page"])(
    "tracks and retries a failed %s tab without accepting a new URL",
    async (zone) => {
      const loads: string[] = [];
      const changes: boolean[] = [];
      const external: string[] = [];
      let offline = true;
      let failed!: () => void;
      const failure = new Promise<void>((resolve) => {
        failed = resolve;
      });
      const mgr = createTabManager({
        homeUrl: "https://artifacts.example.com/",
        allowedInstanceOrigins: ["https://artifacts.example.com"],
        localPreviewOrigin: "http://127.0.0.1:49152",
        deferHomeLoad: true,
        openExternal: (url) => external.push(url),
        onLoadStateChanged: () => {
          changes.push(Boolean(mgr.listTabs()[1]?.loadFailed));
          failed();
        },
        createView: (prefs) =>
          Object.assign(new FakeView(prefs), {
            loadURL: async (url: string) => {
              loads.push(url);
              if (offline) throw new Error("net::ERR_CONNECTION_REFUSED");
            },
          }),
      });
      const tab =
        zone === "server"
          ? mgr.openTab("https://artifacts.example.com/a/one")
          : mgr.openLocalPreview("http://127.0.0.1:49152/preview.html");
      await failure;
      expect(changes).toEqual([true]);
      expect(mgr.listTabs()[1]?.loadError).toEqual({
        url: tab.url,
        code: "ERR_CONNECTION_REFUSED",
      });
      expect(mgr.openExternally("unknown")).toBe(false);
      expect(mgr.openExternally(tab.id)).toBe(zone === "server");
      expect(external).toEqual(zone === "server" ? [tab.url] : []);
      expect(await mgr.retryTab("unknown")).toBe(false);
      offline = false;
      expect(await mgr.retryTab(tab.id)).toBe(true);
      expect(changes).toEqual([true, false]);
      expect(mgr.listTabs()[1]?.loadError).toBeUndefined();
      expect(mgr.openExternally(tab.id)).toBe(false);
      expect(loads).toEqual([tab.url, tab.url]);
      expect(await mgr.retryTab(tab.id)).toBe(false);
    },
  );

  it("scopes frame grants to the declaring view, document and still-allowed instance", () => {
    const views: FakeView[] = [];
    const instance = "https://workspace.test";
    const content = "https://content.test";
    const third = "https://third.test";
    const policy = `frame-src 'self' ${content}`;
    const openExternal = vi.fn();
    let allowed = [instance];
    const manager = createTabManager({
      homeUrl: instance,
      allowedInstanceOrigins: () => allowed,
      openExternal,
      createView: (prefs) => {
        const view = new FakeView(prefs);
        views.push(view);
        return view;
      },
    });
    manager.openTab(`${instance}/a/example`);
    const [home, tab] = views;
    const preventDefault = vi.fn();
    const frame = {
      preventDefault,
      url: `${content}/view`,
      isMainFrame: false,
    };
    home.navigation?.(instance, policy);
    home.willFrameNavigate?.(frame);
    home.navigation?.(`${instance}/a/example`, null);
    home.willRedirect?.(frame);
    expect(preventDefault).not.toHaveBeenCalled();

    tab.willFrameNavigate?.(frame);
    home.willRedirect?.({ ...frame, url: third });
    home.willRedirect?.({ ...frame, isMainFrame: true });
    expect(preventDefault).toHaveBeenCalledTimes(3);
    expect(openExternal).not.toHaveBeenCalled();
    home.willFrameNavigate?.({ ...frame, isMainFrame: true });
    expect(openExternal).toHaveBeenCalledWith(frame.url);

    preventDefault.mockClear();
    allowed = [];
    home.willFrameNavigate?.(frame);
    allowed = [instance];
    home.navigation?.(instance, "");
    home.willFrameNavigate?.(frame);
    home.navigation?.(third, policy);
    home.willFrameNavigate?.(frame);
    expect(preventDefault).toHaveBeenCalledTimes(3);
  });

  it("pins non-closable Home tab, enforces two-partition isolation, and wires nav/window-open guards", () => {
    const createdViews: FakeView[] = [];
    const openedExternal: string[] = [];

    const mgr = createTabManager({
      homeUrl: "https://artifacts.example.com/",
      allowedInstanceOrigins: ["https://artifacts.example.com"],
      localPreviewOrigin: "http://127.0.0.1:49152",
      openExternal: (url) => openedExternal.push(url),
      createView: (prefs) => {
        const v = new FakeView(prefs);
        createdViews.push(v);
        return v;
      },
    });

    // Home tab is pinned in server partition with zero preload and cannot be closed.
    const snap = mgr.getTabBarSnapshot();
    expect(snap.homeTab.id).toBe("tab_home");
    expect(snap.homeTab.pinned).toBe(true);
    expect(createdViews[0]?.webPreferences.partition).toBe(PARTITION_SERVERS);
    expect(createdViews[0]?.webPreferences.preload).toBeUndefined();
    expect(mgr.closeTab("tab_home")).toBe(false);

    // Server view blocks off-instance redirect and subframe nav; opens main-frame external links.
    const homeView = createdViews[0] as FakeView;
    let prevented = false;
    homeView.willRedirect?.({
      preventDefault: () => {
        prevented = true;
      },
      url: "https://evil.example.com/phish",
      isMainFrame: true,
    });
    expect(prevented).toBe(true);
    expect(openedExternal).toEqual([]);

    prevented = false;
    homeView.willFrameNavigate?.({
      preventDefault: () => {
        prevented = true;
      },
      url: "https://evil.example.com/iframe",
      isMainFrame: false,
    });
    expect(prevented).toBe(true);
    expect(openedExternal).toEqual([]);

    prevented = false;
    homeView.willNavigate?.(
      {
        preventDefault: () => {
          prevented = true;
        },
      },
      "https://example.com/docs",
    );
    expect(prevented).toBe(true);
    expect(openedExternal).toEqual(["https://example.com/docs"]);

    // Window open always returns deny and only opens allowed dispositions externally.
    expect(
      homeView.windowOpenHandler?.({
        url: "https://example.com/tab",
        disposition: "foreground-tab",
      }),
    ).toEqual({ action: "deny" });
    expect(openedExternal).toEqual([
      "https://example.com/docs",
      "https://example.com/tab",
    ]);

    expect(
      homeView.windowOpenHandler?.({
        url: "https://example.com/popup",
        disposition: "default",
      }),
    ).toEqual({ action: "deny" });
    expect(openedExternal.length).toBe(2);

    // Local preview tab uses PARTITION_LOCAL_PAGES with zero preload and blocks instance nav.
    const localTab = mgr.openLocalPreview(
      "http://127.0.0.1:49152/preview/doc.html",
      "Local Preview",
    );
    const localView = createdViews[createdViews.length - 1] as FakeView;
    expect(localView.webPreferences.partition).toBe(PARTITION_LOCAL_PAGES);
    expect(localView.webPreferences.preload).toBeUndefined();
    prevented = false;
    localView.willNavigate?.(
      {
        preventDefault: () => {
          prevented = true;
        },
      },
      "https://artifacts.example.com/settings",
    );
    expect(prevented).toBe(true);
    expect(mgr.closeTab(localTab.id)).toBe(true);
    expect(localView.destroyed).toBe(true);
  });

  it("splits >5 artifact tabs into visibleTabs + overflowTabs and runs 3s unsaved quit guard", async () => {
    const timers = new Map<number, { delayMs: number; fn: () => void }>();
    let nextId = 1;

    const mgr = createTabManager({
      homeUrl: "https://artifacts.example.com/",
      allowedInstanceOrigins: ["https://artifacts.example.com"],
      openExternal: () => {},
      createView: (prefs) => new FakeView(prefs),
      scheduleTimer: (fn, delayMs) => {
        const id = nextId++;
        timers.set(id, { delayMs, fn });
        return id;
      },
      clearTimer: (id) => {
        timers.delete(id as number);
      },
    });

    const openedIds: string[] = [];
    for (let i = 1; i <= 7; i++) {
      const tab = mgr.openTab(
        `https://artifacts.example.com/a/doc_${i}`,
        `Doc ${i}`,
      );
      openedIds.push(tab.id);
    }

    const snap = mgr.getTabBarSnapshot();
    expect(snap.visibleTabs.length).toBe(5);
    expect(snap.overflowTabs.length).toBe(2);

    // Clean state proceeds immediately.
    expect(await mgr.requestQuit()).toEqual({ action: "proceed" });

    // Dirty tab waits up to QUIT_FLUSH_TIMEOUT_MS (3000ms), then prompts with dirtyTabs.
    const dirtyId = openedIds[0] as string;
    mgr.markTabDirty(dirtyId, true);
    expect(mgr.getTabBarSnapshot().dirtyTabIds).toEqual([dirtyId]);

    const quitPromise = mgr.requestQuit({
      flushDirty: () => new Promise(() => {}),
    });
    const timer = [...timers.values()][0];
    expect(timer?.delayMs).toBe(QUIT_FLUSH_TIMEOUT_MS);
    timers.clear();
    timer?.fn();
    const decision = await quitPromise;
    expect(decision.action).toBe("prompt");
    if (decision.action === "prompt") {
      expect(decision.dirtyTabs.map((t) => t.id)).toEqual([dirtyId]);
    }

    // Concurrent requestQuit calls coalesce onto a single flush without spawning duplicate timers.
    let flushCalls = 0;
    let resolveFlush!: () => void;
    const sharedFlush = () => {
      flushCalls++;
      return new Promise<void>((resolve) => {
        resolveFlush = resolve;
      });
    };
    const q1 = mgr.requestQuit({ flushDirty: sharedFlush });
    const q2 = mgr.requestQuit({ flushDirty: sharedFlush });
    expect(flushCalls).toBe(1);
    expect(timers.size).toBe(1);
    mgr.markTabDirty(dirtyId, false);
    resolveFlush();
    expect(await Promise.all([q1, q2])).toEqual([
      { action: "proceed" },
      { action: "proceed" },
    ]);

    // Rejected or throwing flushDirty is caught and falls back to prompting with dirtyTabs.
    mgr.markTabDirty(dirtyId, true);
    const rejectedDecision = await mgr.requestQuit({
      flushDirty: async () => {
        throw new Error("flush IPC disconnected");
      },
    });
    expect(rejectedDecision.action).toBe("prompt");
    if (rejectedDecision.action === "prompt") {
      expect(rejectedDecision.dirtyTabs.map((t) => t.id)).toEqual([dirtyId]);
    }

    const syncThrowDecision = await mgr.requestQuit({
      flushDirty: () => {
        throw new Error("sync flush error");
      },
    });
    expect(syncThrowDecision.action).toBe("prompt");
  });

  it("rate-limits rapid navigation-triggered openExternal calls in a sliding window", () => {
    const openedExternal: string[] = [];
    const createdViews: FakeView[] = [];
    let nowMs = 10_000;

    createTabManager({
      homeUrl: "https://artifacts.example.com/",
      allowedInstanceOrigins: ["https://artifacts.example.com"],
      openExternal: (url) => openedExternal.push(url),
      createView: (prefs) => {
        const v = new FakeView(prefs);
        createdViews.push(v);
        return v;
      },
      now: () => nowMs,
      maxExternalOpens: 3,
      externalOpenWindowMs: 10_000,
    });

    const homeView = createdViews[0] as FakeView;
    for (let i = 1; i <= 6; i++) {
      homeView.willNavigate?.(
        { preventDefault: () => {} },
        `https://example.com/link-${i}`,
      );
    }
    expect(openedExternal).toEqual([
      "https://example.com/link-1",
      "https://example.com/link-2",
      "https://example.com/link-3",
    ]);

    // After sliding window expires, external opens resume.
    nowMs += 10_001;
    homeView.willNavigate?.(
      { preventDefault: () => {} },
      "https://example.com/link-after-window",
    );
    expect(openedExternal).toEqual([
      "https://example.com/link-1",
      "https://example.com/link-2",
      "https://example.com/link-3",
      "https://example.com/link-after-window",
    ]);
  });

  it("navigates the pinned Home tab to an allowed server URL and rejects disallowed origins", async () => {
    const createdViews: FakeView[] = [];
    const allowed = ["https://open-artifacts.app"];

    const mgr = createTabManager({
      homeUrl: "https://open-artifacts.app/",
      allowedInstanceOrigins: () => allowed,
      openExternal: () => {},
      createView: (prefs) => {
        const v = new FakeView(prefs);
        createdViews.push(v);
        return v;
      },
    });

    const tab = mgr.openTab("https://open-artifacts.app/a/one", "One");
    expect(mgr.getTabBarSnapshot().activeTabId).toBe(tab.id);

    // Reject disallowed origin.
    await expect(mgr.navigateHome("https://evil.example.com/")).rejects.toThrow(
      /Disallowed tab URL origin/,
    );

    // Once allowed origins include the custom server, navigateHome updates Home view & activates it.
    allowed.push("https://artifacts.example.com");
    const updated = await mgr.navigateHome("https://artifacts.example.com/");
    expect(updated.id).toBe("tab_home");
    expect(updated.url).toBe("https://artifacts.example.com/");
    expect(mgr.getTabBarSnapshot().homeTab.url).toBe(
      "https://artifacts.example.com/",
    );
    expect(mgr.getTabBarSnapshot().activeTabId).toBe("tab_home");
    expect(createdViews[0]?.loadedUrls).toEqual([
      "https://open-artifacts.app/",
      "https://artifacts.example.com/",
    ]);
  });
});

it("waits at most three seconds for all live documents, ignoring stale replies", async () => {
  vi.useFakeTimers();
  try {
    const origin = "https://workspace.example";
    let finish: (dirty: boolean) => void = () => {};
    const pending = new Promise<boolean>((resolve) => {
      finish = resolve;
    });
    const check = vi
      .fn<() => Promise<boolean>>()
      .mockResolvedValueOnce(false)
      .mockReturnValueOnce(pending)
      .mockResolvedValue(false);
    const manager = createTabManager({
      homeUrl: `${origin}/`,
      allowedInstanceOrigins: [origin],
      openExternal: vi.fn(),
      createView: (prefs) =>
        Object.assign(new FakeView(prefs), { blocksClose: check }),
    });
    await manager.navigateHome(`${origin}/`);
    const doc = manager.openTab(`${origin}/a/doc`);
    const result = manager.requestQuit();
    expect(manager.requestQuit()).toBe(result);
    expect(check).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(QUIT_FLUSH_TIMEOUT_MS);
    await expect(result).resolves.toMatchObject({
      action: "prompt",
      dirtyTabs: [{ id: doc.id }],
    });
    finish(false);
    await pending;
    expect(manager.listTabs().find((t) => t.id === doc.id)?.dirty).toBe(true);
    await expect(manager.requestQuit({ tabId: doc.id })).resolves.toEqual({
      action: "proceed",
    });
    expect(check).toHaveBeenCalledTimes(3);
  } finally {
    vi.useRealTimers();
  }
});
