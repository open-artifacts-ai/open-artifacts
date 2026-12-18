import type { Stats } from "node:fs";
import { isAbsolute, relative, sep } from "node:path";

/**
 * Returns `true` iff `candidate` is strictly inside `rootDir` (not equal to `rootDir`,
 * not traversing upward via `..`, and not on a different drive/root).
 */
export function isStrictlyInside(rootDir: string, candidate: string): boolean {
  const rel = relative(rootDir, candidate);
  return (
    rel !== "" &&
    rel !== ".." &&
    !rel.startsWith(`..${sep}`) &&
    !isAbsolute(rel)
  );
}

// Birth time protects against reuse of a recently deleted inode. On file
// systems without stable inode numbers we fall back to content hashes.
export function diskIdentity(st: Stats): string | null {
  return st.ino && st.birthtimeMs
    ? [st.dev, st.ino, st.birthtimeMs].join(":")
    : null;
}
