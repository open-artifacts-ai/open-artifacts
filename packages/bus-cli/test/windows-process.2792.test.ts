import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { processArgs } from "../src/context.ts";
import { installDesktopAdapter } from "../src/steps/desktop.ts";

it("Desktop pins the native codex.exe on Windows PATH for notifications (#5091)", async () => {
  const home = mkdtempSync(join(tmpdir(), "oa-desktop-codex-"));
  onTestFinished(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    rmSync(home, { recursive: true, force: true });
  });
  const busHome = join(home, ".oa-bus");
  const dir = join(home, "Tools and apps");
  const bin = join(dir, "codex.exe");
  mkdirSync(dir);
  for (const name of ["codex", "codex.cmd", "codex.exe"])
    writeFileSync(join(dir, name), "", { mode: 0o755 });
  vi.stubEnv("PATH", `relative;"${dir}"`);
  vi.stubGlobal(
    "fetch",
    async () =>
      new Response(
        "---\nname: open-artifacts-workspace\ndescription: Desktop test\n---\n# Skill\n",
        {
          headers: { "content-type": "text/markdown" },
        },
      ),
  );
  await installDesktopAdapter("codex", {
    home,
    busHome,
    platform: "win32",
    assets: home,
    origin: "https://workspace.example.com",
    busBin: [process.execPath, join(busHome, "bus.mjs")],
    read: () => null,
    edit: vi.fn(),
    check: vi.fn(),
    backup: vi.fn(),
  });
  expect(JSON.parse(readFileSync(join(busHome, "codex.json"), "utf8"))).toEqual(
    { bin },
  );
});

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
