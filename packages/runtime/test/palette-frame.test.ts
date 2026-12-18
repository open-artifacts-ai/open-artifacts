import { expect, it, vi } from "vitest";
import { installPaletteRelay } from "../src/palette-frame.js";

const setup = (enabled = true) => {
  const originalParent = window.parent;
  const parent = { postMessage: vi.fn() };
  const abort = new AbortController();
  Object.defineProperty(window, "parent", {
    configurable: true,
    value: parent,
  });
  installPaletteRelay("live", abort.signal);
  const configure = (on: boolean, source: unknown = parent) => {
    window.dispatchEvent(
      new MessageEvent("message", {
        source: source as Window,
        data: { oa: 1, type: "shortcuts.set", protocol: 1, enabled: on },
      }),
    );
  };
  if (enabled) configure(true);
  return {
    configure,
    parent,
    stop: () => {
      abort.abort();
      Object.defineProperty(window, "parent", {
        configurable: true,
        value: originalParent,
      });
    },
  };
};
const key = (init: KeyboardEventInit, target: EventTarget = window) => {
  const ev = new KeyboardEvent("keydown", {
    key: "k",
    bubbles: true,
    cancelable: true,
    ...init,
  });
  target.dispatchEvent(ev);
  return ev;
};

it.each(["MacIntel", "Win32", "Linux"])(
  "relays only the platform shortcut on %s",
  (os) => {
    const platform = vi.spyOn(navigator, "platform", "get").mockReturnValue(os);
    const { parent, stop } = setup();
    try {
      expect(key({ metaKey: true }).defaultPrevented).toBe(os === "MacIntel");
      expect(key({ ctrlKey: true }).defaultPrevented).toBe(os !== "MacIntel");
      expect(parent.postMessage).toHaveBeenCalledTimes(1);
      expect(parent.postMessage).toHaveBeenLastCalledWith(
        { oa: 1, type: "palette.open", protocol: 1, nonce: "live" },
        "*",
      );
    } finally {
      platform.mockRestore();
      stop();
    }
  },
);

it("stays silent when the page handled the key, and for other keys", () => {
  const { parent, stop } = setup();
  try {
    const page = document.createElement("div");
    document.body.append(page);
    page.addEventListener("keydown", (e) => e.preventDefault());
    key({ metaKey: true }, page);
    key({});
    key({ metaKey: true, altKey: true });
    key({ metaKey: true, key: "j" });
    expect(parent.postMessage).not.toHaveBeenCalled();
    page.remove();
  } finally {
    stop();
  }
});

it("stops relaying once its signal aborts", () => {
  const { parent, stop } = setup();
  stop();
  key({ metaKey: true });
  expect(parent.postMessage).not.toHaveBeenCalled();
});

it("only the parent can opt in, and opting out cancels pending chords", () => {
  const { parent, configure, stop } = setup(false);
  try {
    configure(true, window);
    expect(key({ ctrlKey: true }).defaultPrevented).toBe(false);
    key({ key: "g" });
    key({ key: "i" });
    configure(true);
    key({ key: "g" });
    configure(false);
    expect(key({ metaKey: true }).defaultPrevented).toBe(false);
    configure(true);
    key({ key: "i" });
    expect(parent.postMessage).not.toHaveBeenCalled();
    key({ key: "G", shiftKey: true });
    key({ key: "I", shiftKey: true });
    expect(parent.postMessage.mock.calls).toEqual([
      [
        {
          oa: 1,
          type: "shortcuts.navigate",
          protocol: 1,
          nonce: "live",
          key: "I",
        },
        "*",
      ],
    ]);
  } finally {
    stop();
  }
});

it("never relays arbitrary keys, typing, dialogs, or page-handled navigation", () => {
  const { parent, stop } = setup();
  const host = document.createElement("div");
  document.body.append(host);
  try {
    key({ key: "g" });
    key({ key: "x" });
    for (const html of [
      "<input>",
      '<div contenteditable="true"><b>text</b></div>',
      '<div role="dialog"></div>',
    ]) {
      host.innerHTML = html;
      const target = host.querySelector("b") ?? host.firstElementChild ?? host;
      key({ key: "g" }, target);
      key({ key: "i" });
      key({ key: "g" });
      key({ key: "l" }, target);
    }
    host.replaceChildren();
    host.addEventListener("keydown", (e) => e.preventDefault());
    key({ key: "g" });
    key({ key: "a" }, host);
    expect(parent.postMessage).not.toHaveBeenCalled();
  } finally {
    host.remove();
    stop();
  }
});
