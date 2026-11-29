import { expect, it, vi } from "vitest";
import { installSlideFrame } from "../src/slide-frame.js";

it("binds commands to the parent and nonce, and relays step and page changes", () => {
  const originalParent = window.parent;
  const parent = { postMessage: vi.fn() };
  const abort = new AbortController();
  Object.defineProperty(window, "parent", {
    configurable: true,
    value: parent,
  });
  document.body.innerHTML = `<div class="os-frame" id="os-frame" data-osd-canvas>
    <div class="os-page" data-idx="0"></div>
    <div class="os-page" data-idx="1" hidden><i data-osd-step="pending"></i></div>
    <div class="os-page" data-idx="2" hidden></div>
    <div class="os-page" data-idx="3" hidden></div>
  </div><span id="os-cur">1</span>`;
  const pages = Array.from(document.querySelectorAll<HTMLElement>(".os-page"));
  const step = pages[1].firstElementChild;
  let index = 0;
  const paint = () =>
    pages.forEach((page, i) => {
      page.hidden = i !== index;
    });
  window.addEventListener(
    "keydown",
    (event) => {
      if (event.key === "ArrowRight") {
        if (index === 1 && step?.getAttribute("data-osd-step") === "pending") {
          step.setAttribute("data-osd-step", "revealed");
        } else index = Math.min(3, index + 1);
      } else if (event.key === "ArrowLeft") index = Math.max(0, index - 1);
      else if (event.key === "Home") index = 0;
      else if (event.key === "End") index = 3;
      paint();
    },
    { signal: abort.signal },
  );
  const send = (
    type: string,
    nonce = "live",
    source: unknown = parent,
    protocol = 1,
  ) =>
    window.dispatchEvent(
      new MessageEvent("message", {
        source: source as Window,
        data: { oa: 1, type, protocol, nonce },
      }),
    );
  try {
    installSlideFrame("live", abort.signal);
    send("slides.state", "old");
    send("slides.state", "live", window);
    send("slides.state", "live", parent, 2);
    expect(parent.postMessage).not.toHaveBeenCalled();
    send("slides.state");
    send("slides.next", "old");
    send("slides.navigate");
    expect(index).toBe(0);
    for (let i = 0; i < 4; i++) send("slides.next");
    expect(
      parent.postMessage.mock.calls.map(([m]) => [m.index, m.step]),
    ).toEqual([
      [0, 0],
      [1, 0],
      [1, 1],
      [2, 0],
      [3, 0],
    ]);
    for (let i = 0; i < 3; i++) send("slides.previous");
    expect(parent.postMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({
        type: "slides.state",
        nonce: "live",
        count: 4,
        index: 0,
      }),
      "*",
    );
    send("slides.last");
    expect(index).toBe(3);
    send("slides.first");
    expect(index).toBe(0);
    expect(
      document.querySelector("style[media*='prefers-reduced-motion']")
        ?.textContent,
    ).toContain("transition: none !important");
  } finally {
    abort.abort();
    Object.defineProperty(window, "parent", {
      configurable: true,
      value: originalParent,
    });
    document.body.replaceChildren();
  }
});
