import { desktopPlatform } from "../../lib/desktop-platform";
import type { LandingDownloads } from "../../lib/landing";

async function offerDownload() {
  if (
    /iPhone|iPad|Android/i.test(navigator.userAgent) ||
    (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1)
  ) {
    for (const link of document.querySelectorAll<HTMLElement>(
      "[data-download]",
    ))
      link.hidden = true;
    return;
  }
  const platform = await desktopPlatform(navigator);
  const installers: LandingDownloads = JSON.parse(
    document.body.dataset.installers ?? "{}",
  );
  // An unidentified chip must go through the chooser, never a guessed installer.
  const url = platform
    ? installers[platform]
    : Object.values(installers).length
      ? "/download/"
      : undefined;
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
