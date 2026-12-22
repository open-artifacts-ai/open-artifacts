import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseAgyPluginHome } from "@oa/bus-daemon";
import { splitWindowsCommandLine } from "@oa/bus-ipc";
import { describe, expect, it } from "vitest";
import { agyWatch } from "../src/commands/agy-watch.ts";
import {
  AGY_WATCH_FILE,
  agyHookCommand,
  agyPluginFiles,
  agyPluginState,
  installAgyPlugin,
  isAgyPluginOwnedBy,
  uninstallAgyPlugin,
} from "../src/steps/antigravity.ts";
import { claudeWaitingHookCommand } from "../src/steps/claude-hooks.ts";
import {
  helperHome,
  helperInstance,
  installProof,
  proofHelper,
} from "../src/steps/claude-proof.ts";
import { codexHookCommand } from "../src/steps/codex.ts";
import {
  freehandHookCommand,
  isOurFreehandHook,
} from "../src/steps/freehand.ts";
import { installT3Code } from "../src/steps/t3code.ts";
import { fakeCtx } from "./fake.ts";

describe("Windows hooks", () => {
  const home = "C:\\Jo Doe";
  const bin = [home + "\\node.exe", home + "\\index.js"];
  it("quotes Node and paths for cmd without POSIX shell operators", () => {
    const proof = proofHelper(bin, {
      platform: "win32",
      userHome: home,
      instance: "hq",
      tokenFile: "~/.open-artifacts/key",
    });
    expect(proof).toContain(`--token-file "${home}\\.open-artifacts\\key"`);
    expect(helperInstance(proof)).toBe("hq");
    for (const cmd of [
      proof,
      agyHookCommand(bin, home, "win32"),
      freehandHookCommand(bin, home, "win32"),
      codexHookCommand(bin, undefined, undefined, "win32"),
      claudeWaitingHookCommand(bin, undefined, undefined, "win32"),
    ]) {
      expect(cmd.startsWith(`"${bin[0]}" "${bin[1]}" `)).toBe(true);
      expect(cmd).not.toMatch(/['$;]|bin\/sh/);
    }
  });
  it("explains the unsupported listener before issuing credentials", async () => {
    const result = await installT3Code({
      platform: "win32",
      home,
      which: () => true,
      exec: async () => {
        throw new Error("unexpected command");
      },
    });
    expect(result.ok).toBe(false);
    expect(result.notes.join(" ")).toContain("Linux or macOS");
  });
  it("refuses cmd expansion", () => {
    expect(() => freehandHookCommand(["%APP%"], home, "win32")).toThrow();
  });
  it("explains unsupported background delivery before spawning", async () => {
    const lines: string[] = [];
    expect(
      await agyWatch(
        { ...fakeCtx(), platform: "win32" },
        { log: (l) => lines.push(l) },
      ),
    ).toBe(1);
    expect(lines.join(" ")).toContain("Linux or macOS");
  });
});

describe("Windows hook ownership", () => {
  const busHome = "C:\\Jo Doe\\.oa-bus\\";
  const bin = ["C:\\Jo Doe\\node.exe", "C:\\Jo Doe\\index.js"];
  it("pins the plugin and removes only the owner's files", () => {
    const home = mkdtempSync(join(tmpdir(), "agy-owner-"));
    const files = agyPluginFiles(bin, busHome, undefined, "win32");
    expect(parseAgyPluginHome(files["hooks.json"] ?? "")).toEqual({
      home: resolve(busHome),
      pinned: true,
    });
    expect(
      splitWindowsCommandLine(files[AGY_WATCH_FILE]?.trim() ?? ""),
    ).toEqual([...bin, "agy-watch", "--home", busHome]);
    installAgyPlugin(home, files);
    expect(agyPluginState(home, undefined)).toBe("current");
    expect(isAgyPluginOwnedBy(home, busHome)).toBe(true);
    expect(uninstallAgyPlugin(home, "C:\\other")).toBe(false);
    expect(uninstallAgyPlugin(home, busHome)).toBe(true);
  });
  it("round trips FreeHand paths including the final separator", () => {
    const command = freehandHookCommand(bin, busHome, "win32");
    expect(
      isOurFreehandHook(command, { busBin: bin, busHome, platform: "win32" }),
    ).toBe(true);
    const bare = ["C:\\bin\\node.exe", "C:\\bin\\index.js"];
    expect(
      isOurFreehandHook(bare.join(" ") + " freehand-hello", {
        busBin: bare,
        platform: "win32",
      }),
    ).toBe(true);
  });
  it.each([
    ["'~/my token'", "C:\\Jo Doe\\my token"],
    ['"C:\\Jo Doe\\token"', "C:\\Jo Doe\\token"],
    ["'C:\\Jo'\\''s token'", "C:\\Jo's token"],
  ])("preserves %s across Claude adoption", (tokenFile, expected) => {
    const proof = proofHelper(bin, {
      busHome,
      tokenFile,
      userHome: "C:\\Jo Doe",
      platform: "win32",
    });
    expect(helperHome(proof)).toBe(resolve(busHome));
    expect(splitWindowsCommandLine(proof).slice(-2)).toEqual([
      "--token-file",
      expected,
    ]);
    const dir = mkdtempSync(join(tmpdir(), "proof-win-"));
    const file = join(dir, "claude.json");
    const origin = "https://oa.example.com";
    writeFileSync(
      file,
      JSON.stringify({
        mcpServers: {
          oa: { type: "http", url: `${origin}/mcp`, headersHelper: proof },
        },
      }),
    );
    const io = {
      file,
      record: join(dir, "install.json"),
      write: (path: string, data: string) => writeFileSync(path, data),
    };
    const updated = ["C:\\New Bin\\node.exe", bin[1] as string];
    expect(
      installProof(io, origin, updated, busHome, { platform: "win32" }).changed,
    ).toHaveLength(1);
    const result = JSON.parse(readFileSync(file, "utf8")).mcpServers.oa
      .headersHelper;
    expect(splitWindowsCommandLine(result)).toEqual([
      ...updated,
      "--home",
      busHome,
      "mcp-proof",
      "--token-file",
      expected,
    ]);
    expect(
      installProof(io, origin, updated, busHome, { platform: "win32" }).changed,
    ).toEqual([]);
  });
});
