// #5276: psRows() and psRowsAsync() must filter invalid PIDs (<= 0, non-integer,
// non-finite) before invoking `ps -p`, and must treat `ps` argument/usage errors
// (exit 1 with empty stdout and non-empty stderr) as inconclusive (`undefined`),
// never as "all PIDs exited" (empty Map).
import { beforeEach, describe, expect, it, vi } from "vitest";
import { psRows, psRowsAsync } from "../src/codex-attest.ts";

const mocks = vi.hoisted(() => ({
  execFile: vi.fn(),
  execFileSync: vi.fn(),
}));

vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  execFile: mocks.execFile,
  execFileSync: mocks.execFileSync,
}));

const ROW = {
  ppid: 1,
  start: "Sun Nov 1 01:00:00 2026",
  comm: "/opt/codex/bin/codex",
};

beforeEach(() => {
  mocks.execFile.mockReset();
  mocks.execFileSync.mockReset();
});

describe("psRows / psRowsAsync PID filtering and error handling (#5276)", () => {
  it("psRowsAsync filters pid <= 0, non-integer, and non-finite PIDs before invoking ps", async () => {
    mocks.execFile.mockImplementation((_file, _args, _opts, done) =>
      done(null, `42 1 ${ROW.start} ${ROW.comm}\n`, ""),
    );
    const rows = await psRowsAsync(
      [42, 0, -1, -99, Number.NaN, Number.POSITIVE_INFINITY, 3.5, 42],
      "linux",
    );
    expect(mocks.execFile).toHaveBeenCalledTimes(1);
    expect(mocks.execFile.mock.calls[0]?.[1]).toEqual([
      "-o",
      "pid=,ppid=,lstart=,comm=",
      "-p",
      "42",
    ]);
    expect(rows?.get(42)).toEqual(ROW);
  });

  it("psRowsAsync returns an empty Map without invoking ps when no PIDs are valid", async () => {
    const rows = await psRowsAsync(
      [0, -1, Number.NaN, Number.NEGATIVE_INFINITY, 1.5],
      "linux",
    );
    expect(mocks.execFile).not.toHaveBeenCalled();
    expect(rows).toEqual(new Map());
  });

  it("psRowsAsync returns undefined when ps exits 1 with empty stdout and non-empty stderr", async () => {
    mocks.execFile.mockImplementation((_file, _args, _opts, done) =>
      done({ code: 1 }, "", "error: process ID out of range\n"),
    );
    const rows = await psRowsAsync([42], "linux");
    expect(rows).toBeUndefined();
  });

  it("psRowsAsync returns an empty Map when ps exits 1 with empty stdout and empty stderr", async () => {
    mocks.execFile.mockImplementation((_file, _args, _opts, done) =>
      done({ code: 1 }, "", ""),
    );
    const rows = await psRowsAsync([42], "linux");
    expect(rows).toEqual(new Map());
  });

  it("psRowsAsync parses surviving rows when ps exits 1 with partial stdout", async () => {
    mocks.execFile.mockImplementation((_file, _args, _opts, done) =>
      done({ code: 1 }, `42 1 ${ROW.start} ${ROW.comm}\n`, ""),
    );
    const rows = await psRowsAsync([42, 999999], "linux");
    expect(rows?.get(42)).toEqual(ROW);
    expect(rows?.size).toBe(1);
  });

  it("psRowsAsync returns undefined when execFile throws synchronously (e.g. E2BIG)", async () => {
    mocks.execFile.mockImplementation(() => {
      throw Object.assign(new Error("spawn E2BIG"), { code: "E2BIG" });
    });
    await expect(psRowsAsync([42], "linux")).resolves.toBeUndefined();
  });

  it("psRowsAsync returns undefined on Buffer-valued stderr with empty Buffer stdout", async () => {
    mocks.execFile.mockImplementation((_file, _args, _opts, done) =>
      done(
        { code: 1 },
        Buffer.from(""),
        Buffer.from("error: process ID out of range\n"),
      ),
    );
    await expect(psRowsAsync([42], "linux")).resolves.toBeUndefined();
  });

  it("psRows filters pid <= 0, non-integer, and non-finite PIDs before invoking ps", () => {
    if (process.platform === "win32") return;
    mocks.execFileSync.mockReturnValue(`42 1 ${ROW.start} ${ROW.comm}\n`);
    const rows = psRows([
      42,
      0,
      -1,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      2.5,
      42,
    ]);
    expect(mocks.execFileSync).toHaveBeenCalledTimes(1);
    expect(mocks.execFileSync.mock.calls[0]?.[1]).toEqual([
      "-o",
      "pid=,ppid=,lstart=,comm=",
      "-p",
      "42",
    ]);
    expect(mocks.execFileSync.mock.calls[0]?.[2]?.stdio).toEqual([
      "ignore",
      "pipe",
      "pipe",
    ]);
    expect(rows?.get(42)).toEqual(ROW);
  });

  it("psRows returns an empty Map without invoking ps when no PIDs are valid", () => {
    const rows = psRows([0, -5, Number.NaN, Number.POSITIVE_INFINITY, 0.5]);
    expect(mocks.execFileSync).not.toHaveBeenCalled();
    expect(rows).toEqual(new Map());
  });

  it("psRows returns undefined when ps exits 1 with empty stdout and non-empty stderr", () => {
    if (process.platform === "win32") return;
    mocks.execFileSync.mockImplementation(() => {
      const err = Object.assign(new Error("Command failed"), {
        status: 1,
        stdout: "",
        stderr: "error: process ID out of range\n",
      });
      throw err;
    });
    const rows = psRows([42]);
    expect(mocks.execFileSync.mock.calls[0]?.[2]?.stdio).toEqual([
      "ignore",
      "pipe",
      "pipe",
    ]);
    expect(rows).toBeUndefined();
  });

  it("psRows handles Buffer-valued stderr and stdout on exit 1", () => {
    if (process.platform === "win32") return;
    mocks.execFileSync.mockImplementationOnce(() => {
      throw Object.assign(new Error("Command failed"), {
        status: 1,
        stdout: Buffer.from(""),
        stderr: Buffer.from("error: process ID out of range\n"),
      });
    });
    expect(psRows([42])).toBeUndefined();

    mocks.execFileSync.mockImplementationOnce(() => {
      throw Object.assign(new Error("Command failed"), {
        status: 1,
        stdout: Buffer.from(`42 1 ${ROW.start} ${ROW.comm}\n`),
        stderr: Buffer.from(""),
      });
    });
    const rows = psRows([42, 999999]);
    expect(rows?.get(42)).toEqual(ROW);
    expect(rows?.size).toBe(1);
  });

  it("psRows returns an empty Map when ps exits 1 with empty stdout and empty stderr", () => {
    if (process.platform === "win32") return;
    mocks.execFileSync.mockImplementation(() => {
      const err = Object.assign(new Error("Command failed"), {
        status: 1,
        stdout: "",
        stderr: "",
      });
      throw err;
    });
    const rows = psRows([42]);
    expect(rows).toEqual(new Map());
  });

  it("psRows parses surviving rows when ps exits 1 with partial stdout", () => {
    if (process.platform === "win32") return;
    mocks.execFileSync.mockImplementation(() => {
      const err = Object.assign(new Error("Command failed"), {
        status: 1,
        stdout: `42 1 ${ROW.start} ${ROW.comm}\n`,
        stderr: "",
      });
      throw err;
    });
    const rows = psRows([42, 999999]);
    expect(rows?.get(42)).toEqual(ROW);
    expect(rows?.size).toBe(1);
  });
});
