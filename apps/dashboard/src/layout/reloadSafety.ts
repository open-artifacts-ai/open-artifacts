import { shortcutsBlocked } from "@oa/shared";
import type { QueryClient } from "@tanstack/react-query";
import { hasPendingWrites, subscribeWrites } from "../api/dashboardBuild";
import { hasCommentDraft } from "../viewer/comments/draftStorage";
import { hasLostPosts, subscribeLostPosts } from "../viewer/comments/lostPosts";

// Keep the app's own dialogs, active edits and controls in charge. Neither a
// new release nor closing a sheet is permission to reload.
const WAIT = [
  "[data-sheet-height]",
  "[data-slides-notes-drawer]",
  "[data-dragging]",
  "[data-drag-ghost]",
  ".oa-file-drag",
  "[data-resizing]",
  "[data-memory-dragging]",
  "[data-frame-engaged]",
  "[data-presenting]",
  "[data-design-present-bar]",
  "[data-sonner-toast]",
  ".oa-mention-sheet",
].join(",");
const SAVING = [
  '[data-reload-guard="saving"]',
  "[data-up-progress]",
  '[data-state="uploading"]',
  "[data-design-saving]",
  ".ask-undo .snack:not(.sent)",
].join(",");
const DRAFT = [
  '[data-reload-guard="draft"]',
  "[data-oa-composing]",
  "[data-oa-inline-editing]",
  "[data-edit-source-pane]",
  ".oa-design-source",
  "[data-ask] textarea",
  "[data-ask-composer]",
  ".oa-ask-composer",
  ".ask-undo-editor",
].join(",");
const OPEN_MODAL = [
  '[data-slot="dialog-content"][data-state="open"]',
  '[data-slot="sheet-content"][data-state="open"]',
  '[data-slot="alert-dialog-content"][data-state="open"]',
  '[data-slot="drawer-content"][data-state="open"]',
  '[data-slot="dialog-overlay"][data-state="open"]',
  '[data-slot="sheet-overlay"][data-state="open"]',
].join(",");

const BARS = [
  '[aria-label="Selection actions"]',
  "[data-inbox-bulk-bar]",
  "[data-inbox-bulk-notice]",
  "[data-doc-bottom-dock]",
  "[data-slides-bottom-dock]",
  "nav.oa-slide-controls",
  ".oa-ask-composer",
  ".oa-doc-toolbar:not([data-hidden])",
  ".oa-doc-img-tb-wrap",
  ".oa-lpill",
  "[data-design-done-bar]",
  "[data-design-stepper-bar]",
  ".oa-viewer .fixed[data-oa-keep-selection]",
  '.oa-viewer .fixed[role="status"]',
].join(",");

export type ReloadState = {
  hidden: boolean;
  blocked: "draft" | "saving" | null;
};

const WAITING: ReloadState = { hidden: true, blocked: null };

// A preloaded or outgoing viewer layer is inert: nothing in it is the user's
// work. Other inert things can be, like an Ask note scrolled out of view.
const onLiveLayer = (selector: string) =>
  Array.from(document.querySelectorAll(selector)).some(
    (el) => !el.closest(".oa-vlayer[inert]"),
  );

export function reloadState(
  client: QueryClient,
  bar: HTMLElement,
  viewerId: string,
): ReloadState {
  const ask = document.activeElement?.closest("[data-ask]");
  if (
    document.hidden ||
    shortcutsBlocked(null) ||
    document.querySelector(WAIT) ||
    (ask && !ask.querySelector(".ask-undo .snack"))
  )
    return WAITING;

  const viewer = document.querySelector<HTMLElement>(
    ".oa-vlayer:not([inert]) .oa-viewer",
  );
  // On tablets the side panel covers the page. A desktop rail is resizable,
  // so anchor to the live content edge rather than a particular rail width.
  if (
    innerWidth < 960 &&
    viewer?.querySelector("aside[data-oa-keep-selection]")
  )
    return WAITING;
  const content = viewer?.querySelector(".oa-vmain")?.getBoundingClientRect();
  const right = content ? Math.max(0, innerWidth - content.right) : 0;
  let bottom = 0;
  for (const control of document.querySelectorAll(BARS)) {
    const rect = control.getBoundingClientRect();
    if (
      !rect.height ||
      rect.top >= innerHeight ||
      rect.bottom < innerHeight - 100
    )
      continue;
    bottom = Math.max(bottom, 84, innerHeight - rect.top + 12);
  }
  bar.style.setProperty("--rail", `${right}px`);
  bar.style.setProperty("--controls", `${bottom}px`);
  const box = bar.getBoundingClientRect();
  // Keep the reason mounted even when the longer copy no longer fits.
  // Removing it would shrink the notice and make it flicker back into view.
  const hidden =
    box.left < (content?.left ?? 0) || box.top < (content?.top ?? 60);

  if (hasPendingWrites() || client.isMutating() || onLiveLayer(SAVING))
    return { hidden, blocked: "saving" };
  if (
    onLiveLayer(DRAFT) ||
    hasLostPosts() ||
    (viewer?.dataset.viewerArtifact &&
      hasCommentDraft(viewer.dataset.viewerArtifact, viewerId))
  )
    return { hidden, blocked: "draft" };
  return { hidden, blocked: null };
}

/** Synchronous safety check for silent auto-reload, independent of document.hidden and banner layout. */
export function isSafeToAutoReload(
  client: QueryClient,
  viewerId: string,
): boolean {
  const ask = document.activeElement?.closest("[data-ask]");
  if (
    shortcutsBlocked(null) ||
    document.querySelector(WAIT) ||
    document.querySelector(OPEN_MODAL) ||
    (ask && !ask.querySelector(".ask-undo .snack"))
  )
    return false;
  if (hasPendingWrites() || client.isMutating() || onLiveLayer(SAVING))
    return false;
  const viewer = document.querySelector<HTMLElement>(
    ".oa-vlayer:not([inert]) .oa-viewer",
  );
  if (
    onLiveLayer(DRAFT) ||
    hasLostPosts() ||
    (viewer?.dataset.viewerArtifact &&
      hasCommentDraft(viewer.dataset.viewerArtifact, viewerId))
  )
    return false;
  return true;
}

// Observe only while there's something to show. No intervals, network probes
// or focus changes. Read the same synchronous signals again on every tap.
export function watchReloadSafety(
  client: QueryClient,
  bar: HTMLElement,
  update: () => void,
) {
  const resize = new ResizeObserver(update);
  resize.observe(bar);
  const controls = new Set<Element>();
  const watchControls = () => {
    for (const control of controls) {
      if (control.isConnected) continue;
      resize.unobserve(control);
      controls.delete(control);
    }
    for (const control of document.querySelectorAll(`.oa-vmain,${BARS}`)) {
      if (controls.has(control)) continue;
      controls.add(control);
      resize.observe(control);
    }
  };
  watchControls();
  const observer = new MutationObserver((changes) => {
    if (changes.some((change) => change.type === "childList")) watchControls();
    update();
  });
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["class"],
  });
  observer.observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: [
      "role",
      "hidden",
      "open",
      "inert",
      "aria-hidden",
      "data-state",
      "data-reload-guard",
      "data-oa-composing",
      "data-oa-inline-editing",
      "data-hidden",
      "data-dragging",
      "data-memory-dragging",
      "data-resizing",
      "data-frame-engaged",
      "data-sheet-height",
      "data-design-saving",
      "data-presenting",
    ],
  });
  const off = [
    subscribeWrites(update),
    subscribeLostPosts(update),
    client.getMutationCache().subscribe(update),
  ];
  document.addEventListener("focusin", update);
  document.addEventListener("focusout", update);
  // Native popovers can open or close without a DOM mutation or focus move.
  document.addEventListener("toggle", update, true);
  document.addEventListener("visibilitychange", update);
  window.addEventListener("resize", update);
  return () => {
    observer.disconnect();
    resize.disconnect();
    for (const stop of off) stop();
    document.removeEventListener("focusin", update);
    document.removeEventListener("focusout", update);
    document.removeEventListener("toggle", update, true);
    document.removeEventListener("visibilitychange", update);
    window.removeEventListener("resize", update);
  };
}
