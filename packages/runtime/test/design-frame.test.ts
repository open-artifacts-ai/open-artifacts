import { expect, it, vi } from "vitest";
import { installDesignFrame } from "../src/design-frame.js";

const setup = () => {
  const originalParent = window.parent;
  const parent = { postMessage: vi.fn() };
  const abort = new AbortController();
  Object.defineProperty(window, "parent", {
    configurable: true,
    value: parent,
  });
  installDesignFrame("live", abort.signal);
  return {
    parent,
    stop: () => {
      abort.abort();
      Object.defineProperty(window, "parent", {
        configurable: true,
        value: originalParent,
      });
      document.body.innerHTML = "";
    },
  };
};
const esc = (init: KeyboardEventInit = {}, target: EventTarget = window) =>
  target.dispatchEvent(
    new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
      ...init,
    }),
  );

it("relays a bare Escape to the parent with the nonce", () => {
  const { parent, stop } = setup();
  try {
    esc();
    expect(parent.postMessage).toHaveBeenCalledExactlyOnceWith(
      { oa: 1, type: "design.escape", protocol: 1, nonce: "live" },
      "*",
    );
  } finally {
    stop();
  }
});

it("stays silent for inputs, editable content, modifiers and other keys", () => {
  const { parent, stop } = setup();
  try {
    document.body.innerHTML =
      '<input id="i"><div id="e" contenteditable="true"></div><div role="alertdialog"><button id="d"></button></div>';
    for (const id of ["i", "e", "d"])
      esc({}, document.getElementById(id) as HTMLElement);
    esc({ ctrlKey: true });
    esc({ metaKey: true });
    esc({ altKey: true });
    esc({ shiftKey: true });
    esc({ isComposing: true });
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
    expect(parent.postMessage).not.toHaveBeenCalled();
  } finally {
    stop();
  }
});

it("leaves Escape to the slide player on a slide deck and stops after abort", () => {
  const { parent, stop } = setup();
  try {
    document.body.innerHTML =
      '<div id="os-frame" class="os-frame" data-osd-canvas></div>';
    esc();
    expect(parent.postMessage).not.toHaveBeenCalled();
    document.body.innerHTML = "";
    stop();
    esc();
    expect(parent.postMessage).not.toHaveBeenCalled();
  } finally {
    stop();
  }
});
