import {
  contentOriginsFromCsp,
  type DesktopTabLoadState,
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

export interface FrameNavigation {
  preventDefault(): void;
  url: string;
  isMainFrame: boolean;
}

export interface WebContentsViewAdapter {
  readonly navigationHistory?: {
    canGoBack(): boolean;
    canGoForward(): boolean;
    goBack(): void;
    goForward(): void;
    clear(): void;
  };
  loadURL(url: string): void | Promise<void>;
  navigateInPage?(url: string): Promise<boolean>;
  blocksClose?(waitForSave: boolean): Promise<boolean>;
  onBlocked?(handler: () => void): void;
  onTitle?(handler: (title: string) => void): void;
  onLoadFailure?(handler: (code: string) => void): void;
  /** Empty CSP for a new document without a policy, null for same-document changes. */
  onNavigation?(handler: (url: string, csp: string | null) => void): void;
  onWillNavigate(
    handler: (event: { preventDefault: () => void }, url: string) => void,
  ): void;
  onWillRedirect(handler: (details: FrameNavigation) => void): void;
  onWillFrameNavigate(handler: (details: FrameNavigation) => void): void;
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

export interface DesktopTabSummary extends DesktopTabLoadState {
  readonly canGoBack?: boolean;
  readonly canGoForward?: boolean;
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
  /** When set, isolates this manager's server views to `persist:oa-<hash>` (#4283). */
  instanceOrigin?: string;
  /**
   * When true, isolates every server tab's view to its own origin's `persist:oa-<hash>`
   * partition (and recreates views if a tab navigates to a different instance origin) (#4283).
   */
  perInstancePartition?: boolean;
  deferHomeLoad?: boolean;
  onTabsChanged?: () => void;
  openWorkspaceTab?: (url: string, documentOrigin: string) => boolean;
  onLoadStateChanged?: () => void;
  onLoginRedirect?: (origin: string) => void;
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
  resetSession(): void;
  prepareHome(url: string): {
    loaded: Promise<boolean>;
    discard(): void;
    commit(): void;
  };
  navigateHome(url: string): Promise<DesktopTabSummary>;
  navigateTab(
    tabId: string,
    url: string,
    opts?: { inPage?: boolean },
  ): DesktopTabSummary | null;
  navigateTabInPage(
    tabId: string,
    url: string,
    shouldCommit?: () => boolean,
  ): Promise<boolean>;
  openExternally(tabId: string): boolean;
  retryTab(tabId: string): Promise<boolean>;
  navigateHistory(direction: "back" | "forward"): boolean;
  activateTab(tabId: string): boolean;
  closeTab(tabId: string): boolean;
  markTabDirty(tabId: string, dirty: boolean): void;
  listTabs(): DesktopTabSummary[];
  getTabBarSnapshot(): TabBarSnapshot;
  requestQuit(opts?: {
    flushDirty?: (dirtyTabs: readonly DesktopTabSummary[]) => Promise<void>;
    timeoutMs?: number;
    tabId?: string;
    waitForSave?: boolean;
  }): Promise<QuitGuardDecision>;
}

interface InternalTab {
  readonly id: string;
  url: string;
  title: string;
  readonly zone: Exclude<DesktopZone, "chrome">;
  readonly pinned: boolean;
  dirty: boolean;
  view: WebContentsViewAdapter | null;
  viewOrigin?: string;
  failureCode?: string;
  loadId?: number;
  navSeq?: number;
}

function toSummary(t: InternalTab): DesktopTabSummary {
  return {
    id: t.id,
    url: t.url,
    title: t.title,
    zone: t.zone,
    pinned: t.pinned,
    dirty: t.dirty,
    canGoBack:
      t.zone === "server" &&
      !t.failureCode &&
      !!t.view?.navigationHistory?.canGoBack(),
    canGoForward:
      t.zone === "server" &&
      !t.failureCode &&
      !!t.view?.navigationHistory?.canGoForward(),
    ...(t.failureCode
      ? {
          loadFailed: true,
          loadError: {
            url: t.url.split(/[?#]/, 1)[0] ?? "",
            code: t.failureCode,
          },
        }
      : {}),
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
  const openExternalRateLimited = (url: string): boolean => {
    const current = now();
    while (
      externalOpenTimestamps.length > 0 &&
      (externalOpenTimestamps[0] as number) <= current - externalOpenWindowMs
    ) {
      externalOpenTimestamps.shift();
    }
    if (externalOpenTimestamps.length >= maxExternalOpens) {
      return false;
    }
    externalOpenTimestamps.push(current);
    opts.openExternal(url);
    return true;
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
    if (pinnedOrigin !== undefined) {
      return seen.has(pinnedOrigin) ? [pinnedOrigin] : [];
    }
    return out;
  };
  const pinnedOrigin = opts.instanceOrigin
    ? normalizeInstanceOrigin(opts.instanceOrigin, { allowDevHttp })
    : undefined;
  // Validate initial origins eagerly at construction time.
  getNormalizedAllowed();

  const wireGuards = (view: WebContentsViewAdapter, tab: InternalTab): void => {
    const { zone } = tab;
    view.onBlocked?.(() => {
      if (tab.view === view && tabs.includes(tab)) {
        tab.dirty = true;
        opts.onTabsChanged?.();
      }
    });
    let documentOrigin: string | undefined;
    let contentOrigins: string[] = [];
    if (zone === "server") {
      view.onTitle?.((raw) => {
        const title = raw.trim().slice(0, 256);
        if (
          tab.view !== view ||
          !tabs.includes(tab) ||
          !title ||
          title === tab.title
        )
          return;
        tab.title = title;
        opts.onTabsChanged?.();
      });
      view.onNavigation?.((raw, csp) => {
        if (tab.view !== view || (!tabs.includes(tab) && tab !== candidate))
          return;
        const url = URL.parse(raw);
        if (csp !== null) {
          documentOrigin =
            url &&
            (url.protocol === "https:" || url.protocol === "http:") &&
            !url.username &&
            !url.password
              ? url.origin
              : undefined;
          contentOrigins =
            documentOrigin && getNormalizedAllowed().includes(documentOrigin)
              ? contentOriginsFromCsp(csp, { allowDevHttp })
              : [];
        }
        if (
          url &&
          url.origin === new URL(tab.url).origin &&
          (url.pathname === "/auth/login" || url.pathname === "/sign-in")
        ) {
          if (tab === candidate) tab.failureCode = "ERR_FAILED";
          else opts.onLoginRedirect?.(url.origin);
          return;
        }
        if (
          url &&
          url.origin === documentOrigin &&
          getNormalizedAllowed().includes(url.origin) &&
          !url.username &&
          !url.password
        ) {
          tab.url = url.href;
          tab.navSeq = (tab.navSeq ?? 0) + 1;
          if (tab !== candidate) opts.onTabsChanged?.();
        }
      });
    }
    const applyNav = (details: FrameNavigation, isRedirect: boolean): void => {
      const allowedInstanceOrigins = getNormalizedAllowed();
      const decision = decideNavigation({
        sourceZone: zone,
        targetUrl: details.url,
        allowedInstanceOrigins,
        allowedContentOrigins:
          documentOrigin && allowedInstanceOrigins.includes(documentOrigin)
            ? contentOrigins
            : [],
        allowDevHttp,
        localPreviewOrigin: opts.localPreviewOrigin,
        isMainFrame: details.isMainFrame,
        isRedirect,
      });
      if (decision.action === "allow") return;
      details.preventDefault();
      if (decision.action === "open-external") {
        openExternalRateLimited(decision.url);
      }
    };

    view.onWillNavigate((e, url) => {
      applyNav(
        { preventDefault: () => e.preventDefault(), url, isMainFrame: true },
        false,
      );
    });
    view.onWillRedirect((details) => applyNav(details, true));
    view.onWillFrameNavigate((details) => applyNav(details, false));
    view.setWindowOpenHandler((details) => {
      const decision = decideWindowOpen({
        targetUrl: details.url,
        allowDevHttp,
        disposition: details.disposition,
      });
      if (decision.action === "open-external") {
        if (
          documentOrigin &&
          new URL(decision.url).origin === documentOrigin &&
          opts.openWorkspaceTab?.(decision.url, documentOrigin)
        )
          return { action: "deny" };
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
  let homeTab: InternalTab = {
    id: "tab_home",
    url: homeUrl,
    title: "Workspace",
    zone: "server",
    pinned: true,
    dirty: false,
    view: null,
  };

  const tabs: InternalTab[] = [homeTab];
  let candidate: InternalTab | undefined;
  let activeTabId = homeTab.id;
  let seq = 1;
  const pendingChecks = new Map<string, Promise<QuitGuardDecision>>();

  const findTab = (id: string): InternalTab | undefined =>
    tabs.find((t) => t.id === id);

  const setFailure = (tab: InternalTab, detail?: string) => {
    // Never pass a raw exception, credential or redirect URL to chrome.
    const code =
      detail === undefined
        ? undefined
        : detail === "RENDER_PROCESS_GONE"
          ? detail
          : (/^(?:net::)?(ERR_[A-Z0-9_]+)\b/.exec(detail)?.[1] ?? "ERR_FAILED");
    if (tab === candidate) {
      tab.failureCode = code;
      return;
    }
    if (!tabs.includes(tab) || tab.failureCode === code) return;
    tab.failureCode = code;
    opts.onLoadStateChanged?.();
  };

  const loadTab = async (tab: InternalTab): Promise<boolean> => {
    const tabPartitionOrigin =
      tab.zone === "server"
        ? (pinnedOrigin ??
          (opts.perInstancePartition
            ? normalizeInstanceOrigin(tab.url, { allowDevHttp })
            : undefined))
        : undefined;
    if (
      tab.view &&
      opts.perInstancePartition &&
      tab.zone === "server" &&
      tab.viewOrigin !== tabPartitionOrigin
    ) {
      tab.view.destroy();
      tab.view = null;
      tab.viewOrigin = undefined;
    }
    // Defer Home creation as well as navigation. An empty native child
    // must not cover Sign In or hold up the first renderer.
    if (!tab.view) {
      tab.view = opts.createView(
        webPreferencesForZone(tab.zone, {
          instanceOrigin: tabPartitionOrigin,
          allowDevHttp,
        }),
      );
      tab.viewOrigin = tabPartitionOrigin;
      wireGuards(tab.view, tab);
      const source = tab.view;
      source.onLoadFailure?.((code) => {
        if (tab.view === source) setFailure(tab, code);
      });
    }
    const id = (tab.loadId ?? 0) + 1;
    tab.loadId = id;
    try {
      await tab.view.loadURL(tab.url);
    } catch (error) {
      // A replacement navigation aborts its predecessor.
      if (
        id === tab.loadId &&
        (error as { errno?: number } | null)?.errno !== -3
      )
        setFailure(tab, error instanceof Error ? error.message : "ERR_FAILED");
      return false;
    }
    if (tab === candidate) return !tab.failureCode && id === tab.loadId;
    if (id !== tab.loadId || !tabs.includes(tab)) return false;
    setFailure(tab);
    return true;
  };

  function resetSession() {
    for (const tab of tabs) {
      tab.loadId = (tab.loadId ?? 0) + 1;
      tab.view?.destroy();
      tab.view = null;
      tab.viewOrigin = undefined;
    }
    tabs.splice(1);
    homeTab.title = "Workspace";
    homeTab.url = homeUrl;
    homeTab.dirty = false;
    homeTab.failureCode = undefined;
    activeTabId = homeTab.id;
  }

  if (!opts.deferHomeLoad) void loadTab(homeTab);

  return {
    openTab(rawUrl: string, title = "Artifact"): DesktopTabSummary {
      const url = assertAllowedServerUrl(rawUrl);
      const tab: InternalTab = {
        id: `tab_${seq++}`,
        url,
        title,
        zone: "server",
        pinned: false,
        dirty: false,
        view: null,
      };
      tabs.push(tab);
      activeTabId = tab.id;
      void loadTab(tab);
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
      const tab: InternalTab = {
        id: `tab_local_${seq++}`,
        url: decision.url,
        title,
        zone: "local-page",
        pinned: false,
        dirty: false,
        view: null,
      };
      tabs.push(tab);
      activeTabId = tab.id;
      void loadTab(tab);
      return toSummary(tab);
    },

    // Load the next workspace behind Settings with the usual frame guards.
    // Back must leave even the current Home view and unsaved tabs untouched.
    prepareHome(rawUrl) {
      const next: InternalTab = {
        id: homeTab.id,
        url: assertAllowedServerUrl(rawUrl),
        title: "Workspace",
        zone: "server",
        pinned: true,
        dirty: false,
        view: null,
      };
      candidate = next;
      return {
        loaded: loadTab(next),
        discard() {
          if (candidate !== next) return;
          candidate = undefined;
          next.view?.destroy();
          next.view = null;
        },
        commit() {
          if (candidate !== next || !next.view)
            throw new Error("Cancelled switch");
          candidate = undefined;
          resetSession();
          homeTab = next;
          tabs[0] = next;
        },
      };
    },
    resetSession,
    async navigateHome(rawUrl: string): Promise<DesktopTabSummary> {
      const url = assertAllowedServerUrl(rawUrl);
      homeTab.url = url;
      activeTabId = homeTab.id;
      if (await loadTab(homeTab)) {
        // Home is reused across sign-ins. Never traverse into a previous session.
        homeTab.view?.navigationHistory?.clear();
        opts.onTabsChanged?.();
      }
      return toSummary(homeTab);
    },

    navigateTab(
      tabId: string,
      rawUrl: string,
      navOpts?: { inPage?: boolean },
    ): DesktopTabSummary | null {
      const target = findTab(tabId);
      if (target?.zone !== "server") return null;
      const url = assertAllowedServerUrl(rawUrl);
      target.url = url;
      activeTabId = target.id;
      if (navOpts?.inPage) {
        setFailure(target);
      } else {
        void loadTab(target);
      }
      return toSummary(target);
    },

    async navigateTabInPage(
      tabId: string,
      rawUrl: string,
      shouldCommit?: () => boolean,
    ): Promise<boolean> {
      const target = findTab(tabId);
      const view = target?.view;
      const navigateInPage = view?.navigateInPage;
      if (target?.zone !== "server" || target.failureCode || !navigateInPage)
        return false;
      const url = assertAllowedServerUrl(rawUrl);
      const seqBefore = target.navSeq ?? 0;
      let jumped = false;
      try {
        jumped = (await navigateInPage.call(view, url)) === true;
      } catch {
        jumped = false;
      }
      if (
        !jumped ||
        target.view !== view ||
        !tabs.includes(target) ||
        (shouldCommit && !shouldCommit())
      ) {
        return false;
      }
      // Preserve live URL if did-navigate-in-page already committed (for example,
      // after Shell strips ?thread= on reveal).
      if ((target.navSeq ?? 0) === seqBefore) {
        target.url = url;
      }
      activeTabId = target.id;
      setFailure(target);
      return true;
    },

    openExternally(tabId: string) {
      const tab = findTab(tabId);
      if (!tab?.failureCode || tab.zone !== "server") return false;
      const origin = normalizeInstanceOrigin(tab.url, { allowDevHttp });
      if (!getNormalizedAllowed().includes(origin)) return false;
      return openExternalRateLimited(tab.url);
    },

    async retryTab(tabId: string) {
      const tab = findTab(tabId);
      if (!tab?.failureCode) return false;
      if (tab.zone === "server") assertAllowedServerUrl(tab.url);
      return loadTab(tab);
    },

    navigateHistory(direction) {
      const history = tabs.find((t) => t.id === activeTabId)?.view
        ?.navigationHistory;
      if (!history) return false;
      if (direction === "back") {
        if (!history.canGoBack()) return false;
        history.goBack();
      } else {
        if (!history.canGoForward()) return false;
        history.goForward();
      }
      return true;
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
      const key = quitOpts.tabId ?? "all";
      const running = pendingChecks.get(key);
      if (running) return running;
      const run = async (): Promise<QuitGuardDecision> => {
        const targets = tabs.filter(
          (t) => !quitOpts.tabId || t.id === quitOpts.tabId,
        );
        const getDirty = () =>
          targets.filter((t) => tabs.includes(t) && t.dirty).map(toSummary);
        // Probe all documents concurrently without destroying clean tabs if
        // another tab vetoes quit. A hung renderer must never imply consent.
        const checks = targets.filter((t) => t.view?.blocksClose);
        if (checks.length) {
          let expired = false;
          let deadline: unknown;
          try {
            await Promise.race([
              Promise.all(
                checks.map(async (t) => {
                  const view = t.view;
                  t.dirty = true;
                  try {
                    const dirty = await view?.blocksClose?.(
                      !!quitOpts.waitForSave,
                    );
                    if (!expired && view === t.view) t.dirty = dirty !== false;
                  } catch {
                    /* Leave the guard up if the renderer disappeared. */
                  }
                }),
              ),
              new Promise<void>((resolve) => {
                deadline = schedule(
                  resolve,
                  quitOpts.timeoutMs ?? QUIT_FLUSH_TIMEOUT_MS,
                );
              }),
            ]);
          } finally {
            expired = true;
            clear(deadline);
          }
          opts.onTabsChanged?.();
        }
        const initialDirty = getDirty();
        if (initialDirty.length === 0) {
          return { action: "proceed" };
        }
        if (checks.length || !quitOpts.flushDirty) {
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
      const task = run().finally(() => pendingChecks.delete(key));
      pendingChecks.set(key, task);
      return task;
    },
  };
}
