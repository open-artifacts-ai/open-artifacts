import { desktopPlatform, isMac } from "../../lib/desktop-platform";
import type { LandingDownloads } from "../../lib/landing";

function prepareChooser(installers: LandingDownloads, preview: string[]) {
  const dialog = document.querySelector<HTMLDialogElement>("#dl-dialog");
  const list = dialog?.querySelector(".os-list");
  if (!dialog || !list) return;
  for (const [id, label, extension] of [
    ["mac-arm64", "Mac with Apple silicon", ".dmg"],
    ["mac-x64", "Mac with Intel", ".dmg"],
    ["win-x64", "Windows", ".exe"],
  ] as const) {
    const url = installers[id];
    if (!url) continue;
    const link = document.createElement("a");
    link.dataset.installer = id;
    link.href = url;
    const suffix = document.createElement("small");
    // Unsigned previews open /download/ first, so say so before the click.
    suffix.textContent = preview.includes(id) ? "Unsigned preview" : extension;
    link.append(label, suffix);
    list.append(link);
  }
  return dialog;
}

async function offerDownload() {
  const links = document.querySelectorAll<HTMLAnchorElement>("[data-download]");
  const installers: LandingDownloads = JSON.parse(
    document.body.dataset.installers ?? "{}",
  );
  if (!Object.keys(installers).length) {
    for (const link of links) link.hidden = true;
    return;
  }
  for (const link of links) link.hidden = false;
  if (
    /iPhone|iPad|Android/i.test(navigator.userAgent) ||
    (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1)
  ) {
    return;
  }
  const preview: string[] = JSON.parse(
    document.body.dataset.previewInstallers ?? "[]",
  );
  const platform = await desktopPlatform(navigator);
  const url = platform && installers[platform];
  // MacIntel is also reported on Apple silicon. Ask instead of guessing.
  const chooser =
    !platform &&
    isMac(navigator) &&
    (installers["mac-arm64"] || installers["mac-x64"])
      ? prepareChooser(installers, preview)
      : undefined;
  if (!url && !chooser) return;
  const demo = document.querySelector<HTMLAnchorElement>("[data-demo]");
  const browser = document.querySelector<HTMLElement>("[data-browser]");
  const closerBrowser =
    document.querySelector<HTMLAnchorElement>("#get [data-signup]");

  const desktopFirst = document.body.dataset.desktopFirst === "1";
  const isWindows = platform === "win-x64";
  const isPreview = platform
    ? preview.includes(platform)
    : preview.some((id) => id === "mac-arm64" || id === "mac-x64");

  const label = !platform
    ? desktopFirst && isMac(navigator)
      ? "Download for Mac"
      : "Download Desktop"
    : isWindows
      ? "Download for Windows"
      : "Download for Mac";
  for (const link of links) {
    const text = link.querySelector("span");
    if (!text) continue;
    if (platform && url) {
      link.dataset.installer = platform;
      link.href = url;
    }
    if (chooser) {
      link.setAttribute("aria-haspopup", "dialog");
      link.addEventListener("click", (event) => {
        event.preventDefault();
        link.focus({ preventScroll: true });
        chooser.showModal();
      });
    }
    text.textContent = label;
    link.classList.replace("btn-glass", "btn-white");
    link.parentElement?.prepend(link);
    link.hidden = false;
  }
  closerBrowser?.classList.replace("btn-white", "btn-glass");
  if (desktopFirst) {
    if (demo) demo.hidden = true;
    if (browser) {
      browser.hidden = false;
      browser.textContent = "Get started in browser";
    }
    const plat = document.querySelector<HTMLElement>(".hero .plat");
    if (plat && isPreview) {
      plat.textContent = isWindows
        ? "Unsigned preview. Windows will ask you to confirm before it opens."
        : "Unsigned preview. Your Mac will ask you to confirm before it opens.";
    }
  } else {
    demo?.classList.replace("btn-white", "btn-glass");
    if (browser) browser.hidden = true;
  }
}

void offerDownload();
