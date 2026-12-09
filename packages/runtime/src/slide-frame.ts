/** The open-slide 2.6 toolbar export already owns its step and page semantics.
 * Translate the shell's small command set into those existing player actions.
 */
export function installSlideFrame(nonce: string, signal?: AbortSignal) {
  let stage: HTMLElement | null = null;
  let pages: HTMLElement[] = [];
  let observer: MutationObserver | undefined;
  let style: HTMLStyleElement | undefined;
  let last = "";

  const deactivate = () => {
    observer?.disconnect();
    observer = undefined;
    style?.remove();
    style = undefined;
    stage = null;
    pages = [];
    last = "";
  };

  const stateOf = () => {
    const index = pages.findIndex((page) => !page.hidden);
    if (index < 0 || pages.filter((page) => !page.hidden).length !== 1)
      return null;
    const steps = Array.from(pages[index].querySelectorAll("[data-osd-step]"));
    return {
      index,
      count: pages.length,
      step: steps.filter(
        (el) => el.getAttribute("data-osd-step") === "revealed",
      ).length,
      steps: steps.length,
    };
  };

  const report = (force = false) => {
    if (!stage) return;
    const state = stateOf();
    if (!state) return;
    const key = JSON.stringify(state);
    if (!force && key === last) return;
    last = key;
    window.parent.postMessage(
      { oa: 1, type: "slides.state", protocol: 1, nonce, ...state },
      "*",
    );
  };

  const onMessage = (event: MessageEvent) => {
    if (event.source !== window.parent) return;
    const m = event.data;
    if (
      m?.oa !== 1 ||
      m.protocol !== 1 ||
      m.nonce !== nonce ||
      Object.keys(m).length !== (m.type === "slides.goto" ? 6 : 4)
    )
      return;
    if (m.type === "slides.disable") {
      deactivate();
      return;
    }
    if (m.type === "slides.state") {
      if (!stage) {
        const candidate = document.querySelector<HTMLElement>(
          "#os-frame.os-frame[data-osd-canvas]",
        );
        if (!candidate || !document.querySelector("#os-cur")) return;
        const found = Array.from(
          candidate.querySelectorAll<HTMLElement>(":scope > .os-page"),
        );
        if (
          !found.length ||
          found.length > 250 ||
          found.some((page, index) => page.dataset.idx !== String(index))
        )
          return;
        stage = candidate;
        pages = found;
        const reduced = document.createElement("style");
        reduced.media = "(prefers-reduced-motion: reduce)";
        reduced.textContent =
          "#os-frame, #os-frame *, #os-frame *::before, #os-frame *::after { transition: none !important; animation: none !important; }";
        document.head.append(reduced);
        style = reduced;
        observer = new MutationObserver(() => report());
        observer.observe(stage, {
          subtree: true,
          attributes: true,
          attributeFilter: ["hidden", "data-osd-step"],
        });
      }
      report(true);
      return;
    }
    if (!stage) return;
    if (m.type === "slides.goto") {
      if (
        !Number.isSafeInteger(m.index) ||
        !Number.isSafeInteger(m.step) ||
        m.index < 0 ||
        m.index >= pages.length ||
        m.step < 0 ||
        m.step > pages[m.index].querySelectorAll("[data-osd-step]").length
      )
        return;
      // The static export owns its current index in a closure. Use its own
      // synchronous keyboard handler so a later audience key remains in sync.
      // Bound the walk to keep an untrusted deck from locking the iframe.
      const key = (value: string) =>
        window.dispatchEvent(
          new KeyboardEvent("keydown", { key: value, cancelable: true }),
        );
      let state = stateOf();
      const deadline = performance.now() + 100;
      for (
        let attempts = 0;
        attempts < 4096 && state && performance.now() < deadline;
        attempts++
      ) {
        if (state.index === m.index && state.step === m.step) break;
        const previous = state;
        key(
          state.index > m.index ||
            (state.index === m.index && state.step > m.step)
            ? "ArrowLeft"
            : "ArrowRight",
        );
        state = stateOf();
        if (
          !state ||
          (state.index === previous.index && state.step === previous.step)
        )
          break;
      }
      report(true);
      return;
    }
    if (
      ![
        "slides.next",
        "slides.previous",
        "slides.first",
        "slides.last",
      ].includes(m.type)
    )
      return;
    window.dispatchEvent(
      new KeyboardEvent("keydown", {
        key:
          m.type === "slides.next"
            ? "ArrowRight"
            : m.type === "slides.previous"
              ? "ArrowLeft"
              : m.type === "slides.first"
                ? "Home"
                : "End",
        cancelable: true,
      }),
    );
    // Send one reply even if a command arrived at the deck boundary.
    report(true);
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (
      !stage ||
      event.key !== "Escape" ||
      event.defaultPrevented ||
      event.isComposing ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey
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
      { oa: 1, type: "slides.escape", protocol: 1, nonce },
      "*",
    );
  };

  window.addEventListener("message", onMessage);
  window.addEventListener("keydown", onKeyDown);
  signal?.addEventListener(
    "abort",
    () => {
      window.removeEventListener("message", onMessage);
      window.removeEventListener("keydown", onKeyDown);
      deactivate();
    },
    { once: true },
  );
}
