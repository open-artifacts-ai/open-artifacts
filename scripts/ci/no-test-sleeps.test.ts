import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { isTest, scan, scanText } from "./no-test-sleeps.ts";

const temps: string[] = [];
const makeTemp = () => {
  const dir = mkdtempSync(join(tmpdir(), "oa-no-sleeps-"));
  temps.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of temps.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

describe("no-test-sleeps", () => {
  it("catches each bare wait idiom", () => {
    const sample = [
      "await new Promise((r) => setTimeout(r, 50));",
      "const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));",
      "function sleepFor(ms: number) { return new Promise((r) => setTimeout(r, ms)); }",
      "await sleep(25);",
      "await page.waitForTimeout(100);",
    ].join("\n");
    expect(scanText(sample).map((h) => [h.line, h.why])).toEqual([
      [1, "setTimeout promise"],
      [2, "sleep"],
      [3, "sleep"],
      [4, "sleep"],
      [5, "waitForTimeout"],
    ]);
  });

  it("catches #3091 shapes: brace/multi-line Promise, function executors, timers/promises, promisify, and setInterval", () => {
    const sample = [
      'import { setTimeout as delay } from "node:timers/promises";',
      'const tp = await import("timers/promises");',
      'const { promisify } = require("node:util");',
      "const pause = promisify(setTimeout);",
      "await new Promise((r) => {",
      "  const ms = 5;",
      "  setTimeout(r, ms);",
      "});",
      "await new Promise(function (resolve) {",
      "  setTimeout(() => resolve(undefined), 10);",
      "});",
      "const later = (r: () => void) => setTimeout(r, 10);",
      "await new Promise(later);",
      "await new Promise<void>((r) => {",
      "  const id = setInterval(() => { clearInterval(id); r(); }, 10);",
      "});",
    ].join("\n");
    expect(scanText(sample).map((h) => [h.line, h.why])).toEqual([
      [1, "timers/promises"],
      [2, "timers/promises"],
      [4, "promisify(setTimeout)"],
      [5, "setTimeout promise"],
      [9, "setTimeout promise"],
      [13, "setTimeout promise"],
      [14, "setTimeout promise"],
    ]);
  });

  it("bans setTimeout calling Promise/Promise.withResolvers resolve unconditionally, while allowing reject deadlines with clearTimeout", () => {
    const canceledResolvePromise = [
      "await new Promise<void>((resolve) => {",
      "  const id = setTimeout(resolve, 10);",
      '  emitter.once("done", () => { clearTimeout(id); resolve(); });',
      "});",
    ].join("\n");
    expect(scanText(canceledResolvePromise).map((h) => h.why)).toEqual([
      "setTimeout promise",
    ]);

    const canceledResolveWithResolvers = [
      "const { promise, resolve } = Promise.withResolvers<void>();",
      "const id = setTimeout(() => resolve(), 10);",
      "try { await promise; } finally { clearTimeout(id); }",
    ].join("\n");
    expect(scanText(canceledResolveWithResolvers).map((h) => h.why)).toEqual([
      "Promise.withResolvers timer",
    ]);

    const rejectDeadlinePromise = [
      "await new Promise<string>((resolve, reject) => {",
      '  const timer = setTimeout(() => reject(new Error("timeout")), 5000);',
      '  emitter.once("done", (v: string) => { clearTimeout(timer); resolve(v); });',
      "});",
    ].join("\n");
    expect(scanText(rejectDeadlinePromise)).toEqual([]);

    const rejectDeadlineWithResolvers = [
      "const { promise, resolve, reject } = Promise.withResolvers<string>();",
      'const timer = setTimeout(() => reject(new Error("timeout")), 5000);',
      'emitter.once("done", (v: string) => { clearTimeout(timer); resolve(v); });',
      "await promise;",
    ].join("\n");
    expect(scanText(rejectDeadlineWithResolvers)).toEqual([]);

    const expiryOnlyWaits = [
      "const signal = AbortSignal.timeout(50);",
      'await once(signal, "abort");',
      'expect(Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50)).toBe("timed-out");',
    ].join("\n");
    expect(scanText(expiryOnlyWaits).map((h) => [h.line, h.why])).toEqual([
      [2, "AbortSignal.timeout wait"],
      [3, "Atomics.wait"],
    ]);

    const explicitAbortAndFetchDeadline = [
      "it('a', async () => {",
      "  const signal = AbortSignal.timeout(15_000);",
      "  await fetch(url, { signal });",
      "});",
      "it('b', async () => {",
      "  const controller = new AbortController();",
      "  const { signal } = controller;",
      '  const wait = once(signal, "abort");',
      "  controller.abort();",
      "  await wait;",
      "  Atomics.wait(shared, 0, 0);",
      "  Atomics.wait(shared, 0, 0, undefined);",
      "  Atomics.wait(shared, 0, 0, Infinity);",
      "});",
    ].join("\n");
    expect(scanText(explicitAbortAndFetchDeadline)).toEqual([]);
  });

  it("permits simulated time under active fake timers and flags real sleeps after reset or Date-only fakes", () => {
    const activeFake = [
      "vi.useFakeTimers();",
      "const p = new Promise((r) => setTimeout(r, 100));",
      "await vi.advanceTimersByTimeAsync(100);",
      "await p;",
    ].join("\n");
    expect(scanText(activeFake)).toEqual([]);

    const afterReset = [
      "vi.useFakeTimers();",
      "vi.useRealTimers();",
      "await new Promise((r) => setTimeout(r, 10));",
    ].join("\n");
    expect(scanText(afterReset).map((h) => h.why)).toEqual([
      "setTimeout promise",
    ]);

    const preMockAlias = [
      "const nativeTimeout = setTimeout;",
      "vi.useFakeTimers();",
      "await new Promise((r) => nativeTimeout(r, 50));",
    ].join("\n");
    expect(scanText(preMockAlias).map((h) => h.why)).toEqual([
      "setTimeout promise",
    ]);

    const preMockAliasWithSibling = [
      "it('a', async () => {",
      "  const nativeTimeout = setTimeout;",
      "  vi.useFakeTimers();",
      "  await new Promise((r) => nativeTimeout(r, 50));",
      "});",
      "it('b', async () => {",
      "  vi.useFakeTimers();",
      "  const nativeTimeout = setTimeout;",
      "  const p = new Promise((r) => nativeTimeout(r, 50));",
      "  await vi.advanceTimersByTimeAsync(50);",
      "  await p;",
      "});",
    ].join("\n");
    expect(
      scanText(preMockAliasWithSibling).map((h) => [h.line, h.why]),
    ).toEqual([[4, "setTimeout promise"]]);

    const dateOnlyFake = [
      'mock.timers.enable({ apis: ["Date"] });',
      "await new Promise((r) => setTimeout(r, 10));",
    ].join("\n");
    expect(scanText(dateOnlyFake).map((h) => h.why)).toEqual([
      "setTimeout promise",
    ]);
  });

  it("allows no sleep-ok exemptions (#3115)", () => {
    const sample = [
      "// sleep-ok: waiting for a socket close event",
      "await new Promise((r) => setTimeout(r, 10));",
      "await page.waitForTimeout(10); // sleep-ok: animation settle",
    ].join("\n");
    expect(scanText(sample).map((h) => [h.line, h.why])).toEqual([
      [2, "setTimeout promise"],
      [3, "waitForTimeout"],
    ]);
  });

  it("knows which files are tests and scans root-level, .mjs/.cjs, Python, shell, and self-test", () => {
    expect(isTest("root.test.mjs")).toBe(true);
    expect(isTest("apps/server/test/foo.ts")).toBe(true);
    expect(isTest("apps/dashboard/e2e/foo.spec.ts")).toBe(true);
    expect(isTest("packages/x/tests/test_a.py")).toBe(true);
    expect(isTest("packages/x/test/a.sh")).toBe(true);
    expect(isTest("apps/server/src/app.ts")).toBe(false);

    const dir = makeTemp();
    writeFileSync(
      join(dir, "standalone.test.mjs"),
      'const { setTimeout } = await import("node:timers/promises");\nawait setTimeout(1);\n',
    );
    mkdirSync(join(dir, "tests"), { recursive: true });
    writeFileSync(join(dir, "tests", "t.py"), "import time\ntime.sleep(0.1)\n");
    writeFileSync(join(dir, "tests", "t.sh"), "#!/bin/sh\nsleep 0.1\n");
    const hits = scan(dir);
    expect(
      hits.map((h) => [h.file, h.why]).sort(([a], [b]) => a.localeCompare(b)),
    ).toEqual([
      ["standalone.test.mjs", "timers/promises"],
      ["tests/t.py", "python sleep"],
      ["tests/t.sh", "shell sleep"],
    ]);
  });
});
