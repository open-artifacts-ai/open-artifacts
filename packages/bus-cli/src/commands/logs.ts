import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { redactDiagnostic } from "@oa/shared/secrets";
import { type Ctx, say, tilde } from "../context.ts";

const TAIL = 50;

const isWinPlatform = (platform: string) => platform.startsWith("win32");

/**
 * The logs folder when it is safe to read from: a real folder (never a link),
 * owned by this user, closed to group and others (on POSIX), and the same
 * folder (dev and ino) when opened by descriptor. Otherwise a reason.
 */
export const checkLogDir = (
  dir: string,
  platform: string = process.platform,
): { ok: true; dev: bigint; ino: bigint } | { ok: false; why: string } => {
  const isWin = isWinPlatform(platform);
  let fd: number | undefined;
  try {
    const ls = lstatSync(dir, { bigint: true });
    if (ls.isSymbolicLink()) return { ok: false, why: "it is a symlink" };
    if (!ls.isDirectory()) return { ok: false, why: "it is not a folder" };
    if (ls.ino === 0n) return { ok: false, why: "it cannot be opened safely" };
    if (isWin) return { ok: true, dev: ls.dev, ino: ls.ino };
    if (
      typeof process.getuid === "function" &&
      ls.uid !== BigInt(process.getuid())
    )
      return { ok: false, why: "it is not owned by you" };
    if ((ls.mode & 0o077n) !== 0n)
      return { ok: false, why: "it is open to other users (want mode 0700)" };
    fd = openSync(
      dir,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    );
    const fs = fstatSync(fd, { bigint: true });
    if (fs.ino === 0n || fs.dev !== ls.dev || fs.ino !== ls.ino)
      return { ok: false, why: "it changed while it was checked" };
    return { ok: true, dev: fs.dev, ino: fs.ino };
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT"
      ? { ok: false, why: "missing" }
      : { ok: false, why: "it cannot be opened safely" };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
};

/** The last lines of a regular file; a symlink, FIFO or device is skipped, never read. */
const tail = (
  path: string,
  dir: { dev: bigint; ino: bigint },
  _platform: string = process.platform,
): string[] | "skipped" | undefined => {
  let fd: number | undefined;
  try {
    // Bind lstat (rejecting symlinks and non-regular files) to fstat(fd) on
    // both POSIX and Windows (where O_NOFOLLOW is absent).
    const lsBefore = lstatSync(path, { bigint: true });
    if (lsBefore.isSymbolicLink() || !lsBefore.isFile() || lsBefore.ino === 0n)
      return "skipped";
    fd = openSync(
      path,
      constants.O_RDONLY |
        (constants.O_NOFOLLOW ?? 0) |
        (constants.O_NONBLOCK ?? 0),
    );
    const st = fstatSync(fd, { bigint: true });
    if (
      !st.isFile() ||
      st.ino === 0n ||
      st.dev !== lsBefore.dev ||
      st.ino !== lsBefore.ino
    )
      return "skipped";
    const lsAfter = lstatSync(path, { bigint: true });
    if (
      lsAfter.isSymbolicLink() ||
      !lsAfter.isFile() ||
      lsAfter.dev !== st.dev ||
      lsAfter.ino !== st.ino
    )
      return "skipped";
    // The folder must still be the one that was checked after the file opened.
    const after = lstatSync(dirname(path), { bigint: true });
    if (
      after.isSymbolicLink() ||
      !after.isDirectory() ||
      after.ino === 0n ||
      after.dev !== dir.dev ||
      after.ino !== dir.ino
    )
      return "skipped";
    return readFileSync(fd, "utf8")
      .replace(/\n$/, "")
      .split("\n")
      .slice(-TAIL)
      .map(redactDiagnostic);
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ELOOP"
      ? "skipped"
      : undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
};

/**
 * The last lines of the daemon log the service writes (C9), and of events.log,
 * the daemon's own one-line-per-event log (#2029).
 */
export async function logs(ctx: Ctx): Promise<number> {
  const logDir = join(ctx.home, "logs");
  const path = join(logDir, "daemon.log");
  const eventsPath = join(logDir, "events.log");
  const dir = checkLogDir(logDir, ctx.platform);
  if (!dir.ok && dir.why !== "missing") {
    say(ctx, `Not reading ${tilde(ctx, logDir)}: ${dir.why}.`);
    return 1;
  }
  if (!dir.ok) {
    say(ctx, ctx.copy.noLog(tilde(ctx, path)));
    return 1;
  }
  const show = (p: string, t: ReturnType<typeof tail>) =>
    t === "skipped" ? [`skipped ${tilde(ctx, p)}: not a regular file`] : t;
  const daemon = tail(path, dir, ctx.platform);
  const events = tail(eventsPath, dir, ctx.platform);
  if (!daemon && !events) {
    say(ctx, ctx.copy.noLog(tilde(ctx, path)));
    return 1;
  }
  const d = daemon && show(path, daemon);
  const e = events && show(eventsPath, events);
  say(ctx, d && e ? [...d, "--- events.log ---", ...e] : (d ?? e ?? []));
  return 0;
}
