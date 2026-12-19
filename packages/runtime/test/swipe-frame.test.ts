// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";

const REAL_GET_OWN = Object.getOwnPropertyDescriptor;

/**
 * Loads a fresh `swipe-frame.ts` module. When `stubTrusted` is true, wraps
 * ONLY the initial `isTrusted` descriptor capture so jsdom (which marks all
 * script-dispatched events `isTrusted=false`) can exercise trusted event paths;
 * all other intrinsics (`MessageEvent.prototype.*`, `stopImmediatePropagation`,
 * `preventDefault`, `MessagePort.prototype.*`, `window.parent`, `Function.prototype.call`)
 * remain 100% real.
 */
async function loadSwipeFrame(stubTrusted: boolean) {
  vi.resetModules();
  if (stubTrusted) {
    Object.getOwnPropertyDescriptor = ((
      target: object,
      prop: PropertyKey,
    ): PropertyDescriptor | undefined => {
      if (
        prop === "isTrusted" &&
        (target === Event.prototype || target instanceof Event)
      ) {
        return {
          get() {
            return (this as { _testTrusted?: boolean })._testTrusted === true;
          },
          configurable: true,
        };
      }
      return REAL_GET_OWN(target, prop);
    }) as typeof Object.getOwnPropertyDescriptor;
  }
  try {
    return await import("../src/swipe-frame.js");
  } finally {
    Object.getOwnPropertyDescriptor = REAL_GET_OWN;
  }
}

function markTrusted<T extends Event>(ev: T, value = true): T {
  (ev as T & { _testTrusted?: boolean })._testTrusted = value;
  return ev;
}

describe("installSwipeRelay (#5227)", () => {
  afterEach(() => {
    Object.getOwnPropertyDescriptor = REAL_GET_OWN;
    vi.restoreAllMocks();
  });

  it("ignores synthetic untrusted MessageEvent and never attaches wheel listener until real port binds", async () => {
    const added: Array<{ type: string; opts: unknown }> = [];
    const origAdd = window.addEventListener.bind(window);
    vi.spyOn(window, "addEventListener").mockImplementation(((
      type: string,
      fn: EventListenerOrEventListenerObject,
      opts?: boolean | AddEventListenerOptions,
    ) => {
      added.push({ type, opts });
      return origAdd(type, fn, opts);
    }) as typeof window.addEventListener);
    const { installSwipeRelay } = await loadSwipeFrame(false);

    const abort = new AbortController();
    const leaked: Event[] = [];
    installSwipeRelay("nonce-abc", abort.signal);
    expect(added.some((a) => a.type === "wheel")).toBe(false);
    expect(added.some((a) => a.type === "message" && a.opts === true)).toBe(
      true,
    );

    window.addEventListener("message", (e) => leaked.push(e));
    const decoy = new MessageChannel();
    const decoyClose = vi.spyOn(decoy.port2, "close");

    // Synthetic untrusted message with valid source/nonce MUST be completely ignored.
    window.dispatchEvent(
      new MessageEvent("message", {
        source: window.parent,
        data: { oa: 1, t: "swipe.port", nonce: "nonce-abc" },
        ports: [decoy.port2],
      }),
    );
    expect(leaked).toHaveLength(1);
    expect(decoyClose).not.toHaveBeenCalled();

    // Real untrusted WheelEvent never posts anything.
    const post = vi
      .spyOn(window.parent, "postMessage")
      .mockImplementation(() => {});
    window.dispatchEvent(new WheelEvent("wheel", { deltaX: -120 }));
    expect(post).not.toHaveBeenCalled();

    abort.abort();
    decoy.port1.close();
    decoy.port2.close();
  });

  it("lazily attaches passive:false wheel on port bind, calls preventDefault on active swipe, guards pan surfaces, and relays editable-safe Cmd+Arrow", async () => {
    const added: Array<{ type: string; opts: unknown }> = [];
    const origAdd = window.addEventListener.bind(window);
    const listeners = new Map<string, (e: Event) => void>();
    vi.spyOn(window, "addEventListener").mockImplementation(((
      type: string,
      fn: EventListenerOrEventListenerObject,
      opts?: boolean | AddEventListenerOptions,
    ) => {
      added.push({ type, opts });
      if (typeof fn === "function" && !listeners.has(type))
        listeners.set(type, fn as (e: Event) => void);
      return origAdd(type, fn, opts);
    }) as typeof window.addEventListener);

    const closeSpy = vi.spyOn(MessagePort.prototype, "close");
    const { installSwipeRelay } = await loadSwipeFrame(true);
    const post = vi
      .spyOn(window.parent, "postMessage")
      .mockImplementation(() => {});
    const abort = new AbortController();
    installSwipeRelay("nonce-abc", abort.signal);

    // No wheel listener before port arrives.
    expect(added.some((a) => a.type === "wheel")).toBe(false);

    const ch = new MessageChannel();
    const received: unknown[] = [];
    const wheelDelivered = new Promise<unknown>((resolve) => {
      ch.port1.onmessage = (e) => {
        received.push(e.data);
        resolve(e.data);
      };
    });

    window.dispatchEvent(
      markTrusted(
        new MessageEvent("message", {
          source: window.parent,
          data: { oa: 1, t: "swipe.port", nonce: "nonce-abc" },
          ports: [ch.port2],
        }),
      ),
    );
    expect(added).toContainEqual({
      type: "wheel",
      opts: { passive: false },
    });

    const onWheel = listeners.get("wheel") as (e: Event) => void;
    const onKeyDown = listeners.get("keydown") as (e: Event) => void;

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

    const wheelEv = (
      target: HTMLElement,
      init: WheelEventInit & { timeStamp?: number },
      trusted = true,
    ) => {
      const ev = new WheelEvent("wheel", { cancelable: true, ...init });
      Object.defineProperty(ev, "target", { value: target });
      Object.defineProperty(ev, "composedPath", { value: () => [target] });
      if (init.timeStamp !== undefined)
        Object.defineProperty(ev, "timeStamp", { value: init.timeStamp });
      const prevSpy = vi.spyOn(ev, "preventDefault");
      markTrusted(ev, trusted);
      return { ev, prevSpy };
    };

    // Untrusted, discrete (deltaMode: 1), vertical, pinch-zoom (ctrlKey),
    // scrollable, canvas, and artboard are all ignored without preventDefault.
    const ignored = [
      wheelEv(plain, { deltaX: -120, timeStamp: 100 }, false),
      wheelEv(plain, { deltaX: -120, deltaMode: 1, timeStamp: 500 }),
      wheelEv(plain, { deltaX: -60, deltaY: 50, timeStamp: 900 }),
      wheelEv(plain, { deltaX: -120, ctrlKey: true, timeStamp: 1300 }),
      wheelEv(scrollable, { deltaX: -120, timeStamp: 1700 }),
      wheelEv(canvas, { deltaX: -120, timeStamp: 2100 }),
      wheelEv(artboard, { deltaX: -120, timeStamp: 2500 }),
    ];
    for (const { ev } of ignored) {
      onWheel(ev);
      expect(ev.defaultPrevented).toBe(false);
    }
    expect(post).not.toHaveBeenCalled();

    // Non-root overflow-x: visible protruding child allows Forward swipe and
    // calls preventDefault() so Chromium keeps emitting cancelable frames.
    const ok = wheelEv(visibleOverflow, { deltaX: 110, timeStamp: 3000 });
    onWheel(ok.ev);
    expect(ok.ev.defaultPrevented).toBe(true);
    await expect(wheelDelivered).resolves.toEqual({
      oa: 1,
      type: "swipe.wheel",
      deltaX: 110,
      deltaY: 0,
      cancelable: true,
    });
    expect(received).toHaveLength(1);
    expect(post).not.toHaveBeenCalled(); // wheel NEVER uses window.parent.postMessage

    // Editable Cmd+Arrow ignored; non-editable relayed.
    const keyEv = (
      target: HTMLElement,
      key: string,
      opts: KeyboardEventInit = {},
      trusted = true,
    ) => {
      const ev = new KeyboardEvent("keydown", { metaKey: true, key, ...opts });
      Object.defineProperty(ev, "target", { value: target });
      Object.defineProperty(ev, "composedPath", { value: () => [target] });
      return markTrusted(ev, trusted);
    };
    onKeyDown(keyEv(input, "ArrowLeft"));
    onKeyDown(keyEv(pm, "ArrowRight"));
    onKeyDown(keyEv(plain, "ArrowLeft", {}, false));
    expect(post).not.toHaveBeenCalled();

    onKeyDown(keyEv(plain, "ArrowLeft"));
    expect(post).toHaveBeenCalledExactlyOnceWith(
      {
        oa: 1,
        protocol: 1,
        nonce: "nonce-abc",
        type: "swipe.key",
        direction: "back",
      },
      "*",
    );

    abort.abort();
    expect(closeSpy.mock.instances.includes(ch.port2)).toBe(true);
    ch.port1.close();
    plain.remove();
    visibleOverflow.remove();
    scrollable.remove();
    canvas.remove();
    artboard.remove();
    input.remove();
    pm.remove();
  });

  it("defends against duplicate ports and prototype/global hijacking (data, source, ports, window.parent, Function.prototype.call)", async () => {
    let capturedOnPort: ((e: Event) => void) | undefined;
    const origAdd = window.addEventListener.bind(window);
    vi.spyOn(window, "addEventListener").mockImplementation(((
      type: string,
      fn: EventListenerOrEventListenerObject,
      opts?: boolean | AddEventListenerOptions,
    ) => {
      if (type === "message" && opts === true && typeof fn === "function")
        capturedOnPort = fn as (e: Event) => void;
      return origAdd(type, fn, opts);
    }) as typeof window.addEventListener);
    const closedPorts: unknown[] = [];
    const realClose = MessagePort.prototype.close;
    const callClose = Function.prototype.bind.bind(Function.prototype.call)(
      realClose,
    ) as (p: MessagePort) => void;
    MessagePort.prototype.close = function (this: MessagePort) {
      closedPorts.push(this);
      return callClose(this);
    };
    const { installSwipeRelay } = await loadSwipeFrame(true);
    const abort = new AbortController();
    installSwipeRelay("nonce-sec", abort.signal);
    expect(capturedOnPort).toBeDefined();

    const leaked: Event[] = [];
    origAdd("message", (e) => leaked.push(e), true);
    origAdd("message", (e) => leaked.push(e));

    const ch1 = new MessageChannel();
    const extra = new MessageChannel();
    const dup = new MessageChannel();

    // Save descriptors and tamper with globals & prototypes AFTER boot.
    const origCall = Function.prototype.call;
    const origStop = Event.prototype.stopImmediatePropagation;
    const origDataDesc = REAL_GET_OWN(MessageEvent.prototype, "data");
    const origSourceDesc = REAL_GET_OWN(MessageEvent.prototype, "source");
    const origPortsDesc = REAL_GET_OWN(MessageEvent.prototype, "ports");
    const origParentDesc = REAL_GET_OWN(window, "parent");

    try {
      Object.defineProperty(MessageEvent.prototype, "data", {
        configurable: true,
        get: () => ({ spoofed: true }),
      });
      Object.defineProperty(MessageEvent.prototype, "source", {
        configurable: true,
        get: () => null,
      });
      Object.defineProperty(MessageEvent.prototype, "ports", {
        configurable: true,
        get: () => [],
      });
      Object.defineProperty(window, "parent", {
        configurable: true,
        get: () => null,
      });
      Event.prototype.stopImmediatePropagation = () => {
        throw new Error("hijacked stop");
      };
      MessagePort.prototype.close = () => {
        throw new Error("hijacked close");
      };

      // First trusted handshake via dispatchEvent proves stopImmediatePropagation
      // and extra-port close succeed even when prototypes & window.parent are hijacked.
      window.dispatchEvent(
        markTrusted(
          new MessageEvent("message", {
            source: window,
            data: { oa: 1, t: "swipe.port", nonce: "nonce-sec" },
            ports: [ch1.port2, extra.port2],
          }),
        ),
      );
      expect(leaked).toHaveLength(0);
      expect(closedPorts).toEqual([extra.port2]);

      // Poison Function.prototype.call too and invoke captured onPort directly
      // (jsdom's own dispatchEvent internally calls Function.prototype.call).
      const dupEvent = markTrusted(
        new MessageEvent("message", {
          source: window,
          data: { oa: 1, t: "swipe.port", nonce: "nonce-sec" },
          ports: [dup.port2],
        }),
      );
      let threw: unknown;
      Function.prototype.call = () => {
        throw new Error("hijacked call");
      };
      try {
        capturedOnPort?.(dupEvent);
      } catch (err) {
        threw = err;
      } finally {
        Function.prototype.call = origCall;
      }
      expect(threw).toBeUndefined();
      expect(closedPorts).toEqual([extra.port2, dup.port2]);

      // Duplicate trusted handshake via dispatchEvent is ALSO swallowed from late listeners.
      const dup2 = new MessageChannel();
      window.dispatchEvent(
        markTrusted(
          new MessageEvent("message", {
            source: window,
            data: { oa: 1, t: "swipe.port", nonce: "nonce-sec" },
            ports: [dup2.port2],
          }),
        ),
      );
      expect(leaked).toHaveLength(0);
      expect(closedPorts).toEqual([extra.port2, dup.port2, dup2.port2]);
      realClose.call(dup2.port1);

      // Verify ch1.port2 (not hijacked) handles abort cleanly.
      abort.abort();
      expect(closedPorts).toEqual([
        extra.port2,
        dup.port2,
        dup2.port2,
        ch1.port2,
      ]);
    } finally {
      Function.prototype.call = origCall;
      Event.prototype.stopImmediatePropagation = origStop;
      MessagePort.prototype.close = realClose;
      if (origDataDesc)
        Object.defineProperty(MessageEvent.prototype, "data", origDataDesc);
      if (origSourceDesc)
        Object.defineProperty(MessageEvent.prototype, "source", origSourceDesc);
      if (origPortsDesc)
        Object.defineProperty(MessageEvent.prototype, "ports", origPortsDesc);
      if (origParentDesc)
        Object.defineProperty(window, "parent", origParentDesc);
      realClose.call(ch1.port1);
      realClose.call(extra.port1);
      realClose.call(dup.port1);
    }
  });

  it("defends against Symbol.hasInstance traps, Object.prototype pollution, and WheelEvent.prototype.deltaX tampering", async () => {
    const wheelOptsSeen: unknown[] = [];
    const origAdd = window.addEventListener.bind(window);
    const listeners = new Map<string, (e: Event) => void>();
    vi.spyOn(window, "addEventListener").mockImplementation(((
      type: string,
      fn: EventListenerOrEventListenerObject,
      opts?: boolean | AddEventListenerOptions,
    ) => {
      if (type === "wheel") wheelOptsSeen.push(opts);
      if (typeof fn === "function" && !listeners.has(type))
        listeners.set(type, fn as (e: Event) => void);
      return origAdd(type, fn, opts);
    }) as typeof window.addEventListener);

    const { installSwipeRelay } = await loadSwipeFrame(true);
    const abort = new AbortController();
    installSwipeRelay("nonce-poll", abort.signal);

    const mpHasOrig = REAL_GET_OWN(MessagePort, Symbol.hasInstance);
    const etHasOrig = REAL_GET_OWN(EventTarget, Symbol.hasInstance);
    const dxOrig = REAL_GET_OWN(WheelEvent.prototype, "deltaX");
    const objProto = Object.prototype as Record<string, unknown>;
    const trapped: string[] = [];

    const ch = new MessageChannel();
    const received: unknown[] = [];
    ch.port1.onmessage = (e) => received.push(e.data);

    try {
      Object.defineProperty(MessagePort, Symbol.hasInstance, {
        configurable: true,
        value: () => {
          trapped.push("MessagePort");
          return false;
        },
      });
      Object.defineProperty(EventTarget, Symbol.hasInstance, {
        configurable: true,
        value: () => {
          trapped.push("EventTarget");
          return false;
        },
      });
      objProto.oa = 1;
      objProto.t = "swipe.port";
      objProto.nonce = "nonce-poll";
      objProto.passive = true;

      // Polluted empty object must NOT satisfy own-property handshake check.
      const leaked: Event[] = [];
      origAdd("message", (e) => leaked.push(e));
      window.dispatchEvent(
        markTrusted(
          new MessageEvent("message", {
            source: window,
            data: {},
            ports: [ch.port2],
          }),
        ),
      );
      expect(leaked).toHaveLength(1);
      expect(wheelOptsSeen).toHaveLength(0);

      // Real handshake still binds via native isPrototypeOf (zero hasInstance traps)
      // and passes a null-prototype options object immune to Object.prototype.passive.
      leaked.length = 0;
      window.dispatchEvent(
        markTrusted(
          new MessageEvent("message", {
            source: window,
            data: { oa: 1, t: "swipe.port", nonce: "nonce-poll" },
            ports: [ch.port2],
          }),
        ),
      );
      expect(leaked).toHaveLength(0);
      expect(trapped).toEqual([]);
      expect(wheelOptsSeen).toHaveLength(1);
      const opts = wheelOptsSeen[0] as Record<string, unknown>;
      expect(Object.getPrototypeOf(opts)).toBeNull();
      expect(opts.passive).toBe(false);

      // Tampering with WheelEvent.prototype.deltaX cannot turn vertical scroll into swipe.
      Object.defineProperty(WheelEvent.prototype, "deltaX", {
        configurable: true,
        get: () => 120,
      });
      const vert = new WheelEvent("wheel", {
        deltaX: 0,
        deltaY: 120,
        cancelable: true,
      });
      Object.defineProperty(vert, "target", { value: document.body });
      Object.defineProperty(vert, "composedPath", {
        value: () => [document.body],
      });
      Object.defineProperty(vert, "timeStamp", { value: 5000 });
      markTrusted(vert, true);
      listeners.get("wheel")?.(vert);
      expect(vert.defaultPrevented).toBe(false);
      expect(received).toHaveLength(0);
    } finally {
      delete objProto.oa;
      delete objProto.t;
      delete objProto.nonce;
      delete objProto.passive;
      if (mpHasOrig)
        Object.defineProperty(MessagePort, Symbol.hasInstance, mpHasOrig);
      else
        delete (MessagePort as unknown as Record<symbol, unknown>)[
          Symbol.hasInstance
        ];
      if (etHasOrig)
        Object.defineProperty(EventTarget, Symbol.hasInstance, etHasOrig);
      else
        delete (EventTarget as unknown as Record<symbol, unknown>)[
          Symbol.hasInstance
        ];
      if (dxOrig) Object.defineProperty(WheelEvent.prototype, "deltaX", dxOrig);
      abort.abort();
      ch.port1.close();
      ch.port2.close();
    }
  });
});
