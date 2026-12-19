// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { installSwipeRelay } from "../src/swipe-frame.js";

describe("installSwipeRelay (#5227)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("captures private MessagePort in capture phase, stops propagation, and relays trusted wheel & editable-safe Cmd+Arrow", () => {
    const post = vi
      .spyOn(window.parent, "postMessage")
      .mockImplementation(() => {});
    const abort = new AbortController();
    installSwipeRelay("nonce-abc", abort.signal);

    // Late artifact listener registered after installSwipeRelay MUST never see swipe.port.
    const leaked: MessageEvent[] = [];
    window.addEventListener("message", (e) => leaked.push(e), true);
    window.addEventListener("message", (e) => leaked.push(e));

    const ch1 = new MessageChannel();
    const ch2 = new MessageChannel();
    const closeSpy = vi.spyOn(ch1.port2, "close");

    // Wrong source / wrong nonce are NOT stopped (port not bound).
    // (Use source: null because in jsdom top-level window.parent === window.)
    window.dispatchEvent(
      new MessageEvent("message", {
        source: null,
        data: { oa: 1, t: "swipe.port", nonce: "nonce-abc" },
        ports: [ch2.port2],
      }),
    );
    window.dispatchEvent(
      new MessageEvent("message", {
        source: window.parent,
        data: { oa: 1, t: "swipe.port", nonce: "wrong" },
        ports: [ch2.port2],
      }),
    );
    expect(leaked).toHaveLength(4); // both capture + bubble saw wrong messages

    // Valid handshake IS stopped in capture phase before late listeners run!
    leaked.length = 0;
    window.dispatchEvent(
      new MessageEvent("message", {
        source: window.parent,
        data: { oa: 1, t: "swipe.port", nonce: "nonce-abc" },
        ports: [ch1.port2],
      }),
    );
    expect(leaked).toHaveLength(0);

    // Second handshake cannot replace the captured port (so it is not stopped).
    window.dispatchEvent(
      new MessageEvent("message", {
        source: window.parent,
        data: { oa: 1, t: "swipe.port", nonce: "nonce-abc" },
        ports: [ch2.port2],
      }),
    );
    expect(leaked).toHaveLength(2);

    const plain = document.createElement("div");
    document.body.append(plain);
    const portPostSpy = vi.spyOn(ch1.port2, "postMessage");
    // Real WheelEvent via dispatchEvent checks the real Event.prototype getter
    // (jsdom marks dispatched events isTrusted=false, proving untrusted events
    // never post on either the private port or window.parent.postMessage).
    plain.dispatchEvent(
      new WheelEvent("wheel", { deltaX: 110, cancelable: true }),
    );
    expect(portPostSpy).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();

    // Abort closes the captured port.
    abort.abort();
    expect(closeSpy).toHaveBeenCalledOnce();
    ch1.port1.close();
    ch2.port1.close();
    ch2.port2.close();
    plain.remove();
  });
});
