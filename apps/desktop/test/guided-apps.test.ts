import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { guidedApps } from "../src/main/guided-apps.ts";

it("requires a Pi command and accepts T3 Code home or CLI evidence without running either", () => {
  const home = mkdtempSync(join(tmpdir(), "guided-apps-"));
  const env = { PATH: home, T3CODE_HOME: "~/custom-t3" };
  mkdirSync(join(home, ".pi", "agent"), { recursive: true });
  expect(guidedApps(home, env)).toEqual([
    { id: "t3code", detected: false },
    { id: "pi", detected: false },
  ]);
  mkdirSync(join(home, "custom-t3"));
  expect(guidedApps(home, env)[0]?.detected).toBe(true);
  for (const command of ["pi", "t3"])
    writeFileSync(
      join(home, command + (process.platform === "win32" ? ".cmd" : "")),
      "",
      { mode: 0o755 },
    );
  expect(guidedApps(home, { PATH: home })).toEqual([
    { id: "t3code", detected: true },
    { id: "pi", detected: true },
  ]);
});
