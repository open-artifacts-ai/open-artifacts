import {
  accessSync,
  constants,
  existsSync,
  realpathSync,
  statSync,
} from "node:fs";
import { join } from "node:path";
import { resolveT3CodeHome } from "@oa/bus-adapter-claude-code";
import { GUIDED_APPS } from "@oa/desktop-core/connector-registry";
import { isOrcaInstalled } from "@oa/shared/connector-detection";

export interface GuidedAppsOptions {
  /** macOS Applications override (`null` skips `/Applications` in isolated tests). */
  applicationsDir?: string | null;
  /** Linux package binary override (`null` skips `/opt/Orca/orca-ide` in isolated tests). */
  linuxPackageExe?: string | null;
}

// Match the bus installer prerequisites. Never run a discovered executable.
export function guidedApps(
  home: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  opts: GuidedAppsOptions = {},
) {
  const windows = platform === "win32";
  function findCommand(name: string): string | undefined {
    for (const dir of (env.PATH ?? env.Path ?? "").split(windows ? ";" : ":")) {
      if (!dir) continue;
      for (const ext of windows ? [".exe", ".cmd", ".bat"] : [""]) {
        const file = join(dir.replace(/^"|"$/g, ""), name + ext);
        try {
          accessSync(file, constants.X_OK);
          if (!statSync(file).isFile()) continue;
          try {
            return realpathSync(file);
          } catch {
            return file;
          }
        } catch {
          // Continue checking remaining PATH entries.
        }
      }
    }
    return undefined;
  }
  function hasCommand(name: string) {
    return findCommand(name) !== undefined;
  }
  function hasT3Home() {
    try {
      return statSync(resolveT3CodeHome(env, home)).isDirectory();
    } catch {
      return false;
    }
  }
  return GUIDED_APPS.map(({ id }) => ({
    id,
    detected:
      id === "pi"
        ? hasCommand("pi")
        : id === "orca"
          ? isOrcaInstalled({
              platform,
              home,
              env,
              join,
              exists: existsSync,
              findCommand,
              hasCommand,
              applicationsDir: opts.applicationsDir,
              linuxPackageExe: opts.linuxPackageExe,
            })
          : !windows && (hasCommand("t3") || hasT3Home()),
  }));
}
