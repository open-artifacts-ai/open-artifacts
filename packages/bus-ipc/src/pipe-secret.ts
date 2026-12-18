import {
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import {
  closeSync,
  constants,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";

/** Per-user 32-byte random secret mixed into Windows named-pipe names to prevent local squatting. */
export const PIPE_SECRET_FILE = "pipe-secret";
const PIPE_SECRET_RE = /^[0-9a-f]{64}$/;
const STATUS_PROOF_DOMAIN = "oa-bus-status:";
const STATUS_NONCE_RE = /^[0-9a-f]{32,64}$/;
const STATUS_PROOF_RE = /^[0-9a-f]{64}$/;

function canonicalHome(p: string): string {
  const rest: string[] = [];
  for (let cur = p; ; cur = dirname(cur)) {
    try {
      return join(realpathSync.native(cur), ...rest);
    } catch {
      if (dirname(cur) === cur) return p;
      rest.unshift(basename(cur));
    }
  }
}

const normalizeWindowsHome = (home: string): string =>
  canonicalHome(home).replaceAll("/", "\\").replace(/\\+$/, "").toLowerCase();

/**
 * Reads `<home>/pipe-secret` without creating or modifying any files.
 * Returns `null` when missing or malformed; throws if the path is a symlink or
 * not a regular file.
 */
export function readPipeSecret(home: string): string | null {
  const file = join(canonicalHome(home), PIPE_SECRET_FILE);
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(file);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw e;
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`${file} is not a regular file`);
  }
  const text = readFileSync(file, "utf8").trim();
  return PIPE_SECRET_RE.test(text) ? text : null;
}

/**
 * Daemon-only: atomically writes a fresh 32-byte crypto-random hex secret to
 * `<home>/pipe-secret` (mode 0600, refusing symlinks). Called on every Windows
 * daemon start so no local user who previously listed `\\.\pipe\` can squat on
 * the next daemon's pipe name.
 */
export function rotatePipeSecret(home: string): string {
  const dir = canonicalHome(home);
  const file = join(dir, PIPE_SECRET_FILE);
  mkdirSync(dir, { recursive: true, mode: 0o700 });

  try {
    const st = lstatSync(file);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new Error(`${file} is not a regular file`);
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }

  const generated = randomBytes(32).toString("hex");
  const tmp = join(
    dir,
    `.${PIPE_SECRET_FILE}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`,
  );
  const fd = openSync(
    tmp,
    constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY,
    0o600,
  );
  try {
    writeFileSync(fd, `${generated}\n`, "utf8");
  } finally {
    closeSync(fd);
  }

  try {
    renameSync(tmp, file);
    return generated;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "EPERM" || code === "EACCES" || code === "EBUSY") {
      // On Windows, a concurrent reader without FILE_SHARE_DELETE can cause
      // MoveFileExW to fail transiently; re-verify non-symlink and write in place.
      const st = lstatSync(file);
      if (st.isSymbolicLink() || !st.isFile()) {
        throw new Error(`${file} is not a regular file`);
      }
      const directFd = openSync(
        file,
        constants.O_WRONLY | constants.O_TRUNC | (constants.O_NOFOLLOW ?? 0),
        0o600,
      );
      try {
        writeFileSync(directFd, `${generated}\n`, "utf8");
      } finally {
        closeSync(directFd);
      }
      return generated;
    }
    throw e;
  } finally {
    try {
      rmSync(tmp, { force: true });
    } catch {}
  }
}

/** Derives the Windows named-pipe path `\\.\pipe\oa-bus-<24hex>` for `home` and `secret`. */
export function windowsDaemonPipePath(home: string, secret: string): string {
  const hash = createHash("sha256")
    .update(`${secret}\0${normalizeWindowsHome(home)}`)
    .digest("hex")
    .slice(0, 24);
  return `\\\\.\\pipe\\oa-bus-${hash}`;
}

/**
 * Computes the hex HMAC-SHA256 proof binding a `status` reply to the daemon's
 * per-user `pipe-secret` and the probe's fresh `nonce` (#4274).
 */
export function computePipeStatusProof(
  pipeSecret: string,
  nonce: string,
): string {
  return createHmac("sha256", pipeSecret)
    .update(`${STATUS_PROOF_DOMAIN}${nonce}`)
    .digest("hex");
}

/**
 * Constant-time verification of a daemon `status` reply's `proof` against
 * `pipeSecret` and `nonce`. Returns false when missing, malformed, or mismatched.
 */
export function verifyPipeStatusProof(
  pipeSecret: string,
  nonce: string,
  proof: string | undefined,
): boolean {
  if (
    !PIPE_SECRET_RE.test(pipeSecret) ||
    !STATUS_NONCE_RE.test(nonce) ||
    typeof proof !== "string" ||
    !STATUS_PROOF_RE.test(proof)
  ) {
    return false;
  }
  const expected = Buffer.from(
    computePipeStatusProof(pipeSecret, nonce),
    "utf8",
  );
  const actual = Buffer.from(proof, "utf8");
  if (expected.length !== actual.length) return false;
  return timingSafeEqual(expected, actual);
}
