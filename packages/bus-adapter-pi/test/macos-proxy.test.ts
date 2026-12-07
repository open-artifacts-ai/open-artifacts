import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, it, vi } from "vitest";
import { childHoldsMarker } from "../assets/oa-bus.ts";

const run = vi.hoisted(() =>
  vi.fn<(file: string, args: string[]) => Promise<{ stdout: string }>>(),
);
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  execFile: Object.assign(vi.fn(), { [promisify.custom]: run }),
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it("checks the first macOS txt mapping even when ps reports bare node", async () => {
  const dir = mkdtempSync(join(tmpdir(), "oa-proxy-"));
  try {
    const raw = join(dir, "alias");
    const canonical = join(realpathSync(dir), "bus home");
    mkdirSync(canonical);
    symlinkSync(canonical, raw);
    vi.stubEnv("OA_BUS_HOME", raw);
    vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    const runtime = realpathSync(process.execPath);
    const marker = join(raw, "claim");
    writeFileSync(marker, "");
    const pid = 123;
    const fd = 9;
    const suffix = ` ${canonical}/bin/oa-bus.js mcp-artifacts --home ${raw}`;
    let argv = `node${suffix}`;
    let mappings = `p123\nftxt\nn${runtime}\nftxt\nn/usr/lib/dyld\n`;
    run.mockImplementation(async (file, args) => {
      const outputs: Record<string, string> = {
        "/bin/ps -o ppid= -p 123": String(process.pid),
        "/bin/ps -ww -o comm= -p 123": "node",
        "/bin/ps -ww -o args= -p 123": argv,
        "/usr/sbin/lsof -a -p 123 -d txt -Fn": mappings,
        "/usr/sbin/lsof -a -p 123 -d 9 -Fn": `p123\nf9\nn${realpathSync(marker)}\n`,
      };
      const stdout = outputs[[file, ...args].join(" ")];
      if (stdout === undefined) throw Error("unexpected command");
      return { stdout };
    });
    const check = () =>
      childHoldsMarker(
        async () => runtime,
        "https://example.test",
        pid,
        fd,
        marker,
      );
    expect(await check()).toBe(true);
    argv = `${runtime} ${raw}/bin/dist/index.js mcp open-artifacts --home ${canonical}`;
    expect(await check()).toBe(true);
    argv = `./node${suffix}`;
    expect(await check()).toBe(false);
    argv = `node${suffix} extra`;
    expect(await check()).toBe(false);
    argv = `node${suffix}`;
    mappings = `p123\nftxt\nn${marker}\nftxt\nn${runtime}\n`;
    expect(await check()).toBe(false);
    mappings = "";
    expect(await check()).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
