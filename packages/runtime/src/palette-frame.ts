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
  window.addEventListener("keydown", onKeyDown);
  signal?.addEventListener(
    "abort",
    () => window.removeEventListener("keydown", onKeyDown),
    { once: true },
  );
}
