import { webPreferencesForZone } from "@oa/desktop-core";
import type { ElectronModuleLike, ElectronTrayLike } from "./electron-main.ts";
import type { TrayMenuState } from "./tray-menu.ts";

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}
export function trayBounds(
  anchor: Rect,
  area: Rect,
  desired: number,
  mac: boolean,
) {
  const width = Math.min(298, area.width);
  const height = Math.min(Math.ceil(desired), area.height - 16);
  const below = anchor.y + anchor.height + 8;
  const above = anchor.y - height - 8;
  const clamp = (n: number, min: number, max: number) =>
    Math.max(min, Math.min(n, max));
  return {
    width,
    height,
    x: clamp(
      Math.round(anchor.x + (anchor.width - width) / 2),
      area.x,
      area.x + area.width - width,
    ),
    y: clamp(
      mac ? below : above,
      area.y + 8,
      area.y + area.height - height - 8,
    ),
  };
}

export function createTrayWindow(
  e: ElectronModuleLike,
  tray: ElectronTrayLike,
  preloadPath: string,
  mac: boolean,
  guard: (
    contents: InstanceType<ElectronModuleLike["BrowserWindow"]>["webContents"],
  ) => void,
  action: (id: string) => Promise<void>,
  poll: () => void,
) {
  let popup: InstanceType<ElectronModuleLike["BrowserWindow"]> | undefined;
  let state: TrayMenuState | undefined;
  let desired = 320;
  let ready = false;
  const url = "app://desktop/#tray";
  function position() {
    const screen = e.screen;
    if (!popup || !screen) return;
    const icon = tray.getBounds?.();
    const anchor = icon?.width
      ? icon
      : { ...screen.getCursorScreenPoint(), width: 0, height: 0 };
    popup.setBounds?.(
      trayBounds(
        anchor,
        screen.getDisplayMatching(anchor).workArea,
        desired,
        mac,
      ),
    );
  }
  function hide() {
    popup?.hide?.();
  }
  function toggle() {
    if (popup?.isVisible?.()) return hide();
    poll();
    if (popup) {
      if (ready) {
        position();
        popup.show();
        popup.focus();
      }
      return;
    }
    const win = new e.BrowserWindow({
      width: 298,
      height: 320,
      frame: false,
      resizable: false,
      show: false,
      skipTaskbar: true,
      transparent: true,
      alwaysOnTop: true,
      fullscreenable: false,
      webPreferences: webPreferencesForZone("chrome", { preloadPath }),
    });
    popup = win;
    guard(win.webContents);
    win.on("blur", hide);
    win.on("closed", () => {
      popup = undefined;
      ready = false;
    });
    void win.loadURL(url).catch(() => win.close());
  }
  tray.on?.("click", toggle);
  tray.on?.("right-click", toggle);
  e.ipcMain.handle("tray:request", async (event, data) => {
    if (
      !popup ||
      event.sender !== popup.webContents ||
      !event.senderFrame ||
      event.senderFrame !== popup.webContents.mainFrame ||
      event.senderFrame.url !== url
    )
      throw new Error("Unauthorized tray");
    if (data === "read") return state;
    if (data === "dismiss") return hide();
    if (typeof data === "number" && Number.isFinite(data) && data >= 80) {
      desired = data;
      position();
      if (!ready) {
        ready = true;
        popup.show();
        popup.focus();
      }
      return;
    }
    if (typeof data !== "string" || !state || !ready || !popup.isVisible?.())
      throw new Error("Invalid tray action");
    const valid =
      [
        "quit",
        "open-workspace",
        "quick-open",
        "settings",
        "agents",
        "new-doc",
        "needs-decision",
      ].includes(data) ||
      state.folders.some(
        (f) =>
          data === `folder:${f.folderId}` || data === `pause:${f.folderId}`,
      ) ||
      state.decisions?.some((item) => data === `decision:${item.id}`);
    if (!valid) throw new Error("Unknown tray action");
    try {
      await action(data);
      if (!data.startsWith("pause:")) hide();
    } catch {
      throw new Error("Tray action failed");
    }
  });
  return {
    toggle,
    update(next: TrayMenuState) {
      state = next;
      popup?.webContents.send("tray:changed", next);
    },
  };
}
