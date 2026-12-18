import type { TrayMenuState } from "../main/tray-menu.ts";
import type { ContextBridgeLike, IpcRendererLike } from "./chrome-bridge.ts";

declare const require: (id: string) => {
  contextBridge: ContextBridgeLike;
  ipcRenderer: IpcRendererLike;
};
const { contextBridge, ipcRenderer } = require("electron");

export interface TrayBridge {
  request(value: string | number): Promise<TrayMenuState | undefined>;
  observe(update: (state: TrayMenuState) => void): () => void;
}
const api: TrayBridge = {
  request: (value) =>
    ipcRenderer.invoke("tray:request", value) as Promise<
      TrayMenuState | undefined
    >,
  observe(update) {
    const listener = (_: unknown, value: unknown) =>
      update(value as TrayMenuState);
    ipcRenderer.on?.("tray:changed", listener);
    return () => ipcRenderer.removeListener?.("tray:changed", listener);
  },
};
contextBridge.exposeInMainWorld("oaTray", Object.freeze(api));
