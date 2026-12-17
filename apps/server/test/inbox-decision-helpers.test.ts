import { describe, expect, it } from "vitest";
import {
  runBounded,
  stripAskPrefix,
  threadParam,
} from "../src/services/inbox-decision-helpers.js";
import { deferred } from "./helpers.js";

describe("runBounded", () => {
  it.each([
    [0, 4],
    [1, 6],
    [18, 4],
    [18, 6],
  ])("processes %i items once with a limit of %i", async (count, limit) => {
    const items = Array.from({ length: count }, (_, i) => i);
    const gate = deferred<void>();
    const finished: number[] = [];
    let active = 0;
    let peak = 0;
    const work = runBounded(items, limit, async (item) => {
      active++;
      peak = Math.max(peak, active);
      await gate.promise;
      finished.push(item);
      active--;
    });

    gate.resolve();
    await work;
    expect(peak).toBe(Math.min(count, limit));
    expect(finished.sort((a, b) => a - b)).toEqual(items);
  });

  it("propagates the worker's error", async () => {
    const error = new Error("thread read failed");
    const work = runBounded([1, 2], 2, async (item) => {
      if (item === 2) throw error;
    });
    await expect(work).rejects.toBe(error);
  });
});

it.each([
  ["/a/page?thread=a%2Fb%2B%23%3F&comment=reply", "a/b+#?"],
  ["https://example.org/a/p?thread=first&thread=second", "first"],
  ["/a/page?comment=reply#thread=other", ""],
  ["https://[invalid/?thread=broken", ""],
])("reads the thread from %s", (href, expected) => {
  expect(threadParam(href)).toBe(expected);
});

it("strips only the current actor's exact leading Ask prefix, once", () => {
  const actor = { kind: "agent", name: "Scout Live", me: false } as const;
  const question = "Scout Live asks: Ship?";
  expect(stripAskPrefix(`Scout Live asks: ${question}`, actor)).toBe(question);
  expect(stripAskPrefix(question, null)).toBe(question);
  expect(stripAskPrefix("Scout asks: Ship?", actor)).toBe("Scout asks: Ship?");
  expect(stripAskPrefix(`Re: ${question}`, actor)).toBe(`Re: ${question}`);
});
