import type { ContextBridgeLike, IpcRendererLike } from "./chrome-bridge.ts";

declare const require: (id: string) => {
  contextBridge: ContextBridgeLike;
  ipcRenderer: IpcRendererLike;
};
const { contextBridge, ipcRenderer } = require("electron");

export type FindUpdate =
  | { kind: "open"; query: string; compact: boolean }
  | { kind: "focus" }
  | { kind: "layout"; compact: boolean }
  | {
      kind: "result";
      query: string;
      activeMatchOrdinal: number;
      matches: number;
    };

export interface FindBridge {
  request(action: "next" | "previous" | "close" | { query: string }): void;
  observe(update: (state: FindUpdate) => void): () => void;
}

// This child gets no workspace or chrome capabilities. Closing the bar also
// destroys its IPC endpoint, so a keystroke can race teardown.
function request(action: unknown) {
  void ipcRenderer.invoke("find:request", action).catch(() => {});
}
const api: FindBridge = {
  request,
  observe(update) {
    const listener = (_event: unknown, state: unknown) =>
      update(state as FindUpdate);
    ipcRenderer.on?.("find:changed", listener);
    request("ready");
    return () => ipcRenderer.removeListener?.("find:changed", listener);
  },
};
contextBridge.exposeInMainWorld("oaFind", Object.freeze(api));
