import {
  lstatSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { readOwnFile } from "./own-file.ts";

/**
 * #3289: durable spool of Claude Code link-proof hashes that failed transiently
 * at startup (daemon unreachable/timeout, or process_not_matched under load).
 * Claude never re-runs its headersHelper, so `oa-bus mcp-proof` prints the proof
 * header to Claude and drops ONLY its SHA-256 hash here (0600, never the proof).
 * The daemon drains this folder on startup, every sync tick, and `self`, verifying
 * pid + procStart against the attested Claude session before binding.
 */
export const CLAUDE_PENDING_MAX = 64;

const PendingProofSchema = z.strictObject({
  v: z.literal(1),
  pid: z.number().int().positive(),
  hash: z.string().regex(/^[0-9a-f]{64}$/),
  at: z.number().int().positive(),
  /** Required original process start time: prevents binding after PID reuse. */
  procStart: z.string().min(1).max(100),
  instance: z
    .string()
    .regex(/^[a-z0-9-]{1,32}$/)
    .optional(),
  reason: z.enum(["daemon_unreachable", "process_not_matched"]).optional(),
});
export type PendingProof = z.infer<typeof PendingProofSchema>;

export type StoredPendingProof = {
  file: string;
  entry: PendingProof;
};

/** `<bus home>/claude-pending`: one 0600 JSON file per spooled proof hash. */
export const claudePendingDir = (home: string): string =>
  join(home, "claude-pending");

const SAFE_NAME = /^\d+-[0-9a-f]{12}\.json$/;

/**
 * Writes one pending proof atomically (mode 0600, dir 0700). Refuses a symlinked
 * directory. Enforces CLAUDE_PENDING_MAX by evicting the oldest entries first.
 */
export function writePendingProof(dir: string, entry: PendingProof): string {
  const parsed = PendingProofSchema.parse(entry);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = lstatSync(dir);
  if (!st.isDirectory() || st.isSymbolicLink())
    throw new Error(`${dir} is not a real directory`);
  const existing = readdirSync(dir)
    .filter((n) => SAFE_NAME.test(n))
    .map((n) => {
      const f = join(dir, n);
      try {
        return { f, mtime: lstatSync(f).mtimeMs };
      } catch {
        return null;
      }
    })
    .filter((x): x is { f: string; mtime: number } => x !== null)
    .sort((a, b) => a.mtime - b.mtime);
  while (existing.length >= CLAUDE_PENDING_MAX) {
    const oldest = existing.shift();
    if (oldest) rmSync(oldest.f, { force: true });
  }
  const dest = join(dir, `${parsed.pid}-${parsed.hash.slice(0, 12)}.json`);
  const tmp = `${dest}.${process.pid}.tmp`;
  rmSync(tmp, { force: true });
  try {
    writeFileSync(tmp, `${JSON.stringify(parsed)}\n`, {
      mode: 0o600,
      flag: "wx",
    });
    renameSync(tmp, dest);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
  return dest;
}

/**
 * Reads all valid owned pending-proof entries from `dir`, oldest first.
 * Unsafe, symlinked, or malformed files are ignored (never throws).
 */
export function readPendingProofs(
  dir: string,
  uid: number | undefined = process.getuid?.(),
  log: (m: string) => void = () => {},
): StoredPendingProof[] {
  let names: string[];
  try {
    const st = lstatSync(dir);
    if (!st.isDirectory() || st.isSymbolicLink()) return [];
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const out: StoredPendingProof[] = [];
  for (const name of names) {
    if (!SAFE_NAME.test(name)) continue;
    if (out.length >= CLAUDE_PENDING_MAX) break;
    const file = join(dir, name);
    try {
      const f = readOwnFile(file, uid);
      if (f.state === "unsafe") {
        log(`ignoring ${file}: ${f.why}`);
        continue;
      }
      if (f.state !== "ok") continue;
      const parsed = PendingProofSchema.safeParse(JSON.parse(f.text));
      if (!parsed.success) {
        log(`ignoring ${file}: not a pending proof`);
        continue;
      }
      out.push({ file, entry: parsed.data });
    } catch (e) {
      log(`ignoring ${file}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return out.sort((a, b) => a.entry.at - b.entry.at);
}

/** Removes one spooled pending-proof file. Never throws. */
export function removePendingProof(file: string): void {
  try {
    rmSync(file, { force: true });
  } catch {}
}
