/**
 * The drain a test uses for the work it hands the app through `waitUntil`:
 * settled before the test ends, and a failure reported once every registered
 * job has finished (#2700).
 */
import { describe, expect, it } from "vitest";
import { backgroundWork } from "./drain.js";

/** A promise with its settle functions, no timer. */
function defer<T>() {
  let resolve = (_: T) => {};
  let reject = (_: unknown) => {};
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Lets every pending microtask run, a bounded number of turns, no sleep. */
async function turns(n = 20): Promise<void> {
  for (let i = 0; i < n; i++) await Promise.resolve();
}

describe("backgroundWork", () => {
  it("stays pending after the first rejection until the other job settles, then throws it", async () => {
    const work = backgroundWork();
    const first = defer<void>();
    const second = defer<void>();
    work.ctx.waitUntil(first.promise);
    work.ctx.waitUntil(second.promise);

    let seen: string | null = null;
    void work.drain().then(
      () => (seen = "resolved"),
      (e: Error) => (seen = e.message),
    );

    // A failure would end the drain under Promise.all; this waits for both.
    first.reject(new Error("first job"));
    await turns();
    expect(seen).toBeNull();

    second.resolve();
    await turns();
    expect(seen).toBe("first job");
  });

  it("observes a job that rejects before the drain starts", async () => {
    const work = backgroundWork();
    work.ctx.waitUntil(Promise.reject(new Error("early")));
    // No handler was attached by the test: had waitUntil kept the promise
    // bare, this rejection would be reported unhandled before drain() ran.
    await turns();
    await expect(work.drain()).rejects.toThrow("early");
  });

  it("reports the first failing job in registration order, not by which failed first", async () => {
    const work = backgroundWork();
    const a = defer<void>();
    const b = defer<void>();
    work.ctx.waitUntil(a.promise);
    work.ctx.waitUntil(b.promise);
    b.reject(new Error("second job"));
    a.reject(new Error("first job"));
    await expect(work.drain()).rejects.toThrow("first job");
  });

  it("drains work a job registers while it runs", async () => {
    const work = backgroundWork();
    const child = defer<void>();
    work.ctx.waitUntil(
      (async () => {
        // The welcome seeding does a second step this way.
        work.ctx.waitUntil(child.promise);
      })(),
    );
    let seen: string | null = null;
    void work.drain().then(
      () => (seen = "resolved"),
      (e: Error) => (seen = e.message),
    );
    await turns();
    // The child is still out: drain must not have reported yet.
    expect(seen).toBeNull();
    child.reject(new Error("child job"));
    await turns();
    expect(seen).toBe("child job");
  });

  it("resolves once every job settles when none failed", async () => {
    const work = backgroundWork();
    work.ctx.waitUntil(Promise.resolve(1));
    work.ctx.waitUntil(Promise.resolve(2));
    await expect(work.drain()).resolves.toBeUndefined();
    expect(work.jobs).toHaveLength(2);
  });
});
