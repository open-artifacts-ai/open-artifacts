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
  headless = false,
) {
  let popup: InstanceType<ElectronModuleLike["BrowserWindow"]> | undefined;
  let state: TrayMenuState | undefined;
  let desired: number | undefined;
  let painted = false;
  let loaded = false;
  let phase: "hidden" | "opening" | "shown" = "hidden";
  let recovery: NodeJS.Immediate | undefined;
  const url = "app://desktop/#tray";
  function position() {
    const screen = e.screen;
    if (!popup || !screen || desired === undefined) return;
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
  function cancelRecovery() {
    if (recovery) clearImmediate(recovery);
    recovery = undefined;
  }
  function hide() {
    cancelRecovery();
    const visible = phase === "shown";
    phase = "hidden";
    if (visible) popup?.hide?.();
  }
  if (mac) {
    // AppKit can resign the key panel before naming its successor. A real
    // focus transfer takes precedence over any queued panel recovery.
    e.app.on("browser-window-focus", (_event, target) => {
      if (phase === "shown" && target !== popup) hide();
    });
    e.app.on("did-resign-active", hide);
  }
  function showWhenReady() {
    if (
      !popup ||
      phase !== "opening" ||
      !loaded ||
      !painted ||
      desired === undefined
    )
      return;
    position();
    phase = "shown";
    if (headless) return;
    // On macOS show() already makes the panel key. Don't order it front twice.
    popup.show();
    if (!mac && phase === "shown") popup.focus();
  }
  function toggle() {
    if (phase !== "hidden") return hide();
    phase = "opening";
    poll();
    if (popup) return showWhenReady();
    const win = new e.BrowserWindow({
      width: 298,
      height: 320,
      // A nonactivating macOS panel can take keyboard focus without
      // activating the app and bringing its main window back to the front.
      ...(mac ? { type: "panel" } : {}),
      frame: false,
      resizable: false,
      show: false,
      skipTaskbar: true,
      transparent: true,
      alwaysOnTop: true,
      fullscreenable: false,
      ...(headless ? { focusable: false, paintWhenInitiallyHidden: true } : {}),
      webPreferences: {
        ...webPreferencesForZone("chrome", { preloadPath }),
        ...(headless ? { offscreen: true, backgroundThrottling: false } : {}),
      },
    });
    popup = win;
    guard(win.webContents);
    win.on("ready-to-show", () => {
      painted = true;
      showWhenReady();
    });
    win.on("focus", cancelRecovery);
    win.on("blur", () => {
      if (phase !== "shown") return;
      if (headless || !mac || !e.app.isActive?.()) return hide();
      // Let AppKit finish dispatching focus events on this turn. Only
      // reclaim an orphaned key panel while our app still owns focus.
      cancelRecovery();
      recovery = setImmediate(() => {
        recovery = undefined;
        if (popup !== win || phase !== "shown") return;
        if (!e.app.isActive?.() || !win.isVisible?.()) return hide();
        if (!win.isFocused?.()) win.focus();
      });
    });
    win.on("closed", () => {
      cancelRecovery();
      popup = undefined;
      phase = "hidden";
      loaded = false;
      desired = undefined;
      painted = false;
    });
    void win.loadURL(url).then(
      () => {
        if (popup !== win) return;
        loaded = true;
        showWhenReady();
      },
      () => win.close(),
    );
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
      const height = Math.ceil(data);
      if (height === desired) return;
      desired = height;
      if (phase === "shown") position();
      else showWhenReady();
      return;
    }
    if (
      typeof data !== "string" ||
      !state ||
      phase !== "shown" ||
      (!headless && !popup.isVisible?.())
    )
      throw new Error("Invalid tray action");
    const valid =
      [
        "quit",
        "open-workspace",
        "quick-open",
        "quick-capture",
        "settings",
        "agents",
        "new-doc",
        "needs-decision",
      ].includes(data) ||
      state.folders.some(
        (f) =>
          data === `folder:${f.folderId}` || data === `pause:${f.folderId}`,
      ) ||
      state.instances?.some((inst) => data === `instance:${inst.instanceId}`) ||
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
