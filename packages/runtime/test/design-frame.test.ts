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

it("an Escape in an active inline-edit leaf blurs it and posts a scoped inline escape; the next bare Escape leaves the board (#4539)", async () => {
  const { createRuntime } = await import("../src/index.js");
  const schemas = await import("../src/schemas.js");
  const originalParent = window.parent;
  const parent = { postMessage: vi.fn() };
  const abort = new AbortController();
  const tick = async () => {
    for (let i = 0; i < 30; i++) await Promise.resolve();
  };
  const origin = "https://app.example.com";
  const fromShell = async (data: object) => {
    window.dispatchEvent(
      new MessageEvent("message", {
        data: { oa: 1, ...data },
        source: parent as unknown as Window,
        origin,
      }),
    );
    await tick();
  };
  Object.defineProperty(window, "parent", {
    configurable: true,
    value: parent,
  });
  delete (window as unknown as { __oaShellNonce?: unknown }).__oaShellNonce;
  window.location.hash = "#oa=nonce01234567890123456";
  document.head.innerHTML = "";
  document.body.innerHTML = "<main><h1>Title</h1><p>Body</p></main>";
  try {
    createRuntime({
      loadSchemas: () => Promise.resolve(schemas),
      signal: abort.signal,
      appOrigin: origin,
    });
    await tick();
    await fromShell({
      type: "welcome",
      capabilities: { db: false, viewer: false, storage: false },
      viewer: null,
      theme: "light",
    });
    await fromShell({ type: "inlineEdit.mode", active: true });
    const leaf = document.querySelector("h1") as HTMLElement;
    expect(leaf.hasAttribute("data-oa-inline-leaf")).toBe(true);
    const escapes = () =>
      parent.postMessage.mock.calls.filter(
        (c) => (c[0] as { type?: string }).type === "design.escape",
      );
    leaf.focus();
    expect(document.activeElement).toBe(leaf);
    esc({}, leaf);
    expect(document.activeElement).not.toBe(leaf);
    expect(escapes()).toHaveLength(1);
    expect(escapes()[0]?.[0]).toEqual({
      oa: 1,
      type: "design.escape",
      protocol: 1,
      nonce: "nonce01234567890123456",
      scope: "inline",
    });
    esc({ shiftKey: true }, leaf);
    expect(escapes()).toHaveLength(1);
    esc({}, document.body);
    expect(escapes()).toHaveLength(2);
    expect(escapes()[1]?.[0]).not.toHaveProperty("scope");
  } finally {
    abort.abort();
    Object.defineProperty(window, "parent", {
      configurable: true,
      value: originalParent,
    });
    document.body.innerHTML = "";
    document.head.innerHTML = "";
  }
});
