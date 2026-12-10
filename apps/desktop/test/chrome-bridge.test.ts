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

    await bridge.tabs.list();
    await bridge.tabs.open(
      "https://artifacts.leourbina.com/a/123",
      // Extra args ignored even if cast
    );
    await bridge.tabs.close("tab_1");
    await bridge.tabs.activate("tab_1");
    await bridge.auth.startSignIn("https://artifacts.leourbina.com");
    await bridge.auth.signOut();
    await bridge.auth.status();
    await bridge.connectors.detect();
    await bridge.connectors.connect("vscode");
    await bridge.connectors.updateAll();
    await (
      bridge.folders.pickAndAdd as unknown as (
        extra?: unknown,
      ) => Promise<unknown>
    )({ path: "/etc/passwd" });
    await bridge.folders.list();
    await bridge.folders.remove("fld_1");
    await bridge.app.status();
    await bridge.app.checkUpdates();
    await bridge.app.restartToUpdate();

    const invokedChannels = new Set(calls.map((c) => c.channel));
    for (const ch of DESKTOP_IPC_CHANNELS) {
      expect(invokedChannels.has(ch)).toBe(true);
    }

    const pickCall = calls.find((c) => c.channel === "folders:pick-and-add");
    expect(pickCall?.payload).toEqual({});

    // Oversized string arguments are length-clamped at the bridge boundary.
    await bridge.tabs.open(
      `https://artifacts.leourbina.com/${"a".repeat(8000)}`,
    );
    const openCalls = calls.filter((c) => c.channel === "tabs:open");
    const lastOpen = openCalls[openCalls.length - 1]?.payload as {
      url: string;
    };
    expect(lastOpen.url.length).toBeLessThanOrEqual(4096);
  });
});
