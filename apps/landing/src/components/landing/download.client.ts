import { desktopPlatform, isWindows } from "../../lib/desktop-platform";
import type { LandingDownloads } from "../../lib/landing";

async function offerDownload() {
  if (
    /iPhone|iPad|Android/i.test(navigator.userAgent) ||
    (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1)
  ) {
    return;
  }
  const installers: LandingDownloads = JSON.parse(
    document.body.dataset.installers ?? "{}",
  );
  if (!Object.keys(installers).length) return;
  if (isWindows(navigator) && !installers["win-x64"]) return;
  const platform = await desktopPlatform(navigator);
  // An unidentified chip must go through the chooser, never a guessed installer.
  const url = platform ? installers[platform] : "/download/";
  if (!url) return;
  const demo = document.querySelector<HTMLAnchorElement>("[data-demo]");
  const browser = document.querySelector<HTMLElement>("[data-browser]");

  const label = !platform
    ? "Download Desktop"
    : platform === "win-x64"
      ? "Download for Windows"
      : "Download for Mac";
  for (const link of document.querySelectorAll<HTMLAnchorElement>(
    "[data-download]",
  )) {
    const text = link.querySelector("span");
    if (!text) continue;
    link.href = url;
    text.textContent = label;
    link.hidden = false;
  }
  demo?.classList.replace("btn-white", "btn-glass");
  if (browser) browser.hidden = true;
}

void offerDownload();
