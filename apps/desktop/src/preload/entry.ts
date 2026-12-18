import {
  type ContextBridgeLike,
  deliverDrop,
  exposeChromeBridge,
  type IpcRendererLike,
} from "./chrome-bridge.ts";

declare const require: (id: string) => unknown;

/**
 * Electron sandboxed preload entry for the privileged `app://desktop` chrome renderer.
 * Compiled to CJS (`dist/preload/entry.cjs`) so Electron sandbox preloads load cleanly.
 */
const electron = require("electron") as {
  webUtils: { getPathForFile(file: File): string };
  contextBridge: ContextBridgeLike;
  ipcRenderer: IpcRendererLike;
};

exposeChromeBridge(electron.contextBridge, electron.ipcRenderer);
window.addEventListener("dragover", (event) => event.preventDefault());
window.addEventListener("drop", (event) =>
  deliverDrop(electron.ipcRenderer, event, (file) =>
    electron.webUtils.getPathForFile(file),
  ),
);
