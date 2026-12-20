import { describe, expect, it } from "vitest";
import { agyWatch } from "../src/commands/agy-watch.ts";
import { agyHookCommand } from "../src/steps/antigravity.ts";
import { claudeWaitingHookCommand } from "../src/steps/claude-hooks.ts";
import { helperInstance, proofHelper } from "../src/steps/claude-proof.ts";
import { codexHookCommand } from "../src/steps/codex.ts";
import { freehandHookCommand } from "../src/steps/freehand.ts";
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
