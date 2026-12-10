import { createHash, timingSafeEqual } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
} from "node:fs";
import { normalizeInstanceOrigin } from "@oa/desktop-core";
import { z } from "zod";

export const UPDATE_CHANNELS = ["desktop-canary", "desktop-stable"] as const;
export type UpdateChannel = (typeof UPDATE_CHANNELS)[number];

const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;
const SHA512_HEX_RE = /^[a-f0-9]{128}$/i;
const DEFAULT_MAX_ARTIFACT_BYTES = 512 * 1024 * 1024;

export class UpdateVerificationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UpdateVerificationError";
  }
}

const ManifestSchema = z
  .object({
    channel: z.enum(UPDATE_CHANNELS),
    version: z.string().regex(SEMVER_RE, "Invalid semver version"),
    downloadUrl: z.string().min(1).max(2048),
    sha512: z.string().regex(SHA512_HEX_RE, "Expected 128-hex-char SHA-512"),
    releaseNotes: z.array(z.string().max(500)).max(50).optional(),
  })
  .strict();

export interface VerifiedUpdateManifest {
  readonly channel: UpdateChannel;
  readonly version: string;
  readonly downloadUrl: string;
  readonly sha512: string;
  readonly releaseNotes: readonly string[];
}

export interface VerifyUpdateManifestOptions {
  currentVersion: string;
  expectedChannel: UpdateChannel;
  allowedReleaseOrigins: readonly string[];
}

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string | null;
}

function parseSemver(raw: string): ParsedSemver {
  const m = SEMVER_RE.exec(raw.trim());
  if (!m) throw new UpdateVerificationError(`Invalid semver: ${raw}`);
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4] ?? null,
  };
}

/** Returns > 0 if `a > b`, 0 if equal, < 0 if `a < b`. */
function compareSemver(a: ParsedSemver, b: ParsedSemver): number {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;
  if (a.prerelease === b.prerelease) return 0;
  if (a.prerelease === null) return 1;
  if (b.prerelease === null) return -1;
  return a.prerelease < b.prerelease ? -1 : 1;
}

/**
 * Validates an auto-update release manifest against strict schema, channel, HTTPS release
 * origin allowlist, and monotonic semver upgrade rules (rejecting downgrades and replays).
 */
export function verifyUpdateManifest(
  raw: unknown,
  opts: VerifyUpdateManifestOptions,
): VerifiedUpdateManifest {
  const parsed = ManifestSchema.safeParse(raw);
  if (!parsed.success) {
    throw new UpdateVerificationError(
      `Invalid update manifest: ${parsed.error.issues[0]?.message ?? "schema error"}`,
    );
  }
  const data = parsed.data;

  if (data.channel !== opts.expectedChannel) {
    throw new UpdateVerificationError(
      `Update channel mismatch: expected ${opts.expectedChannel}, got ${data.channel}`,
    );
  }

  const current = parseSemver(opts.currentVersion);
  const candidate = parseSemver(data.version);
  if (compareSemver(candidate, current) <= 0) {
    throw new UpdateVerificationError(
      `Refusing non-upgrade version ${data.version} (current ${opts.currentVersion})`,
    );
  }

  const allowedOrigins = new Set<string>();
  for (const origin of opts.allowedReleaseOrigins) {
    allowedOrigins.add(normalizeInstanceOrigin(origin));
  }

  let downloadOrigin: string;
  try {
    downloadOrigin = normalizeInstanceOrigin(data.downloadUrl);
  } catch (err) {
    throw new UpdateVerificationError(
      err instanceof Error ? err.message : "Invalid downloadUrl",
    );
  }
  if (!allowedOrigins.has(downloadOrigin)) {
    throw new UpdateVerificationError(
      `Disallowed update download origin: ${downloadOrigin}`,
    );
  }

  return {
    channel: data.channel,
    version: data.version,
    downloadUrl: new URL(data.downloadUrl).href,
    sha512: data.sha512.toLowerCase(),
    releaseNotes: data.releaseNotes ?? [],
  };
}

/**
 * Streams a downloaded update package via `O_NOFOLLOW | O_NONBLOCK`, verifies regular-file
 * identity (`dev/ino`, `nlink <= 1`) and size cap, and compares SHA-512 in constant time.
 */
export function verifyDownloadedArtifactSha512(
  filePath: string,
  expectedSha512Hex: string,
  opts: { maxBytes?: number } = {},
): { ok: true; sha512: string; sizeBytes: number } {
  if (!SHA512_HEX_RE.test(expectedSha512Hex)) {
    throw new UpdateVerificationError("Invalid expected SHA-512 digest");
  }
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_ARTIFACT_BYTES;

  const expectedStat = lstatSync(filePath);
  if (expectedStat.isSymbolicLink()) {
    throw new UpdateVerificationError(
      `Refusing symlink update artifact: ${filePath}`,
    );
  }
  if (!expectedStat.isFile()) {
    throw new UpdateVerificationError(
      `Update artifact is not a regular file: ${filePath}`,
    );
  }
  if (expectedStat.nlink > 1) {
    throw new UpdateVerificationError(
      `Refusing hard-linked update artifact: ${filePath}`,
    );
  }

  const flags =
    fsConstants.O_RDONLY |
    (fsConstants.O_NOFOLLOW ?? 0) |
    (fsConstants.O_NONBLOCK ?? 0);
  let fd: number;
  try {
    fd = openSync(filePath, flags);
  } catch (err) {
    throw new UpdateVerificationError(
      `Failed to open update artifact: ${err instanceof Error ? err.message : "open error"}`,
    );
  }

  try {
    const st = fstatSync(fd);
    if (
      !st.isFile() ||
      st.nlink > 1 ||
      st.dev !== expectedStat.dev ||
      st.ino !== expectedStat.ino
    ) {
      throw new UpdateVerificationError(
        `Update artifact identity changed during verification: ${filePath}`,
      );
    }
    if (st.size > maxBytes) {
      throw new UpdateVerificationError(
        `Update artifact (${st.size} bytes) exceeds limit (${maxBytes} bytes)`,
      );
    }

    const hash = createHash("sha512");
    const buf = Buffer.allocUnsafe(64 * 1024);
    let totalRead = 0;
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      totalRead += n;
      if (totalRead > maxBytes) {
        throw new UpdateVerificationError(
          `Update artifact grew past size limit (${maxBytes} bytes)`,
        );
      }
      hash.update(buf.subarray(0, n));
    }

    const actualBuf = hash.digest();
    const expectedBuf = Buffer.from(expectedSha512Hex.toLowerCase(), "hex");
    if (
      actualBuf.length !== expectedBuf.length ||
      !timingSafeEqual(actualBuf, expectedBuf)
    ) {
      throw new UpdateVerificationError("Update artifact SHA-512 mismatch");
    }

    return {
      ok: true,
      sha512: actualBuf.toString("hex"),
      sizeBytes: totalRead,
    };
  } finally {
    closeSync(fd);
  }
}
