import { describe, expect, it, vi } from "vitest";
import { installSlideFrame } from "../../../packages/runtime/src/slide-frame.ts";
import {
  STARTER_SLIDES_HTML,
  STARTER_SLIDES_MANIFEST,
} from "../src/library/CreateArtifactMenu";
import {
  addSlideToDeck,
  duplicateSlideInDeck,
  reorderSlideInDeck,
} from "../src/viewer/slides/slideDeckHtml";

function mountDeckWithPlayer(html: string) {
  const originalParent = window.parent;
  const parent = { postMessage: vi.fn() };
  const abort = new AbortController();
  const captured: Array<{
    type: string;
    listener: EventListenerOrEventListenerObject;
    options?: boolean | AddEventListenerOptions;
  }> = [];
  const origAdd = window.addEventListener.bind(window);
  const addSpy = vi
    .spyOn(window, "addEventListener")
    .mockImplementation((type, listener, options) => {
      captured.push({ type, listener, options });
      origAdd(type, listener, options);
    });

  Object.defineProperty(window, "parent", {
    configurable: true,
    value: parent,
  });

  const parsed = new DOMParser().parseFromString(html, "text/html");
  document.documentElement.removeAttribute("data-theme");
  document.head.innerHTML = parsed.head.innerHTML;
  document.body.innerHTML = parsed.body.innerHTML;
  window.location.hash = "";

  const scriptText = document.querySelector("script")?.textContent ?? "";
  new Function(scriptText)();
  addSpy.mockRestore();

  installSlideFrame("starter-nonce", abort.signal);

  const send = (
    type: string,
    extra: Record<string, unknown> = {},
    source: unknown = parent,
  ) => {
    window.dispatchEvent(
      new MessageEvent("message", {
        source: source as Window,
        data: {
          oa: 1,
          type,
          protocol: 1,
          nonce: "starter-nonce",
          ...extra,
        },
      }),
    );
  };

  const cleanup = () => {
    abort.abort();
    for (const entry of captured) {
      window.removeEventListener(entry.type, entry.listener, entry.options);
    }
    Object.defineProperty(window, "parent", {
      configurable: true,
      value: originalParent,
    });
    document.documentElement.removeAttribute("data-theme");
    document.head.replaceChildren();
    document.body.replaceChildren();
    window.location.hash = "";
  };

  return { parent, send, cleanup };
}

describe("STARTER_SLIDES_HTML player compatibility (#5249)", () => {
  it("reports valid slides.state (index 0, count 1) with installSlideFrame", () => {
    const deck = mountDeckWithPlayer(STARTER_SLIDES_HTML);
    try {
      deck.send("slides.state");
      expect(deck.parent.postMessage).toHaveBeenCalledExactlyOnceWith(
        {
          oa: 1,
          type: "slides.state",
          protocol: 1,
          nonce: "starter-nonce",
          index: 0,
          count: 1,
          step: 0,
          steps: 0,
        },
        "*",
      );
      expect(document.querySelector("#os-cur")?.textContent).toBe("1");
      expect(document.querySelector("#os-total")?.textContent).toBe("1");

      // Supports live theme updates from the parent shell.
      window.dispatchEvent(
        new MessageEvent("message", {
          source: deck.parent as unknown as Window,
          data: { oa: 1, type: "theme", theme: "dark" },
        }),
      );
      expect(document.documentElement.getAttribute("data-theme")).toBe("dark");
      window.dispatchEvent(
        new MessageEvent("message", {
          source: deck.parent as unknown as Window,
          data: { oa: 1, type: "theme", theme: "light" },
        }),
      );
      expect(document.documentElement.getAttribute("data-theme")).toBe("light");
    } finally {
      deck.cleanup();
    }
  });

  it("supports + Add slide, duplicate, reorder, and full navigation after mutation", () => {
    const added = addSlideToDeck(
      STARTER_SLIDES_MANIFEST,
      STARTER_SLIDES_HTML,
      {},
    );
    expect(added).not.toBeNull();
    if (!added) return;
    expect(added.deck.slides).toHaveLength(2);

    const dup = duplicateSlideInDeck(added.deck, added.html, added.notes, 0);
    expect(dup).not.toBeNull();
    if (!dup) return;
    expect(dup.deck.slides).toHaveLength(3);

    const reordered = reorderSlideInDeck(dup.deck, dup.html, dup.notes, 2, 0);
    expect(reordered).not.toBeNull();
    if (!reordered) return;

    const deck = mountDeckWithPlayer(added.html);
    try {
      deck.send("slides.state");
      expect(deck.parent.postMessage).toHaveBeenLastCalledWith(
        {
          oa: 1,
          type: "slides.state",
          protocol: 1,
          nonce: "starter-nonce",
          index: 0,
          count: 2,
          step: 0,
          steps: 0,
        },
        "*",
      );
      expect(document.querySelector("#os-total")?.textContent).toBe("2");

      deck.send("slides.next");
      expect(deck.parent.postMessage).toHaveBeenLastCalledWith(
        expect.objectContaining({ index: 1, count: 2 }),
        "*",
      );
      expect(document.querySelector("#os-cur")?.textContent).toBe("2");

      deck.send("slides.previous");
      expect(deck.parent.postMessage).toHaveBeenLastCalledWith(
        expect.objectContaining({ index: 0, count: 2 }),
        "*",
      );

      deck.send("slides.last");
      expect(deck.parent.postMessage).toHaveBeenLastCalledWith(
        expect.objectContaining({ index: 1, count: 2 }),
        "*",
      );

      deck.send("slides.first");
      expect(deck.parent.postMessage).toHaveBeenLastCalledWith(
        expect.objectContaining({ index: 0, count: 2 }),
        "*",
      );

      deck.send("slides.goto", { index: 1, step: 0 });
      expect(deck.parent.postMessage).toHaveBeenLastCalledWith(
        expect.objectContaining({ index: 1, count: 2 }),
        "*",
      );
    } finally {
      deck.cleanup();
    }
  });

  it("handles data-osd-step progression synchronously through installSlideFrame", () => {
    const withStep = STARTER_SLIDES_HTML.replace(
      "<p>Add slides or ask an agent to build your deck.</p>",
      '<p data-osd-step="pending">Step one.</p>',
    );
    const deck = mountDeckWithPlayer(withStep);
    try {
      deck.send("slides.state");
      expect(deck.parent.postMessage).toHaveBeenLastCalledWith(
        expect.objectContaining({ index: 0, count: 1, step: 0, steps: 1 }),
        "*",
      );
      deck.send("slides.next");
      expect(deck.parent.postMessage).toHaveBeenLastCalledWith(
        expect.objectContaining({ index: 0, count: 1, step: 1, steps: 1 }),
        "*",
      );
      deck.send("slides.previous");
      expect(deck.parent.postMessage).toHaveBeenLastCalledWith(
        expect.objectContaining({ index: 0, count: 1, step: 0, steps: 1 }),
        "*",
      );
    } finally {
      deck.cleanup();
    }
  });

  it("keeps starter slide styles scoped so newly added slides do not inherit them", () => {
    const parsed = new DOMParser().parseFromString(
      STARTER_SLIDES_HTML,
      "text/html",
    );
    const css = parsed.querySelector("style")?.textContent ?? "";
    expect(css).toContain(".os-starter-slide");
    expect(css).not.toMatch(/(?:^|})\s*(?:main|h1|p)\s*\{/);
  });

  it("defines light and dark color schemes for both prefers-color-scheme and data-theme", () => {
    const parsed = new DOMParser().parseFromString(
      STARTER_SLIDES_HTML,
      "text/html",
    );
    const css = parsed.querySelector("style")?.textContent ?? "";
    expect(css).toContain("prefers-color-scheme: dark");
    expect(css).toContain(':root[data-theme="dark"]');
    expect(css).toContain(':root[data-theme="light"]');
  });
});
