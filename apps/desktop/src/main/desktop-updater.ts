import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { REPO_URL } from "@oa/shared";
import type { AppUpdater } from "electron-updater";

const run = promisify(execFile);
const feed = `${REPO_URL}/releases/download/desktop-stable/`;
type Updater = Pick<
  AppUpdater,
  | "on"
  | "checkForUpdates"
  | "downloadUpdate"
  | "quitAndInstall"
  | "autoInstallOnAppQuit"
  | "autoDownload"
  | "allowPrerelease"
  | "allowDowngrade"
  | "setFeedURL"
>;
type Squirrel = {
  on(event: "update-downloaded", cb: () => void): unknown;
  checkForUpdates(): void;
};
type State =
  | { status: "idle" | "checking" | "up-to-date" | "error" }
  | { status: "downloading"; version: string; percent: number }
  | { status: "ready"; version: string };

export async function signedUpdater(
  packaged: boolean,
  platform: NodeJS.Platform,
  resources: string,
) {
  if (!packaged || !resources) return;
  try {
    const config = JSON.parse(
      readFileSync(join(resources, "app-update.yml"), "utf8"),
    );
    if (config.url !== feed) return;
    if (platform === "darwin") {
      const bundle = join(resources, "../..");
      await run(
        "/usr/bin/codesign",
        [
          "--verify",
          "--strict",
          "-R=anchor apple generic and certificate leaf[field.1.2.840.113635.100.6.1.13] exists",
          bundle,
        ],
        { timeout: 15000 },
      );
      const assessment = await run(
        "/usr/sbin/spctl",
        ["--assess", "--type", "execute", "--verbose=4", bundle],
        {
          timeout: 30000,
        },
      );
      if (!assessment.stderr.includes("source=Notarized Developer ID")) return;
    } else if (platform === "win32") {
      const { stdout } = await run(
        join(
          process.env.SystemRoot ?? "C:\\Windows",
          "System32/WindowsPowerShell/v1.0/powershell.exe",
        ),
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          "$s=Get-AuthenticodeSignature -LiteralPath $env:OA_EXE; if ($s.Status -eq 'Valid') { $s.SignerCertificate.Subject }",
        ],
        {
          env: { ...process.env, OA_EXE: process.execPath },
          windowsHide: true,
          timeout: 20000,
        },
      );
      if (!stdout.trim() || stdout.trim() !== config.publisherName) return;
    } else return;
    const { autoUpdater } = await import("electron-updater");
    autoUpdater.logger = null;
    autoUpdater.disableWebInstaller = true;
    // Mac feeds carry full ZIPs. Only NSIS publishes differential blockmaps.
    autoUpdater.disableDifferentialDownload = platform === "darwin";
    autoUpdater.netSession.webRequest.onBeforeRequest(
      (
        details: { url: string },
        done: (response: { cancel: boolean }) => void,
      ) => done({ cancel: !details.url.startsWith("https://") }),
    );
    return autoUpdater;
  } catch {
    return;
  }
}

export function desktopUpdater(
  updater: Updater | undefined,
  changed: (state: State) => void,
  squirrel?: Squirrel,
) {
  let state: State = { status: "idle" };
  function set(next: State) {
    state = next;
    changed(next);
  }
  function fail() {
    set({ status: "error" });
  }
  function ready() {
    if (state.status === "downloading")
      set({ status: "ready", version: state.version });
  }
  if (updater) {
    updater.autoInstallOnAppQuit = false;
    updater.autoDownload = false;
    updater.allowPrerelease = false;
    updater.allowDowngrade = false;
    updater.setFeedURL({
      provider: "generic",
      url: feed,
      useMultipleRangeRequest: false,
    });
    updater.on("error", fail);
    updater.on("update-not-available", () => set({ status: "up-to-date" }));
    updater.on("download-progress", ({ percent }) => {
      if (
        state.status === "downloading" &&
        Number.isFinite(percent) &&
        Math.round(percent) !== state.percent
      )
        set({ ...state, percent: Math.round(percent) });
    });
    // On macOS the first event only means the ZIP is on disk. Wait for
    // Squirrel to validate it before offering a guarded restart.
    squirrel?.on("update-downloaded", ready);
    updater.on("update-downloaded", () => {
      try {
        if (squirrel) squirrel.checkForUpdates();
        else ready();
      } catch {
        fail();
      }
    });
  }
  async function check() {
    if (
      !updater ||
      state.status === "checking" ||
      state.status === "downloading" ||
      state.status === "ready"
    )
      return;
    set({ status: "checking" });
    try {
      const result = await updater.checkForUpdates();
      if (!result) throw new Error();
      if (!result.isUpdateAvailable) return;
      const { version, files } = result.updateInfo;
      if (
        !/^\d+\.\d+\.\d+$/.test(version) ||
        !files.length ||
        files.some(
          (f) =>
            !["mac-arm64.zip", "mac-x64.zip", "win-x64-setup.exe"].some(
              (s) => f.url === `Open-Artifacts-${version}-${s}`,
            ) || !/^[A-Za-z0-9+/]{86}==$/.test(f.sha512),
        )
      )
        throw new Error("Invalid stable update");
      set({ status: "downloading", version, percent: 0 });
      await updater.downloadUpdate();
    } catch {
      fail();
    }
  }
  return {
    state: () => ({ ...state, automatic: !!updater }),
    check,
    start() {
      if (!updater) return () => {};
      const initial = setTimeout(check, 15000);
      const periodic = setInterval(check, 4 * 3600000);
      return () => {
        clearTimeout(initial);
        clearInterval(periodic);
      };
    },
    install() {
      if (!updater || state.status !== "ready") return false;
      updater.quitAndInstall();
      return true;
    },
  };
}
