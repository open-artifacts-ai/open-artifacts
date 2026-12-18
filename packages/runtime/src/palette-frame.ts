import { listenForChords } from "@oa/shared";

/** #4513: the dashboard's command palette (Cmd/Ctrl+K) lives in the parent
 * window, and a sandboxed page keeps the keyboard focus inside its frame, so
 * the parent never sees the key. Relay it as `palette.open`, unless the page
 * handled the key itself (called `preventDefault()`). The parent checks the
 * source window and this load's nonce, and ignores the message unless the
 * palette is on for the viewer.
 */
export function installPaletteRelay(nonce: string, signal?: AbortSignal) {
  const onKeyDown = (event: KeyboardEvent) => {
    if (
      event.defaultPrevented ||
      event.isComposing ||
      event.altKey ||
      !(event.metaKey || event.ctrlKey) ||
      event.key.toLowerCase() !== "k"
    )
      return;
    // Ours now: the browser's own Cmd/Ctrl+K (search bar) must not also fire.
    event.preventDefault();
    window.parent.postMessage(
      { oa: 1, type: "palette.open", protocol: 1, nonce },
      "*",
    );
  };
  // Opt in per load. When disabled, leave even the browser's Cmd/Ctrl+K alone.
  let stopChords: (() => void) | undefined;
  const disable = () => {
    stopChords?.();
    stopChords = undefined;
    window.removeEventListener("keydown", onKeyDown);
  };
  const configure = ({ source, data }: MessageEvent) => {
    if (
      source !== window.parent ||
      data?.oa !== 1 ||
      data.type !== "shortcuts.set" ||
      data.protocol !== 1 ||
      typeof data.enabled !== "boolean"
    )
      return;
    disable();
    if (!data.enabled) return;
    window.addEventListener("keydown", onKeyDown);
    stopChords = listenForChords((key) => {
      // Only a completed navigation chord, never arbitrary keystrokes or URLs.
      window.parent.postMessage(
        { oa: 1, type: "shortcuts.navigate", protocol: 1, nonce, key },
        "*",
      );
      return true;
    });
  };
  window.addEventListener("message", configure);
  signal?.addEventListener(
    "abort",
    () => {
      disable();
      window.removeEventListener("message", configure);
    },
    { once: true },
  );
}
