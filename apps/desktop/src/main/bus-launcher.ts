import { createHash, randomBytes } from "node:crypto";
import { constants, realpathSync } from "node:fs";
import { chmod, copyFile, open, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { verifyContainedPath } from "@oa/desktop-core";
import { memoryProxyCommand } from "@open-artifacts/bus/src/steps/machine-proxy.ts";
import { checkedFile, privateDirectory } from "./bus-profile.ts";

export function launcherPaths(home: string, platform = process.platform) {
  const dir = join(home, "runtime", "desktop");
  return {
    dir,
    command: join(dir, platform === "win32" ? "node.exe" : "node"),
    script: join(dir, "oa-bus.mjs"),
  };
}

export function desktopProxyEntry(
  home: string,
  origin: string,
  platform = process.platform,
) {
  const { command, script } = launcherPaths(home, platform);
  return {
    command,
    args: [script, "mcp", "open-artifacts", "--instance", origin],
    env: { OA_BUS_HOME: home },
  };
}

export function desktopMemoryEntry(
  home: string,
  origin: string,
  profile: string,
  platform = process.platform,
  instanceName?: string,
) {
  const { command, script } = launcherPaths(home, platform);
  return {
    ...memoryProxyCommand([command, script], origin),
    env: {
      OA_BUS_HOME: home,
      OA_DESKTOP_MEMORY: profile,
      // Route link proofs without making the Memory proxy read machine files.
      ...(instanceName ? { OA_DESKTOP_MEMORY_INSTANCE: instanceName } : {}),
    },
  };
}

async function digest(path: string) {
  const hash = createHash("sha256");
  const file = await open(
    path,
    constants.O_RDONLY |
      (constants.O_NOFOLLOW ?? 0) |
      (constants.O_NONBLOCK ?? 0),
  );
  try {
    for await (const chunk of file.createReadStream({ autoClose: false }))
      hash.update(chunk);
  } finally {
    await file.close();
  }
  return hash.digest("hex");
}

// Independent, atomically refreshed launcher. A CLI install owns bin/.
// No shell expansion, PATH lookup, symlink to a translocated app or .cmd
// files (which cannot be spawned directly by Windows MCP clients).
export async function installBusLauncher(
  home: string,
  resources: string,
  platform = process.platform,
) {
  const { dir, command, script } = launcherPaths(home, platform);
  privateDirectory(home);
  privateDirectory(join(home, "runtime"));
  privateDirectory(dir);
  const refresh = async (path: string, rel: string, mode: number) => {
    const source = verifyContainedPath(resources, rel, {
      platform,
      realpath: realpathSync.native,
    });
    const old = checkedFile(path);
    if (
      old &&
      (platform === "win32" || (old.mode & 0o777) === mode) &&
      (await digest(source)) === (await digest(path))
    )
      return;
    const tmp = join(dir, `.update-${randomBytes(12).toString("hex")}`);
    try {
      await copyFile(
        source,
        tmp,
        constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE,
      );
      if (platform !== "win32") await chmod(tmp, mode);
      const current = checkedFile(path);
      if (
        old?.ino !== current?.ino ||
        old?.dev !== current?.dev ||
        old?.ctimeMs !== current?.ctimeMs
      )
        throw new Error("Launcher changed during setup.");
      await rename(tmp, path);
    } finally {
      await rm(tmp, { force: true });
    }
  };
  await refresh(
    command,
    platform === "win32" ? "runtime/node.exe" : "runtime/node",
    0o700,
  );
  await refresh(script, "runtime/oa-bus.mjs", 0o600);
  return [command, script];
}
