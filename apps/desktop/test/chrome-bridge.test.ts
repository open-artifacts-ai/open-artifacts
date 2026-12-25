import { DESKTOP_IPC_CHANNELS, type DesktopIpcChannel } from "@oa/desktop-core";
import { describe, expect, it } from "vitest";
import {
  createChromeBridge,
  exposeChromeBridge,
} from "../src/preload/chrome-bridge.ts";

describe("chrome preload bridge (strict verb-only contextBridge)", () => {
  it("deep-freezes the exposed API and never exposes raw ipcRenderer or arbitrary invoke", () => {
    const calls: Array<{ channel: DesktopIpcChannel; payload: unknown }> = [];
    const bridge = createChromeBridge(async (channel, payload) => {
      calls.push({ channel, payload });
      return { ok: true };
    });

    expect(Object.isFrozen(bridge)).toBe(true);
    expect(Object.isFrozen(bridge.tabs)).toBe(true);
    expect(Object.isFrozen(bridge.auth)).toBe(true);
    expect(Object.isFrozen(bridge.connectors)).toBe(true);
    expect(Object.isFrozen(bridge.folders)).toBe(true);
    expect(Object.isFrozen(bridge.app)).toBe(true);
    expect(Object.isFrozen(bridge.window)).toBe(true);
    expect(Object.isFrozen(bridge.capture)).toBe(true);
    expect(Object.isFrozen(bridge.instances)).toBe(true);
    expect(Object.isFrozen(bridge.memoryScan)).toBe(true);
    expect(Object.isFrozen(bridge.events)).toBe(true);

    expect("invoke" in bridge).toBe(false);
    expect("send" in bridge).toBe(false);
    expect("ipcRenderer" in bridge).toBe(false);

    let exposedKey = "";
    let exposedApi: unknown = null;
    exposeChromeBridge(
      {
        exposeInMainWorld(key, api) {
          exposedKey = key;
          exposedApi = api;
        },
      },
      {
        invoke: async (channel, payload) => {
          calls.push({ channel: channel as DesktopIpcChannel, payload });
          return { ok: true };
        },
      },
    );
    expect(exposedKey).toBe("oaDesktop");
    expect(Object.isFrozen(exposedApi)).toBe(true);
  });

  it("emits every DESKTOP_IPC_CHANNELS verb and strips extra caller properties", async () => {
    const calls: Array<{ channel: DesktopIpcChannel; payload: unknown }> = [];
    const bridge = createChromeBridge(async (channel, payload) => {
      calls.push({ channel, payload });
      return { ok: true };
    });

    await bridge.tabs.goBack?.();
    await bridge.tabs.goForward?.();
    await bridge.tabs.list();
    await bridge.tabs.open(
      "https://artifacts.example.com/a/123",
      // Extra args ignored even if cast
    );
    await bridge.tabs.close("tab_1");
    await bridge.tabs.activate("tab_1");
    await bridge.tabs.retry("tab_1");
    await bridge.tabs.openExternally("tab_1");
    await bridge.app.cachedDocs();
    await bridge.app.readCachedDoc("art_1");
    await bridge.app.quit();
    await bridge.auth.retry();
    await bridge.auth.startSignIn("https://artifacts.example.com");
    await bridge.auth.reopenBrowser();
    await bridge.auth.cancelSignIn();
    await bridge.auth.signOut();
    await bridge.auth.status();
    await bridge.connectors.detect();
    await bridge.connectors.connect("vscode");
    await bridge.connectors.recover("vscode", "review");
    await bridge.connectors.disconnect?.("vscode");
    await bridge.connectors.download?.("vscode");
    await bridge.connectors.copy?.("vscode");
    await bridge.connectors.copy?.();
    await bridge.connectors.updateAll();
    await bridge.connectors.openDocs("vscode");
    await bridge.connectors.restartApp("claude-desktop");
    await (
      bridge.folders.pickAndAdd as unknown as (
        extra?: unknown,
      ) => Promise<unknown>
    )({ path: "/etc/passwd" });
    await bridge.folders.list();
    await bridge.folders.remove("fld_1");
    await bridge.folders.reveal("fld_1");
    await bridge.folders.pause("fld_1");
    await bridge.folders.resume("fld_1");
    await bridge.folders.thumbnail("fld_1", "art_1");
    await bridge.folders.newDoc("fld_1");
    await bridge.folders.locate("fld_1");
    await bridge.folders.retry("fld_1");
    await bridge.app.status();
    await bridge.app.settings("read");
    await bridge.app.workspace({ action: "import" });
    await bridge.app.checkUpdates();
    await bridge.app.restartToUpdate();
    await bridge.app.submitQuitDecision("cancel");
    await bridge.app.setViewVisible(false);
    await bridge.window.minimize();
    await bridge.window.maximize();
    await bridge.window.close();
    await bridge.capture.openQuickCapture();
    await bridge.capture.listFolders?.();
    await bridge.capture.quickSave({ kind: "text", content: "snippet" });
    await bridge.instances.list();
    await bridge.instances.add({ origin: "https://hq.open-artifacts.app" });
    await bridge.instances.switch("inst_1");
    await bridge.instances.openWindow("inst_1");
    await bridge.instances.signOut("inst_1");
    await bridge.instances.remove("inst_1");
    await bridge.instances.getConnectorGrants("vscode");
    await bridge.instances.setConnectorGrants("vscode", ["inst_1"]);
    await bridge.instances.listFolders("inst_1");
    await bridge.instances.pickAndAddFolder("inst_1");
    await bridge.instances.removeFolder("inst_1", "fld_1");
    await bridge.instances.pauseFolder("inst_1", "fld_1");
    await bridge.instances.resumeFolder("inst_1", "fld_1");
    await bridge.instances.retryFolder("inst_1", "fld_1");
    await bridge.memoryScan.detect(90);
    await bridge.memoryScan.run({
      harnesses: ["claude-code"],
      sinceDays: 90,
      transcriptsOnly: true,
    });
    await bridge.memoryScan.cancel();
    await bridge.memoryScan.submit({
      scanId: "scan_1",
      keptSignalIndices: [0],
      receiptId: "rec_12345678",
    });
    await bridge.memoryScan.checkReceipt("rec_12345678");
    await bridge.memoryScan.getReceipt();
    await bridge.memoryScan.clearReceipt();

    const invokedChannels = new Set(calls.map((c) => c.channel));
    expect(invokedChannels.has("app:drop")).toBe(false);
    for (const ch of DESKTOP_IPC_CHANNELS) {
      if (ch === "app:drop") continue;
      expect(invokedChannels.has(ch)).toBe(true);
    }

    const pickCall = calls.find((c) => c.channel === "folders:pick-and-add");
    expect(pickCall?.payload).toEqual({});

    // Oversized string arguments are length-clamped at the bridge boundary.
    await bridge.tabs.open(`https://artifacts.example.com/${"a".repeat(8000)}`);
    const openCalls = calls.filter((c) => c.channel === "tabs:open");
    const lastOpen = openCalls[openCalls.length - 1]?.payload as {
      url: string;
    };
    expect(lastOpen.url.length).toBeLessThanOrEqual(4096);
  });

  it("strips Electron event objects on allowlisted push subscriptions and removes listener on unsubscribe", () => {
    const listeners = new Map<
      string,
      Set<(event: unknown, payload: unknown) => void>
    >();
    let exposed: ReturnType<typeof createChromeBridge> | null = null;
    exposeChromeBridge(
      {
        exposeInMainWorld(_key, api) {
          exposed = api as ReturnType<typeof createChromeBridge>;
        },
      },
      {
        invoke: async () => ({ ok: true }),
        on(channel, fn) {
          const set = listeners.get(channel) ?? new Set();
          set.add(fn);
          listeners.set(channel, set);
        },
        removeListener(channel, fn) {
          listeners.get(channel)?.delete(fn);
        },
      },
    );

    expect(exposed).not.toBeNull();
    const received: unknown[] = [];
    const unsubscribe = (
      exposed as unknown as ReturnType<typeof createChromeBridge>
    ).events.onQuitGuard((payload) => {
      received.push(payload);
    });
    const quitListeners = listeners.get("app:quit-guard");
    expect(quitListeners?.size).toBe(1);
    for (const fn of quitListeners ?? []) {
      fn({ sender: "SECRET_IPC_EVENT" }, { dirtyTabs: [{ id: "t1" }] });
    }
    expect(received).toEqual([{ dirtyTabs: [{ id: "t1" }] }]);
    unsubscribe();
    expect(listeners.get("app:quit-guard")?.size).toBe(0);
  });
});
