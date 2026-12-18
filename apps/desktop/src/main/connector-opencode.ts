import { lstatSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { type ConnectorPathEnv, sanitizeBusEnv } from "@oa/desktop-core";
import { EXEC_TIMEOUT_MS, makeExec } from "@open-artifacts/bus/src/deps.ts";
import {
  detectOpenCode,
  openCodePaths,
} from "@open-artifacts/bus/src/steps/opencode.ts";
import { findOnPath } from "@open-artifacts/bus/src/which.ts";

function stamp(file: string | undefined, executable = false) {
  if (!file) return null;
  try {
    const s = executable ? statSync(file) : lstatSync(file);
    return [file, s.dev, s.ino, s.ctimeMs, s.mtimeMs, s.size];
  } catch {
    return null;
  }
}

// Finder and the Dock don't inherit the user's shell PATH. Try the normal
// install locations as well. Never run a command from MCP settings.
export function desktopOpenCode(
  { homeDir, appData }: ConnectorPathEnv,
  platform: NodeJS.Platform,
  parent = process.env,
) {
  const busHome = join(homeDir, ".oa-bus");
  const env = sanitizeBusEnv(parent, { busHome, platform });
  let bin: string | undefined;
  for (const candidate of [
    "opencode",
    join(homeDir, ".opencode", "bin", "opencode"),
    join(homeDir, ".local", "bin", "opencode"),
    join(homeDir, ".bun", "bin", "opencode"),
    ...(platform === "win32"
      ? [
          join(
            appData ?? join(homeDir, "AppData", "Roaming"),
            "npm",
            "opencode",
          ),
          join(homeDir, "scoop", "shims", "opencode"),
        ]
      : ["/opt/homebrew/bin/opencode", "/usr/local/bin/opencode"]),
  ]) {
    const found = findOnPath(candidate, { env, platform });
    if (found && isAbsolute(found)) {
      bin = found;
      break;
    }
  }
  const binary = JSON.stringify(stamp(bin, true));
  return {
    bin,
    changed: () => JSON.stringify(stamp(bin, true)) !== binary,
    probe: () =>
      detectOpenCode({
        exec: makeExec(EXEC_TIMEOUT_MS, { env, platform }),
        findOnPath: () => bin,
      }),
    // Invalidate a successful check after an upgrade or a plugin edit,
    // without re-reading the whole bundle on every connector list refresh.
    stamp() {
      const p = openCodePaths(join(homeDir, ".config", "opencode"), busHome);
      return JSON.stringify([
        binary,
        ...p.opencodeConfigs.map((file) => stamp(file)),
        stamp(p.opencodeCli),
        stamp(p.opencodeTui),
        stamp(p.opencodeV1Plugin),
        stamp(p.opencodeV1Origin),
      ]);
    },
  };
}
