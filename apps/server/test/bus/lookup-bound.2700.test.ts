// #2700: the live-face suites set lookupBounds.link to null so a lookup waits
// for the hub's actual reply. This pins the clock past the 300 ms production
// deadline before the reply lands, and checks both sides: production gives up
// (fail-soft null), the null bound still returns the real reply.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FACE_LOOKUP_MS,
  LINK_LOOKUP_MS,
  lookupBounds,
  within,
} from "../../src/services/bus.js";

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe("lookup bound (#2700)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("production keeps the 300 ms bound", () => {
    expect(LINK_LOOKUP_MS).toBe(300);
    expect(lookupBounds.link).toBe(LINK_LOOKUP_MS);
  });

  it("#5687: role and agent faces wait 1.5 s", () => {
    expect(FACE_LOOKUP_MS).toBe(1500);
    expect(lookupBounds.face).toBe(FACE_LOOKUP_MS);
  });

  it("the production bound gives up when the hub answers late", async () => {
    const hub = deferred<string>();
    const got = within(hub.promise, LINK_LOOKUP_MS);
    await vi.advanceTimersByTimeAsync(LINK_LOOKUP_MS + 1);
    hub.resolve("face");
    expect(await got).toBeNull();
  });

  it("a null bound consumes the real reply after the deadline would have won", async () => {
    const hub = deferred<string>();
    const got = within(hub.promise, null);
    await vi.advanceTimersByTimeAsync(LINK_LOOKUP_MS * 10);
    hub.resolve("face");
    expect(await got).toBe("face");
  });
});
