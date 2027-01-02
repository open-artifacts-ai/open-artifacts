import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { ThemePreference } from "@oa/desktop-core";
import { logDesktop } from "./desktop-logs.ts";
import type { ElectronModuleLike } from "./electron-main.ts";
import type { SettingsAction } from "./ipc-router.ts";

declare const __DESKTOP_VERSION__: string;

export function desktopVersion(app: ElectronModuleLike["app"]) {
  return typeof __DESKTOP_VERSION__ === "string"
    ? __DESKTOP_VERSION__
    : (app.getVersion?.() ?? "");
}

function quoted(value: string) {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

// The bundle ships a Desktop executable and an ES module for the bus.
// Only create new launchers. Never replace a user's existing CLI or follow
// an existing link while writing a launcher.
export function installTools(
  bin: string,
  exec: string,
  bus: string,
  win: boolean,
) {
  if (!existsSync(exec) || !existsSync(bus)) throw new Error("Missing runtime");
  mkdirSync(bin, { recursive: true });
  if (!lstatSync(bin).isDirectory()) throw new Error("Unsafe directory");
  const files = win
    ? ([
        ["oa.cmd", `@echo off\r\nstart "" "${exec}"\r\n`],
        [
          "oa-bus.cmd",
          '@echo off\r\nsetlocal\r\nset "ELECTRON_RUN_AS_NODE=1"\r\n"' +
            exec +
            '" "' +
            bus +
            '" %*\r\n',
        ],
      ] as const)
    : ([
        ["oa", null],
        [
          "oa-bus",
          "#!/bin/sh\nexport ELECTRON_RUN_AS_NODE=1\nexec " +
            quoted(exec) +
            " " +
            quoted(bus) +
            ' "$@"\n',
        ],
      ] as const);
  const pending = files.filter(([name, body]) => {
    const file = join(bin, name);
    const st = lstatSync(file, { throwIfNoEntry: false });
    if (!st) return true;
    if (
      body === null
        ? st.isSymbolicLink() && readlinkSync(file) === exec
        : st.isFile() &&
          st.size === Buffer.byteLength(body) &&
          readFileSync(file, "utf8") === body
    )
      return false;
    throw new Error("CLI already installed");
  });
  for (const [name, body] of pending) {
    if (body === null) symlinkSync(exec, join(bin, name));
    else writeFileSync(join(bin, name), body, { mode: 0o755, flag: "wx" });
  }
}

export interface SettingsDiagnosticsContext {
  readonly origin: string;
  readonly offline: boolean;
  readonly helperState?: string;
}

function helperStatusLabel(state?: string): string {
  switch (state) {
    case "running":
      return "Healthy";
    case "starting":
    case "restarting":
      return "Starting";
    case "offline":
      return "Offline";
    case "stopped":
      return "Stopped";
    case "error":
      return "Needs attention";
    default:
      return "Unknown";
  }
}

export function desktopSettings(
  e: ElectronModuleLike,
  platform: NodeJS.Platform,
  home: string,
  bus: string,
  busHome: string,
  tray?: (toggle: boolean) => boolean | null,
  theme?: {
    get(): ThemePreference;
    set(next: ThemePreference): void;
  },
) {
  const { app, clipboard, shell } = e;
  const win = platform === "win32";
  const bin =
    platform === "darwin" ? "/usr/local/bin" : join(home, ".local", "bin");
  const supported = app.isPackaged && (win || platform === "darwin");
  return async (
    action: Exclude<SettingsAction, "restart">,
    context?: SettingsDiagnosticsContext,
  ) => {
    try {
      if (action === "login" && supported) {
        app.setLoginItemSettings?.({
          openAtLogin: !app.getLoginItemSettings?.().openAtLogin,
        });
      }
      if (action === "logs") {
        // Revalidate the directory and recreate the log if it was cleared.
        const path = logDesktop(busHome, "logs requested");
        if (!path || !shell.openPath || (await shell.openPath(path)))
          throw new Error();
      }
      if (action === "install") {
        if (!app.isPackaged) throw new Error();
        installTools(bin, process.execPath, bus, win);
      }
      if (
        action === "theme-system" ||
        action === "theme-light" ||
        action === "theme-dark"
      ) {
        if (!theme) throw new Error("Theme unavailable");
        const next: ThemePreference =
          action === "theme-light"
            ? "light"
            : action === "theme-dark"
              ? "dark"
              : "system";
        theme.set(next);
      }
      const version = desktopVersion(app);
      const system =
        (win ? "Windows" : platform === "darwin" ? "macOS" : "Linux") +
        " " +
        process.arch;
      const displayBin =
        platform === "darwin"
          ? bin
          : win
            ? "%USERPROFILE%\\.local\\bin"
            : "~/.local/bin";
      const packaged = !!app.isPackaged;
      if (action === "diagnostics") {
        if (!clipboard?.writeText) throw new Error("Clipboard unavailable");
        const host =
          (context?.origin ? URL.parse(context.origin)?.host : null) ??
          "unknown";
        const helperRaw = context?.helperState ?? "unknown";
        const diagnostics = [
          `App: Open Artifacts Desktop ${version || "unknown"}`,
          `Platform: ${system}`,
          `Helper status: ${helperStatusLabel(context?.helperState)} (${helperRaw})`,
          `CLI path: ${packaged ? displayBin : "not installed (unpackaged)"}`,
          `Workspace: ${host}${context?.offline ? " (offline)" : ""}`,
        ].join("\n");
        await clipboard.writeText(diagnostics);
      }
      return {
        version,
        system,
        tray: tray?.(action === "tray"),
        login: supported ? app.getLoginItemSettings?.().openAtLogin : null,
        themePreference: theme?.get() ?? "system",
        bin: displayBin,
        packaged,
      };
    } catch {
      throw new Error("Unable to complete desktop settings action");
    }
  };
}
