import { describe, expect, it, vi } from "vitest";
import { processArgs } from "../src/context.ts";

describe("bus-cli Windows process inspection (#2792, #4260)", () => {
  it("uses Windows CIM path on win32 and never invokes ps or reads /proc", () => {
    const win = vi.fn(
      (pid: number) =>
        `"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\alice\\.oa-bus\\bin\\dist\\index.js" daemon --pid ${pid}`,
    );
    const ps = vi.fn(() => {
      throw new Error("ps must not be called on win32");
    });
    const proc = vi.fn(() => {
      throw new Error("/proc must not be read on win32");
    });

    const args = processArgs(4242, { platform: "win32", win, ps, proc });
    expect(args).toContain("daemon --pid 4242");
    expect(win).toHaveBeenCalledWith(4242);
    expect(ps).not.toHaveBeenCalled();
    expect(proc).not.toHaveBeenCalled();
  });

  it("returns undefined cleanly when Windows process is gone", () => {
    const win = vi.fn(() => undefined);
    const ps = vi.fn();
    const proc = vi.fn();

    expect(
      processArgs(999999, { platform: "win32", win, ps, proc }),
    ).toBeUndefined();
    expect(ps).not.toHaveBeenCalled();
    expect(proc).not.toHaveBeenCalled();
  });
});
