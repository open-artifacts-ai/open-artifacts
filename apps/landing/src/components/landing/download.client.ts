import { desktopPlatform } from "../../lib/desktop-platform";
import type { LandingDownloads } from "../../lib/landing";

async function offerDownload() {
  const platform = await desktopPlatform(navigator);
  if (!platform) return;
  const installers: LandingDownloads = JSON.parse(
    document.body.dataset.installers ?? "{}",
  );
  const url = installers[platform];
  if (!url) return;
  const demo = document.querySelector<HTMLAnchorElement>("[data-demo]");
  const browser = document.querySelector<HTMLElement>("[data-browser]");
  if (!demo || !browser) return;
  const label =
    platform === "win-x64" ? "Download for Windows" : "Download for Mac";
  for (const link of document.querySelectorAll<HTMLAnchorElement>(
    "[data-download]",
  )) {
    const text = link.querySelector("span");
    if (!text) continue;
    link.href = url;
    text.textContent = label;
    link.hidden = false;
  }
  demo.classList.replace("btn-white", "btn-glass");
  browser.hidden = true;
}

void offerDownload();
