import type {
  DesktopSidebarState,
  ThemePreference,
  WorkspaceBridge,
} from "@oa/desktop-core";
import {
  type HistoryNavigationController,
  installHistoryNavigation,
} from "../preload/mac-history.ts";
import type { SwipeHistoryState } from "../preload/swipe-nav.ts";

// Each injection evaluates a fresh bundle, but the public API and its
// subscriptions belong to the lifetime of the surviving document.
const binding = Symbol.for("oa.workspace.binding");
type Connection = {
  request<T>(action: string, args?: object): Promise<T>;
  listeners: Set<(state: DesktopSidebarState) => void>;
  historyNav?: HistoryNavigationController;
  themePreference?: ThemePreference;
  disconnect(): void;
};

function validThemePreference(value: unknown): ThemePreference | undefined {
  return value === "system" || value === "light" || value === "dark"
    ? value
    : undefined;
}

// Browser-only adapter installed in an authenticated top-level document.
// Main waits for one request at a time. No Electron objects enter the page.
export function install(
  key: string,
  mac: boolean,
  initialHistory?: SwipeHistoryState,
  initialTheme?: ThemePreference,
) {
  const host = window as Window & { [binding]?: Connection };
  const previous = host[binding];
  previous?.disconnect();
  let wake: ((value: unknown) => void) | undefined;
  const queue: {
    data: object;
    resolve: (value: unknown) => void;
    reject: () => void;
  }[] = [];
  const enqueue = <T = void>(action: string, args = {}) =>
    new Promise<T>((resolve, reject) => {
      if (queue.length >= 64) {
        reject(new Error("Busy"));
        return;
      }
      queue.push({
        data: { action, ...args },
        resolve: (value) => resolve(value as T),
        reject: () => reject(new Error("Workspace request failed")),
      });
      if (wake) {
        wake(queue[0]?.data);
        wake = undefined;
      }
    });
  const listeners =
    previous?.listeners ?? new Set<(state: DesktopSidebarState) => void>();
  const request = <T = void>(action: string, args?: object) =>
    host[binding]?.request<T>(action, args) ??
    Promise.reject(new Error("Workspace disconnected"));
  const historyNav =
    previous?.historyNav ??
    installHistoryNavigation({
      mac,
      initialHistory,
      navigate: (direction, source) =>
        void request(
          "history",
          source ? { direction, source } : { direction },
        ).catch(() => {}),
    });
  if (previous && initialHistory) historyNav.setHistoryState(initialHistory);
  const initialThemePref =
    validThemePreference(initialTheme) ?? previous?.themePreference;
  const connection: Connection = {
    request: enqueue,
    listeners,
    historyNav,
    themePreference: initialThemePref,
    disconnect() {
      wake?.(undefined);
      for (const pending of queue.splice(0)) pending.reject();
      Reflect.deleteProperty(window, key);
    },
  };
  host[binding] = connection;
  const read = () => request<DesktopSidebarState>("state");
  const api: WorkspaceBridge = {
    isDesktop: true,
    get themePreference() {
      return host[binding]?.themePreference;
    },
    notificationStatus: () => request("notification-status"),
    testNotification: () => request("notification-test"),
    openPresenter: (url) => request("presenter", { url }),
    reportSettingsSlot: (rect) => request("settings-slot", { rect }),
    reportThemePreference: (preference) => request("theme", { preference }),
    openDesktopSettings: (section) =>
      request("settings", section ? { section } : undefined),
    openAgentsPanel: () => request("agents"),
    openOnboardingConnect: () => request("onboarding-connect"),
    openSyncedFolders: (folderId) => request("folders", { folderId }),
    pickAndAddFolder: () => request("pick"),
    openTab: (url, title) => request("tab", { url, title }),
    getDesktopSidebarState: read,
    subscribeDesktopSidebarState(cb) {
      listeners.add(cb);
      return () => {
        listeners.delete(cb);
      };
    },
  };

  const transport = {
    next: () =>
      new Promise((resolve) => {
        if (queue.length) resolve(queue[0]?.data);
        else wake = resolve;
      }),
    reply: (ok: boolean, result: unknown) => {
      const item = queue.shift();
      if (ok) item?.resolve(result);
      else item?.reject();
    },
    changed: () => {
      if (host[binding] === connection && listeners.size)
        void read()
          .then((state) => {
            for (const listener of listeners) listener(state);
          })
          .catch(() => {});
    },
    setHistory: (canGoBack: boolean, canGoForward: boolean) => {
      if (host[binding] === connection) {
        historyNav.setHistoryState({ canGoBack, canGoForward });
      }
    },
    setTheme: (preference: ThemePreference) => {
      const valid = validThemePreference(preference);
      if (host[binding] === connection && valid) {
        connection.themePreference = valid;
        window.dispatchEvent(
          new CustomEvent("oa-desktop-theme", {
            detail: { preference: valid },
          }),
        );
      }
    },
    cancelSwipe: () => {
      if (host[binding] === connection) {
        historyNav.cancelGesture();
      }
    },
    cancelUncommittedSwipe: () => {
      if (host[binding] === connection) {
        historyNav.cancelUncommittedGesture();
      }
    },
  };
  Object.defineProperty(window, key, { value: transport, configurable: true });
  if (previous) transport.changed();
  else {
    Object.defineProperty(window, "oaDesktop", { value: Object.freeze(api) });
  }
  window.dispatchEvent(new Event("oa-desktop-ready"));
}
