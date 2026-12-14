import type { DesktopSidebarState, WorkspaceBridge } from "@oa/desktop-core";
import { installMacHistory } from "../preload/mac-history.ts";

// Browser-only adapter installed in an authenticated top-level document.
// Main waits for one request at a time. No Electron objects enter the page.
export function install(key: string, mac: boolean) {
  let wake: ((value: unknown) => void) | undefined;
  const queue: {
    data: object;
    resolve: (value: unknown) => void;
    reject: () => void;
  }[] = [];
  const request = <T = void>(action: string, args = {}) =>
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
  const read = () => request<DesktopSidebarState>("state");
  const listeners = new Set<(state: DesktopSidebarState) => void>();
  const api: WorkspaceBridge = {
    isDesktop: true,
    openDesktopSettings: () => request("settings"),
    openAgentsPanel: () => request("agents"),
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

  Object.defineProperty(window, key, {
    value: {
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
        if (listeners.size)
          void read()
            .then((state) => {
              for (const listener of listeners) listener(state);
            })
            .catch(() => {});
      },
    },
  });
  Object.defineProperty(window, "oaDesktop", { value: Object.freeze(api) });
  if (mac)
    installMacHistory(
      (direction) => void request("history", { direction }).catch(() => {}),
    );
  window.dispatchEvent(new Event("oa-desktop-ready"));
}
