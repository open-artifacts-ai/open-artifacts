import type { DesktopSidebarState, WorkspaceBridge } from "@oa/desktop-core";
import type { ContextBridgeLike, IpcRendererLike } from "./chrome-bridge.ts";

import { installMacHistory } from "./mac-history.ts";

declare const require: (id: string) => {
  contextBridge: ContextBridgeLike;
  ipcRenderer: IpcRendererLike;
};

const { contextBridge, ipcRenderer } = require("electron");

// Home loads before the session is committed. Main signals the authorized
// document when both are ready. Never pass an Electron event into page code.
if (
  (process as NodeJS.Process & { isMainFrame: boolean }).isMainFrame &&
  window.top === window &&
  /^https?:$/.test(location.protocol)
) {
  const request = <T = void>(action: string, args = {}) =>
    ipcRenderer.invoke("workspace:request", { action, ...args }) as Promise<T>;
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
  let exposed = false;
  ipcRenderer.on?.("workspace:changed", async () => {
    try {
      if (!exposed) {
        const origin = await request<string>("authorize");
        if (exposed || origin !== location.origin) return;
        contextBridge.exposeInMainWorld("oaDesktop", Object.freeze(api));
        exposed = true;
        if (process.platform === "darwin") {
          installMacHistory((direction) => {
            void request("history", { direction }).catch(() => undefined);
          });
        }
        window.dispatchEvent(new Event("oa-desktop-ready"));
      } else if (listeners.size) {
        const state = await read();
        for (const listener of listeners) listener(state);
      }
    } catch {
      // Navigation or sign-out revoked the document.
    }
  });
}
