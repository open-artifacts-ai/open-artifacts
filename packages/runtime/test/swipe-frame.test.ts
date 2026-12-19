// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { installSwipeRelay } from "../src/swipe-frame.js";

function captureListeners() {
  const listeners = new Map<string, (e: unknown) => void>();
  const addSpy = vi.spyOn(window, "addEventListener").mockImplementation(((
    type: string,
    fn: EventListenerOrEventListenerObject,
  ) => {
    if (typeof fn === "function")
      listeners.set(type, fn as (e: unknown) => void);
  }) as typeof window.addEventListener);
  const removeSpy = vi.spyOn(window, "removeEventListener");
  return { listeners, addSpy, removeSpy };
}

describe("installSwipeRelay (#5227)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("relays trusted edge wheel and non-editable Cmd+Arrow messages with the load nonce", () => {
    const { listeners } = captureListeners();
    const post = vi
      .spyOn(window.parent, "postMessage")
      .mockImplementation(() => {});
    const abort = new AbortController();
    installSwipeRelay("nonce-abc", abort.signal);

    const onWheel = listeners.get("wheel") as (e: unknown) => void;
    const onKeyDown = listeners.get("keydown") as (e: unknown) => void;

    const plain = document.createElement("div");
    const visibleOverflow = document.createElement("div");
    visibleOverflow.style.overflowX = "visible";
    Object.defineProperty(visibleOverflow, "scrollWidth", { value: 900 });
    Object.defineProperty(visibleOverflow, "clientWidth", { value: 400 });
    const scrollable = document.createElement("div");
    scrollable.style.overflowX = "auto";
    Object.defineProperty(scrollable, "scrollWidth", { value: 500 });
    Object.defineProperty(scrollable, "clientWidth", { value: 200 });
    scrollable.scrollLeft = 40;
    const canvas = document.createElement("canvas");
    const artboard = document.createElement("div");
    artboard.setAttribute("data-artboard-content", "");
    const input = document.createElement("input");
    const pm = document.createElement("div");
    pm.className = "ProseMirror";
    document.body.append(
      plain,
      visibleOverflow,
      scrollable,
      canvas,
      artboard,
      input,
      pm,
    );

    // Untrusted, discrete, vertical, pinch-zoom, scrollable, canvas, and artboard ignored.
    const wheelEvent = (
      target: HTMLElement,
      overrides: Record<string, unknown> = {},
    ) => ({
      isTrusted: true,
      deltaX: -120,
      deltaY: 0,
      deltaMode: 0,
      timeStamp: 500,
      cancelable: true,
      defaultPrevented: false,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
      metaKey: false,
      target,
      composedPath: () => [target],
      ...overrides,
    });

    onWheel(wheelEvent(plain, { isTrusted: false }));
    onWheel(wheelEvent(plain, { deltaMode: 1, timeStamp: 900 }));
    onWheel(wheelEvent(plain, { deltaX: -60, deltaY: 50, timeStamp: 1300 }));
    onWheel(wheelEvent(plain, { ctrlKey: true, timeStamp: 1700 }));
    onWheel(wheelEvent(scrollable, { timeStamp: 2100 }));
    onWheel(wheelEvent(canvas, { timeStamp: 2500 }));
    onWheel(wheelEvent(artboard, { timeStamp: 2900 }));
    expect(post).not.toHaveBeenCalled();

    // Non-root overflow-x: visible protruding child allows Forward swipe.
    onWheel(wheelEvent(visibleOverflow, { deltaX: 110, timeStamp: 3300 }));
    expect(post).toHaveBeenLastCalledWith(
      {
        oa: 1,
        type: "swipe.wheel",
        protocol: 1,
        nonce: "nonce-abc",
        deltaX: 110,
        deltaY: 0,
        cancelable: true,
      },
      "*",
    );

    // Editable Cmd+Arrow ignored; non-editable relayed.
    post.mockClear();
    const keyEvent = (
      target: HTMLElement,
      key: string,
      overrides: Record<string, unknown> = {},
    ) => ({
      isTrusted: true,
      defaultPrevented: false,
      isComposing: false,
      metaKey: true,
      shiftKey: false,
      altKey: false,
      ctrlKey: false,
      key,
      target,
      composedPath: () => [target],
      ...overrides,
    });
    onKeyDown(keyEvent(input, "ArrowLeft"));
    onKeyDown(keyEvent(pm, "ArrowRight"));
    onKeyDown(keyEvent(plain, "ArrowLeft", { isTrusted: false }));
    expect(post).not.toHaveBeenCalled();

    onKeyDown(keyEvent(plain, "ArrowLeft"));
    expect(post).toHaveBeenCalledExactlyOnceWith(
      {
        oa: 1,
        type: "swipe.key",
        protocol: 1,
        nonce: "nonce-abc",
        direction: "back",
      },
      "*",
    );

    abort.abort();
    plain.remove();
    visibleOverflow.remove();
    scrollable.remove();
    canvas.remove();
    artboard.remove();
    input.remove();
    pm.remove();
  });
});
