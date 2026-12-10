import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
} from "node:fs";
import { join } from "node:path";
import { z } from "zod";

/**
 * #3043: whether this install opted out of the habits the bus pushes at
 * session start. install writes it into install.json (`habits.optedOut`); a
 * missing, unreadable or off-schema file means on, so a broken file never
 * silences the rules.
 *
 * Both sides read it here, so the daemon's answer and the adapter's
 * instructions cannot disagree: one module, one rule. The file is only read
 * when it is safely ours — never through a symlink, owned by this user, and
 * not writable by others (POSIX mode bits skipped on win32).
 */
const FileSchema = z.object({
  habits: z.object({ optedOut: z.boolean().optional() }).optional(),
});

const installFile = (busHome: string): string => join(busHome, "install.json");

export function habitsOff(
  busHome: string,
  platform: string = process.platform,
): boolean {
  const isWin = platform.startsWith("win32");
  const file = installFile(busHome);
  let text: string;
  let fd: number;
  let lsBefore: ReturnType<typeof lstatSync>;
  try {
    lsBefore = lstatSync(file);
    if (lsBefore.isSymbolicLink() || !lsBefore.isFile() || lsBefore.ino === 0)
      return false;
    fd = openSync(
      file,
      constants.O_RDONLY |
        (constants.O_NOFOLLOW ?? 0) |
        (constants.O_NONBLOCK ?? 0),
    );
  } catch {
    return false;
  }
  try {
    const st = fstatSync(fd);
    const uid = process.getuid?.();
    if (
      !st.isFile() ||
      st.ino === 0 ||
      st.dev !== lsBefore.dev ||
      st.ino !== lsBefore.ino ||
      (!isWin && uid !== undefined && st.uid !== uid) ||
      (!isWin && (st.mode & 0o022) !== 0)
    )
      return false;
    const lsAfter = lstatSync(file);
    if (
      lsAfter.isSymbolicLink() ||
      !lsAfter.isFile() ||
      lsAfter.dev !== st.dev ||
      lsAfter.ino !== st.ino
    )
      return false;
    text = readFileSync(fd, "utf8");
  } catch {
    return false;
  } finally {
    closeSync(fd);
  }
  try {
    const parsed = FileSchema.safeParse(JSON.parse(text));
    return parsed.success && parsed.data.habits?.optedOut === true;
  } catch {
    return false;
  }
}
