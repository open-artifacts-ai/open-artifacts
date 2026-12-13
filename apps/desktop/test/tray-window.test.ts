import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";
import type {
  ElectronModuleLike,
  ElectronTrayLike,
} from "../src/main/electron-main.ts";
import { createTrayWindow } from "../src/main/tray-window.ts";

function setup() {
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
    focus = focus;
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
      ipcMain: { handle },
    } as unknown as ElectronModuleLike,
    new EventEmitter() as unknown as ElectronTrayLike,
    "/tray.cjs",
    true,
    vi.fn(),
    action,
    vi.fn(),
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
    show,
    focus,
    action,
    request: (data: unknown) =>
      listener({ sender, senderFrame: sender.mainFrame }, data),
    paint: () => events.emit("ready-to-show"),
    blur: () => events.emit("blur"),
  };
}

it.each(["paint", "size"])(
  "shows and focuses only once when %s arrives first",
  async (first) => {
    const tray = setup();
    tray.toggle();
    if (first === "paint") tray.paint();
    else await tray.request(300);
    expect(tray.show).not.toHaveBeenCalled();
    if (first === "paint") await tray.request(300);
    else tray.paint();
    await tray.request(340);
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
