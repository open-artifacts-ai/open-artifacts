import { afterEach, describe, expect, it, vi } from "vitest";
import { isMacPlatform } from "../src/navigation-shortcuts.js";
import { isPrintShortcut, onPrintShortcut } from "../src/print.js";

type KeyInit = {
  key?: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
  repeat?: boolean;
  isComposing?: boolean;
};

function createKeyEvent(init: KeyInit = {}) {
  const event = new Event("keydown", { bubbles: true, cancelable: true });
  const stopPropagation = vi.spyOn(event, "stopPropagation");
  Object.assign(event, {
    key: init.key ?? "p",
    metaKey: init.metaKey ?? false,
    ctrlKey: init.ctrlKey ?? false,
    shiftKey: init.shiftKey ?? false,
    altKey: init.altKey ?? false,
    repeat: init.repeat ?? false,
    isComposing: init.isComposing ?? false,
  });
  return { event: event as unknown as KeyboardEvent, stopPropagation };
}

type ListenerEntry = {
  type: string;
  listener: EventListenerOrEventListenerObject;
  capture: boolean;
};

function captureFlag(options?: boolean | EventListenerOptions): boolean {
  return Boolean(typeof options === "boolean" ? options : options?.capture);
}

function installFakeWindow() {
  const listeners: ListenerEntry[] = [];
  const target = {
    addEventListener(
      type: string,
      listener: EventListenerOrEventListenerObject | null,
      options?: boolean | AddEventListenerOptions,
    ) {
      if (!listener) return;
      const capture = captureFlag(options);
      if (
        !listeners.some(
          (e) =>
            e.type === type && e.listener === listener && e.capture === capture,
        )
      ) {
        listeners.push({ type, listener, capture });
      }
    },
    removeEventListener(
      type: string,
      listener: EventListenerOrEventListenerObject | null,
      options?: boolean | EventListenerOptions,
    ) {
      if (!listener) return;
      const capture = captureFlag(options);
      const idx = listeners.findIndex(
        (e) =>
          e.type === type && e.listener === listener && e.capture === capture,
      );
      if (idx !== -1) listeners.splice(idx, 1);
    },
    dispatchEvent(event: Event): boolean {
      for (const entry of [...listeners]) {
        if (entry.type !== event.type) continue;
        if (typeof entry.listener === "function") {
          entry.listener.call(target, event);
        } else {
          entry.listener.handleEvent(event);
        }
      }
      return !event.defaultPrevented;
    },
  };
  const addSpy = vi.spyOn(target, "addEventListener");
  const removeSpy = vi.spyOn(target, "removeEventListener");
  vi.stubGlobal("window", target);
  return { target, addSpy, removeSpy };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("isMacPlatform", () => {
  it("detects Apple platforms from userAgentData, platform, and userAgent fallback", () => {
    expect(
      isMacPlatform({
        userAgentData: { platform: "macOS" },
        platform: "Linux x86_64",
      }),
    ).toBe(true);
    expect(isMacPlatform({ userAgentData: { platform: "iOS" } })).toBe(true);
    expect(
      isMacPlatform({
        userAgentData: { platform: "Windows" },
        platform: "MacIntel",
      }),
    ).toBe(false);
    expect(
      isMacPlatform({
        userAgentData: { platform: "" },
        platform: "MacIntel",
      }),
    ).toBe(true);
    expect(isMacPlatform({ platform: "MacIntel" })).toBe(true);
    expect(isMacPlatform({ platform: "iPhone" })).toBe(true);
    expect(isMacPlatform({ platform: "iPad" })).toBe(true);
    expect(isMacPlatform({ platform: "iPod" })).toBe(true);
    expect(isMacPlatform({ platform: "Win32" })).toBe(false);
    expect(isMacPlatform({ platform: "Linux x86_64" })).toBe(false);
    expect(
      isMacPlatform({
        platform: "",
        userAgent:
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15",
      }),
    ).toBe(true);
    expect(
      isMacPlatform({
        platform: "",
        userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)",
      }),
    ).toBe(true);
    expect(
      isMacPlatform({
        platform: "",
        userAgent: "Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X)",
      }),
    ).toBe(true);
    expect(
      isMacPlatform({
        platform: "",
        userAgent: "Mozilla/5.0 (X11; Linux x86_64)",
      }),
    ).toBe(false);
    expect(
      isMacPlatform({
        platform: "",
        userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
      }),
    ).toBe(false);
    // JSDOM on macOS exposes `(darwin)` in userAgent with empty platform;
    // keep default unmocked jsdom tests non-Mac unless platform/UA signals Apple.
    expect(
      isMacPlatform({
        platform: "",
        userAgent:
          "Mozilla/5.0 (darwin) AppleWebKit/537.36 (KHTML, like Gecko) jsdom/25.0.0",
      }),
    ).toBe(false);
  });

  it("reads the global navigator when called without arguments", () => {
    vi.stubGlobal("navigator", {
      platform: "MacIntel",
      userAgent: "",
    });
    expect(isMacPlatform()).toBe(true);

    vi.stubGlobal("navigator", {
      platform: "Win32",
      userAgent: "",
    });
    expect(isMacPlatform()).toBe(false);
  });
});

describe("isPrintShortcut", () => {
  it("matches only Cmd+P on macOS and leaves Ctrl+P untouched", () => {
    expect(
      isPrintShortcut(createKeyEvent({ metaKey: true, key: "p" }).event, true),
    ).toBe(true);
    expect(
      isPrintShortcut(createKeyEvent({ metaKey: true, key: "P" }).event, true),
    ).toBe(true);
    expect(
      isPrintShortcut(createKeyEvent({ ctrlKey: true, key: "p" }).event, true),
    ).toBe(false);
    expect(
      isPrintShortcut(
        createKeyEvent({ metaKey: true, ctrlKey: true, key: "p" }).event,
        true,
      ),
    ).toBe(false);
    expect(
      isPrintShortcut(
        createKeyEvent({ metaKey: true, shiftKey: true, key: "P" }).event,
        true,
      ),
    ).toBe(false);
    expect(
      isPrintShortcut(
        createKeyEvent({ metaKey: true, altKey: true, key: "p" }).event,
        true,
      ),
    ).toBe(false);
    expect(
      isPrintShortcut(
        createKeyEvent({ metaKey: true, isComposing: true, key: "p" }).event,
        true,
      ),
    ).toBe(false);
  });

  it("matches only Ctrl+P on Windows/Linux and ignores Meta+P", () => {
    expect(
      isPrintShortcut(createKeyEvent({ ctrlKey: true, key: "p" }).event, false),
    ).toBe(true);
    expect(
      isPrintShortcut(createKeyEvent({ ctrlKey: true, key: "P" }).event, false),
    ).toBe(true);
    expect(
      isPrintShortcut(createKeyEvent({ metaKey: true, key: "p" }).event, false),
    ).toBe(false);
    expect(
      isPrintShortcut(
        createKeyEvent({ ctrlKey: true, metaKey: true, key: "p" }).event,
        false,
      ),
    ).toBe(false);
    expect(
      isPrintShortcut(
        createKeyEvent({ ctrlKey: true, shiftKey: true, key: "P" }).event,
        false,
      ),
    ).toBe(false);
    expect(
      isPrintShortcut(
        createKeyEvent({ ctrlKey: true, altKey: true, key: "p" }).event,
        false,
      ),
    ).toBe(false);
    expect(
      isPrintShortcut(
        createKeyEvent({ ctrlKey: true, isComposing: true, key: "p" }).event,
        false,
      ),
    ).toBe(false);
  });
});

describe("onPrintShortcut", () => {
  it.each([
    ["MacIntel", { platform: "MacIntel", userAgent: "" }],
    [
      "macOS userAgentData",
      {
        userAgentData: { platform: "macOS" },
        platform: "MacIntel",
        userAgent: "",
      },
    ],
    [
      "macOS userAgent fallback",
      {
        platform: "",
        userAgent:
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15",
      },
    ],
  ])(
    "on %s fires print on Cmd+P and leaves Ctrl+P completely untouched",
    (_label, nav) => {
      vi.stubGlobal("navigator", nav);
      const { target, addSpy, removeSpy } = installFakeWindow();
      const print = vi.fn();
      const stop = onPrintShortcut(print);

      expect(addSpy).toHaveBeenCalledWith(
        "keydown",
        expect.any(Function),
        true,
      );

      // Ctrl+P must NOT be intercepted so native Cocoa/Emacs up-line navigation works.
      for (const init of [
        { ctrlKey: true, key: "p" },
        { ctrlKey: true, key: "P" },
        { metaKey: true, ctrlKey: true, key: "p" },
        { metaKey: true, shiftKey: true, key: "P" },
        { metaKey: true, altKey: true, key: "p" },
        { metaKey: true, isComposing: true, key: "p" },
        { metaKey: true, key: "k" },
        { key: "p" },
      ]) {
        const { event, stopPropagation } = createKeyEvent(init);
        target.dispatchEvent(event);
        expect(event.defaultPrevented).toBe(false);
        expect(stopPropagation).not.toHaveBeenCalled();
      }
      expect(print).not.toHaveBeenCalled();

      // Cmd+p triggers print and prevents default.
      const cmdLower = createKeyEvent({ metaKey: true, key: "p" });
      target.dispatchEvent(cmdLower.event);
      expect(cmdLower.event.defaultPrevented).toBe(true);
      expect(print).toHaveBeenCalledTimes(1);

      // Cmd+P (uppercase, e.g. Caps Lock) triggers print and prevents default.
      const cmdUpper = createKeyEvent({ metaKey: true, key: "P" });
      target.dispatchEvent(cmdUpper.event);
      expect(cmdUpper.event.defaultPrevented).toBe(true);
      expect(print).toHaveBeenCalledTimes(2);

      // Held repeat prevents browser print dialog without re-invoking print().
      const cmdRepeat = createKeyEvent({
        metaKey: true,
        key: "p",
        repeat: true,
      });
      target.dispatchEvent(cmdRepeat.event);
      expect(cmdRepeat.event.defaultPrevented).toBe(true);
      expect(print).toHaveBeenCalledTimes(2);

      stop();
      expect(removeSpy).toHaveBeenCalledWith(
        "keydown",
        expect.any(Function),
        true,
      );

      // After cleanup, Cmd+P is no longer intercepted.
      const afterStop = createKeyEvent({ metaKey: true, key: "p" });
      target.dispatchEvent(afterStop.event);
      expect(afterStop.event.defaultPrevented).toBe(false);
      expect(print).toHaveBeenCalledTimes(2);
    },
  );

  it.each([
    ["Win32", { platform: "Win32", userAgent: "" }],
    ["Linux x86_64", { platform: "Linux x86_64", userAgent: "" }],
    [
      "Windows userAgentData",
      {
        userAgentData: { platform: "Windows" },
        platform: "Win32",
        userAgent: "",
      },
    ],
  ])("on %s fires print on Ctrl+P and ignores Meta+P", (_label, nav) => {
    vi.stubGlobal("navigator", nav);
    const { target } = installFakeWindow();
    const print = vi.fn();
    const stop = onPrintShortcut(print);

    for (const init of [
      { metaKey: true, key: "p" },
      { metaKey: true, key: "P" },
      { ctrlKey: true, metaKey: true, key: "p" },
      { ctrlKey: true, shiftKey: true, key: "P" },
      { ctrlKey: true, altKey: true, key: "p" },
      { ctrlKey: true, isComposing: true, key: "p" },
    ]) {
      const { event, stopPropagation } = createKeyEvent(init);
      target.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(false);
      expect(stopPropagation).not.toHaveBeenCalled();
    }
    expect(print).not.toHaveBeenCalled();

    const ctrlLower = createKeyEvent({ ctrlKey: true, key: "p" });
    target.dispatchEvent(ctrlLower.event);
    expect(ctrlLower.event.defaultPrevented).toBe(true);
    expect(print).toHaveBeenCalledTimes(1);

    const ctrlUpper = createKeyEvent({ ctrlKey: true, key: "P" });
    target.dispatchEvent(ctrlUpper.event);
    expect(ctrlUpper.event.defaultPrevented).toBe(true);
    expect(print).toHaveBeenCalledTimes(2);

    const ctrlRepeat = createKeyEvent({
      ctrlKey: true,
      key: "p",
      repeat: true,
    });
    target.dispatchEvent(ctrlRepeat.event);
    expect(ctrlRepeat.event.defaultPrevented).toBe(true);
    expect(print).toHaveBeenCalledTimes(2);

    stop();
  });

  it("supports an explicit isMac override without touching global navigator", () => {
    const { target } = installFakeWindow();
    const printMac = vi.fn();
    const stopMac = onPrintShortcut(printMac, { isMac: () => true });

    const ctrl = createKeyEvent({ ctrlKey: true, key: "p" });
    target.dispatchEvent(ctrl.event);
    expect(ctrl.event.defaultPrevented).toBe(false);
    expect(printMac).not.toHaveBeenCalled();

    const cmd = createKeyEvent({ metaKey: true, key: "p" });
    target.dispatchEvent(cmd.event);
    expect(cmd.event.defaultPrevented).toBe(true);
    expect(printMac).toHaveBeenCalledTimes(1);
    stopMac();

    const printNonMac = vi.fn();
    const stopNonMac = onPrintShortcut(printNonMac, { isMac: () => false });

    const cmdNonMac = createKeyEvent({ metaKey: true, key: "p" });
    target.dispatchEvent(cmdNonMac.event);
    expect(cmdNonMac.event.defaultPrevented).toBe(false);
    expect(printNonMac).not.toHaveBeenCalled();

    const ctrlNonMac = createKeyEvent({ ctrlKey: true, key: "p" });
    target.dispatchEvent(ctrlNonMac.event);
    expect(ctrlNonMac.event.defaultPrevented).toBe(true);
    expect(printNonMac).toHaveBeenCalledTimes(1);
    stopNonMac();
  });
});
