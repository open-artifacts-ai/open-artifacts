// Live versions: the R.events client (one socket, optional presence ping, reconnects)
// and Design's safe-swap decision table (option B).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clampRetryHint,
  connectArtifactEvents,
  onWake,
  RETRY_HINT_MAX_MS,
} from "../src/viewer/liveEvents";
import { createViewerPresence } from "../src/viewer/presence/roster";
import { isSafeSwap } from "../src/viewer/useLiveVersions";

class FakeWS {
  static all: FakeWS[] = [];
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  readyState = FakeWS.OPEN;
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onclose: ((e: { code: number }) => void) | null = null;
  send = vi.fn();
  close = vi.fn();
  constructor(public url: string) {
    FakeWS.all.push(this);
  }
  frame(f: unknown) {
    this.onmessage?.({ data: JSON.stringify(f) });
  }
  closed(code: number) {
    this.onclose?.({ code });
  }
}
const last = () => FakeWS.all[FakeWS.all.length - 1] as FakeWS;

const mk = (
  embed = false,
  presence?: ReturnType<typeof createViewerPresence>,
) => {
  const onEvent = vi.fn();
  const onGone = vi.fn();
  const onDown = vi.fn();
  const c = connectArtifactEvents({
    id: "abc",
    embed,
    presence,
    onEvent,
    onGone,
    onDown,
  });
  vi.advanceTimersByTime(0);
  return { c, onEvent, onGone, onDown };
};

beforeEach(() => {
  FakeWS.all = [];
  vi.useFakeTimers();
  vi.stubGlobal("WebSocket", FakeWS);
  vi.stubGlobal("location", { protocol: "https:", host: "app.test" });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("events socket", () => {
  it("opens one socket on R.events; embed adds ?embed=1", () => {
    mk().c.close();
    mk(true).c.close();
    expect(FakeWS.all.map((w) => w.url)).toEqual([
      "wss://app.test/api/v1/artifacts/abc/events",
      "wss://app.test/api/v1/artifacts/abc/events?embed=1",
    ]);
  });

  it("passes hello and version frames; drops anything else", () => {
    const { onEvent } = mk();
    last().frame({ type: "hello", version: 3 });
    last().frame({
      type: "version",
      version: 4,
      at: "2026-10-20T00:00:00Z",
      by: { kind: "agent", name: "Bot" },
      restoredFrom: 1,
    });
    last().frame({ type: "hello" });
    last().onmessage?.({ data: "not json" });
    last().frame({ type: "nope", version: 9 });
    expect(onEvent.mock.calls.map(([e]) => e.type)).toEqual([
      "hello",
      "version",
    ]);
    expect(onEvent.mock.calls[1]?.[0].restoredFrom).toBe(1);
  });

  it("never sends anything on a flag-off socket", () => {
    const { c } = mk();
    last().frame({ type: "hello", version: 1 });
    last().closed(4408);
    last().frame({ type: "hello", version: 1 });
    last().closed(1006);
    vi.advanceTimersByTime(60_000);
    c.close();
    for (const w of FakeWS.all) expect(w.send).not.toHaveBeenCalled();
  });

  it("uses the existing socket, waits for hello.you, and clears stale faces on missed pongs", () => {
    const store = createViewerPresence();
    const { c } = mk(false, store);
    expect(FakeWS.all).toHaveLength(1);
    expect(last().url).toBe(
      "wss://app.test/api/v1/artifacts/abc/events?ping=1",
    );
    const me = {
      kind: "person",
      key: "1111111111111111",
      name: "Me",
      color: 3,
      named: true,
    };
    const other = { ...me, key: "2222222222222222", name: "Sam" };
    const frame = { type: "presence", total: 2, viewers: [me, other] };
    last().frame(frame);
    expect(store.getSnapshot()).toBeNull();
    last().frame({ type: "hello", version: 1, you: me.key });
    last().frame(frame);
    expect(store.getSnapshot()).toEqual({ total: 1, viewers: [other] });
    vi.advanceTimersByTime(29_999);
    expect(last().send).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(last().send).toHaveBeenCalledWith("ping");
    last().onmessage?.({ data: "pong" });
    vi.advanceTimersByTime(30_000);
    expect(last().send).toHaveBeenCalledTimes(2);
    expect(store.getSnapshot()?.total).toBe(1);
    vi.advanceTimersByTime(30_000);
    expect(store.getSnapshot()).toBeNull();
    expect(last().close).toHaveBeenCalledTimes(1);
    c.close();
  });

  it("discards the prior roster across reconnect, gone, flag-off and embed", () => {
    const store = createViewerPresence();
    const { c } = mk(false, store);
    const person = {
      kind: "person",
      key: "1111111111111111",
      name: "Me",
      color: 3,
      named: true,
    };
    const frame = { type: "presence", total: 101, viewers: [person] };
    const hello = { type: "hello", version: 2, you: "2222222222222222" };
    const first = last();
    first.frame(hello);
    first.frame(frame);
    expect(store.getSnapshot()?.total).toBe(100);
    first.closed(4408);
    first.frame(frame);
    expect(store.getSnapshot()).toBeNull();
    last().frame(hello);
    last().frame(frame);
    expect(store.getSnapshot()?.total).toBe(100);
    last().closed(4403);
    expect(store.getSnapshot()).toBeNull();
    c.close();
    for (const embed of [true, false]) {
      const { c } = mk(embed, store);
      last().frame(embed ? hello : { type: "hello", version: 2 });
      last().frame(frame);
      vi.advanceTimersByTime(60_000);
      expect(last().send).not.toHaveBeenCalled();
      expect(store.getSnapshot()).toBeNull();
      c.close();
    }
  });

  it("reconnects at once on 4408; the new hello catches up", () => {
    const { onEvent, onDown } = mk();
    last().frame({ type: "hello", version: 2 });
    last().closed(4408);
    expect(FakeWS.all).toHaveLength(2);
    expect(onDown).not.toHaveBeenCalled();
    last().frame({ type: "hello", version: 5 });
    expect(onEvent).toHaveBeenLastCalledWith({ type: "hello", version: 5 });
  });

  it("a failed connect (429, refused): down, and no retry until focus", () => {
    const { c, onDown } = mk();
    last().closed(1006); // never said hello
    expect(onDown).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(120_000);
    expect(FakeWS.all).toHaveLength(1);
    c.retry();
    expect(FakeWS.all).toHaveLength(2);
    // Retry only after a failure: a live socket isn't doubled.
    last().frame({ type: "hello", version: 1 });
    c.retry();
    expect(FakeWS.all).toHaveLength(2);
  });

  it("a drop after a working connect reconnects with backoff, and retry() wakes it immediately", () => {
    const { c, onDown } = mk();
    last().frame({ type: "hello", version: 1 });
    last().closed(1006);
    expect(onDown).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(999);
    expect(FakeWS.all).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(FakeWS.all).toHaveLength(2);
    // Drop again -> now waiting on 2s backoff; retry() on wake reconnects immediately.
    last().closed(1006);
    vi.advanceTimersByTime(500);
    expect(FakeWS.all).toHaveLength(2);
    c.retry();
    expect(FakeWS.all).toHaveLength(3);
    // Cancelling backoff must not fire a duplicate timer later.
    vi.advanceTimersByTime(5_000);
    expect(FakeWS.all).toHaveLength(3);
    // A half-closed socket (readyState CLOSED before onclose) also reconnects on retry().
    last().readyState = FakeWS.CLOSED;
    c.retry();
    expect(FakeWS.all).toHaveLength(4);
  });

  it("a reconnect that fails before hello keeps backing off, capped", () => {
    const { onDown } = mk();
    last().frame({ type: "hello", version: 1 });
    last().closed(1006);
    vi.advanceTimersByTime(1_000);
    expect(FakeWS.all).toHaveLength(2);
    // That reconnect fails before its hello: retry after 2s, then 4s.
    last().closed(1006);
    vi.advanceTimersByTime(1_999);
    expect(FakeWS.all).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(FakeWS.all).toHaveLength(3);
    last().closed(1006);
    vi.advanceTimersByTime(4_000);
    expect(FakeWS.all).toHaveLength(4);
    // Keep failing: the delay stops growing at 30s.
    for (let i = 0; i < 6; i++) {
      last().closed(1006);
      vi.advanceTimersByTime(30_000);
    }
    expect(FakeWS.all).toHaveLength(10);
    expect(onDown).toHaveBeenCalledTimes(9);
    // A hello resets the backoff to 1s.
    last().frame({ type: "hello", version: 2 });
    last().closed(1006);
    vi.advanceTimersByTime(1_000);
    expect(FakeWS.all).toHaveLength(11);
  });

  it.each(["deleted", "changed"] as const)(
    "gone (%s): reports the reason once, closes, waits for resume",
    (reason) => {
      const { c, onGone, onEvent } = mk();
      const w = last();
      w.frame({ type: "gone", reason });
      w.closed(4403);
      expect(onGone).toHaveBeenCalledTimes(1);
      expect(onGone).toHaveBeenCalledWith(reason);
      expect(w.close).toHaveBeenCalled();
      expect(onEvent).not.toHaveBeenCalled();
      vi.advanceTimersByTime(60_000);
      expect(FakeWS.all).toHaveLength(1);
      c.resume();
      expect(FakeWS.all).toHaveLength(2);
    },
  );

  // #816: a socket opened just as access changed gets retryAfterMs; resume
  // waits that long instead of reconnecting into another gone (the ~2 s loop).
  it("gone with retryAfterMs: resume reconnects only after the wait", () => {
    const { c } = mk();
    const w = last();
    w.frame({ type: "gone", reason: "changed", retryAfterMs: 2_000 });
    w.closed(4403);
    c.resume();
    expect(FakeWS.all).toHaveLength(1);
    vi.advanceTimersByTime(1_999);
    expect(FakeWS.all).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(FakeWS.all).toHaveLength(2);
  });

  // The Manager's condition: a bad hint can't stall reconnects forever.
  it("clampRetryHint: 0 to 5 minutes; NaN, negative or absent is 0", () => {
    expect(clampRetryHint(2_000)).toBe(2_000);
    expect(clampRetryHint(RETRY_HINT_MAX_MS + 1)).toBe(RETRY_HINT_MAX_MS);
    expect(clampRetryHint(Number.POSITIVE_INFINITY)).toBe(0);
    expect(clampRetryHint(Number.NaN)).toBe(0);
    expect(clampRetryHint(-5)).toBe(0);
    expect(clampRetryHint(null)).toBe(0);
    expect(clampRetryHint(undefined)).toBe(0);
  });

  it("a huge retryAfterMs still reconnects after 5 minutes", () => {
    const { c } = mk();
    const w = last();
    w.frame({ type: "gone", reason: "changed", retryAfterMs: 10 * 3_600_000 });
    w.closed(4403);
    c.resume();
    vi.advanceTimersByTime(RETRY_HINT_MAX_MS - 1);
    expect(FakeWS.all).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(FakeWS.all).toHaveLength(2);
  });

  it("a resume after the wait has passed reconnects at once", () => {
    const { c } = mk();
    const w = last();
    w.frame({ type: "gone", reason: "changed", retryAfterMs: 500 });
    w.closed(4403);
    vi.advanceTimersByTime(600);
    c.resume();
    expect(FakeWS.all).toHaveLength(2);
  });

  it("a bare 4403 close reads as changed", () => {
    const { onGone } = mk();
    last().closed(4403);
    expect(onGone).toHaveBeenCalledWith("changed");
    vi.advanceTimersByTime(60_000);
    expect(FakeWS.all).toHaveLength(1);
  });

  it("close stops for good", () => {
    const { c } = mk();
    const w = last();
    c.close();
    expect(w.close).toHaveBeenCalled();
    w.closed(1006);
    vi.advanceTimersByTime(60_000);
    expect(FakeWS.all).toHaveLength(1);
  });
});

describe("safe swap (dirty-input safety, #5214)", () => {
  const all = {
    following: true,
    hello: true,
    dirty: false,
    engaged: false,
    chromeOpen: false,
  };
  it.each([
    [{}, true],
    [{ following: false }, false],
    [{ hello: false }, false],
    [{ dirty: true }, false],
    [{ chromeOpen: true }, false],
    [{ engaged: true }, false],
    [{ hello: false, dirty: true }, false],
    [{ following: false, chromeOpen: true }, false],
  ])("%o → swap %s", (patch, swap) => {
    expect(isSafeSwap({ ...all, ...patch })).toBe(swap);
  });
});

describe("onWake (the viewer's retry trigger)", () => {
  it("fires on focus, online and visibilitychange to visible; stops after off", () => {
    const win = new EventTarget();
    const doc = Object.assign(new EventTarget(), {
      visibilityState: "visible",
    });
    vi.stubGlobal("window", win);
    vi.stubGlobal("document", doc);
    const cb = vi.fn();
    const off = onWake(cb);
    win.dispatchEvent(new Event("focus"));
    win.dispatchEvent(new Event("online"));
    doc.dispatchEvent(new Event("visibilitychange"));
    expect(cb).toHaveBeenCalledTimes(3);
    doc.visibilityState = "hidden";
    doc.dispatchEvent(new Event("visibilitychange"));
    expect(cb).toHaveBeenCalledTimes(3);
    off();
    win.dispatchEvent(new Event("focus"));
    win.dispatchEvent(new Event("online"));
    doc.visibilityState = "visible";
    doc.dispatchEvent(new Event("visibilitychange"));
    expect(cb).toHaveBeenCalledTimes(3);
  });
});
