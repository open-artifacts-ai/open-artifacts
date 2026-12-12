/** A design artboard is a sandboxed frame the canvas shields until it is
 * double-clicked. Keyboard focus then lives inside the frame, so the canvas
 * never sees Escape. Relay it so the parent can restore the shield; the parent
 * checks the source window and this load's nonce. Slide decks own Escape via
 * `slides.escape`, so a frame holding a slide stage stays silent here.
 */
export function installDesignFrame(nonce: string, signal?: AbortSignal) {
  const onKeyDown = (event: KeyboardEvent) => {
    if (
      event.key !== "Escape" ||
      event.defaultPrevented ||
      event.isComposing ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey ||
      document.querySelector("#os-frame.os-frame[data-osd-canvas]")
    )
      return;
    const target = event.target;
    if (
      target instanceof HTMLElement &&
      (target.isContentEditable ||
        target.closest(
          "input, textarea, select, [aria-modal='true'], [data-state='open'][role='dialog'], [role='alertdialog']",
        ))
    )
      return;
    window.parent.postMessage(
      { oa: 1, type: "design.escape", protocol: 1, nonce },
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
