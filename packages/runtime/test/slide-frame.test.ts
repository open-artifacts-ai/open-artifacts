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

it("does not observe before activation, disconnects MutationObserver on slides.disable, and can re-activate", async () => {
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
  </div><span id="os-cur">1</span>`;
  const pages = Array.from(document.querySelectorAll<HTMLElement>(".os-page"));
  const step = pages[1].firstElementChild;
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
  const showPage = (index: number) => {
    pages.forEach((page, i) => {
      page.hidden = i !== index;
    });
  };
  try {
    installSlideFrame("live", abort.signal);

    // Before host activation, DOM mutations never trigger slides.state posts.
    showPage(1);
    step?.setAttribute("data-osd-step", "revealed");
    await Promise.resolve();
    expect(parent.postMessage).not.toHaveBeenCalled();

    // Activate via valid slides.state command.
    showPage(0);
    step?.setAttribute("data-osd-step", "pending");
    send("slides.state");
    expect(parent.postMessage).toHaveBeenCalledExactlyOnceWith(
      {
        oa: 1,
        type: "slides.state",
        protocol: 1,
        nonce: "live",
        index: 0,
        count: 2,
        step: 0,
        steps: 0,
      },
      "*",
    );
    expect(
      document.querySelectorAll("style[media*='prefers-reduced-motion']"),
    ).toHaveLength(1);

    // Observer posts slides.state on DOM mutation while active.
    parent.postMessage.mockClear();
    showPage(1);
    await Promise.resolve();
    expect(parent.postMessage).toHaveBeenCalledExactlyOnceWith(
      {
        oa: 1,
        type: "slides.state",
        protocol: 1,
        nonce: "live",
        index: 1,
        count: 2,
        step: 0,
        steps: 1,
      },
      "*",
    );

    // Invalid slides.disable signals are ignored; observer stays active.
    send("slides.disable", "stale");
    send("slides.disable", "live", window);
    send("slides.disable", "live", parent, 2);
    send("slides.disable", "live", parent, 1, { extra: true });
    parent.postMessage.mockClear();
    step?.setAttribute("data-osd-step", "revealed");
    await Promise.resolve();
    expect(parent.postMessage).toHaveBeenCalledExactlyOnceWith(
      {
        oa: 1,
        type: "slides.state",
        protocol: 1,
        nonce: "live",
        index: 1,
        count: 2,
        step: 1,
        steps: 1,
      },
      "*",
    );

    // Valid slides.disable disconnects the observer, removes style, and silences Escape/commands.
    parent.postMessage.mockClear();
    send("slides.disable");
    expect(
      document.querySelectorAll("style[media*='prefers-reduced-motion']"),
    ).toHaveLength(0);
    showPage(0);
    step?.setAttribute("data-osd-step", "pending");
    await Promise.resolve();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    send("slides.next");
    send("slides.goto", "live", parent, 1, { index: 1, step: 0 });
    expect(parent.postMessage).not.toHaveBeenCalled();

    // Re-activating via slides.state starts observing cleanly without duplicating styles.
    send("slides.state");
    expect(
      document.querySelectorAll("style[media*='prefers-reduced-motion']"),
    ).toHaveLength(1);
    expect(parent.postMessage).toHaveBeenCalledExactlyOnceWith(
      {
        oa: 1,
        type: "slides.state",
        protocol: 1,
        nonce: "live",
        index: 0,
        count: 2,
        step: 0,
        steps: 0,
      },
      "*",
    );
    parent.postMessage.mockClear();
    showPage(1);
    await Promise.resolve();
    expect(parent.postMessage).toHaveBeenCalledExactlyOnceWith(
      {
        oa: 1,
        type: "slides.state",
        protocol: 1,
        nonce: "live",
        index: 1,
        count: 2,
        step: 0,
        steps: 1,
      },
      "*",
    );
  } finally {
    abort.abort();
    Object.defineProperty(window, "parent", {
      configurable: true,
      value: originalParent,
    });
    document.body.replaceChildren();
  }
});
