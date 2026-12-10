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
