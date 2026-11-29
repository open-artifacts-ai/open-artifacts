import { describe, expect, it } from "vitest";
import { isTest, scanText } from "./no-test-sleeps.ts";

const found = (text: string) => scanText(text).map((h) => h.why);

describe("no-test-sleeps", () => {
  it("catches each bare wait idiom", () => {
    expect(
      found(
        [
          "await new Promise((r) => setTimeout(r, 50));",
          "await new Promise((resolve) => setTimeout(resolve, 1));",
          "await sleep(10);",
          "const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));",
          "await page.waitForTimeout(200);",
          "await new Promise((done) => setTimeout(done, 5));",
        ].join("\n"),
      ),
    ).toEqual([
      "setTimeout promise",
      "setTimeout promise",
      "sleep",
      "sleep",
      "waitForTimeout",
      "setTimeout promise",
    ]);
  });

  it("catches #3091 shapes: brace bodies, multi-line Promise, function executors, and timers/promises", () => {
    expect(
      found(
        [
          "await new Promise((r) => { setTimeout(r, 5); });",
          "await new Promise<void>((resolve) => {",
          "  setTimeout(resolve, 50);",
          "});",
          "await new Promise((r) =>",
          "  setTimeout(() => r(), 10),",
          ");",
          "await new Promise(function (r) { setTimeout(r, 5); });",
          'import { setTimeout } from "node:timers/promises";',
          'import { setTimeout as pause } from "timers/promises";',
          'const { setTimeout: t } = await import("node:timers/promises");',
        ].join("\n"),
      ),
    ).toEqual([
      "setTimeout promise",
      "setTimeout promise",
      "setTimeout promise",
      "setTimeout promise",
      "timers/promises",
      "timers/promises",
      "timers/promises",
    ]);
  });

  it("leaves a signal wait, a fake clock and comments alone", () => {
    expect(
      found(
        [
          "await waitFor(() => expect(x).toBe(1));",
          "vi.useFakeTimers({ toFake: ['Date'] });",
          "// never await new Promise((r) => setTimeout(r, 1));",
          "/* await new Promise((r) => { setTimeout(r, 5); }); */",
          "await vi.advanceTimersByTimeAsync(1000);",
        ].join("\n"),
      ),
    ).toEqual([]);
  });

  it("allows no sleep-ok exemptions (#3115)", () => {
    expect(
      found(
        [
          "await sleep(5); // sleep-ok: the daemon has no ready event yet",
          "// sleep-ok: the socket close has no other signal",
          "await sleep(5);",
        ].join("\n"),
      ),
    ).toEqual(["sleep", "sleep"]);
  });

  it("sees a generic type argument on the Promise", () => {
    expect(found("await new Promise<void>((r) => setTimeout(r, 5));")).toEqual([
      "setTimeout promise",
    ]);
  });

  it("knows which files are tests, including .js and .mjs (#3091)", () => {
    expect(isTest("apps/dashboard/test/a.tsx")).toBe(true);
    expect(isTest("apps/dashboard/e2e/a.spec.ts")).toBe(true);
    expect(isTest("apps/dashboard/e2e/doc-room.mjs")).toBe(true);
    expect(isTest("packages/shared/test/a.test.ts")).toBe(true);
    expect(isTest("scripts/foo.test.mjs")).toBe(true);
    expect(isTest("scripts/foo.spec.js")).toBe(true);
    expect(isTest("apps/dashboard/src/a.tsx")).toBe(false);
    expect(isTest("apps/dashboard/src/a.mjs")).toBe(false);
  });
});
