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
  const go = (next: number, revealAll = false) => {
    const from = index;
    index = Math.max(0, Math.min(3, next));
    if (index === 1 && step) {
      step.setAttribute(
        "data-osd-step",
        revealAll || index < from ? "revealed" : "pending",
      );
    }
    paint();
  };
  window.addEventListener(
    "keydown",
    (event) => {
      if (event.key === "ArrowRight") {
        if (index === 1 && step?.getAttribute("data-osd-step") === "pending") {
          step.setAttribute("data-osd-step", "revealed");
        } else go(index + 1);
      } else if (event.key === "ArrowLeft") {
        if (index === 1 && step?.getAttribute("data-osd-step") === "revealed")
          step.setAttribute("data-osd-step", "pending");
        else go(index - 1);
      } else if (event.key === "Home") go(0, true);
      else if (event.key === "End") go(3, true);
    },
    { signal: abort.signal },
  );
  const send = (
    type: string,
    nonce = "live",
    source: unknown = parent,
    protocol = 1,
    extra: Record<string, unknown> = {},
  ) =>
    window.dispatchEvent(
      new MessageEvent("message", {
        source: source as Window,
        data: { oa: 1, type, protocol, nonce, ...extra },
      }),
    );
  try {
    installSlideFrame("live", abort.signal);
    send("slides.state", "old");
    send("slides.state", "live", window);
    send("slides.state", "live", parent, 2);
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(parent.postMessage).not.toHaveBeenCalled();
    send("slides.state");
    const pressEscape = () =>
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    parent.postMessage.mockClear();
    pressEscape();
    expect(parent.postMessage).toHaveBeenCalledExactlyOnceWith(
      { oa: 1, type: "slides.escape", protocol: 1, nonce: "live" },
      "*",
    );
    parent.postMessage.mockClear();
    const input = document.createElement("input");
    document.body.append(input);
    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    window.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", isComposing: true }),
    );
    const consumed = new KeyboardEvent("keydown", {
      key: "Escape",
      cancelable: true,
    });
    consumed.preventDefault();
    window.dispatchEvent(consumed);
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
    for (let i = 0; i < 4; i++) send("slides.previous");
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
    send("slides.goto", "old", parent, 1, { index: 2, step: 0 });
    send("slides.goto", "live", window, 1, { index: 2, step: 0 });
    send("slides.goto", "live", parent, 1, { index: 2, step: 9 });
    expect(index).toBe(0);
    send("slides.goto", "live", parent, 1, { index: 2, step: 0 });
    expect(index).toBe(2);
    send("slides.goto", "live", parent, 1, { index: 1, step: 1 });
    expect(index).toBe(1);
    expect(step?.getAttribute("data-osd-step")).toBe("revealed");
    send("slides.goto", "live", parent, 1, { index: 1, step: 0 });
    expect(step?.getAttribute("data-osd-step")).toBe("pending");
    expect(
      document.querySelector("style[media*='prefers-reduced-motion']")
        ?.textContent,
    ).toContain("transition: none !important");
    abort.abort();
    parent.postMessage.mockClear();
    pressEscape();
    expect(parent.postMessage).not.toHaveBeenCalled();
  } finally {
    abort.abort();
    Object.defineProperty(window, "parent", {
      configurable: true,
      value: originalParent,
    });
    document.body.replaceChildren();
  }
});
