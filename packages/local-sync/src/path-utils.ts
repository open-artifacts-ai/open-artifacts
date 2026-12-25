import type { Stats } from "node:fs";
import { isAbsolute, posix, relative, sep, win32 } from "node:path";

const WINDOWS_DRIVE_RE = /^[A-Za-z]:[\\/]/;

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

function stripTrailingSeparators(value: string): string {
  let out = value;
  while (
    out.length > 1 &&
    !/^[A-Za-z]:[\\/]+$/i.test(out) &&
    (out.endsWith("/") || out.endsWith("\\"))
  ) {
    out = out.slice(0, -1);
  }
  return out;
}

/**
 * Returns `true` iff two canonical local folder path keys overlap: exact match
 * (including trailing-slash/root equivalents), `a` inside `b`, or `b` inside `a`.
 * Path-boundary safe (`/foo/bar` and `/foo/bar2` do NOT overlap) and handles
 * Windows drive paths cleanly across platforms.
 */
export function pathsOverlap(keyA: string, keyB: string): boolean {
  const normA = stripTrailingSeparators(keyA);
  const normB = stripTrailingSeparators(keyB);
  if (normA === normB) return true;
  const bothWin = WINDOWS_DRIVE_RE.test(normA) && WINDOWS_DRIVE_RE.test(normB);
  const mod = bothWin ? win32 : posix;
  const a = bothWin ? normA.toLowerCase() : normA;
  const b = bothWin ? normB.toLowerCase() : normB;
  if (mod.relative(a, b) === "") return true;
  const strictlyIn = (parent: string, child: string) => {
    const rel = mod.relative(parent, child);
    return (
      rel !== "" &&
      rel !== ".." &&
      !rel.startsWith(`..${mod.sep}`) &&
      !mod.isAbsolute(rel)
    );
  };
  return strictlyIn(a, b) || strictlyIn(b, a);
}

// Birth time protects against reuse of a recently deleted inode. On file
// systems without stable inode numbers we fall back to content hashes.
export function diskIdentity(st: Stats): string | null {
  return st.ino && st.birthtimeMs
    ? [st.dev, st.ino, st.birthtimeMs].join(":")
    : null;
}
