import {
  type DesktopZone,
  decideNavigation,
  decideWindowOpen,
  type HardenedWebPreferences,
  normalizeInstanceOrigin,
  type WindowOpenDisposition,
  webPreferencesForZone,
} from "@oa/desktop-core";

export const QUIT_FLUSH_TIMEOUT_MS = 3_000;
export const DEFAULT_MAX_VISIBLE_TABS = 5;
export const DEFAULT_MAX_EXTERNAL_OPENS = 5;
export const DEFAULT_EXTERNAL_OPEN_WINDOW_MS = 10_000;

export interface WebContentsViewAdapter {
  loadURL(url: string): void | Promise<void>;
  onWillNavigate(
    handler: (event: { preventDefault: () => void }, url: string) => void,
  ): void;
  onWillRedirect(
    handler: (event: { preventDefault: () => void }, url: string) => void,
  ): void;
  onWillFrameNavigate(
    handler: (details: {
      preventDefault: () => void;
      url: string;
      isMainFrame: boolean;
    }) => void,
  ): void;
  setWindowOpenHandler(
    handler: (details: { url: string; disposition: WindowOpenDisposition }) => {
      action: "deny";
    },
  ): void;
  destroy(): void;
}

export type WebContentsViewFactory = (
  webPreferences: HardenedWebPreferences,
) => WebContentsViewAdapter;

export interface DesktopTabSummary {
  readonly id: string;
  readonly url: string;
  readonly title: string;
  readonly zone: Exclude<DesktopZone, "chrome">;
  readonly pinned: boolean;
  readonly dirty: boolean;
}

export interface TabBarSnapshot {
  readonly homeTab: DesktopTabSummary;
  readonly visibleTabs: DesktopTabSummary[];
  readonly overflowTabs: DesktopTabSummary[];
  readonly activeTabId: string;
  readonly dirtyTabIds: string[];
}

export type QuitGuardDecision =
  | { action: "proceed" }
  | { action: "prompt"; dirtyTabs: DesktopTabSummary[] };

export interface TabManagerOptions {
  homeUrl: string;
  deferHomeLoad?: boolean;
  allowedInstanceOrigins: readonly string[] | (() => readonly string[]);
  allowDevHttp?: boolean;
  localPreviewOrigin?: string;
  maxVisibleTabs?: number;
  maxExternalOpens?: number;
  externalOpenWindowMs?: number;
  now?: () => number;
  openExternal: (url: string) => void;
  createView: WebContentsViewFactory;
  scheduleTimer?: (fn: () => void, delayMs: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

export interface TabManager {
  openTab(url: string, title?: string): DesktopTabSummary;
  openLocalPreview(url: string, title?: string): DesktopTabSummary;
  navigateHome(url: string): Promise<DesktopTabSummary>;
  activateTab(tabId: string): boolean;
  closeTab(tabId: string): boolean;
  markTabDirty(tabId: string, dirty: boolean): void;
  listTabs(): DesktopTabSummary[];
  getTabBarSnapshot(): TabBarSnapshot;
  requestQuit(opts?: {
    flushDirty?: (dirtyTabs: readonly DesktopTabSummary[]) => Promise<void>;
    timeoutMs?: number;
  }): Promise<QuitGuardDecision>;
}

interface InternalTab {
  readonly id: string;
  url: string;
  readonly title: string;
  readonly zone: Exclude<DesktopZone, "chrome">;
  readonly pinned: boolean;
  dirty: boolean;
  view: WebContentsViewAdapter | null;
}

function toSummary(t: InternalTab): DesktopTabSummary {
  return {
    id: t.id,
    url: t.url,
    title: t.title,
    zone: t.zone,
    pinned: t.pinned,
    dirty: t.dirty,
  };
}

/**
 * Manages the pinned Workspace Home tab, artifact tabs (`persist:oa-servers`), and local
 * preview views (`persist:oa-local-pages`) with strict two-partition isolation, navigation
 * and window-open enforcement, >5 tab overflow, and the 3-second unsaved quit guard.
 */
export function createTabManager(opts: TabManagerOptions): TabManager {
  const allowDevHttp = opts.allowDevHttp === true;
  const maxVisibleTabs = opts.maxVisibleTabs ?? DEFAULT_MAX_VISIBLE_TABS;
  const maxExternalOpens = opts.maxExternalOpens ?? DEFAULT_MAX_EXTERNAL_OPENS;
  const externalOpenWindowMs =
    opts.externalOpenWindowMs ?? DEFAULT_EXTERNAL_OPEN_WINDOW_MS;
  const now = opts.now ?? Date.now;
  const schedule = opts.scheduleTimer ?? setTimeout;
  const clear =
    opts.clearTimer ??
    ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>));

  const externalOpenTimestamps: number[] = [];
  const openExternalRateLimited = (url: string): void => {
    const current = now();
    while (
      externalOpenTimestamps.length > 0 &&
      (externalOpenTimestamps[0] as number) <= current - externalOpenWindowMs
    ) {
      externalOpenTimestamps.shift();
    }
    if (externalOpenTimestamps.length >= maxExternalOpens) {
      return;
    }
    externalOpenTimestamps.push(current);
    opts.openExternal(url);
  };

  const getNormalizedAllowed = (): string[] => {
    const raw =
      typeof opts.allowedInstanceOrigins === "function"
        ? opts.allowedInstanceOrigins()
        : opts.allowedInstanceOrigins;
    const seen = new Set<string>();
    const out: string[] = [];
    for (const origin of raw) {
      const normalized = normalizeInstanceOrigin(origin, { allowDevHttp });
      if (!seen.has(normalized)) {
        seen.add(normalized);
        out.push(normalized);
      }
    }
    return out;
  };
  // Validate initial origins eagerly at construction time.
  getNormalizedAllowed();

  const wireGuards = (
    view: WebContentsViewAdapter,
    zone: Exclude<DesktopZone, "chrome">,
  ): void => {
    const applyNav = (
      preventDefault: () => void,
      targetUrl: string,
      isMainFrame: boolean,
      isRedirect: boolean,
    ): void => {
      const decision = decideNavigation({
        sourceZone: zone,
        targetUrl,
        allowedInstanceOrigins: getNormalizedAllowed(),
        allowDevHttp,
        localPreviewOrigin: opts.localPreviewOrigin,
        isMainFrame,
        isRedirect,
      });
      if (decision.action === "allow") return;
      preventDefault();
      if (decision.action === "open-external") {
        openExternalRateLimited(decision.url);
      }
    };

    view.onWillNavigate((e, url) => {
      applyNav(() => e.preventDefault(), url, true, false);
    });
    view.onWillRedirect((e, url) => {
      applyNav(() => e.preventDefault(), url, true, true);
    });
    view.onWillFrameNavigate((details) => {
      applyNav(
        () => details.preventDefault(),
        details.url,
        details.isMainFrame,
        false,
      );
    });
    view.setWindowOpenHandler((details) => {
      const decision = decideWindowOpen({
        targetUrl: details.url,
        allowDevHttp,
        disposition: details.disposition,
      });
      if (decision.action === "open-external") {
        openExternalRateLimited(decision.url);
      }
      // Never spawn secondary Electron popups.
      return { action: "deny" };
    });
  };

  const assertAllowedServerUrl = (rawUrl: string): string => {
    const origin = normalizeInstanceOrigin(rawUrl, { allowDevHttp });
    const allowedSet = new Set(getNormalizedAllowed());
    if (!allowedSet.has(origin)) {
      throw new Error(`Disallowed tab URL origin: ${origin}`);
    }
    return new URL(rawUrl).href;
  };

  const homeUrl = assertAllowedServerUrl(opts.homeUrl);
  const createHomeView = () => {
    const view = opts.createView(webPreferencesForZone("server"));
    wireGuards(view, "server");
    return view;
  };
  // Do not attach an uninitialized WebContents to the sign-in window.
  const homeView = opts.deferHomeLoad ? null : createHomeView();
  if (homeView) void homeView.loadURL(homeUrl)?.catch(() => {});

  const homeTab: InternalTab = {
    id: "tab_home",
    url: homeUrl,
    title: "Workspace",
    zone: "server",
    pinned: true,
    dirty: false,
    view: homeView,
  };

  const tabs: InternalTab[] = [homeTab];
  let activeTabId = homeTab.id;
  let seq = 1;
  let inFlightQuit: Promise<QuitGuardDecision> | null = null;

  const findTab = (id: string): InternalTab | undefined =>
    tabs.find((t) => t.id === id);

  return {
    openTab(rawUrl: string, title = "Artifact"): DesktopTabSummary {
      const url = assertAllowedServerUrl(rawUrl);
      const view = opts.createView(webPreferencesForZone("server"));
      wireGuards(view, "server");
      void view.loadURL(url)?.catch(() => {});
      const tab: InternalTab = {
        id: `tab_${seq++}`,
        url,
        title,
        zone: "server",
        pinned: false,
        dirty: false,
        view,
      };
      tabs.push(tab);
      activeTabId = tab.id;
      return toSummary(tab);
    },

    openLocalPreview(
      rawUrl: string,
      title = "Local Preview",
    ): DesktopTabSummary {
      const decision = decideNavigation({
        sourceZone: "local-page",
        targetUrl: rawUrl,
        allowedInstanceOrigins: getNormalizedAllowed(),
        allowDevHttp,
        localPreviewOrigin: opts.localPreviewOrigin,
        isMainFrame: true,
      });
      if (decision.action !== "allow") {
        throw new Error(`Disallowed local preview URL: ${decision.reason}`);
      }
      const view = opts.createView(webPreferencesForZone("local-page"));
      wireGuards(view, "local-page");
      void view.loadURL(decision.url)?.catch(() => {});
      const tab: InternalTab = {
        id: `tab_local_${seq++}`,
        url: decision.url,
        title,
        zone: "local-page",
        pinned: false,
        dirty: false,
        view,
      };
      tabs.push(tab);
      activeTabId = tab.id;
      return toSummary(tab);
    },

    async navigateHome(rawUrl: string): Promise<DesktopTabSummary> {
      const url = assertAllowedServerUrl(rawUrl);
      homeTab.url = url;
      activeTabId = homeTab.id;
      homeTab.view ??= createHomeView();
      await homeTab.view.loadURL(url);
      return toSummary(homeTab);
    },

    activateTab(tabId: string): boolean {
      const target = findTab(tabId);
      if (!target) return false;
      activeTabId = target.id;
      return true;
    },

    closeTab(tabId: string): boolean {
      const idx = tabs.findIndex((t) => t.id === tabId);
      if (idx === -1) return false;
      const target = tabs[idx] as InternalTab;
      if (target.pinned) return false;
      tabs.splice(idx, 1);
      target.view?.destroy();
      if (activeTabId === tabId) {
        activeTabId = tabs[Math.max(0, idx - 1)]?.id ?? homeTab.id;
      }
      return true;
    },

    markTabDirty(tabId: string, dirty: boolean): void {
      const target = findTab(tabId);
      if (target) target.dirty = dirty;
    },

    listTabs(): DesktopTabSummary[] {
      return tabs.map(toSummary);
    },

    getTabBarSnapshot(): TabBarSnapshot {
      const unpinned = tabs.filter((t) => !t.pinned).map(toSummary);
      const visibleTabs = unpinned.slice(0, maxVisibleTabs);
      const overflowTabs = unpinned.slice(maxVisibleTabs);
      const dirtyTabIds = tabs.filter((t) => t.dirty).map((t) => t.id);
      return {
        homeTab: toSummary(homeTab),
        visibleTabs,
        overflowTabs,
        activeTabId,
        dirtyTabIds,
      };
    },

    requestQuit(quitOpts = {}): Promise<QuitGuardDecision> {
      if (inFlightQuit) return inFlightQuit;
      const run = async (): Promise<QuitGuardDecision> => {
        const getDirty = () => tabs.filter((t) => t.dirty).map(toSummary);
        const initialDirty = getDirty();
        if (initialDirty.length === 0) {
          return { action: "proceed" };
        }
        if (!quitOpts.flushDirty) {
          return { action: "prompt", dirtyTabs: initialDirty };
        }

        const timeoutMs = quitOpts.timeoutMs ?? QUIT_FLUSH_TIMEOUT_MS;
        let timer: unknown;
        try {
          let flushPromise: Promise<void>;
          try {
            flushPromise = Promise.resolve(
              quitOpts.flushDirty(initialDirty),
            ).catch(() => undefined);
          } catch {
            flushPromise = Promise.resolve();
          }
          await Promise.race([
            flushPromise,
            new Promise<void>((resolve) => {
              timer = schedule(() => {
                timer = undefined;
                resolve();
              }, timeoutMs);
            }),
          ]);
        } finally {
          if (timer !== undefined) clear(timer);
        }

        const remaining = getDirty();
        return remaining.length === 0
          ? { action: "proceed" }
          : { action: "prompt", dirtyTabs: remaining };
      };
      inFlightQuit = run().finally(() => {
        inFlightQuit = null;
      });
      return inFlightQuit;
    },
  };
}
