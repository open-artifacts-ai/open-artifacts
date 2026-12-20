import { writeFileSync } from "node:fs";
import { join } from "node:path";

// JSON is also YAML. Keep this dependency-free for isolated signing jobs.
export function writeUpdateConfig(resources, publisherName) {
  writeFileSync(
    join(resources, "app-update.yml"),
    JSON.stringify({
      provider: "generic",
      url: "https://github.com/open-artifacts-ai/open-artifacts/releases/download/desktop-stable/",
      updaterCacheDirName: "open-artifacts-desktop-updater",
      publisherName,
    }),
  );
}
