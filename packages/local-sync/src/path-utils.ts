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

/**
 * Returns `true` iff two canonical local folder path keys overlap: exact match,
 * `a` inside `b`, or `b` inside `a`. Path-boundary safe (`/foo/bar` and `/foo/bar2`
 * do NOT overlap).
 */
export function pathsOverlap(keyA: string, keyB: string): boolean {
  return (
    keyA === keyB ||
    isStrictlyInside(keyA, keyB) ||
    isStrictlyInside(keyB, keyA)
  );
}

// Birth time protects against reuse of a recently deleted inode. On file
// systems without stable inode numbers we fall back to content hashes.
export function diskIdentity(st: Stats): string | null {
  return st.ino && st.birthtimeMs
    ? [st.dev, st.ino, st.birthtimeMs].join(":")
    : null;
}
