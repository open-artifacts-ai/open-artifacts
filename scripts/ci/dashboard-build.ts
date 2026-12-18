// #4951: stamp Vite and the Worker from the same checkout, even when they
// build separately. Release numbers order upgrades. Commit time breaks ties
// for builds from main between releases (hashes have no chronological order).
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

export function dashboardBuildId(): string {
  const { version } = JSON.parse(
    readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
  ) as { version: string };
  try {
    const timestamp = execFileSync("git", ["log", "-1", "--format=%ct"], {
      cwd: new URL("../../", import.meta.url),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (timestamp) return `${version}+${timestamp}`;
  } catch {
    // Source archives have no git metadata. The release is still comparable.
  }
  return version;
}
