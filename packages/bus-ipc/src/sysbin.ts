import { existsSync } from "node:fs";
import { join } from "node:path";

/** Where the OS keeps its own tools (macOS lsof is in /usr/sbin, ps in /bin). */
const SYSTEM_DIRS = ["/usr/bin", "/bin", "/usr/sbin", "/sbin"];

const found = new Map<string, string>();

/**
 * The absolute path of system tool `name` (ps, lsof, launchctl, systemctl,
 * schtasks), found in the OS directories and not on PATH: the launchd
 * service's PATH has no sbin, and a directory earlier on PATH could shadow it.
 *
 * Falls back to the bare name, found on PATH, only when no system directory
 * has the tool (NixOS keeps it elsewhere). That is no hole: whoever controls
 * this process's PATH already runs as the same uid.
 */
export function systemTool(
  name: string,
  exists: (path: string) => boolean = existsSync,
  platform: string = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (platform.startsWith("win32")) {
    const sysRoot = env.SystemRoot ?? env.WINDIR;
    const exeName = /\.[a-z0-9]+$/i.test(name) ? name : `${name}.exe`;
    if (sysRoot) {
      const candidate = join(sysRoot, "System32", exeName);
      if (exists(candidate)) return candidate;
    }
    return exeName;
  }
  const hit = found.get(name);
  if (hit) return hit;
  const path = SYSTEM_DIRS.map((d) => `${d}/${name}`).find(exists);
  if (path) found.set(name, path);
  return path ?? name;
}
