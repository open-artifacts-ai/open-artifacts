import { expect, it, vi } from "vitest";
import { installPaletteRelay } from "../src/palette-frame.js";

const setup = () => {
  const originalParent = window.parent;
  const parent = { postMessage: vi.fn() };
  const abort = new AbortController();
  Object.defineProperty(window, "parent", {
    configurable: true,
    value: parent,
  });
  installPaletteRelay("live", abort.signal);
  return {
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

it("relays Cmd+K and Ctrl+K to the parent with the nonce, and keeps the browser's own", () => {
  const { parent, stop } = setup();
  try {
    expect(key({ metaKey: true }).defaultPrevented).toBe(true);
    key({ ctrlKey: true });
    expect(parent.postMessage).toHaveBeenCalledTimes(2);
    expect(parent.postMessage).toHaveBeenLastCalledWith(
      { oa: 1, type: "palette.open", protocol: 1, nonce: "live" },
      "*",
    );
  } finally {
    stop();
  }
});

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
