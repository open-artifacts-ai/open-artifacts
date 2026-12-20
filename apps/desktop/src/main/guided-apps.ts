import { accessSync, constants, statSync } from "node:fs";
import { join } from "node:path";
import { resolveT3CodeHome } from "@oa/bus-adapter-claude-code";
import { GUIDED_APPS } from "@oa/desktop-core/connector-registry";

// Match the bus installer prerequisites. Never run a discovered executable.
export function guidedApps(
  home: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
) {
  const windows = platform === "win32";
  function hasCommand(name: string) {
    return (env.PATH ?? env.Path ?? "").split(windows ? ";" : ":").some(
      (dir) =>
        dir &&
        (windows ? [".exe", ".cmd", ".bat"] : [""]).some((ext) => {
          const file = join(dir.replace(/^"|"$/g, ""), name + ext);
          try {
            accessSync(file, constants.X_OK);
            return statSync(file).isFile();
          } catch {
            return false;
          }
        }),
    );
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
        : !windows && (hasCommand("t3") || hasT3Home()),
  }));
}
