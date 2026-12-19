// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  attachChildFrameSwipeRelay,
  buildChildFrameHistoryUpdateScript,
  buildChildFrameRelayScript,
  type ChildFrameRelayEvent,
  parseChildFrameRelayEvent,
  SWIPE_RELAY_WORLD_ID,
} from "../src/main/swipe-frame-relay.ts";
import {
  SWIPE_CANCEL_MS,
  SWIPE_COMMIT_MS,
  SWIPE_IDLE_MS,
} from "../src/preload/swipe-nav.ts";

describe("child-frame swipe relay validation", () => {
  it("parses valid key, commit, and state events and rejects malformed payloads", () => {
    expect(
      parseChildFrameRelayEvent({ kind: "key", direction: "back" }),
    ).toEqual({ kind: "key", direction: "back" });
    expect(
      parseChildFrameRelayEvent({ kind: "commit", direction: "forward" }),
    ).toEqual({ kind: "commit", direction: "forward" });
    expect(
      parseChildFrameRelayEvent({
        kind: "state",
        state: {
          phase: "ready",
          direction: "back",
          distance: 120,
          progress: 1.5,
          ready: true,
        },
      }),
    ).toEqual({
      kind: "state",
      state: {
        phase: "ready",
        direction: "back",
        distance: 120,
        progress: 1,
        ready: true,
      },
    });

    expect(parseChildFrameRelayEvent(null)).toBeNull();
    expect(
      parseChildFrameRelayEvent({ kind: "key", direction: "sideways" }),
    ).toBeNull();
    expect(
      parseChildFrameRelayEvent({ kind: "url", direction: "back" }),
    ).toBeNull();
    expect(
      parseChildFrameRelayEvent({
        kind: "state",
        state: {
          phase: "bogus",
          direction: "back",
          distance: 10,
          progress: 0.1,
          ready: false,
        },
      }),
    ).toBeNull();
    expect(
      parseChildFrameRelayEvent({
        kind: "state",
        state: {
          phase: "pulling",
          direction: "back",
          distance: Number.NaN,
          progress: 0.1,
          ready: false,
        },
      }),
    ).toBeNull();
  });

  it("executes in isolated world 4201 and relays events until inactive", async () => {
    const queue: Array<unknown> = [
      { kind: "commit", direction: "back" },
      { kind: "bad" },
      undefined,
    ];
    let step = 0;
    const executeJavaScriptInIsolatedWorld = vi.fn(
      async (worldId: number, _scripts: Array<{ code: string }>) => {
        expect(worldId).toBe(SWIPE_RELAY_WORLD_ID);
        if (step++ === 0) return true;
        return queue.shift();
      },
    );
    const received: ChildFrameRelayEvent[] = [];
    await attachChildFrameSwipeRelay({
      frame: {
        url: "https://content.test/artifact",
        isDestroyed: () => false,
        executeJavaScriptInIsolatedWorld,
      },
      mac: true,
      isActive: () => true,
      getHistory: () => ({ canGoBack: true, canGoForward: false }),
      onEvent: (ev) => received.push(ev),
    });

    expect(received).toEqual([{ kind: "commit", direction: "back" }]);
    expect(SWIPE_RELAY_WORLD_ID).toBe(4201);
  });
});

describe("child-frame relay script execution", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    delete (globalThis as Record<string, unknown>).__oaSwipeFrameRelay;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    delete (globalThis as Record<string, unknown>).__oaSwipeFrameRelay;
  });

  it("enforces history gating, editable safety, cancel, commit, and untrusted-event rejection", async () => {
    const listeners = new Map<string, (e: unknown) => void>();
    vi.spyOn(window, "addEventListener").mockImplementation(((
      type: string,
      fn: EventListenerOrEventListenerObject,
    ) => {
      if (typeof fn === "function")
        listeners.set(type, fn as (e: unknown) => void);
    }) as typeof window.addEventListener);

    const script = buildChildFrameRelayScript(true, {
      canGoBack: true,
      canGoForward: false,
    });
    // biome-ignore lint/security/noGlobalEval: unit testing the generated isolated-world script string in jsdom.
    expect(eval(script)).toBe(true);
    // Re-running is idempotent and returns false.
    // biome-ignore lint/security/noGlobalEval: unit testing idempotency.
    expect(eval(script)).toBe(false);

    const relay = (
      globalThis as unknown as Record<
        string,
        { setHistory(b: boolean, f: boolean): void; next(): Promise<unknown> }
      >
    ).__oaSwipeFrameRelay;

    const onWheel = listeners.get("wheel") as (e: unknown) => void;
    const onKeyDown = listeners.get("keydown") as (e: unknown) => void;
    expect(onWheel).toBeTypeOf("function");
    expect(onKeyDown).toBeTypeOf("function");

    const plain = document.createElement("div");
    const input = document.createElement("input");
    const canvas = document.createElement("canvas");
    document.body.append(plain, input, canvas);

    // 1. Untrusted events are ignored.
    const untrustedPrevent = vi.fn();
    onWheel({
      isTrusted: false,
      deltaX: -120,
      deltaY: 0,
      deltaMode: 0,
      timeStamp: 100,
      cancelable: true,
      defaultPrevented: false,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
      metaKey: false,
      target: plain,
      composedPath: () => [plain],
      preventDefault: untrustedPrevent,
    });
    expect(untrustedPrevent).not.toHaveBeenCalled();

    // 2. Editable Cmd+Arrow is ignored, non-editable emits key event.
    const inputPrevent = vi.fn();
    onKeyDown({
      isTrusted: true,
      defaultPrevented: false,
      isComposing: false,
      metaKey: true,
      shiftKey: false,
      altKey: false,
      ctrlKey: false,
      key: "ArrowLeft",
      target: input,
      composedPath: () => [input],
      preventDefault: inputPrevent,
    });
    expect(inputPrevent).not.toHaveBeenCalled();

    const keyPrevent = vi.fn();
    onKeyDown({
      isTrusted: true,
      defaultPrevented: false,
      isComposing: false,
      metaKey: true,
      shiftKey: false,
      altKey: false,
      ctrlKey: false,
      key: "ArrowLeft",
      target: plain,
      composedPath: () => [plain],
      preventDefault: keyPrevent,
    });
    expect(keyPrevent).toHaveBeenCalledOnce();
    expect(await relay.next()).toEqual({ kind: "key", direction: "back" });

    // 3. Canvas and forward (canGoForward=false) do not claim.
    const canvasPrevent = vi.fn();
    onWheel({
      isTrusted: true,
      deltaX: -120,
      deltaY: 0,
      deltaMode: 0,
      timeStamp: 400,
      cancelable: true,
      defaultPrevented: false,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
      metaKey: false,
      target: canvas,
      composedPath: () => [canvas],
      preventDefault: canvasPrevent,
    });
    expect(canvasPrevent).not.toHaveBeenCalled();

    const forwardPrevent = vi.fn();
    onWheel({
      isTrusted: true,
      deltaX: 120,
      deltaY: 0,
      deltaMode: 0,
      timeStamp: 800,
      cancelable: true,
      defaultPrevented: false,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
      metaKey: false,
      target: plain,
      composedPath: () => [plain],
      preventDefault: forwardPrevent,
    });
    expect(forwardPrevent).not.toHaveBeenCalled();

    // 4. Valid swipe past threshold prevents default synchronously and commits on release.
    const swipePrevent = vi.fn();
    onWheel({
      isTrusted: true,
      deltaX: -120,
      deltaY: 0,
      deltaMode: 0,
      timeStamp: 1200,
      cancelable: true,
      defaultPrevented: false,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
      metaKey: false,
      target: plain,
      composedPath: () => [plain],
      preventDefault: swipePrevent,
    });
    expect(swipePrevent).toHaveBeenCalledOnce();
    expect(await relay.next()).toMatchObject({
      kind: "state",
      state: { phase: "ready", direction: "back", ready: true },
    });

    vi.advanceTimersByTime(SWIPE_IDLE_MS);
    expect(await relay.next()).toMatchObject({
      kind: "state",
      state: { phase: "commit", direction: "back" },
    });
    expect(await relay.next()).toEqual({ kind: "commit", direction: "back" });
    vi.advanceTimersByTime(SWIPE_COMMIT_MS);
    expect(await relay.next()).toMatchObject({
      kind: "state",
      state: { phase: "idle", direction: null },
    });

    // 5. setHistory(false, false) blocks subsequent swipes immediately.
    const updateScript = buildChildFrameHistoryUpdateScript({
      canGoBack: false,
      canGoForward: false,
    });
    // biome-ignore lint/security/noGlobalEval: unit testing update helper.
    eval(updateScript);

    const blockedPrevent = vi.fn();
    onWheel({
      isTrusted: true,
      deltaX: -120,
      deltaY: 0,
      deltaMode: 0,
      timeStamp: 2000,
      cancelable: true,
      defaultPrevented: false,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
      metaKey: false,
      target: plain,
      composedPath: () => [plain],
      preventDefault: blockedPrevent,
    });
    expect(blockedPrevent).not.toHaveBeenCalled();

    let resolved = false;
    const pending = relay.next().then(() => {
      resolved = true;
    });
    vi.advanceTimersByTime(SWIPE_IDLE_MS + SWIPE_COMMIT_MS + SWIPE_CANCEL_MS);
    await Promise.resolve();
    expect(resolved).toBe(false);
    relay.setHistory(true, false);
    plain.remove();
    input.remove();
    canvas.remove();
    void pending;
  });
});
