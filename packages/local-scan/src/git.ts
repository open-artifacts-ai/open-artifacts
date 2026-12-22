// Which repository a folder is in, read from its files (git is never run).
import { dirname, isAbsolute, join, resolve } from "node:path";
import { readText, statOf } from "./files.ts";

export type Repo = {
  root: string;
  /** The shared git folder (a worktree points at its main one). */
  gitDir: string;
  /** `host/owner/repo`, lowercase, without credentials. */
  project?: string;
};

/** `host/owner/repo` for a remote URL, or undefined for a local path. */
export function projectKey(url: string): string | undefined {
  const scp = /^(?:[^/@]+@)?([^/:]{2,}):(?!\/\/)(.+)$/.exec(url);
  const full = /^[a-z][a-z0-9+.-]*:\/\/(?:[^/]*@)?([^/:]+)(?::\d+)?\/(.+)$/i;
  const match = full.exec(url) ?? (url.includes("://") ? null : scp);
  if (!match) return undefined;
  const parts = `${match[1]}/${match[2]}`
    .replace(/\/+$/, "")
    .replace(/\.git$/i, "")
    .toLowerCase()
    .split("/")
    .filter(Boolean);
  // The limits of the server's project keys: one past them is refused there.
  const fits = (p: string) => /^[a-z0-9._-]+$/.test(p) && !/^\.\.?$/.test(p);
  if (parts.length < 2 || parts.length > 5 || !parts.every(fits))
    return undefined;
  const key = parts.join("/");
  return key.length <= 200 ? key : undefined;
}

function remoteUrl(config: string): string | undefined {
  let remote: string | undefined;
  let first: string | undefined;
  for (const line of config.split("\n")) {
    const section = /^\s*\[(.*)\]\s*$/.exec(line);
    if (section) {
      remote = /^remote "(.*)"$/.exec(section[1] ?? "")?.[1];
      continue;
    }
    const url = /^\s*url\s*=\s*(\S+)\s*$/.exec(line)?.[1];
    if (!url || remote === undefined) continue;
    if (remote === "origin") return url;
    first ??= url;
  }
  return first;
}

export function findRepo(from: string): Repo | undefined {
  for (let dir = resolve(from); ; dir = dirname(dir)) {
    const marker = join(dir, ".git");
    const stat = statOf(marker);
    if (stat) {
      let gitDir = marker;
      if (stat.isFile()) {
        const to = /^gitdir:\s*(.+)$/m.exec(readText(marker, 4096) ?? "")?.[1];
        if (to) gitDir = resolve(dir, to.trim());
        const common = readText(join(gitDir, "commondir"), 4096)?.trim();
        if (common)
          gitDir = isAbsolute(common) ? common : resolve(gitDir, common);
      }
      const url = remoteUrl(readText(join(gitDir, "config"), 65_536) ?? "");
      const project = url ? projectKey(url) : undefined;
      return { root: dir, gitDir, ...(project ? { project } : {}) };
    }
    if (dirname(dir) === dir) return undefined;
  }
}
