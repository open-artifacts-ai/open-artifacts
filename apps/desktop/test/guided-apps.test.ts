import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { guidedApps } from "../src/main/guided-apps.ts";

const isolated = { applicationsDir: null, linuxPackageExe: null } as const;

it("requires a Pi command and accepts T3 Code home or CLI evidence without running either", () => {
  const home = mkdtempSync(join(tmpdir(), "guided-apps-"));
  const env = { PATH: home, T3CODE_HOME: "~/custom-t3" };
  mkdirSync(join(home, ".pi", "agent"), { recursive: true });
  expect(guidedApps(home, env, process.platform, isolated)).toEqual([
    { id: "t3code", detected: false },
    { id: "pi", detected: false },
    { id: "orca", detected: false },
  ]);
  mkdirSync(join(home, "custom-t3"));
  expect(guidedApps(home, env, process.platform, isolated)[0]?.detected).toBe(
    process.platform !== "win32",
  );
  for (const command of ["pi", "t3"])
    writeFileSync(
      join(home, command + (process.platform === "win32" ? ".cmd" : "")),
      "",
      { mode: 0o755 },
    );
  expect(guidedApps(home, { PATH: home }, process.platform, isolated)).toEqual([
    { id: "t3code", detected: process.platform !== "win32" },
    { id: "pi", detected: true },
    { id: "orca", detected: false },
  ]);
});

it("ignores both T3 Code evidence sources on win32 and discovers Pi and verified Orca via Path", () => {
  const home = mkdtempSync(join(tmpdir(), "guided-windows-"));
  mkdirSync(join(home, ".t3"));
  for (const command of ["pi.cmd", "t3.exe"])
    writeFileSync(join(home, command), "", { mode: 0o755 });
  expect(
    guidedApps(home, { Path: `missing;"${home}"` }, "win32", isolated),
  ).toEqual([
    { id: "t3code", detected: false },
    { id: "pi", detected: true },
    { id: "orca", detected: false },
  ]);
  // Bare orca.exe or standalone Programs\orca\orca.exe (e.g. Plotly) must NOT match.
  writeFileSync(join(home, "orca.exe"), "", { mode: 0o755 });
  const plotlyDir = join(home, "orca");
  mkdirSync(plotlyDir, { recursive: true });
  writeFileSync(join(plotlyDir, "orca.exe"), "", { mode: 0o755 });
  expect(
    guidedApps(
      home,
      { Path: `missing;"${plotlyDir}";"${home}"` },
      "win32",
      isolated,
    ),
  ).toEqual([
    { id: "t3code", detected: false },
    { id: "pi", detected: true },
    { id: "orca", detected: false },
  ]);
  const orcaBin = join(home, "Orca", "resources", "bin");
  mkdirSync(orcaBin, { recursive: true });
  writeFileSync(join(orcaBin, "orca.exe"), "", { mode: 0o755 });
  expect(
    guidedApps(
      home,
      { Path: `missing;"${orcaBin}";"${home}"` },
      "win32",
      isolated,
    ),
  ).toEqual([
    { id: "t3code", detected: false },
    { id: "pi", detected: true },
    { id: "orca", detected: true },
  ]);
});

it("detects Orca on macOS via Orca.app or cask symlink and on Linux via orca-ide while ignoring GNOME/Plotly orca", () => {
  const home = mkdtempSync(join(tmpdir(), "guided-orca-"));
  const apps = join(home, "Apps");
  mkdirSync(join(apps, "Orca.app"), { recursive: true });
  expect(
    guidedApps(home, { PATH: "" }, "darwin", { applicationsDir: apps }),
  ).toEqual([
    { id: "t3code", detected: false },
    { id: "pi", detected: false },
    { id: "orca", detected: true },
  ]);

  // POSIX PATH splitting uses ":" which cannot carry Windows "C:\\..." tmpdir paths.
  if (process.platform === "win32") return;

  // macOS: bare `orca` binary (e.g. Plotly) must NOT detect Orca IDE,
  // while a symlink resolving into Orca.app DOES detect it.
  const macBin = join(home, "mac-bin");
  mkdirSync(macBin, { recursive: true });
  writeFileSync(join(macBin, "orca"), "", { mode: 0o755 });
  expect(
    guidedApps(home, { PATH: macBin }, "darwin", { applicationsDir: null }),
  ).toEqual([
    { id: "t3code", detected: false },
    { id: "pi", detected: false },
    { id: "orca", detected: false },
  ]);

  const caskBin = join(apps, "Orca.app", "Contents", "Resources", "bin");
  mkdirSync(caskBin, { recursive: true });
  writeFileSync(join(caskBin, "orca"), "", { mode: 0o755 });
  const caskLinkDir = join(home, "cask-bin");
  mkdirSync(caskLinkDir, { recursive: true });
  symlinkSync(join(caskBin, "orca"), join(caskLinkDir, "orca"));
  expect(
    guidedApps(home, { PATH: caskLinkDir }, "darwin", {
      applicationsDir: null,
    }),
  ).toEqual([
    { id: "t3code", detected: false },
    { id: "pi", detected: false },
    { id: "orca", detected: true },
  ]);

  // Linux: bare `orca` belongs to GNOME screen reader and must NOT detect Orca IDE.
  writeFileSync(join(home, "orca"), "", { mode: 0o755 });
  expect(guidedApps(home, { PATH: home }, "linux", isolated)).toEqual([
    { id: "t3code", detected: false },
    { id: "pi", detected: false },
    { id: "orca", detected: false },
  ]);

  writeFileSync(join(home, "orca-ide"), "", { mode: 0o755 });
  expect(guidedApps(home, { PATH: home }, "linux", isolated)).toEqual([
    { id: "t3code", detected: false },
    { id: "pi", detected: false },
    { id: "orca", detected: true },
  ]);
});
