import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";
import type {
  ElectronModuleLike,
  ElectronTrayLike,
} from "../src/main/electron-main.ts";
import { createTrayWindow } from "../src/main/tray-window.ts";

function setup(mac = true, headless = false) {
  const app = Object.assign(new EventEmitter(), {
    isActive: vi.fn(() => true),
  });
  const bounds = vi.fn();
  const events = new EventEmitter();
  const sender = { mainFrame: { url: "app://desktop/#tray" }, send: vi.fn() };
  const show = vi.fn();
  const focus = vi.fn();
  let visible = false;
  class Popup {
    webContents = sender;
    on = events.on.bind(events);
    loadURL = async () => {};
    show() {
      visible = true;
      show();
    }
    setBounds = bounds;
    focus = focus;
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
    mac,
    vi.fn(),
    action,
    vi.fn(),
    headless,
  );
  tray.update({
    platform: "darwin",
    paused: false,
    syncStatus: "synced",
    pendingDecisions: 0,
    folders: [],
  });
  const listener = handle.mock.calls[0]?.[1];
  if (!listener) throw Error("Missing tray IPC handler");
  return {
    ...tray,
    app,
    bounds,
    visible: () => visible,
    show,
    focus,
    action,
    request: (data: unknown) =>
      listener({ sender, senderFrame: sender.mainFrame }, data),
    paint: () => events.emit("ready-to-show"),
    blur: () => events.emit("blur"),
  };
}

it("keeps the headless tray hidden and accepts actions only while open", async () => {
  const tray = setup(true, true);
  tray.toggle();
  await tray.request(300);
  await expect(tray.request("quick-open")).rejects.toThrow(
    "Invalid tray action",
  );
  tray.paint();
  await tray.request("quick-open");
  expect(tray.action).toHaveBeenCalledExactlyOnceWith("quick-open");
  await expect(tray.request("quick-open")).rejects.toThrow(
    "Invalid tray action",
  );
  expect(tray.show).not.toHaveBeenCalled();
  expect(tray.focus).not.toHaveBeenCalled();
});

it.each(["paint", "size"])(
  "shows and focuses only once when %s arrives first",
  async (first) => {
    const tray = setup(false);
    tray.toggle();
    if (first === "paint") tray.paint();
    else await tray.request(300);
    expect(tray.show).not.toHaveBeenCalled();
    if (first === "paint") await tray.request(300);
    else tray.paint();
    await tray.request(340);
    expect(tray.bounds).toHaveBeenCalledBefore(tray.show);
    expect(tray.show).toHaveBeenCalledTimes(1);
    expect(tray.focus).toHaveBeenCalledTimes(1);
    tray.blur();
    await tray.request(350);
    await expect(tray.request("quick-open")).rejects.toThrow(
      "Invalid tray action",
    );
    expect(tray.action).not.toHaveBeenCalled();
    tray.toggle();
    await tray.request("quick-open");
    expect(tray.action).toHaveBeenCalledWith("quick-open");
  },
);

it("a second toggle cancels the first open while the panel is loading", async () => {
  const tray = setup();
  tray.toggle();
  await tray.request(300);
  tray.toggle();
  tray.paint();
  expect(tray.show).not.toHaveBeenCalled();
  tray.toggle();
  expect(tray.show).toHaveBeenCalledTimes(1);
});

it("recovers a macOS key panel blur without a focus transfer after sizing", async () => {
  const tray = setup();
  tray.toggle();
  tray.paint();
  await tray.request(299.8);
  expect(tray.bounds).toHaveBeenCalledBefore(tray.show);
  await tray.request(300);
  expect(tray.bounds).toHaveBeenCalledTimes(1);
  expect(tray.focus).not.toHaveBeenCalled();
  await tray.request(340);
  tray.blur();
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(tray.visible()).toBe(true);
  expect(tray.focus).toHaveBeenCalledTimes(1);
  await tray.request("quick-open");
  expect(tray.action).toHaveBeenCalledWith("quick-open");
});

it.each(["other window", "inactive app", "app switch", "Escape", "tray click"])(
  "never reclaims focus after dismissal via %s",
  async (via) => {
    const tray = setup();
    tray.toggle();
    tray.paint();
    await tray.request(300);
    expect(tray.visible()).toBe(true);
    if (via === "inactive app") tray.app.isActive.mockReturnValue(false);
    tray.blur();
    if (via === "other window") tray.app.emit("browser-window-focus", {}, {});
    if (via === "app switch") tray.app.emit("did-resign-active");
    if (via === "Escape") await tray.request("dismiss");
    if (via === "tray click") tray.toggle();
    expect(tray.visible()).toBe(false);
    await new Promise<void>((resolve) => setImmediate(resolve));
    await tray.request(350);
    expect(tray.focus).not.toHaveBeenCalled();
    await expect(tray.request("quick-open")).rejects.toThrow(
      "Invalid tray action",
    );
    expect(tray.action).not.toHaveBeenCalled();
  },
);
