import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  DESKTOP_UPDATE_FEED_URL,
  desktopTagVersion,
  isDesktopReleaseTag,
  REPO_URL,
} from "@oa/shared";
import type { AppUpdater } from "electron-updater";

const run = promisify(execFile);
const feed = DESKTOP_UPDATE_FEED_URL;
const releasesDownload = `${REPO_URL}/releases/download/`;

function isAllowedUpdateAssetUrl(url: string, version: string): boolean {
  if (!url.startsWith(releasesDownload)) return false;
  const rest = url.slice(releasesDownload.length);
  const slash = rest.indexOf("/");
  if (slash <= 0 || rest.indexOf("/", slash + 1) !== -1) return false;
  const tag = rest.slice(0, slash);
  const filename = rest.slice(slash + 1);
  if (!isDesktopReleaseTag(tag) || desktopTagVersion(tag) !== version)
    return false;
  return ["mac-arm64.zip", "mac-x64.zip", "win-x64-setup.exe"].some(
    (suffix) => filename === `Open-Artifacts-${version}-${suffix}`,
  );
}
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
  on(event: "update-not-available" | "error", cb: () => void): unknown;
};
type State =
  | { status: "idle" | "checking" | "up-to-date" | "error" }
  | { status: "downloading"; version: string; percent: number }
  | { status: "ready"; version: string };

export function notarizedAssessment({
  stdout,
  stderr,
}: {
  stdout: string;
  stderr: string;
}) {
  const report = [stdout, stderr].join("\n");
  return (
    !/assessments disabled/i.test(report) &&
    report.includes("source=Notarized Developer ID")
  );
}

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
      if (!notarizedAssessment(assessment)) return;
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
  let installFailure: (() => void) | undefined;
  function fail() {
    if (state.status === "error") return;
    set({ status: "error" });
    const fallback = installFailure;
    installFailure = undefined;
    fallback?.();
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
    // Ready means the verified download is cached. MacUpdater.quitAndInstall
    // starts Squirrel's signature check only after the guard clears. Staging
    // earlier would also install the update on an ordinary quit.
    updater.on("update-downloaded", ready);
    squirrel?.on("update-not-available", fail);
    squirrel?.on("error", fail);
  }
  const checking = () => state.status === "checking";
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
      // Events may have already settled this check before the promise resolves.
      if (!checking()) return;
      if (!result) throw new Error();
      if (!result.isUpdateAvailable) {
        set({ status: "up-to-date" });
        return;
      }
      const { version, files } = result.updateInfo;
      if (
        !/^\d+\.\d+\.\d+$/.test(version) ||
        !Array.isArray(files) ||
        !files.length ||
        files.some(
          (f) =>
            typeof f?.url !== "string" ||
            !isAllowedUpdateAssetUrl(f.url, version) ||
            !/^[A-Za-z0-9+/]{86}==$/.test(f.sha512),
        )
      )
        throw new Error("Invalid stable update");
      set({ status: "downloading", version, percent: 0 });
      void updater.downloadUpdate().catch(fail);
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
    install(onFailure?: () => void) {
      if (!updater || state.status !== "ready") return false;
      installFailure = onFailure;
      updater.quitAndInstall();
      return true;
    },
  };
}
