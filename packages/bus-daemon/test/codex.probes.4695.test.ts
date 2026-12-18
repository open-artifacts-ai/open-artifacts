import { describe, expect, it, vi } from "vitest";
import { psRowsAsync } from "../src/codex-attest.ts";
import { sameDarwinProcesses } from "../src/darwin-procs.ts";

const probe = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  execFile: probe,
}));

const row = { ppid: 1, start: "Sun Nov 1 01:00:00 2026", comm: "/opt/codex" };

describe("Darwin process probes (#4695)", () => {
  it("allows a slow ps on macOS, keeps the Linux budget, and treats timeout as unknown", async () => {
    probe.mockImplementation((_file, _args, { timeout }, done) => {
      const slow = 3200;
      if (slow > timeout) done({ killed: true, signal: "SIGTERM" }, "");
      else done(null, `42 1 ${row.start} ${row.comm}\n`);
    });
    expect((await psRowsAsync([42], "darwin"))?.get(42)).toEqual(row);
    expect(probe.mock.lastCall?.[2].timeout).toBe(8000);
    expect(await psRowsAsync([42], "linux")).toBeUndefined();
    expect(probe.mock.lastCall?.[2].timeout).toBe(2000);
  });

  it("checks the live pid, ppid, start and name for every cached row and fails closed on malformed output", async () => {
    const info = Buffer.alloc(136);
    info.writeUInt32LE(42, 12);
    info.writeUInt32LE(1, 16);
    info.write("codex", 48);
    info.writeBigUInt64LE(BigInt(Date.parse(`${row.start} UTC`) / 1000), 120);
    probe.mockImplementation((_file, _args, _opts, done) =>
      done(null, info.toString("base64")),
    );
    const rows = new Map([[42, row]]);
    expect(await sameDarwinProcesses(rows)).toBe(true);
    for (const offset of [12, 16, 48, 120]) {
      info[offset] ^= 1;
      expect(await sameDarwinProcesses(rows)).toBe(false);
      info[offset] ^= 1;
    }
    probe.mockImplementationOnce((_file, _args, _opts, done) =>
      done(null, "truncated"),
    );
    expect(await sameDarwinProcesses(rows)).toBe(false);
    expect(
      await sameDarwinProcesses(
        new Map([
          [42, row],
          [43, row],
        ]),
      ),
    ).toBe(false);
  });
});
