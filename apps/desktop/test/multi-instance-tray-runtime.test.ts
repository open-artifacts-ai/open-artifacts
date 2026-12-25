import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  ElectronModuleLike,
  ElectronTrayLike,
} from "../src/main/electron-main.ts";
import { createFileInstanceRegistryStore } from "../src/main/instance-registry.ts";
import { createTrayWindow } from "../src/main/tray-window.ts";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("TrayWindow multi-instance action routing (#4283)", () => {
  it("accepts known instance:<id> actions and rejects unknown instance IDs", async () => {
    const app = Object.assign(new EventEmitter(), {
      isActive: vi.fn(() => true),
    });
    const events = new EventEmitter();
    const sender = { mainFrame: { url: "app://desktop/#tray" }, send: vi.fn() };
    let visible = false;
    class Popup {
      webContents = sender;
      on = events.on.bind(events);
      loadURL = async () => {};
      show() {
        visible = true;
      }
      setBounds = vi.fn();
      focus = vi.fn();
      isFocused = () => false;
      hide() {
        visible = false;
      }
      isVisible() {
        return visible;
      }
    }
    const handle = vi.fn<ElectronModuleLike["ipcMain"]["handle"]>();
    const action = vi.fn(async () => {});
    const tray = createTrayWindow(
      {
        BrowserWindow: Popup,
        app,
        screen: {
          getCursorScreenPoint: () => ({ x: 100, y: 0 }),
          getDisplayMatching: () => ({
            workArea: { x: 0, y: 0, width: 1200, height: 900 },
          }),
        },
        ipcMain: { handle },
      } as unknown as ElectronModuleLike,
      new EventEmitter() as unknown as ElectronTrayLike,
      "/tray.cjs",
      true,
      vi.fn(),
      action,
      vi.fn(),
      true,
    );

    tray.update({
      platform: "darwin",
      paused: false,
      syncStatus: "synced",
      pendingDecisions: 0,
      folders: [],
      instances: [
        {
          instanceId: "inst_hq",
          origin: "https://hq.open-artifacts.app",
          host: "hq.open-artifacts.app",
          label: "HQ",
          connectionStatus: "connected",
          helperStatus: "connected",
          folderCount: 1,
          syncedFolderCount: 1,
          pausedFolderCount: 0,
          pendingChangesCount: 0,
          isActive: true,
        },
      ],
    });

    const listener = handle.mock.calls[0]?.[1];
    if (!listener) throw new Error("Missing tray IPC handler");
    const request = (data: unknown) =>
      listener({ sender, senderFrame: sender.mainFrame }, data);

    tray.toggle();
    await request(300);
    events.emit("ready-to-show");

    await expect(request("instance:inst_unknown")).rejects.toThrow(
      "Unknown tray action",
    );
    await request("instance:inst_hq");
    expect(action).toHaveBeenCalledExactlyOnceWith("instance:inst_hq");
  });

  it("migrates legacy single-instance origin via createFileInstanceRegistryStore", () => {
    const dir = mkdtempSync(join(tmpdir(), "oa-inst-mig-"));
    tempDirs.push(dir);
    const legacyPath = join(dir, "instance-origin.json");
    const registryPath = join(dir, "instances.json");
    writeFileSync(
      legacyPath,
      JSON.stringify({ instanceOrigin: "https://hq.open-artifacts.app" }),
    );
    const store = createFileInstanceRegistryStore({
      registryPath,
      legacyConfigPath: legacyPath,
      readLegacyConnectedConnectors: () => ["claude-code"],
    });
    const state = store.load();
    expect(state.instances).toHaveLength(1);
    expect(state.instances[0]?.origin).toBe("https://hq.open-artifacts.app");
    expect(state.connectorGrants["claude-code"]).toEqual([
      state.instances[0]?.instanceId,
    ]);
    expect(store.didMigrateLegacy?.()).toBe(true);
  });
});
