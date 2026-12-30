import type { InstallerId } from "@oa/shared/desktop-release";
import { desktopPlatform, isMac } from "../../lib/desktop-platform";
import { device, icon } from "../../lib/download-icons";
import {
  chipHint,
  computerNames,
  type DetectedComputer,
} from "../../lib/download-view";
import { resolveHeroDownload } from "../../lib/hero-download-view";
import type { LandingDownloads } from "../../lib/landing";

function isMobileBrowser() {
  return (
    /iPhone|iPad|Android/i.test(navigator.userAgent) ||
    (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1)
  );
}

/**
 * Swaps a button's white/glass variant without animating background-color.
 * `.btn` transitions `background-color` over 150ms while `color` flips
 * immediately, which otherwise flashes white text on an opaque white fill
 * when desktop download detection activates after initial paint.
 */
function swapButtonVariant(
  el: HTMLElement | null,
  from: "btn-white" | "btn-glass",
  to: "btn-white" | "btn-glass",
) {
  if (!el?.classList.contains(from)) return;
  const previous = el.style.transition;
  el.style.transition = "none";
  el.classList.replace(from, to);
  void getComputedStyle(el).backgroundColor;
  if (previous) el.style.transition = previous;
  else el.style.removeProperty("transition");
}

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

/**
 * Legacy download behavior preserved for surfaces not yet drawn by Design:
 * - /pricing/ bottom section
 * - Home page when ONBOARDING_DESKTOP_FIRST=1
 */
async function offerLegacyDownload(
  installers: LandingDownloads,
  preview: string[],
  desktopFirst: boolean,
) {
  const links = document.querySelectorAll<HTMLAnchorElement>(
    "[data-download][data-phone]",
  );
  if (!Object.keys(installers).length) {
    for (const link of links) link.hidden = true;
    return;
  }
  for (const link of links) link.hidden = false;
  if (isMobileBrowser()) return;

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
  const browser = document.querySelector<HTMLElement>("[data-browser]");
  const closerBrowser =
    document.querySelector<HTMLAnchorElement>("#get [data-signup]");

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
    swapButtonVariant(link, "btn-glass", "btn-white");
    link.parentElement?.prepend(link);
    link.hidden = false;
  }
  swapButtonVariant(browser, "btn-white", "btn-glass");
  swapButtonVariant(closerBrowser, "btn-white", "btn-glass");
  if (desktopFirst) {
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
  }
}

/**
 * Home page split download button + architecture menu + closer CTA
 * (design of record U4ZEWQENDoKtB8th v2).
 */
async function offerHomeDownload(
  split: HTMLElement,
  installers: LandingDownloads,
  preview: string[],
) {
  const phoneLinks =
    document.querySelectorAll<HTMLAnchorElement>("[data-phone]");
  if (!Object.keys(installers).length) {
    for (const link of phoneLinks) link.hidden = true;
    return;
  }
  for (const link of phoneLinks) link.hidden = false;
  if (isMobileBrowser()) return;

  const platform = await desktopPlatform(navigator);
  const detected: DetectedComputer =
    platform ?? (isMac(navigator) ? "mac" : "unknown");
  const initialView = resolveHeroDownload(installers, preview, detected, "");
  if (!initialView.active) return;

  const pickBtn = split.querySelector<HTMLButtonElement>("[data-pick]");
  const chipEl = split.querySelector<HTMLElement>("[data-chip]");
  const menu = split.querySelector<HTMLElement>(".dl-menu");
  const mainLinks = document.querySelectorAll<HTMLAnchorElement>("[data-main]");
  const closeLink = document.querySelector<HTMLAnchorElement>("[data-close]");
  const browser = document.querySelector<HTMLElement>("[data-browser]");
  const closerBrowser =
    document.querySelector<HTMLAnchorElement>("#get [data-signup]");
  const heroNote = document.querySelector<HTMLElement>(".hero [data-note]");
  const closerNote = document.querySelector<HTMLElement>("#get [data-note]");

  if (!pickBtn || !chipEl || !menu) return;

  let choice: InstallerId | "" = "";

  // Populate menu once with only installers available in this release.
  menu.replaceChildren();
  for (const id of initialView.available) {
    const item = document.createElement("button");
    item.type = "button";
    item.setAttribute("role", "menuitemradio");
    item.tabIndex = -1;
    item.dataset.k = id;
    item.innerHTML = `${device(id)}<span>${computerNames[id]}</span>${icon("yes")}`;
    menu.append(item);
  }
  const hint = document.createElement("p");
  hint.textContent = chipHint;
  menu.append(hint);
  const allLink = document.createElement("a");
  allLink.setAttribute("role", "menuitem");
  allLink.tabIndex = -1;
  allLink.href = "/download/";
  allLink.dataset.all = "";
  allLink.textContent = "All downloads and checksums";
  menu.append(allLink);

  function closeMenu(returnFocus = false) {
    if (!menu || !pickBtn || menu.hidden) return;
    menu.hidden = true;
    pickBtn.setAttribute("aria-expanded", "false");
    if (returnFocus) pickBtn.focus({ preventScroll: true });
  }

  function openMenu() {
    if (!menu || !pickBtn) return;
    menu.hidden = false;
    pickBtn.setAttribute("aria-expanded", "true");
    const target =
      menu.querySelector<HTMLElement>('[aria-checked="true"]') ??
      menu.querySelector<HTMLElement>("button, a");
    target?.focus({ preventScroll: true });
  }

  function renderNote(
    el: HTMLElement | null,
    view: Extract<ReturnType<typeof resolveHeroDownload>, { active: true }>,
    isHero: boolean,
  ) {
    if (!el) return;
    el.replaceChildren();
    if (isHero) {
      if (view.unsigned) {
        const help = document.createElement("a");
        help.href = view.helpHref;
        help.dataset.help = "";
        help.textContent = "Unsigned preview";
        el.append(help, `. ${view.unsignedGuidance}`);
      }
      if (view.showIntelLink) {
        if (el.childNodes.length) el.append(" ");
        const intel = document.createElement("button");
        intel.type = "button";
        intel.dataset.intel = "";
        intel.textContent = "Intel Mac? Get that version";
        el.append(intel);
      }
      if (!el.childNodes.length) {
        el.textContent = view.heroDefaultNote;
      }
      return;
    }

    if (view.unsigned) {
      const help = document.createElement("a");
      help.href = view.helpHref;
      help.dataset.help = "";
      help.textContent = "Unsigned preview";
      el.append(help, " · ");
    }
    const other = document.createElement("a");
    other.href = "/download/";
    other.dataset.all = "";
    other.textContent = "Other computers";
    el.append(`${view.closerChip} · `, other);
  }

  function draw() {
    const view = resolveHeroDownload(installers, preview, detected, choice);
    if (!view.active || !pickBtn || !chipEl || !menu) return;

    for (const link of mainLinks) {
      link.href = view.href;
      link.dataset.installer = view.selected;
      const label = link.querySelector<HTMLElement>("[data-label]");
      if (label) label.textContent = view.buttonLabel;
    }
    chipEl.textContent = view.chipLabel;
    pickBtn.setAttribute("aria-label", view.pickerAriaLabel);
    for (const item of menu.querySelectorAll<HTMLButtonElement>("[data-k]")) {
      item.setAttribute(
        "aria-checked",
        String(item.dataset.k === view.selected),
      );
    }
    renderNote(heroNote, view, true);
    renderNote(closerNote, view, false);
  }

  // Activate desktop UI.
  split.hidden = false;
  if (closeLink) closeLink.hidden = false;
  for (const link of phoneLinks) link.hidden = true;
  swapButtonVariant(browser, "btn-white", "btn-glass");
  swapButtonVariant(closerBrowser, "btn-white", "btn-glass");

  pickBtn.addEventListener("click", () => {
    if (menu.hidden) openMenu();
    else closeMenu(false);
  });
  pickBtn.addEventListener("keydown", (event) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      openMenu();
    }
  });
  menu.addEventListener("click", (event) => {
    if (!(event.target instanceof Element)) return;
    const item = event.target.closest<HTMLButtonElement>("button[data-k]");
    if (item?.dataset.k) {
      choice = item.dataset.k as InstallerId;
      draw();
      closeMenu(true);
      return;
    }
    if (event.target.closest("a[data-all]")) {
      closeMenu(false);
    }
  });
  menu.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      event.preventDefault();
      closeMenu(true);
      return;
    }
    if (event.key === "Tab") {
      closeMenu(false);
      return;
    }
    const items = [...menu.querySelectorAll<HTMLElement>("button, a")];
    if (!items.length) return;
    const idx = items.indexOf(document.activeElement as HTMLElement);
    const next: Record<string, number> = {
      ArrowDown: (idx + 1) % items.length,
      ArrowUp: (idx - 1 + items.length) % items.length,
      Home: 0,
      End: items.length - 1,
    };
    const target = next[event.key];
    if (target !== undefined) {
      event.preventDefault();
      items[target]?.focus();
    }
  });
  for (const link of mainLinks) {
    link.addEventListener("click", () => closeMenu(false));
  }
  document.addEventListener("pointerdown", (event) => {
    if (
      !(event.target instanceof Node) ||
      (!pickBtn.contains(event.target) && !menu.contains(event.target))
    ) {
      closeMenu(false);
    }
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !menu.hidden) {
      closeMenu(true);
    }
  });
  heroNote?.addEventListener("click", (event) => {
    if (!(event.target instanceof Element)) return;
    const intel = event.target.closest<HTMLButtonElement>("[data-intel]");
    if (!intel) return;
    const wasFocused = document.activeElement === intel;
    choice = "mac-x64";
    draw();
    if (wasFocused) {
      split
        .querySelector<HTMLElement>("[data-main]")
        ?.focus({ preventScroll: true });
    }
  });

  draw();
}

async function offerDownload() {
  const installers: LandingDownloads = JSON.parse(
    document.body.dataset.installers ?? "{}",
  );
  const preview: string[] = JSON.parse(
    document.body.dataset.previewInstallers ?? "[]",
  );
  const desktopFirst = document.body.dataset.desktopFirst === "1";
  const split = document.querySelector<HTMLElement>("[data-split]");

  if (split && !desktopFirst) {
    await offerHomeDownload(split, installers, preview);
  } else {
    await offerLegacyDownload(installers, preview, desktopFirst);
  }
}

void offerDownload();
