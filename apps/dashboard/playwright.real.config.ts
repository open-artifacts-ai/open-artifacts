// The dashboard against the real server (`wrangler dev`, see e2e/real/fixtures.ts).
// The mocked suite is playwright.config.ts.

import { execFileSync } from "node:child_process";
import { accessSync, constants, realpathSync } from "node:fs";
import { defineConfig, devices } from "@playwright/test";
import { APP } from "./e2e/real/fixtures";

function installedChrome(): string {
  const app = "/Applications/Google Chrome.app";
  const executable = `${app}/Contents/MacOS/Google Chrome`;
  try {
    if (process.platform !== "darwin") throw new Error("macOS is required");
    if (realpathSync(executable) !== executable)
      throw new Error(
        "the executable must be at its standard path without symlinks",
      );
    accessSync(executable, constants.X_OK);
    const disk = execFileSync("/bin/df", ["-P", executable], {
      encoding: "utf8",
    })
      .trim()
      .split("\n")
      .at(-1)
      ?.split(/\s+/)[0];
    if (!disk?.startsWith("/dev/"))
      throw new Error("the volume is not a local disk");
    const info = execFileSync("/usr/sbin/diskutil", ["info", "-plist", disk]);
    const internal = execFileSync(
      "/usr/bin/plutil",
      ["-extract", "Internal", "raw", "-o", "-", "-"],
      {
        input: info,
        encoding: "utf8",
      },
    );
    if (internal.trim() !== "true")
      throw new Error("the volume is not internal");
    execFileSync("/usr/bin/codesign", [
      "--verify",
      "--deep",
      '-R=identifier "com.google.Chrome" and anchor apple generic and certificate leaf[subject.OU] = "EQHXZ8M8AV"',
      app,
    ]);
    return executable;
  } catch (error) {
    throw new Error(
      `Design real E2E requires signed Google Chrome on an internal volume at ${app}. ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

const chrome =
  process.env.OA_E2E_LOCAL_CHROME === "1" ? installedChrome() : undefined;

export default defineConfig({
  testDir: "e2e/real",
  globalSetup: "./e2e/real/global-setup.ts",
  timeout: 60_000,
  globalTimeout: 10 * 60_000,
  expect: { timeout: 15_000 },
  forbidOnly: Boolean(process.env.CI),
  workers: process.env.CI ? 2 : 4,
  reporter: process.env.CI ? [["list"], ["html", { open: "never" }]] : "list",
  use: { baseURL: APP, trace: "retain-on-failure" },
  projects: [
    {
      name: "chromium",
      use: {
        ...devices["Desktop Chrome"],
        ...(chrome ? { launchOptions: { executablePath: chrome } } : {}),
      },
    },
    ...(chrome
      ? []
      : [{ name: "webkit", use: { ...devices["Desktop Safari"] } }]),
  ],
});
